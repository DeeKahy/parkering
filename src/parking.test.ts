import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { areaConfigFromEnv, registerParking, type ParkingAreaConfig } from './parking.ts';
import { openDb } from './db.ts';
import { encrypt } from './crypto.ts';
import { ParkService } from './parkservice.ts';
import { UpstreamQueue } from './throttle.ts';
import { isValidEmail } from './validate.ts';

const tablet = { parkingAreaId: 1956, parkingAreaKey: 'ADK-4688', uid: 'u' };
const cfg = (o: Partial<ParkingAreaConfig> = {}): ParkingAreaConfig => ({
  siteId: 'site-1', tablet, durationMinutes: 600, ...o,
});

// Trimmed from a real checkout response, 2026-09-14.
const QUOTE = {
  additionalInformation: '', duration: 599, email: '', title: 'Velkommen til Aalborg Universitet',
  endTime: '2026-09-15T01:07:54Z', startTime: '2026-09-14T15:07:54Z',
  parkingZones: [{ uid: 'eb71dd24', number: 'ADK-4688', displayName: '', address: 'Selma Lagerløfsvej 249' }],
  phoneNumber: '4512345678', uid: 'site-1', vehicleRegistration: 'AB12345',
  vehicleRegistrationCountry: '', emailOverwrite: true, showPermitSteadyTimeAlert: false,
};

type Call = { url: string; body: Record<string, unknown>; headers: Record<string, string> };

/** Scripted upstream: each route answers with the next queued response. */
function upstream(routes: Record<string, (() => Response)[]>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    // longest match, or /confirm would swallow /Tablet/confirm
    const key = Object.keys(routes).sort((x, y) => y.length - x.length).find((k) => url.endsWith(k));
    const next = key && routes[key]!.shift();
    if (!next) throw new Error(`unexpected call to ${url}`);
    return next();
  }) as typeof fetch;
  return { impl, calls };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

test('guest flow: checkout then confirm, echoing the quote back', async () => {
  const up = upstream({
    '/checkout': [json(200, QUOTE)],
    '/confirm': [() => new Response('d826d706013149a3894f1171a6bcf468', { status: 200 })],
  });
  const res = await registerParking('AB12345', '12345678', 'abc22@student.aau.dk', cfg(), up.impl);

  assert.deepEqual(res, { ok: true, via: 'guest', ref: 'd826d706013149a3894f1171a6bcf468' });
  assert.equal(up.calls.length, 2, 'tablet not touched when guest works');
  assert.deepEqual(up.calls[0]!.body,
    { licensePlate: 'AB12345', phoneNumber: '4512345678', uid: 'site-1', email: 'abc22@student.aau.dk', customInput: '' });

  const confirm = up.calls[1]!.body;
  for (const k of ['uid', 'vehicleRegistration', 'email', 'duration', 'phoneNumber', 'parkingZones', 'startTime', 'endTime'] as const) {
    assert.deepEqual(confirm[k], QUOTE[k], `confirm.${k} comes from the quote`);
  }
  assert.ok(!('title' in confirm), 'only the fields the page sends back');
  assert.match(String(confirm.timestamp), /^\d{4}-\d\d-\d\dT/);
  assert.equal(up.calls[0]!.headers.origin, 'https://guestparkingsite.test.hub.mobilparkering.dk');
});

test('a guest rejection falls back to the tablet endpoint', async () => {
  const up = upstream({
    '/checkout': [json(400, { resultCode: 'MaxADay', responseMessage: null })],
    '/Tablet/confirm': [() => new Response('', { status: 200 })],
  });
  const res = await registerParking('AB12345', '12345678', 'abc22@student.aau.dk', cfg(), up.impl);
  assert.deepEqual(res, { ok: true, via: 'tablet', ref: null });
  assert.equal(up.calls[1]!.body.UId, 'u');
});

test('when both fail the detail carries both reasons', async () => {
  const up = upstream({
    '/checkout': [json(200, QUOTE)],
    '/confirm': [() => { throw new Error('timeout'); }],
    '/Tablet/confirm': [() => new Response('gone', { status: 404 })],
  });
  const res = await registerParking('AB12345', '12345678', 'abc22@student.aau.dk', cfg(), up.impl);
  assert.equal(res.ok, false);
  assert.ok(!res.ok && res.detail.includes('guest: timeout') && res.detail.includes('tablet http 404'));
});

