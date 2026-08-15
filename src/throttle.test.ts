import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { UpstreamQueue, globalCapExceeded, isDenied, type ThrottleConfig } from './throttle.ts';

const cfg = (o: Partial<ThrottleConfig> = {}): ThrottleConfig => ({
  minIntervalMs: 0, maxPerHour: 1000, maxPerDay: 10_000, ...o,
});

function seed(db: ReturnType<typeof openDb>, n: number, at: number) {
  db.prepare('INSERT INTO users (email, created_at, last_verified_at) VALUES (?, ?, ?)')
    .run('a@student.aau.dk', at, at);
  const ins = db.prepare("INSERT INTO park_log (user_id, at, trigger, ok) VALUES (1, ?, 'manual', 1)");
  for (let i = 0; i < n; i++) ins.run(at - i);
}

test('the queue runs one job at a time, in order', async () => {
  const q = new UpstreamQueue(openDb(':memory:'), cfg());
  let live = 0;
  let maxLive = 0;
  const order: number[] = [];
  await Promise.all(
    [1, 2, 3, 4, 5].map((i) =>
      q.enqueue(async () => {
        live++;
        maxLive = Math.max(maxLive, live);
        await new Promise((r) => setTimeout(r, 5));
        order.push(i);
        live--;
        return i;
      }),
    ),
  );
  assert.equal(maxLive, 1, 'never more than one upstream call in flight');
  assert.deepEqual(order, [1, 2, 3, 4, 5], 'FIFO');
});

test('spacing is enforced between consecutive calls', async () => {
  const q = new UpstreamQueue(openDb(':memory:'), cfg({ minIntervalMs: 60 }));
  const at: number[] = [];
  await Promise.all([0, 1, 2].map(() => q.enqueue(async () => { at.push(Date.now()); })));
  assert.ok(at[1]! - at[0]! >= 55, `gap 1 was ${at[1]! - at[0]!}ms`);
  assert.ok(at[2]! - at[1]! >= 55, `gap 2 was ${at[2]! - at[1]!}ms`);
});

test('hourly cap blocks further calls', () => {
  const db = openDb(':memory:');
  const now = Date.now();
  seed(db, 10, now);
  assert.equal(globalCapExceeded(db, cfg({ maxPerHour: 20 }), now), null);
  assert.deepEqual(globalCapExceeded(db, cfg({ maxPerHour: 10 }), now), { reason: 'hour-cap' });
});

test('daily cap blocks even when the hour is quiet', () => {
  const db = openDb(':memory:');
  const now = Date.now();
  // all logged ~5 hours ago, so the hourly window is empty
  seed(db, 10, now - 5 * 3600_000);
  assert.equal(globalCapExceeded(db, cfg({ maxPerHour: 5 }), now), null, 'hour window is clear');
  assert.deepEqual(globalCapExceeded(db, cfg({ maxPerDay: 10 }), now), { reason: 'day-cap' });
});

test('a capped queue denies instead of calling the job', async () => {
  const db = openDb(':memory:');
  seed(db, 5, Date.now());
  const q = new UpstreamQueue(db, cfg({ maxPerHour: 5 }));
  let called = false;
  const r = await q.enqueue(async () => { called = true; return 'sent'; });
  assert.ok(isDenied(r));
  assert.equal(called, false, 'the upstream call must not happen');
});

test('a throwing job does not wedge the queue', async () => {
  const q = new UpstreamQueue(openDb(':memory:'), cfg());
  await assert.rejects(q.enqueue(async () => { throw new Error('boom'); }));
  assert.equal(await q.enqueue(async () => 'still works'), 'still works');
});

test('the cap is re-checked per job, so a big batch stops partway', async () => {
  const db = openDb(':memory:');
  db.prepare('INSERT INTO users (email, created_at, last_verified_at) VALUES (?, 0, 0)')
    .run('a@student.aau.dk');
  const q = new UpstreamQueue(db, cfg({ maxPerHour: 3 }));
  const log = db.prepare("INSERT INTO park_log (user_id, at, trigger, ok) VALUES (1, ?, 'manual', 1)");
  let sent = 0;
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      q.enqueue(async () => { sent++; log.run(Date.now()); return 'ok'; }),
    ),
  );
  assert.equal(sent, 3, 'stops at the cap rather than draining the whole batch');
  assert.equal(results.filter(isDenied).length, 7);
});
