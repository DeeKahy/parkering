/**
 * Parking standby. Runs on the home network, opposite the primary at AAU.
 *
 * It does exactly two things: park cars the primary did not, and say so on
 * Fluxer. There is deliberately no HTTP server, no mailer, no signup and no
 * login here, so a bug in this process cannot expose an account surface. It is
 * a separate entrypoint rather than a flag on the main server for that reason.
 *
 * How it knows the primary is down
 * --------------------------------
 * A timer rsyncs the primary's SQLite database here every few minutes and
 * touches a stamp file on success. If that stamp goes stale, the primary is
 * unreachable, and the replicated park_log is frozen with no entry for today.
 * So staleness IS the outage signal; there is no separate health check to get
 * out of sync with reality.
 *
 * Duplicate parking
 * -----------------
 * If the link between the two hosts breaks while the primary is actually fine,
 * this will park someone the primary already parked. That is the deliberate
 * trade: a duplicate registration is harmless and already happened for months
 * when two bots ran, whereas a missed morning is a fine.
 */
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDb, slotsFor, WEEKDAYS } from './db.ts';
import { decrypt } from './crypto.ts';
import { areaConfigFromEnv } from './parking.ts';
import { UpstreamQueue, throttleFromEnv } from './throttle.ts';
import { ParkService } from './parkservice.ts';
import { configureVapid } from './push.ts';
import { verificationState, mayAutoPark } from './verification.ts';
import { copenhagenParts } from './scheduler.ts';
import { alerterFromEnv, msg, type Alerter } from './fluxer.ts';

const DB_PATH = process.env.DB_PATH ?? '/var/lib/parkering-standby/parkering.db';
const KEY_FILE = process.env.ENCRYPTION_KEY_FILE ?? '/var/lib/parkering-standby/parking_key';
const STATE_FILE = process.env.STANDBY_STATE ?? '/var/lib/parkering-standby/standby-state.json';
const SYNC_STAMP = process.env.SYNC_STAMP ?? '/var/lib/parkering-standby/last-sync';
/** How long after a car's own time the standby waits before stepping in. */
const DELAY_MIN = Number(process.env.STANDBY_DELAY_MINUTES ?? 20);
/** Replication older than this means the primary is presumed down. */
const STALE_MIN = Number(process.env.STALE_AFTER_MINUTES ?? 15);

type State = { parked: Record<string, number[]>; primaryDownSince: number | null };

function loadState(): State {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as State;
  } catch {
    return { parked: {}, primaryDownSince: null };
  }
}

function saveState(s: State): void {
  // Keep only the last few days; this file is the standby's only memory of what
  // it already did, and the replicated database gets overwritten under it.
  const days = Object.keys(s.parked).sort().slice(-5);
  s.parked = Object.fromEntries(days.map((d) => [d, s.parked[d]!]));
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s));
}

export function syncAgeMinutes(now = Date.now(), stampFile = SYNC_STAMP): number {
  try {
    return (now - statSync(stampFile).mtimeMs) / 60_000;
  } catch {
    return Infinity; // never synced is as bad as long stale
  }
}

/** True once the wall clock has passed this slot's time plus the standby delay. */
export function standbyDue(
  slot: { weekday: number; hour: number; minute: number },
  now: Date,
  delayMinutes = DELAY_MIN,
): boolean {
  const t = copenhagenParts(now);
  if (t.weekday !== slot.weekday) return false;
  return t.hour * 60 + t.minute >= slot.hour * 60 + slot.minute + delayMinutes;
}

/** Did the primary already register this user today, according to the replica? */
export function primaryParkedToday(
  db: ReturnType<typeof openDb>,
  userId: number,
  now: Date,
): boolean {
  const today = copenhagenParts(now).ymd;
  const rows = db
    .prepare('SELECT at FROM park_log WHERE user_id = ? AND ok = 1 AND at >= ?')
    .all(userId, now.getTime() - 36 * 3600_000) as { at: number }[];
  return rows.some((r) => copenhagenParts(new Date(r.at)).ymd === today);
}

async function tick(alert: Alerter, now = new Date()): Promise<void> {
  const state = loadState();
  const age = syncAgeMinutes(now.getTime());
  const stale = age > STALE_MIN;

  // Transitions get one alert each, not one per tick.
  if (stale && state.primaryDownSince === null) {
    state.primaryDownSince = now.getTime();
    saveState(state);
    await alert(msg.primaryDown(Math.round(age)));
  } else if (!stale && state.primaryDownSince !== null) {
    const downMin = Math.round((now.getTime() - state.primaryDownSince) / 60_000);
    state.primaryDownSince = null;
    saveState(state);
    await alert(msg.primaryBack(downMin));
  }

  if (!existsSync(DB_PATH)) return; // nothing replicated yet

  const db = openDb(DB_PATH);
  const key = readFileSync(KEY_FILE);
  const area = areaConfigFromEnv();
  const svc = new ParkService(db, key, area, new UpstreamQueue(db, throttleFromEnv()), configureVapid());
  const today = copenhagenParts(now).ymd;
  state.parked[today] ??= [];

  try {
    const users = db
      .prepare('SELECT id, plate_enc, phone_enc, last_verified_at FROM users WHERE plate_enc IS NOT NULL AND phone_enc IS NOT NULL')
      .all() as { id: number; plate_enc: string; phone_enc: string; last_verified_at: number }[];

    for (const u of users) {
      if (state.parked[today]!.includes(u.id)) continue;
      if (!mayAutoPark(verificationState(u.last_verified_at, now.getTime()))) continue;

      const due = slotsFor(db, u.id).find((s) => standbyDue(s, now));
      if (!due) continue;
      if (primaryParkedToday(db, u.id, now)) continue;

      const plate = decrypt(u.plate_enc, key);
      const reason = stale
        ? `Primary unreachable for ${Math.round(age)} min, so the standby stepped in.`
        : `Primary is reachable but had not parked this car ${DELAY_MIN} min after ${WEEKDAYS[due.weekday]} ${String(due.hour).padStart(2, '0')}:${String(due.minute).padStart(2, '0')}.`;

      const outcome = await svc.parkUser(u.id, 'retry', now.getTime());
      // Record regardless of outcome: one attempt per car per day from here.
      state.parked[today]!.push(u.id);
      saveState(state);

      if (outcome === 'ok') await alert(msg.failoverPark(plate, reason, !!area.dryRun));
      else await alert(msg.failoverFailed(plate, `Outcome: ${outcome}. ${reason}`));
    }
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const alert = alerterFromEnv();
  const dry = areaConfigFromEnv().dryRun;
  console.log(`parkering standby: db=${DB_PATH} delay=${DELAY_MIN}min stale=${STALE_MIN}min dryRun=${!!dry}`);
  if (dry) console.warn('PARKING_DRY_RUN=1: this standby will NOT actually register parking');
  await alert(msg.standbyStarted());
  const run = () => tick(alert).catch((e) => console.error('standby tick failed:', e));
  await run();
  setInterval(run, 60_000);
}

if (process.env.NODE_ENV !== 'test') void main();
