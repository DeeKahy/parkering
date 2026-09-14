import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb, isRateLimited, RATE_LIMIT_PER_HOUR, replaceSlots, slotsFor } from './db.ts';
import {
  createLoginToken, consumeLoginToken, peekLoginToken, sessionUser, isAdmin,
  NotAStudentError, TooManyLinksError, MAX_LINKS_PER_HOUR, LOGIN_TTL_MINUTES,
} from './auth.ts';
import { isStudentEmail, isValidDanishPhone, isValidDanishPlate } from './validate.ts';
import { encrypt, decrypt } from './crypto.ts';
import { buildPayload } from './parking.ts';
import { verificationState, mayAutoPark, graceDaysLeft, VERIFY_MS, GRACE_MS } from './verification.ts';
import { isDue, copenhagenParts } from './scheduler.ts';
import { formatCopenhagen } from './views.ts';

const mem = () => openDb(':memory:');
const signIn = (db: ReturnType<typeof mem>, email = 'abc22@student.aau.dk', at = Date.now()) => {
  const r = consumeLoginToken(db, createLoginToken(db, email, at), at);
  assert.ok(r.ok);
  return r;
};

/* ---------- who gets in ---------- */

test('only student.aau.dk addresses are accepted', () => {
  assert.ok(isStudentEmail('abc22@student.aau.dk'));
  assert.ok(isStudentEmail('  ABC22@Student.AAU.dk  '), 'trims and lowercases');
  assert.ok(!isStudentEmail('someone@aau.dk'), 'staff domain excluded by design');
  assert.ok(!isStudentEmail('a@student.aau.dk.evil.com'));
  assert.ok(!isStudentEmail('a@sub.student.aau.dk'));
  assert.ok(!isStudentEmail('a@notstudent.aau.dk'));
  assert.ok(!isStudentEmail('a@b@student.aau.dk'));
  assert.ok(!isStudentEmail('@student.aau.dk'));
});

test('non-student email cannot get a token', () => {
  assert.throws(() => createLoginToken(mem(), 'someone@aau.dk'), NotAStudentError);
});

test('login token is single-use', () => {
  const db = mem();
  const tok = createLoginToken(db, 'abc22@student.aau.dk');
  assert.ok(consumeLoginToken(db, tok).ok);
  const again = consumeLoginToken(db, tok);
  assert.ok(!again.ok);
  assert.equal(again.reason, 'used');
});

test('login token expires, unknown token rejected', () => {
  const db = mem();
  const t0 = 1_700_000_000_000;
  const tok = createLoginToken(db, 'abc22@student.aau.dk', t0);
  const late = consumeLoginToken(db, tok, t0 + (LOGIN_TTL_MINUTES + 1) * 60_000);
  assert.ok(!late.ok);
  assert.equal(late.reason, 'expired');
  const bogus = consumeLoginToken(db, 'nope');
  assert.ok(!bogus.ok);
  assert.equal(bogus.reason, 'invalid');
});

test('signing in again reuses the account and does not duplicate it', () => {
  const db = mem();
  const a = signIn(db);
  const b = signIn(db);
  assert.equal(a.userId, b.userId);
  assert.equal(a.isNew, true);
  assert.equal(b.isNew, false);
  const n = db.prepare('SELECT COUNT(*) n FROM users').get() as { n: number };
  assert.equal(n.n, 1);
});

/* ---------- the 90/30 day cycle ---------- */

test('verification state moves ok -> grace -> lapsed', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(verificationState(t0, t0), 'ok');
  assert.equal(verificationState(t0, t0 + VERIFY_MS - 1), 'ok');
  assert.equal(verificationState(t0, t0 + VERIFY_MS), 'grace');
  assert.equal(verificationState(t0, t0 + VERIFY_MS + GRACE_MS - 1), 'grace');
  assert.equal(verificationState(t0, t0 + VERIFY_MS + GRACE_MS), 'lapsed');
});

test('auto-parking survives the grace window but stops when lapsed', () => {
  assert.equal(mayAutoPark('ok'), true);
  assert.equal(mayAutoPark('grace'), true, 'forgetting must not strand someone mid-semester');
  assert.equal(mayAutoPark('lapsed'), false);
});

test('grace countdown reaches zero exactly at lapse', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(graceDaysLeft(t0, t0 + VERIFY_MS), 30);
  assert.equal(graceDaysLeft(t0, t0 + VERIFY_MS + GRACE_MS), 0);
});

