import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, replaceSlots } from './db.ts';

// standby.ts starts its loop on import unless told not to; set this first.
process.env.NODE_ENV = 'test';
const { standbyDue, primaryParkedToday, syncAgeMinutes } = await import('./standby.ts');

const mem = () => openDb(':memory:');
const mkUser = (db: ReturnType<typeof mem>, at = Date.now()) =>
  Number(db.prepare('INSERT INTO users (email, created_at, last_verified_at) VALUES (?, ?, ?)')
    .run(`u${Math.random()}@student.aau.dk`, at, at).lastInsertRowid);

// 2026-08-10 is a Monday. 06:00Z = 08:00 Copenhagen (CEST).
const MON_0800 = new Date('2026-08-10T06:00:00Z');

test('standby waits the delay past the car\'s own time', () => {
  const slot = { weekday: 0, hour: 7, minute: 30 };
  // 07:50 with a 20 min delay: exactly due
  assert.equal(standbyDue(slot, new Date('2026-08-10T05:50:00Z'), 20), true);
  // 07:45: primary still has 5 minutes of grace
  assert.equal(standbyDue(slot, new Date('2026-08-10T05:45:00Z'), 20), false);
  // wrong weekday never fires
  assert.equal(standbyDue({ ...slot, weekday: 2 }, MON_0800, 20), false);
});

test('a park logged today by the primary suppresses the standby', () => {
  const db = mem();
  const id = mkUser(db);
  const log = db.prepare("INSERT INTO park_log (user_id, at, trigger, ok) VALUES (?, ?, 'schedule', ?)");
  assert.equal(primaryParkedToday(db, id, MON_0800), false, 'nothing logged yet');
  log.run(id, new Date('2026-08-10T05:30:00Z').getTime(), 1);
  assert.equal(primaryParkedToday(db, id, MON_0800), true);
});

test('a failed primary park does not suppress the standby', () => {
  const db = mem();
  const id = mkUser(db);
  db.prepare("INSERT INTO park_log (user_id, at, trigger, ok) VALUES (?, ?, 'schedule', 0)")
    .run(id, new Date('2026-08-10T05:30:00Z').getTime());
  assert.equal(primaryParkedToday(db, id, MON_0800), false, 'ok=0 must not count');
});

test('yesterday\'s successful park does not suppress today', () => {
  const db = mem();
  const id = mkUser(db);
  db.prepare("INSERT INTO park_log (user_id, at, trigger, ok) VALUES (?, ?, 'schedule', 1)")
    .run(id, new Date('2026-08-09T05:30:00Z').getTime());
  assert.equal(primaryParkedToday(db, id, MON_0800), false);
});

test('replication staleness is measured from the stamp file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'standby-'));
  const stamp = join(dir, 'last-sync');
  writeFileSync(stamp, '');
  const now = Date.now();
  utimesSync(stamp, new Date(now - 30 * 60_000), new Date(now - 30 * 60_000));
  assert.ok(Math.abs(syncAgeMinutes(now, stamp) - 30) < 0.5, 'reads ~30 minutes');
  assert.equal(syncAgeMinutes(now, join(dir, 'does-not-exist')), Infinity,
    'never synced counts as down, not as fresh');
});

test('slots round-trip so the standby reads what the primary wrote', () => {
  const db = mem();
  const id = mkUser(db);
  replaceSlots(db, id, [{ weekday: 0, hour: 7, minute: 30 }, { weekday: 4, hour: 9, minute: 0 }]);
  const slots = db.prepare('SELECT weekday, hour, minute FROM schedule_slots WHERE user_id = ? ORDER BY weekday').all(id);
  assert.deepEqual(slots, [{ weekday: 0, hour: 7, minute: 30 }, { weekday: 4, hour: 9, minute: 0 }]);
});
