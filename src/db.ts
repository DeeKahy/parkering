import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type User = {
  id: number;
  email: string;
  phone_enc: string | null;
  plate_enc: string | null;
  discord_id: string | null;
  created_at: number;
};

export type Schedule = {
  user_id: number;
  hour: number;
  minute: number;
  enabled: number;
  last_parked: number | null;
};

export function openDb(path: string): Database.Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      email       TEXT NOT NULL UNIQUE,
      phone_enc   TEXT,
      plate_enc   TEXT,
      -- set when a record is imported from RustBot; cleared once the student
      -- signs in and claims it, so we can tell migrated-but-unclaimed apart.
      discord_id  TEXT UNIQUE,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedules (
      user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      hour        INTEGER NOT NULL,
      minute      INTEGER NOT NULL,
      enabled     INTEGER NOT NULL DEFAULT 1,
      last_parked INTEGER
    );

    CREATE TABLE IF NOT EXISTS login_tokens (
      token_hash  TEXT PRIMARY KEY,
      email       TEXT NOT NULL,
      expires_at  INTEGER NOT NULL,
      used_at     INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash  TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at  INTEGER NOT NULL
    );

    -- Append-only trail: who triggered a parking registration and whether it
    -- succeeded. Also backs the 3/hour rate limit, which the bot kept in memory
    -- and therefore lost on every restart.
    CREATE TABLE IF NOT EXISTS park_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at          INTEGER NOT NULL,
      trigger     TEXT NOT NULL CHECK (trigger IN ('manual','schedule','retry')),
      ok          INTEGER NOT NULL,
      detail      TEXT
    );
    CREATE INDEX IF NOT EXISTS park_log_user_at ON park_log(user_id, at);
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS login_tokens_expires ON login_tokens(expires_at);
  `);
  return db;
}

/** Mirrors the bot's governor quota: 3 parking requests per user per hour. */
export const RATE_LIMIT_PER_HOUR = 3;

export function isRateLimited(db: Database.Database, userId: number, now = Date.now()): boolean {
  const since = now - 3600_000;
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM park_log WHERE user_id = ? AND at >= ?')
    .get(userId, since) as { n: number };
  return row.n >= RATE_LIMIT_PER_HOUR;
}
