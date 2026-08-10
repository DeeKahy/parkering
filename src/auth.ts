import type Database from 'better-sqlite3';
import { newToken, hashToken } from './crypto.ts';
import { isStudentEmail, normalizeEmail } from './validate.ts';

export const LOGIN_TTL_MINUTES = 15;
const SESSION_TTL_DAYS = 90;

export class NotAStudentError extends Error {
  constructor() {
    super('only @student.aau.dk addresses can sign in');
  }
}

/**
 * Issue a single-use login token. Returns the raw token for the email body;
 * only its hash is persisted.
 */
export function createLoginToken(db: Database.Database, rawEmail: string, now = Date.now()): string {
  const email = normalizeEmail(rawEmail);
  if (!isStudentEmail(email)) throw new NotAStudentError();
  const token = newToken();
  db.prepare('INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?, ?, ?)').run(
    hashToken(token),
    email,
    now + LOGIN_TTL_MINUTES * 60_000,
  );
  return token;
}

export type ConsumeResult =
  | { ok: true; userId: number; session: string; claimedDiscordRecord: boolean }
  | { ok: false; reason: 'invalid' | 'expired' | 'used' };

/**
 * Redeem a login token: marks it used, creates the account on first sign-in,
 * and adopts a migrated RustBot record if one is waiting for this email.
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
    // Single-use is enforced by the WHERE used_at IS NULL guard, so two
    // simultaneous redemptions cannot both succeed.
    const marked = db
      .prepare('UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
      .run(now, row.token_hash);
    if (marked.changes !== 1) return null;

    let user = db.prepare('SELECT id FROM users WHERE email = ?').get(row.email) as
      | { id: number }
      | undefined;
    let claimed = false;

    if (!user) {
      // A migrated record parked under a placeholder email claims this account.
      const pending = db
        .prepare('SELECT id FROM users WHERE discord_id IS NOT NULL AND email = ?')
        .get(row.email) as { id: number } | undefined;
      if (pending) {
        user = pending;
        claimed = true;
      } else {
        const ins = db
          .prepare('INSERT INTO users (email, created_at) VALUES (?, ?)')
          .run(row.email, now);
        user = { id: Number(ins.lastInsertRowid) };
      }
    }

    const session = newToken();
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
      hashToken(session),
      user.id,
      now + SESSION_TTL_DAYS * 86_400_000,
    );
    return { userId: user.id, session, claimed };
  });

  const out = tx();
  if (!out) return { ok: false, reason: 'used' };
  return { ok: true, userId: out.userId, session: out.session, claimedDiscordRecord: out.claimed };
}

export function userIdForSession(
  db: Database.Database,
  session: string | undefined,
  now = Date.now(),
): number | null {
  if (!session) return null;
  const row = db
    .prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?')
    .get(hashToken(session)) as { user_id: number; expires_at: number } | undefined;
  if (!row || row.expires_at < now) return null;
  return row.user_id;
}

export function destroySession(db: Database.Database, session: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(session));
}

/** Housekeeping; cheap enough to run on an interval. */
export function purgeExpired(db: Database.Database, now = Date.now()): void {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM login_tokens WHERE expires_at < ?').run(now - 86_400_000);
}
