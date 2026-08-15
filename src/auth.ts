import type Database from 'better-sqlite3';
import { newToken, hashToken } from './crypto.ts';
import { isStudentEmail, normalizeEmail } from './validate.ts';
import { SESSION_TTL_MS, verificationState, type VerificationState } from './verification.ts';

export const LOGIN_TTL_MINUTES = 15;

/** Seconds the resend button stays disabled. Cosmetic; the cap below is real. */
export const RESEND_COOLDOWN_SECONDS = 60;

/** Hard ceiling on sign-in emails per address per hour. */
export const MAX_LINKS_PER_HOUR = 3;

export class NotAStudentError extends Error {
  constructor() {
    super('only @student.aau.dk addresses can sign in');
  }
}

export class TooManyLinksError extends Error {
  constructor() {
    super('too many sign-in links requested');
  }
}

/**
 * Issue a single-use login token. Returns the raw token for the email body;
 * only its hash is persisted, so a database leak yields nothing usable.
 *
 * Two guards, because every send costs a slot in a capped mail quota and a
 * confused user will happily sit and mash the button:
 *
 *  - at most MAX_LINKS_PER_HOUR per address per hour
 *  - issuing a new token retires any older unused ones for that address, so
 *    there is never a pile of live links for one mailbox
 */
export function createLoginToken(db: Database.Database, rawEmail: string, now = Date.now()): string {
  const email = normalizeEmail(rawEmail);
  if (!isStudentEmail(email)) throw new NotAStudentError();
  if (linksSentRecently(db, email, now) >= MAX_LINKS_PER_HOUR) throw new TooManyLinksError();

  const token = newToken();
  db.transaction(() => {
    db.prepare('UPDATE login_tokens SET used_at = ? WHERE email = ? AND used_at IS NULL')
      .run(now, email);
    db.prepare('INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(token), email, now + LOGIN_TTL_MINUTES * 60_000);
  })();
  return token;
}

/** Counts by issue time, which is expiry minus the fixed TTL. */
export function linksSentRecently(db: Database.Database, rawEmail: string, now = Date.now()): number {
  const cutoff = now - 3600_000 + LOGIN_TTL_MINUTES * 60_000;
  const row = db
    .prepare('SELECT COUNT(*) n FROM login_tokens WHERE email = ? AND expires_at >= ?')
    .get(normalizeEmail(rawEmail), cutoff) as { n: number };
  return row.n;
}

export type TokenProblem = 'invalid' | 'expired' | 'used';

export type ConsumeResult =
  | { ok: true; userId: number; session: string; isNew: boolean }
  | { ok: false; reason: TokenProblem };

/**
 * Check a token WITHOUT spending it.
 *
 * Mail security scanners (AAU runs Microsoft Safe Links) fetch every URL in a
 * message to detonate it, typically within seconds of delivery. If GET /auth
 * consumed the token, the scanner would burn it and the student would always
 * arrive at "already used", which is exactly what happened. So GET only peeks
 * and renders a confirm button; the POST behind that button spends the token.
 * Scanners follow links, not form submissions.
 */
export function peekLoginToken(
  db: Database.Database,
  token: string,
  now = Date.now(),
): { ok: true; email: string } | { ok: false; reason: TokenProblem } {
  const row = db
    .prepare('SELECT email, expires_at, used_at FROM login_tokens WHERE token_hash = ?')
    .get(hashToken(token)) as { email: string; expires_at: number; used_at: number | null } | undefined;
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.used_at !== null) return { ok: false, reason: 'used' };
  if (row.expires_at < now) return { ok: false, reason: 'expired' };
  return { ok: true, email: row.email };
}

/**
 * Redeem a login token. Creates the account on first sign-in and, either way,
 * stamps last_verified_at, this is what restarts the 90-day reverify clock.
 */
export function consumeLoginToken(
  db: Database.Database,
  token: string,
  now = Date.now(),
): ConsumeResult {
  const row = db
    .prepare('SELECT token_hash, email, expires_at, used_at FROM login_tokens WHERE token_hash = ?')
    .get(hashToken(token)) as
    | { token_hash: string; email: string; expires_at: number; used_at: number | null }
    | undefined;

  if (!row) return { ok: false, reason: 'invalid' };
  if (row.used_at !== null) return { ok: false, reason: 'used' };
  if (row.expires_at < now) return { ok: false, reason: 'expired' };

  const tx = db.transaction(() => {
    // The used_at IS NULL guard is what makes this single-use even if two
    // requests redeem the same link simultaneously.
    const marked = db
      .prepare('UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
      .run(now, row.token_hash);
    if (marked.changes !== 1) return null;

    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(row.email) as
      | { id: number }
      | undefined;

    let userId: number;
    let isNew = false;
    if (existing) {
      userId = existing.id;
      db.prepare(
        'UPDATE users SET last_verified_at = ?, reauth_notified_at = NULL, lapsed_notified_at = NULL WHERE id = ?',
      ).run(now, userId);
    } else {
      const ins = db
        .prepare('INSERT INTO users (email, created_at, last_verified_at) VALUES (?, ?, ?)')
        .run(row.email, now, now);
      userId = Number(ins.lastInsertRowid);
      isNew = true;
    }

    const session = newToken();
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
      hashToken(session),
      userId,
      now + SESSION_TTL_MS,
    );
    return { userId, session, isNew };
  });

  const out = tx();
  if (!out) return { ok: false, reason: 'used' };
  return { ok: true, userId: out.userId, session: out.session, isNew: out.isNew };
}

export type SessionUser = {
  id: number;
  email: string;
  phone_enc: string | null;
  plate_enc: string | null;
  last_verified_at: number;
  state: VerificationState;
};

/**
 * Resolve a session cookie. A lapsed student is NOT returned as authenticated -
 * they must click a fresh link, but nothing of theirs has been deleted.
 */
export function sessionUser(
  db: Database.Database,
  session: string | undefined,
  now = Date.now(),
): SessionUser | null {
  if (!session) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.phone_enc, u.plate_enc, u.last_verified_at, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .get(hashToken(session)) as
    | {
        id: number;
        email: string;
        phone_enc: string | null;
        plate_enc: string | null;
        last_verified_at: number;
        expires_at: number;
      }
    | undefined;

  if (!row || row.expires_at < now) return null;
  const state = verificationState(row.last_verified_at, now);
  if (state === 'lapsed') return null;
  return {
    id: row.id,
    email: row.email,
    phone_enc: row.phone_enc,
    plate_enc: row.plate_enc,
    last_verified_at: row.last_verified_at,
    state,
  };
}

export function destroySession(db: Database.Database, session: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(session));
}

export function isAdmin(email: string, env = process.env): boolean {
  const list = (env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.toLowerCase());
}

export function purgeExpired(db: Database.Database, now = Date.now()): void {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM login_tokens WHERE expires_at < ?').run(now - 86_400_000);
}
