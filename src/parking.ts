/**
 * Upstream parking registration.
 *
 * This mirrors what RustBot's park.rs already does. Two things to keep in mind:
 *
 *  1. The endpoint takes no credentials — the ParkingAreaKey/UId pair is a fixed
 *     kiosk identity. Verifying students in front of it is a policy control on
 *     *this* app, not on the parking service.
 *  2. Because of (1), this module must only ever be called server-side, from a
 *     handler that has already established a session. Never expose the fields
 *     below to the browser.
 */

const ENDPOINT = 'https://api.mobile-parking.eu/v10/permit/Tablet/confirm';

export type ParkingAreaConfig = {
  parkingAreaId: number;
  parkingAreaKey: string;
  uid: string;
  /** Minutes. The bot used 600 (10h). */
  durationMinutes: number;
  /**
   * Set PARKING_DRY_RUN=1 to log instead of calling upstream. Every registration
   * is a real one against a real parking area, so testing with a made-up plate
   * would create real permits — dev and staging must run with this on.
   */
  dryRun?: boolean;
};

export function areaConfigFromEnv(env = process.env): ParkingAreaConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`missing required env ${k}`);
    return v;
  };
  return {
    parkingAreaId: Number(need('PARKING_AREA_ID')),
    parkingAreaKey: need('PARKING_AREA_KEY'),
    uid: need('PARKING_UID'),
    durationMinutes: Number(env.PARKING_DURATION_MINUTES ?? 600),
    dryRun: env.PARKING_DRY_RUN === '1',
  };
}

export function buildPayload(plate: string, phone: string, cfg: ParkingAreaConfig) {
  return {
    email: '',
    PhoneNumber: `45${phone}`,
    VehicleRegistrationCountry: 'DK',
    Duration: cfg.durationMinutes,
    VehicleRegistration: plate,
    parkingAreas: [{ ParkingAreaId: cfg.parkingAreaId, ParkingAreaKey: cfg.parkingAreaKey }],
    UId: cfg.uid,
    Lang: 'da',
  };
}

export type ParkResult = { ok: true } | { ok: false; detail: string };

export async function registerParking(
  plate: string,
  phone: string,
  cfg: ParkingAreaConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ParkResult> {
  if (cfg.dryRun) {
    console.log(`[dry-run] would register ${plate} for ${cfg.durationMinutes} min — no request sent`);
    return { ok: true };
  }
  let res: Response;
  try {
    res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildPayload(plate, phone, cfg)),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    return { ok: false, detail: `network: ${(e as Error).message}` };
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return { ok: false, detail: `http ${res.status}: ${body.slice(0, 300)}` };
  }
  return { ok: true };
}