test('without tablet config a guest failure is final', async () => {
  const up = upstream({ '/checkout': [json(400, { resultCode: 'InvalidLicensePlate' })] });
  const res = await registerParking('A', '12345678', '', cfg({ tablet: null }), up.impl);
  assert.deepEqual(res, { ok: false, detail: 'checkout http 400: InvalidLicensePlate' });
});

test('dry run sends nothing', async () => {
  const up = upstream({});
  const res = await registerParking('AB12345', '12345678', 'abc22@student.aau.dk', cfg({ dryRun: true }), up.impl);
  assert.equal(res.ok, true);
  assert.equal(up.calls.length, 0);
});

test('env: site id defaults to AAU, tablet vars are all-or-nothing', () => {
  const none = areaConfigFromEnv({});
  assert.equal(none.siteId, 'de27f01d-defe-46e3-8571-37e44ff35ce3');
  assert.equal(none.tablet, null);
  const all = areaConfigFromEnv({ PARKING_AREA_ID: '1956', PARKING_AREA_KEY: 'k', PARKING_UID: 'u' });
  assert.deepEqual(all.tablet, { parkingAreaId: 1956, parkingAreaKey: 'k', uid: 'u' });
  assert.throws(() => areaConfigFromEnv({ PARKING_AREA_ID: '1956' }), /together/);
});

test('receipts default to on, for new rows and rows that predate the column', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'receipt-')), 'old.db');
  // A database from before the receipt columns existed.
  const old = new Database(path);
  old.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, phone_enc TEXT, plate_enc TEXT, discord_id TEXT UNIQUE, created_at INTEGER NOT NULL, last_verified_at INTEGER NOT NULL, reauth_notified_at INTEGER, lapsed_notified_at INTEGER)');
  old.prepare('INSERT INTO users (email, created_at, last_verified_at) VALUES (?, 0, 0)').run('old@student.aau.dk');
  old.close();

  const db = openDb(path);
  openDb(path).close(); // migrating twice is a no-op
  db.prepare('INSERT INTO users (email, created_at, last_verified_at) VALUES (?, 0, 0)').run('new@student.aau.dk');
  const rows = db.prepare('SELECT email, receipt_email, receipt_to_enc FROM users ORDER BY id').all();
  assert.deepEqual(rows, [
    { email: 'old@student.aau.dk', receipt_email: 1, receipt_to_enc: null },
    { email: 'new@student.aau.dk', receipt_email: 1, receipt_to_enc: null },
  ]);
});

test('the receipt goes to the student email, the chosen address, or nowhere', async () => {
  const key = randomBytes(32);
  const db = openDb(':memory:');
  const id = Number(db.prepare('INSERT INTO users (email, plate_enc, phone_enc, created_at, last_verified_at) VALUES (?, ?, ?, 0, ?)')
    .run('abc22@student.aau.dk', encrypt('AB12345', key), encrypt('12345678', key), Date.now()).lastInsertRowid);

  const sentEmails: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/checkout')) {
      sentEmails.push(JSON.parse(String(init.body)).email);
      return new Response(JSON.stringify(QUOTE), { status: 200 });
    }
    return new Response('abc', { status: 200 });
  }) as typeof fetch;
  try {
    const svc = new ParkService(db, key, cfg({ tablet: null }),
      new UpstreamQueue(db, { minIntervalMs: 0, maxPerHour: 100, maxPerDay: 100 }), false);
    const park = async () => {
      db.prepare('DELETE FROM park_log').run(); // stay under the 3/hour limit
      assert.equal(await svc.parkUser(id, 'manual'), 'ok');
    };
    await park();
    db.prepare('UPDATE users SET receipt_to_enc = ? WHERE id = ?').run(encrypt('me@example.com', key), id);
    await park();
    db.prepare('UPDATE users SET receipt_email = 0 WHERE id = ?').run(id);
    await park();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sentEmails, ['abc22@student.aau.dk', 'me@example.com', '']);
});

test('receipt address validation', () => {
  assert.ok(isValidEmail('Someone@Example.com'));
  assert.ok(!isValidEmail('no-at-sign'));
  assert.ok(!isValidEmail('a@b'));
  assert.ok(!isValidEmail('a b@example.com'));
});
