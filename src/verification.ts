/**
 * Students reverify every 90 days by clicking a fresh magic link. Forgetting is
 * expected, so there is a 30-day grace window where everything keeps working and
 * they simply get nagged. Only after that does automatic parking stop.
 *
 *   day 0        signed in
 *   day 0-90     ok       — nothing happens
 *   day 90-120   grace    — site works, auto-park still runs, push reminders
 *   day 120+     lapsed   — auto-park stops, must click a new link to continue
 *
 * Nothing is deleted at any point; a lapsed student picks up where they left off.
 */

export const VERIFY_DAYS = 90;
export const GRACE_DAYS = 30;

const DAY = 86_400_000;
export const VERIFY_MS = VERIFY_DAYS * DAY;
export const GRACE_MS = GRACE_DAYS * DAY;

/** Session cookie lives exactly as long as verify + grace, so it dies with it. */
export const SESSION_TTL_MS = VERIFY_MS + GRACE_MS;

export type VerificationState = 'ok' | 'grace' | 'lapsed';

export function verificationState(lastVerifiedAt: number, now = Date.now()): VerificationState {
  const age = now - lastVerifiedAt;
  if (age < VERIFY_MS) return 'ok';
  if (age < VERIFY_MS + GRACE_MS) return 'grace';
  return 'lapsed';
}

/** Auto-parking keeps running through the grace window — that is the point of it. */
export function mayAutoPark(state: VerificationState): boolean {
  return state !== 'lapsed';
}

export function graceDaysLeft(lastVerifiedAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((lastVerifiedAt + VERIFY_MS + GRACE_MS - now) / DAY));
}
