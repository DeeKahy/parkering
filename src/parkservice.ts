import type Database from 'better-sqlite3';
import { decrypt } from './crypto.ts';
import { isRateLimited, logPark } from './db.ts';
import { registerParking, type ParkingAreaConfig } from './parking.ts';
import { sendToUser, parkSuccessPush, parkFailurePush } from './push.ts';
import { UpstreamQueue, isDenied } from './throttle.ts';

export type ParkOutcome =
  | 'ok'
  | 'failed'
  | 'no-vehicle'
  | 'rate-limited' // this student, 3/hour
  | 'capped'; // everyone, global hourly/daily ceiling

/**
 * The single door to the parking API. Routes, the scheduler and the admin bulk
 * action all call parkUser, none of them touch registerParking, so the queue
 * and the caps cannot be bypassed by adding a caller later.
 */
export class ParkService {
  readonly queue: UpstreamQueue;
  #db: Database.Database;
  #key: Buffer;
  #area: ParkingAreaConfig;
  #pushOn: boolean;

  constructor(
    db: Database.Database,
    key: Buffer,
    area: ParkingAreaConfig,
    queue: UpstreamQueue,
    pushOn: boolean,
  ) {
    this.#db = db;
    this.#key = key;
    this.#area = area;
    this.queue = queue;
    this.#pushOn = pushOn;
  }

  async parkUser(
    userId: number,
    trigger: 'manual' | 'schedule' | 'retry',
    now = Date.now(),
  ): Promise<ParkOutcome> {
    const u = this.#db
      .prepare('SELECT email, plate_enc, phone_enc, receipt_email, receipt_to_enc FROM users WHERE id = ?')
      .get(userId) as
      | { email: string; plate_enc: string | null; phone_enc: string | null; receipt_email: number; receipt_to_enc: string | null }
      | undefined;
    if (!u?.plate_enc || !u.phone_enc) return 'no-vehicle';
    if (isRateLimited(this.#db, userId, now)) return 'rate-limited';

    const plate = decrypt(u.plate_enc, this.#key);
    const phone = decrypt(u.phone_enc, this.#key);
    const receiptTo = !u.receipt_email ? ''
      : u.receipt_to_enc ? decrypt(u.receipt_to_enc, this.#key) : u.email;

    const res = await this.queue.enqueue(() => registerParking(plate, phone, receiptTo, this.#area));
    if (isDenied(res)) {
      console.warn(`parking suppressed for user ${userId}: global ${res.reason}`);
      return 'capped';
    }

    // On success the detail records which flow worked and the upstream parking
    // id, the one piece of evidence a permit exists beyond an HTTP 200.
    const detail = res.ok ? [res.via, res.ref].filter(Boolean).join(' ') : res.detail;
    logPark(this.#db, userId, trigger, res.ok, detail, Date.now());
    if (this.#pushOn) {
      await sendToUser(
        this.#db,
        userId,
        res.ok ? parkSuccessPush(plate, this.#area.durationMinutes / 60) : parkFailurePush(plate),
      );
    }
    return res.ok ? 'ok' : 'failed';
  }
}
