import webpush from 'web-push';
import type Database from 'better-sqlite3';
import { graceDaysLeft } from './verification.ts';

/**
 * Web push. Notable constraints that shape the UI, not just this module:
 *
 *  - iOS only delivers push to web apps added to the Home Screen, and only ever
 *    prompts for permission from a real user gesture. Both are Apple's rules, so
 *    the setup flow asks explicitly rather than prompting on load — which is also
 *    what we want, since a cold prompt gets blocked reflexively.
 *  - EU delivery is fine: Apple reversed the DMA-driven removal of Home Screen
 *    web apps in March 2024.
 */

export function configureVapid(env = process.env): boolean {
  const pub = env.VAPID_PUBLIC_KEY;
  const priv = env.VAPID_PRIVATE_KEY;
  const subject = env.VAPID_SUBJECT ?? 'mailto:admin@smallapp.cc';
  if (!pub || !priv) return false;
  webpush.setVapidDetails(subject, pub, priv);
  return true;
}

export type PushPayload = { title: string; body: string; url?: string; tag?: string };

export function saveSubscription(
  db: Database.Database,
  userId: number,
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  now = Date.now(),
): void {
  db.prepare(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       user_id = excluded.user_id,
       p256dh  = excluded.p256dh,
       auth    = excluded.auth,
       failed_at = NULL`,
  ).run(userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, now);
}

/**
 * Send to every live subscription for a user. Push services return 404/410 for
 * subscriptions that are gone for good (app deleted, browser data cleared) —
 * those get pruned so they do not accumulate forever.
 */
export async function sendToUser(
  db: Database.Database,
  userId: number,
  payload: PushPayload,
): Promise<{ sent: number; pruned: number }> {
  const subs = db
    .prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? AND failed_at IS NULL')
    .all(userId) as { id: number; endpoint: string; p256dh: string; auth: string }[];

  let sent = 0;
  let pruned = 0;
  const body = JSON.stringify(payload);

  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        body,
      );
      sent++;
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
        pruned++;
      } else {
        db.prepare('UPDATE push_subscriptions SET failed_at = ? WHERE id = ?').run(Date.now(), s.id);
        console.error(`push failed for sub ${s.id}: ${status ?? (e as Error).message}`);
      }
    }
  }
  return { sent, pruned };
}

export function parkSuccessPush(plate: string, hours: number): PushPayload {
  return {
    title: 'Parkering registreret',
    body: `${plate} er registreret i ${hours} timer. Tjek din SMS for bekræftelse.`,
    tag: 'park-result',
    url: '/',
  };
}

export function parkFailurePush(plate: string): PushPayload {
  return {
    title: 'Parkering mislykkedes',
    body: `${plate} blev ikke registreret. Åbn siden og prøv igen.`,
    tag: 'park-result',
    url: '/',
  };
}

export function reauthPush(lastVerifiedAt: number, now = Date.now()): PushPayload {
  const days = graceDaysLeft(lastVerifiedAt, now);
  return {
    title: 'Bekræft at du stadig er studerende',
    body: `Log ind igen for at fortsætte. Automatisk parkering stopper om ${days} dage.`,
    tag: 'reauth',
    url: '/login',
  };
}

export function lapsedPush(): PushPayload {
  return {
    title: 'Automatisk parkering er stoppet',
    body: 'Din bekræftelse er udløbet. Log ind for at starte den igen — dine oplysninger er gemt.',
    tag: 'reauth',
    url: '/login',
  };
}
