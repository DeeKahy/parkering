import type Database from 'better-sqlite3';
import { decrypt } from './crypto.ts';
import { logPark } from './db.ts';
import { registerParking, type ParkingAreaConfig } from './parking.ts';
import { sendToUser, parkSuccessPush, parkFailurePush, reauthPush, lapsedPush } from './push.ts';
import { verificationState, mayAutoPark, VERIFY_MS } from './verification.ts';

const TZ = 'Europe/Copenhagen';

/** Local wall-clock in Copenhagen, which is what students actually set. */
export function copenhagenParts(at: Date): { weekday: string; hour: number; minute: number; ymd: string } {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit',
    year: 'numeric', month: '2-digit', day: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return {
    weekday: p.weekday!,
    hour: Number(p.hour),
    minute: Number(p.minute),
    ymd: `${p.year}-${p.month}-${p.day}`,
  };
}

export function isWeekday(weekday: string): boolean {
  return !['Sat', 'Sun'].includes(weekday);
}

/** True once the wall clock has reached the scheduled minute on a weekday. */
export function isDue(
  sched: { hour: number; minute: number },
  lastParked: number | null,
  now: Date,
): boolean {
  const t = copenhagenParts(now);
  if (!isWeekday(t.weekday)) return false;
  if (t.hour * 60 + t.minute < sched.hour * 60 + sched.minute) return false;
  if (lastParked !== null && copenhagenParts(new Date(lastParked)).ymd === t.ymd) return false;
  return true;
}

type Row = {
  user_id: number; hour: number; minute: number; last_parked: number | null;
  plate_enc: string | null; phone_enc: string | null; last_verified_at: number;
};

/**
 * One tick. Catches up rather than firing exactly on the minute, so a restart
 * during the morning window still parks people instead of silently skipping them
 * — the bot needed a separate missed-request recovery path for exactly this.
 */
export async function tick(
  db: Database.Database,
  key: Buffer,
  area: ParkingAreaConfig,
  pushOn: boolean,
  now = new Date(),
): Promise<void> {
  const rows = db
    .prepare(
      `SELECT s.user_id, s.hour, s.minute, s.last_parked,
              u.plate_enc, u.phone_enc, u.last_verified_at
         FROM schedules s JOIN users u ON u.id = s.user_id
        WHERE s.enabled = 1`,
    )
    .all() as Row[];

  for (const r of rows) {
    if (!r.plate_enc || !r.phone_enc) continue;
    const state = verificationState(r.last_verified_at, now.getTime());
    if (!mayAutoPark(state)) continue;
    if (!isDue(r, r.last_parked, now)) continue;

    const plate = decrypt(r.plate_enc, key);
    const res = await registerParking(plate, decrypt(r.phone_enc, key), area);
    db.prepare('UPDATE schedules SET last_parked = ? WHERE user_id = ?').run(now.getTime(), r.user_id);
    logPark(db, r.user_id, 'schedule', res.ok, res.ok ? null : res.detail, now.getTime());
    if (pushOn) {
      await sendToUser(
        db, r.user_id,
        res.ok ? parkSuccessPush(plate, area.durationMinutes / 60) : parkFailurePush(plate),
      );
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

export function startScheduler(
  db: Database.Database,
  key: Buffer,
  area: ParkingAreaConfig,
  pushOn: boolean,
): void {
  const run = () =>
    tick(db, key, area, pushOn).catch((e) => console.error('scheduler tick failed:', e));
  run();
  setInterval(run, 60_000);
}