test('session works during grace but not once lapsed', () => {
  const db = mem();
  const t0 = 1_700_000_000_000;
  const r = signIn(db, 'abc22@student.aau.dk', t0);
  assert.ok(sessionUser(db, r.session, t0));
  assert.equal(sessionUser(db, r.session, t0 + VERIFY_MS + 1)?.state, 'grace');
  assert.equal(sessionUser(db, r.session, t0 + VERIFY_MS + GRACE_MS + 1), null);
});

test('reverifying resets the clock and clears reminder flags', () => {
  const db = mem();
  const t0 = 1_700_000_000_000;
  const r = signIn(db, 'abc22@student.aau.dk', t0);
  db.prepare('UPDATE users SET reauth_notified_at = ? WHERE id = ?').run(t0, r.userId);
  const later = t0 + VERIFY_MS + 1000;
  signIn(db, 'abc22@student.aau.dk', later);
  const u = db.prepare('SELECT last_verified_at, reauth_notified_at FROM users WHERE id = ?').get(r.userId) as
    { last_verified_at: number; reauth_notified_at: number | null };
  assert.equal(u.last_verified_at, later);
  assert.equal(u.reauth_notified_at, null, 'so the next cycle nags again');
});

/* ---------- scheduler ---------- */

test('a slot only fires on its own weekday', () => {
  // 2026-08-10 is a Monday. 06:00 UTC = 08:00 Copenhagen (CEST).
  const monMorning = new Date('2026-08-10T06:00:00Z');
  assert.equal(copenhagenParts(monMorning).weekday, 0, 'Monday is 0');
  assert.equal(copenhagenParts(monMorning).hour, 8, 'CEST offset applied');
  assert.equal(isDue({ weekday: 0, hour: 7, minute: 30 }, null, monMorning), true);
  assert.equal(isDue({ weekday: 2, hour: 7, minute: 30 }, null, monMorning), false, 'Wednesday slot');
});

test('weekends work when explicitly chosen', () => {
  const satMorning = new Date('2026-08-08T06:00:00Z');
  assert.equal(copenhagenParts(satMorning).weekday, 5, 'Saturday is 5');
  assert.equal(isDue({ weekday: 5, hour: 7, minute: 30 }, null, satMorning), true);
});

test('a slot fires once per day, and not before its time', () => {
  const s = { weekday: 0, hour: 7, minute: 30 };
  const monMorning = new Date('2026-08-10T06:00:00Z');
  assert.equal(isDue(s, monMorning.getTime(), monMorning), false, 'already parked today');
  assert.equal(isDue(s, null, new Date('2026-08-10T04:00:00Z')), false, 'before the set time');
  const lastWeek = new Date('2026-08-03T06:00:00Z').getTime();
  assert.equal(isDue(s, lastWeek, monMorning), true, 'last week does not block today');
});

test('editing the week keeps last_parked for days that survive', () => {
  const db = mem();
  const r = signIn(db);
  replaceSlots(db, r.userId, [{ weekday: 0, hour: 7, minute: 30 }, { weekday: 4, hour: 8, minute: 0 }]);
  const parked = Date.now();
  db.prepare('UPDATE schedule_slots SET last_parked = ? WHERE user_id = ? AND weekday = 0').run(parked, r.userId);
  // change Friday's time; Monday must keep its stamp or it would re-park today
  replaceSlots(db, r.userId, [{ weekday: 0, hour: 7, minute: 30 }, { weekday: 4, hour: 9, minute: 15 }]);
  const slots = slotsFor(db, r.userId);
  assert.equal(slots.find((s) => s.weekday === 0)?.last_parked, parked);
  assert.equal(slots.find((s) => s.weekday === 4)?.hour, 9);
});

test('unchecking every day turns automation off', () => {
  const db = mem();
  const r = signIn(db);
  replaceSlots(db, r.userId, [{ weekday: 0, hour: 7, minute: 30 }]);
  replaceSlots(db, r.userId, []);
  assert.equal(slotsFor(db, r.userId).length, 0);
});

/* ---------- everything else ---------- */

test('rate limit trips at 3 in an hour and recovers', () => {
  const db = mem();
  const r = signIn(db);
  const now = 1_700_000_000_000;
  const ins = db.prepare("INSERT INTO park_log (user_id, at, trigger, ok) VALUES (?, ?, 'manual', 1)");
  for (let i = 0; i < RATE_LIMIT_PER_HOUR; i++) ins.run(r.userId, now - i * 1000);
  assert.equal(isRateLimited(db, r.userId, now), true);
  assert.equal(isRateLimited(db, r.userId, now + 3_601_000), false);
});

