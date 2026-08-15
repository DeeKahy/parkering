import type Database from 'better-sqlite3';

/**
 * Every upstream parking call in this process goes through one queue. Nothing
 * else is allowed to call registerParking directly — that is the whole point.
 *
 * Three independent brakes, so a bug in one does not let a burst through:
 *
 *   1. Serialization  — exactly one request in flight, ever.
 *   2. Spacing        — a minimum gap between consecutive requests.
 *   3. Global caps    — hard ceilings per hour and per day, counted from
 *                       park_log so they survive a restart.
 *
 * The per-user 3/hour limit still applies on top, at the call site.
 *
 * This is in-process state: correct for one instance, which is how it is
 * deployed. Running two copies against one database would break brakes 1 and 2
 * (3 would still hold), so don't.
 */

export type ThrottleConfig = {
  minIntervalMs: number;
  maxPerHour: number;
  maxPerDay: number;
};

export function throttleFromEnv(env = process.env): ThrottleConfig {
  return {
    minIntervalMs: Number(env.PARK_MIN_INTERVAL_MS ?? 5000),
    maxPerHour: Number(env.PARK_MAX_PER_HOUR ?? 60),
    maxPerDay: Number(env.PARK_MAX_PER_DAY ?? 300),
  };
}

export type Denied = { reason: 'hour-cap' | 'day-cap' };

export function globalCapExceeded(
  db: Database.Database,
  cfg: ThrottleConfig,
  now = Date.now(),
): Denied | null {
  const count = (since: number) =>
    (db.prepare('SELECT COUNT(*) n FROM park_log WHERE at >= ?').get(since) as { n: number }).n;
  if (count(now - 3600_000) >= cfg.maxPerHour) return { reason: 'hour-cap' };
  if (count(now - 86_400_000) >= cfg.maxPerDay) return { reason: 'day-cap' };
  return null;
}

export class UpstreamQueue {
  #cfg: ThrottleConfig;
  #db: Database.Database;
  #chain: Promise<unknown> = Promise.resolve();
  #lastStartedAt = 0;
  #depth = 0;

  constructor(db: Database.Database, cfg: ThrottleConfig) {
    this.#db = db;
    this.#cfg = cfg;
  }

  get depth(): number {
    return this.#depth;
  }

  get config(): ThrottleConfig {
    return this.#cfg;
  }

  /**
   * Queue one upstream call. Resolves with the job's result, or with a denial if
   * a global cap is hit — checked at execution time, not enqueue time, so a
   * large batch stops partway instead of being waved through on a stale count.
   */
  enqueue<T>(job: () => Promise<T>): Promise<T | Denied> {
    this.#depth++;
    const run = this.#chain.then(async (): Promise<T | Denied> => {
      try {
        const denied = globalCapExceeded(this.#db, this.#cfg);
        if (denied) return denied;

        const wait = this.#lastStartedAt + this.#cfg.minIntervalMs - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));

        this.#lastStartedAt = Date.now();
        return await job();
      } finally {
        this.#depth--;
      }
    });
    // Keep the chain alive even if a job throws, or every later job is dropped.
    this.#chain = run.catch(() => undefined);
    return run;
  }
}

export function isDenied(v: unknown): v is Denied {
  return typeof v === 'object' && v !== null && 'reason' in v
    && ((v as Denied).reason === 'hour-cap' || (v as Denied).reason === 'day-cap');
}
