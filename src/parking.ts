/**
 * Upstream parking registration.
 *
 * Two upstream flows, tried in order:
 *
 *  1. guest: what the QR code on the AAU signs opens since September 2026
 *     (qr.apcoa.com -> guestparkingsite.*.mobilparkering.dk). Two calls, the
 *     same ones the page makes: checkout validates the plate and quotes the
 *     permit, confirm creates it and returns a parking id. The only identity is
 *     the site id from the QR URL, which every person scanning that sign sends
 *     too. There is no per-device or per-user id to vary.
 *  2. tablet: the old kiosk endpoint RustBot used, with a fixed
 *     ParkingAreaKey/UId pair. Kept as a fallback while it still answers, since
 *     a duplicate permit is harmless and a missed morning is a fine.
 *
 * Neither takes credentials. Verifying students in front of them is a policy
 * control on *this* app, not on the parking service, so this module must only
 * ever be called server-side, from a handler that has already established a
 * session. Never expose the fields below to the browser.
 */

const GUEST_API = 'https://guestparking-api.hub.mobilparkering.dk/v1/guestparkingsite';
/** Where the QR redirect lands. The API checks Origin against it (CORS). */
const GUEST_SITE = 'https://guestparkingsite.test.hub.mobilparkering.dk';
/** AAU's guest site: P17, P2A, P3 and area 4688. Public, it is in the QR URL. */
const AAU_SITE_ID = 'de27f01d-defe-46e3-8571-37e44ff35ce3';
const TABLET_ENDPOINT = 'https://api.mobile-parking.eu/v10/permit/Tablet/confirm';

export type TabletConfig = { parkingAreaId: number; parkingAreaKey: string; uid: string };

export type ParkingAreaConfig = {
  /** Guest site id. Always set; the guest flow is the primary. */
  siteId: string;
  /** Old kiosk identity, used only if the guest flow fails. Null disables it. */
  tablet: TabletConfig | null;
  /** Minutes. Only the tablet flow takes this; the guest site sets its own (10h). */
  durationMinutes: number;
  /**
   * Set PARKING_DRY_RUN=1 to log instead of calling upstream. Every registration
   * is a real one against a real parking area, so testing with a made-up plate
   * would create real permits, dev and staging must run with this on.
   */
  dryRun?: boolean;
};

export function areaConfigFromEnv(env = process.env): ParkingAreaConfig {
  const tabletVars = ['PARKING_AREA_ID', 'PARKING_AREA_KEY', 'PARKING_UID'].map((k) => env[k]);
  const setCount = tabletVars.filter(Boolean).length;
  if (setCount !== 0 && setCount !== 3) {
    throw new Error('PARKING_AREA_ID, PARKING_AREA_KEY and PARKING_UID must be set together or not at all');
  }
  const [id, key, uid] = tabletVars as [string, string, string];
  return {
    siteId: env.PARKING_SITE_ID || AAU_SITE_ID,
    tablet: setCount === 3 ? { parkingAreaId: Number(id), parkingAreaKey: key, uid } : null,
    durationMinutes: Number(env.PARKING_DURATION_MINUTES ?? 600),
    dryRun: env.PARKING_DRY_RUN === '1',
  };
}

/** What a phone browser on the QR page sends, minus cookies (it sets none). */
function browserHeaders(siteId: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/plain, */*',
    'accept-language': 'da-DK,da;q=0.9,en;q=0.8',
    origin: GUEST_SITE,
    referer: `${GUEST_SITE}/da/${siteId}`,
    'user-agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
  };
}

/**
 * email is where APCOA sends its receipt, empty for none. The guest site has no
 * SMS: AAU's page shows only the email field, and a phone number sent anyway
 * produced no text in testing. It is still sent, as the page's API accepts it.
 */
export function buildCheckout(plate: string, phone: string, email: string, cfg: ParkingAreaConfig) {
  return { licensePlate: plate, phoneNumber: `45${phone}`, uid: cfg.siteId, email, customInput: '' };
}

/** The confirm body is the checkout quote, trimmed to the fields the page sends back. */
export function buildConfirm(quote: Record<string, unknown>, timestamp: string) {
  return {
    uid: quote.uid,
    vehicleRegistration: quote.vehicleRegistration,
    email: quote.email,
    duration: quote.duration,
    phoneNumber: quote.phoneNumber,
    parkingZones: quote.parkingZones,
    startTime: quote.startTime,
    endTime: quote.endTime,
    timestamp,
  };
}

export function buildPayload(plate: string, phone: string, cfg: ParkingAreaConfig, tablet: TabletConfig) {
  return {
    email: '',
    PhoneNumber: `45${phone}`,
    VehicleRegistrationCountry: 'DK',
    Duration: cfg.durationMinutes,
    VehicleRegistration: plate,
    parkingAreas: [{ ParkingAreaId: tablet.parkingAreaId, ParkingAreaKey: tablet.parkingAreaKey }],
    UId: tablet.uid,
    Lang: 'da',
  };
}

export type ParkResult =
  | { ok: true; via: 'guest' | 'tablet' | 'dry-run'; ref: string | null }
  | { ok: false; detail: string };

type Fetch = typeof fetch;

async function post(fetchImpl: Fetch, url: string, headers: Record<string, string>, body: unknown) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, ok: res.ok, text: await res.text().catch(() => '') };
}

