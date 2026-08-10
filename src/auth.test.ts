import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, isRateLimited, RATE_LIMIT_PER_HOUR } from './db.ts';
import { createLoginToken, consumeLoginToken, userIdForSession, NotAStudentError, LOGIN_TTL_MINUTES } from './auth.ts';
import { isStudentEmail, isValidDanishPhone, isValidDanishPlate } from './validate.ts';
import { encrypt, decrypt } from './crypto.ts';
import { buildPayload } from './parking.ts';
import { randomBytes } from 'node:crypto';

const mem = () => openDb(':memory:');

test('only student.aau.dk addresses are accepted', () => {
  assert.ok(isStudentEmail('abc22@student.aau.dk'));
  assert.ok(isStudentEmail('  ABC22@Student.AAU.dk  '), 'trims and lowercases');
  // staff domain is deliberately excluded
  assert.ok(!isStudentEmail('someone@aau.dk'));
  // the classic suffix-match bugs
  assert.ok(!isStudentEmail('a@student.aau.dk.evil.com'));
  assert.ok(!isStudentEmail('a@sub.student.aau.dk'));
  assert.ok(!isStudentEmail('a@notstudent.aau.dk'));
  assert.ok(!isStudentEmail('a@b@student.aau.dk'));
  assert.ok(!isStudentEmail('@student.aau.dk'));
  assert.ok(!isStudentEmail('gmail.com'));
});

test('login token round-trips and creates a user', () => {
  const db = mem();
  const tok = createLoginToken(db, 'abc22@student.aau.dk');
  const r = consumeLoginToken(db, tok);
  assert.ok(r.ok);
  assert.equal(userIdForSession(db, r.session), r.userId);
});

test('login token is single-use', () => {
  const db = mem();
  const tok = createLoginToken(db, 'abc22@student.aau.dk');
  assert.ok(consumeLoginToken(db, tok).ok);
  const second = consumeLoginToken(db, tok);
  assert.ok(!second.ok);
  assert.equal(second.reason, 'used');
});

test('login token expires', () => {
  const db = mem();
  const t0 = 1_000_000_000_000;
  const tok = createLoginToken(db, 'abc22@student.aau.dk', t0);
  const late = t0 + (LOGIN_TTL_MINUTES + 1) * 60_000;
  const r = consumeLoginToken(db, tok, late);
  assert.ok(!r.ok);
  assert.equal(r.reason, 'expired');
});

test('unknown token is rejected', () => {
  const db = mem();
  const r = consumeLoginToken(db, 'not-a-real-token');
  assert.ok(!r.ok);
  assert.equal(r.reason, 'invalid');
});

test('non-student email cannot get a token', () => {
  const db = mem();
  assert.throws(() => createLoginToken(db, 'someone@aau.dk'), NotAStudentError);
});

test('expired session does not authenticate', () => {
  const db = mem();
  const t0 = 1_000_000_000_000;
  const tok = createLoginToken(db, 'abc22@student.aau.dk', t0);
  const r = consumeLoginToken(db, tok, t0);
  assert.ok(r.ok);
  const wayLater = t0 + 91 * 86_400_000;
  assert.equal(userIdForSession(db, r.session, wayLater), null);
});

test('rate limit trips at 3 in an hour and recovers', () => {
  const db = mem();
  const tok = createLoginToken(db, 'abc22@student.aau.dk');
  const r = consumeLoginToken(db, tok);
  assert.ok(r.ok);
  const now = 1_700_000_000_000;
  const log = db.prepare("INSERT INTO park_log (user_id, at, trigger, ok) VALUES (?, ?, 'manual', 1)");
  for (let i = 0; i < RATE_LIMIT_PER_HOUR; i++) log.run(r.userId, now - i * 1000);
  assert.equal(isRateLimited(db, r.userId, now), true);
  // an hour and a bit later the window has slid past all of them
  assert.equal(isRateLimited(db, r.userId, now + 3_601_000), false);
});

test('crypto round-trips and rejects tampering', () => {
  const key = randomBytes(32);
  const ct = encrypt('12345678', key);
  assert.equal(decrypt(ct, key), '12345678');
  const wrong = randomBytes(32);
  assert.throws(() => decrypt(ct, wrong));
  const buf = Buffer.from(ct, 'base64');
  buf[buf.length - 1] ^= 0xff; // flip a tag bit
  assert.throws(() => decrypt(buf.toString('base64'), key), /auth/i);
});

test('validators match the bot', () => {
  assert.ok(isValidDanishPhone('12345678'));
  assert.ok(!isValidDanishPhone('1234567'));
  assert.ok(!isValidDanishPhone('+4512345678'));
  assert.ok(isValidDanishPlate('AB12345'));
  assert.ok(!isValidDanishPlate('A'));
  assert.ok(!isValidDanishPlate('ABCDEFGHIJK'));
});

test('payload matches the shape the bot sends', () => {
  const cfg = { parkingAreaId: 1956, parkingAreaKey: 'ADK-4688', uid: 'u', durationMinutes: 600 };
  const p = buildPayload('AB12345', '12345678', cfg);
  assert.equal(p.PhoneNumber, '4512345678');
  assert.equal(p.VehicleRegistrationCountry, 'DK');
  assert.equal(p.Duration, 600);
  assert.deepEqual(p.parkingAreas, [{ ParkingAreaId: 1956, ParkingAreaKey: 'ADK-4688' }]);
});
