import type Database from 'better-sqlite3';
import type { ParkService } from './parkservice.ts';
import { sendToUser, reauthPush, lapsedPush } from './push.ts';
import { verificationState, mayAutoPark, VERIFY_MS } from './verification.ts';

const TZ = 'Europe/Copenhagen';
const ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Local wall-clock in Copenhagen, which is what students actually set. */
export function copenhagenParts(at: Date): { weekday: number; hour: number; minute: number; ymd: string } {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit',
    year: 'numeric', month: '2-digit', day: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return {
    weekday: ORDER.indexOf(p.weekday!), // 0=Mon .. 6=Sun
    hour: Number(p.hour),
    minute: Number(p.minute),
    ymd: `${p.year}-${p.month}-${p.day}`,
  };
}

/**
 * Due when today matches the slot's weekday, the wall clock has reached its
 * time, and it has not already fired today. Comparing "at or past" rather than
 * "equals" means a restart mid-morning still parks people instead of skipping
 * them, the bot needed a separate missed-request recovery path for this.
 */
export function isDue(
  slot: { weekday: number; hour: number; minute: number },
  lastParked: number | null,
  now: Date,
): boolean {
  const t = copenhagenParts(now);
  if (t.weekday !== slot.weekday) return false;
  if (t.hour * 60 + t.minute < slot.hour * 60 + slot.minute) return false;
  if (lastParked !== null && copenhagenParts(new Date(lastParked)).ymd === t.ymd) return false;
  return true;
}

type Row = {
  user_id: number; weekday: number; hour: number; minute: number;
  last_parked: number | null; last_verified_at: number;
};

export async function tick(
  db: Database.Database,
  svc: ParkService,
  pushOn: boolean,
  now = new Date(),
): Promise<void> {
  const rows = db
    .prepare(
      `SELECT s.user_id, s.weekday, s.hour, s.minute, s.last_parked, u.last_verified_at
         FROM schedule_slots s JOIN users u ON u.id = s.user_id
        WHERE u.plate_enc IS NOT NULL AND u.phone_enc IS NOT NULL`,
    )
    .all() as Row[];

  for (const r of rows) {
    if (!mayAutoPark(verificationState(r.last_verified_at, now.getTime()))) continue;
    if (!isDue(r, r.last_parked, now)) continue;

    // Stamped before the call so a crash mid-request cannot re-fire this slot
    // on the next tick, at most one attempt per day per slot, never a loop.
    db.prepare(`
      UPDATE schedule_slots
      SET last_parked = ?
      WHERE user_id = ? AND weekday = ?
        AND hour = ? AND minute = ?
    `).run(now.getTime(), r.user_id, r.weekday, r.hour, r.minute);

    const outcome = await svc.parkUser(r.user_id, 'schedule', now.getTime());
    if (outcome === 'capped' || outcome === 'rate-limited') {
      console.warn(`schedule for user ${r.user_id} skipped: ${outcome}`);
    }
  }

  if (pushOn) await nudgeUnverified(db, now.getTime());
}

/** One reminder when the 90 days lapse, one more when the grace window closes. */
async function nudgeUnverified(db: Database.Database, now: number): Promise<void> {
  const due = db
    .prepare(
      `SELECT id, last_verified_at, reauth_notified_at, lapsed_notified_at
         FROM users WHERE last_verified_at <= ?`,
    )
    .all(now - VERIFY_MS) as {
    id: number; last_verified_at: number; reauth_notified_at: number | null; lapsed_notified_at: number | null;
  }[];

  for (const u of due) {
    const state = verificationState(u.last_verified_at, now);
    if (state === 'grace' && u.reauth_notified_at === null) {
      await sendToUser(db, u.id, reauthPush(u.last_verified_at, now));
      db.prepare('UPDATE users SET reauth_notified_at = ? WHERE id = ?').run(now, u.id);
    } else if (state === 'lapsed' && u.lapsed_notified_at === null) {
      await sendToUser(db, u.id, lapsedPush());
      db.prepare('UPDATE users SET lapsed_notified_at = ? WHERE id = ?').run(now, u.id);
    }
  }
}

export function startScheduler(db: Database.Database, svc: ParkService, pushOn: boolean): void {
  const run = () => tick(db, svc, pushOn).catch((e) => console.error('scheduler tick failed:', e));
  run();
  setInterval(run, 60_000);
}