test('crypto round-trips and rejects tampering', () => {
  const key = randomBytes(32);
  const ct = encrypt('12345678', key);
  assert.equal(decrypt(ct, key), '12345678');
  assert.throws(() => decrypt(ct, randomBytes(32)));
  const buf = Buffer.from(ct, 'base64');
  buf[buf.length - 1] ^= 0xff;
  assert.throws(() => decrypt(buf.toString('base64'), key));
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
  const tablet = { parkingAreaId: 1956, parkingAreaKey: 'ADK-4688', uid: 'u' };
  const p = buildPayload('AB12345', '12345678',
    { siteId: 's', tablet, durationMinutes: 600 }, tablet);
  assert.equal(p.PhoneNumber, '4512345678');
  assert.equal(p.Duration, 600);
  assert.deepEqual(p.parkingAreas, [{ ParkingAreaId: 1956, ParkingAreaKey: 'ADK-4688' }]);
});

test('admin allowlist is exact and case-insensitive', () => {
  const env = { ADMIN_EMAILS: 'boss@student.aau.dk, other@student.aau.dk' };
  assert.ok(isAdmin('BOSS@student.aau.dk', env as never));
  assert.ok(!isAdmin('someoneelse@student.aau.dk', env as never));
  assert.ok(!isAdmin('boss@student.aau.dk', { ADMIN_EMAILS: '' } as never));
});

test('a link scanner peeking at the URL does not spend the token', () => {
  const db = mem();
  const tok = createLoginToken(db, 'abc22@student.aau.dk');
  // Microsoft Safe Links fetches the URL seconds after delivery
  const scan = peekLoginToken(db, tok);
  assert.ok(scan.ok);
  assert.equal(scan.email, 'abc22@student.aau.dk');
  const scanAgain = peekLoginToken(db, tok);
  assert.ok(scanAgain.ok, 'repeated scans still leave it usable');
  // the student finally clicks
  assert.ok(consumeLoginToken(db, tok).ok);
  // and only now is it spent
  const after = peekLoginToken(db, tok);
  assert.ok(!after.ok);
  assert.equal(after.reason, 'used');
});

test('peek reports expiry and unknown tokens without consuming', () => {
  const db = mem();
  const t0 = 1_700_000_000_000;
  const tok = createLoginToken(db, 'abc22@student.aau.dk', t0);
  const late = peekLoginToken(db, tok, t0 + (LOGIN_TTL_MINUTES + 1) * 60_000);
  assert.ok(!late.ok);
  assert.equal(late.reason, 'expired');
  const bogus = peekLoginToken(db, 'nope');
  assert.ok(!bogus.ok);
  assert.equal(bogus.reason, 'invalid');
});

test('sign-in links are capped per address per hour', () => {
  const db = mem();
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < MAX_LINKS_PER_HOUR; i++) createLoginToken(db, 'abc22@student.aau.dk', t0 + i);
  assert.throws(() => createLoginToken(db, 'abc22@student.aau.dk', t0 + 10), TooManyLinksError);
  // a different student is unaffected
  assert.doesNotThrow(() => createLoginToken(db, 'zzz99@student.aau.dk', t0 + 10));
  // and the window slides
  assert.doesNotThrow(() => createLoginToken(db, 'abc22@student.aau.dk', t0 + 3_600_001));
});

test('asking for a new link retires the previous one', () => {
  const db = mem();
  const first = createLoginToken(db, 'abc22@student.aau.dk');
  const second = createLoginToken(db, 'abc22@student.aau.dk');
  const old = peekLoginToken(db, first);
  assert.ok(!old.ok, 'the older link must stop working');
  assert.equal(old.reason, 'used');
  assert.ok(peekLoginToken(db, second).ok);
});

test('admin timestamps render in Copenhagen time, not UTC', () => {
  // 2026-09-03T09:47:00Z is 11:47 in Copenhagen (CEST, UTC+2).
  const t = Date.parse('2026-09-03T09:47:00Z');
  assert.equal(formatCopenhagen(t), '2026-09-03 11:47',
    'showing 09:47 here is the UTC bug the admin panel had');
  // and in winter, when Denmark is UTC+1
  const winter = Date.parse('2026-01-15T09:47:00Z');
  assert.equal(formatCopenhagen(winter), '2026-01-15 10:47', 'CET, not CEST');
  assert.equal(formatCopenhagen(null), '-');
});