/** Upstream rejections come back as {"resultCode": "..."}; surface that, not the raw body. */
function describe(step: string, status: number, text: string): string {
  try {
    const code = (JSON.parse(text) as { resultCode?: unknown }).resultCode;
    if (typeof code === 'string') return `${step} http ${status}: ${code}`;
  } catch {
    // not JSON, fall through
  }
  return `${step} http ${status}: ${text.slice(0, 200)}`;
}

export async function registerGuest(
  plate: string,
  phone: string,
  email: string,
  cfg: ParkingAreaConfig,
  fetchImpl: Fetch = fetch,
): Promise<ParkResult> {
  const headers = browserHeaders(cfg.siteId);
  try {
    const timestamp = new Date().toISOString();
    const co = await post(fetchImpl, `${GUEST_API}/checkout`, headers, buildCheckout(plate, phone, email, cfg));
    if (!co.ok) return { ok: false, detail: describe('checkout', co.status, co.text) };
    const quote = JSON.parse(co.text) as Record<string, unknown>;

    const cf = await post(fetchImpl, `${GUEST_API}/confirm`, headers, buildConfirm(quote, timestamp));
    if (!cf.ok) return { ok: false, detail: describe('confirm', cf.status, cf.text) };
    // The page stores the body as the parking id; it is a bare 32-hex string today.
    const ref = cf.text.replace(/^"|"$/g, '').trim();
    return { ok: true, via: 'guest', ref: ref || null };
  } catch (e) {
    return { ok: false, detail: `guest: ${(e as Error).message}` };
  }
}

export async function registerTablet(
  plate: string,
  phone: string,
  cfg: ParkingAreaConfig,
  tablet: TabletConfig,
  fetchImpl: Fetch = fetch,
): Promise<ParkResult> {
  try {
    const res = await post(fetchImpl, TABLET_ENDPOINT, { 'content-type': 'application/json' },
      buildPayload(plate, phone, cfg, tablet));
    if (!res.ok) return { ok: false, detail: `tablet http ${res.status}: ${res.text.slice(0, 200)}` };
    return { ok: true, via: 'tablet', ref: null };
  } catch (e) {
    return { ok: false, detail: `tablet network: ${(e as Error).message}` };
  }
}

export async function registerParking(
  plate: string,
  phone: string,
  /** Receipt address for the guest flow, '' for none. The tablet texts the phone instead. */
  email: string,
  cfg: ParkingAreaConfig,
  fetchImpl: Fetch = fetch,
): Promise<ParkResult> {
  if (cfg.dryRun) {
    console.log(`[dry-run] would register ${plate} via guest site ${cfg.siteId}, no request sent`);
    return { ok: true, via: 'dry-run', ref: null };
  }
  const guest = await registerGuest(plate, phone, email, cfg, fetchImpl);
  if (guest.ok || !cfg.tablet) return guest;

  // Any guest failure falls back, including a rejection: the tablet is a
  // different area, and a duplicate permit costs nothing while a gap costs a fine.
  console.warn(`guest parking failed for ${plate} (${guest.detail}), trying tablet`);
  const tablet = await registerTablet(plate, phone, cfg, cfg.tablet, fetchImpl);
  if (tablet.ok) return tablet;
  return { ok: false, detail: `${guest.detail}; ${tablet.detail}` };
}
