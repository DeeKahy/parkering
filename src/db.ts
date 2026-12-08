import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type User = {
  id: number;
  email: string;
  phone_enc: string | null;
  plate_enc: string | null;
  discord_id: string | null;
  receipt_email: number;
  receipt_to_enc: string | null;
  created_at: number;
  last_verified_at: number;
  reauth_notified_at: number | null;
  lapsed_notified_at: number | null;
};

export function openDb(path: string): Database.Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      email              TEXT NOT NULL UNIQUE,
      phone_enc          TEXT,
      plate_enc          TEXT,
      -- set when a record is imported from RustBot; a student claims it later
      discord_id         TEXT UNIQUE,
      created_at         INTEGER NOT NULL,
      -- last completed magic-link sign-in; drives the 90-day reverify cycle
      last_verified_at   INTEGER NOT NULL,
      -- so reminders are sent once per cycle rather than every scheduler tick
      reauth_notified_at INTEGER,
      lapsed_notified_at INTEGER
    );

    -- One row per weekday a student wants parking, each with its own time.
    -- No row for a weekday means no automatic parking that day, so turning a
    -- single day off is a delete rather than a flag.
    CREATE TABLE IF NOT EXISTS schedule_slots (
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      weekday     INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6), -- 0=Mon .. 6=Sun
      hour        INTEGER NOT NULL CHECK (hour BETWEEN 0 AND 23),
      minute      INTEGER NOT NULL CHECK (minute BETWEEN 0 AND 59),
      last_parked INTEGER,
      PRIMARY KEY (user_id, weekday, hour, minute)
    );

    CREATE TABLE IF NOT EXISTS login_tokens (
      token_hash TEXT PRIMARY KEY,
      email      TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at    INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint   TEXT NOT NULL UNIQUE,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      -- cleared on 404/410 from the push service; those subscriptions are dead
      failed_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS push_sub_user ON push_subscriptions(user_id);

    -- Append-only trail: who registered parking and whether it worked. Also
    -- backs the rate limit, which the bot kept in memory and lost on restart.
    CREATE TABLE IF NOT EXISTS park_log (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at      INTEGER NOT NULL,
      trigger TEXT NOT NULL CHECK (trigger IN ('manual','schedule','retry')),
      ok      INTEGER NOT NULL,
      detail  TEXT
    );
    CREATE INDEX IF NOT EXISTS park_log_user_at ON park_log(user_id, at);
    CREATE INDEX IF NOT EXISTS park_log_at ON park_log(at);
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
  `);
  migrate(db);
  return db;
}

/**
 * Columns added after launch. CREATE TABLE IF NOT EXISTS never touches a table
 * that already exists, so these are added here instead, idempotently.
 */
function migrate(db: Database.Database): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name),
  );
  // Ask APCOA to email its receipt on each park. Defaults to on, and the default
  // applies to rows that already exist, which is intended: it is recommended.
  if (!cols.has('receipt_email')) {
    db.exec('ALTER TABLE users ADD COLUMN receipt_email INTEGER NOT NULL DEFAULT 1');
  }
  // Optional address for that receipt, encrypted like phone and plate.
  // NULL means the student email.
  if (!cols.has('receipt_to_enc')) {
    db.exec('ALTER TABLE users ADD COLUMN receipt_to_enc TEXT');
  }

  const slotCols = db.prepare('PRAGMA table_info(schedule_slots)')
    .all() as { name: string; pk: number }[];

  if (!slotCols.some(c => c.name === 'hour' && c.pk > 0)) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE schedule_slots RENAME TO schedule_slots_old;

        CREATE TABLE schedule_slots (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
          hour INTEGER NOT NULL CHECK (hour BETWEEN 0 AND 23),
          minute INTEGER NOT NULL CHECK (minute BETWEEN 0 AND 59),
          last_parked INTEGER,
          PRIMARY KEY (user_id, weekday, hour, minute)
        );

        INSERT INTO schedule_slots
          SELECT user_id, weekday, hour, minute, last_parked
          FROM schedule_slots_old;

        DROP TABLE schedule_slots_old;
      `);
    })();
  }

}

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export type Slot = { weekday: number; hour: number; minute: number; last_parked: number | null };

export function slotsFor(db: Database.Database, userId: number): Slot[] {
  return db
    .prepare(`
      SELECT weekday, hour, minute, last_parked
      FROM schedule_slots
      WHERE user_id = ?
      ORDER BY weekday, hour, minute
    `)
    .all(userId) as Slot[];
}

/** Replaces the whole week in one transaction, so a save can never half-apply. */
export function replaceSlots(
  db: Database.Database,
  userId: number,
  slots: { weekday: number; hour: number; minute: number }[],
  now = Date.now(),
): void {
  db.transaction(() => {
    const previous = slotsFor(db, userId);

    const prev = new Map(
      previous.map(s => [
        `${s.weekday}:${s.hour}:${s.minute}`, s
      ])
    );

    const dateFormat = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Copenhagen',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });

    const today = dateFormat.format(now);
    const parkedToday = new Map<number, number>();

    for (const s of previous) {
      if (
        s.last_parked !== null &&
        dateFormat.format(s.last_parked) === today
      ) {
        parkedToday.set(s.weekday, s.last_parked);
      }
    }

    db.prepare('DELETE FROM schedule_slots WHERE user_id = ?')
      .run(userId);

    const ins = db.prepare(`
      INSERT INTO schedule_slots
      (user_id, weekday, hour, minute, last_parked)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const s of slots) {
      const existing = prev.get(
        `${s.weekday}:${s.hour}:${s.minute}`
      );

      const lastParked = existing
        ? existing.last_parked
        : parkedToday.get(s.weekday) ?? null;

      ins.run(userId, s.weekday, s.hour, s.minute, lastParked);
    }
  })();
}

/** Mirrors the bot's governor quota: 3 parking requests per user per hour. */
export const RATE_LIMIT_PER_HOUR = 3;

export function isRateLimited(db: Database.Database, userId: number, now = Date.now()): boolean {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM park_log WHERE user_id = ? AND at >= ?')
    .get(userId, now - 3600_000) as { n: number };
  return row.n >= RATE_LIMIT_PER_HOUR;
}

export function logPark(
  db: Database.Database,
  userId: number,
  trigger: 'manual' | 'schedule' | 'retry',
  ok: boolean,
  detail: string | null,
  now = Date.now(),
): void {
  db.prepare('INSERT INTO park_log (user_id, at, trigger, ok, detail) VALUES (?, ?, ?, ?, ?)').run(
    userId,
    now,
    trigger,
    ok ? 1 : 0,
    detail,
  );
}
