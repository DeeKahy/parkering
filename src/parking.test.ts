import { test } from 'node:test';
import assert from 'node:assert/strict';
import { areaConfigFromEnv, registerParking, type ParkingAreaConfig } from './parking.ts';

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
  const res = await registerParking('AB12345', '12345678', cfg(), up.impl);

  assert.deepEqual(res, { ok: true, via: 'guest', ref: 'd826d706013149a3894f1171a6bcf468' });
  assert.equal(up.calls.length, 2, 'tablet not touched when guest works');
  assert.deepEqual(up.calls[0]!.body,
    { licensePlate: 'AB12345', phoneNumber: '4512345678', uid: 'site-1', email: '', customInput: '' });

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
  const res = await registerParking('AB12345', '12345678', cfg(), up.impl);
  assert.deepEqual(res, { ok: true, via: 'tablet', ref: null });
  assert.equal(up.calls[1]!.body.UId, 'u');
});

test('when both fail the detail carries both reasons', async () => {
  const up = upstream({
    '/checkout': [json(200, QUOTE)],
    '/confirm': [() => { throw new Error('timeout'); }],
    '/Tablet/confirm': [() => new Response('gone', { status: 404 })],
  });
  const res = await registerParking('AB12345', '12345678', cfg(), up.impl);
  assert.equal(res.ok, false);
  assert.ok(!res.ok && res.detail.includes('guest: timeout') && res.detail.includes('tablet http 404'));
});

test('without tablet config a guest failure is final', async () => {
  const up = upstream({ '/checkout': [json(400, { resultCode: 'InvalidLicensePlate' })] });
  const res = await registerParking('A', '12345678', cfg({ tablet: null }), up.impl);
  assert.deepEqual(res, { ok: false, detail: 'checkout http 400: InvalidLicensePlate' });
});

test('dry run sends nothing', async () => {
  const up = upstream({});
  const res = await registerParking('AB12345', '12345678', cfg({ dryRun: true }), up.impl);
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
