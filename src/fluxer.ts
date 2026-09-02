/**
 * Alerting to Fluxer via an incoming webhook.
 *
 * A webhook rather than the moderation bot's token on purpose: the standby only
 * ever needs to post into one channel, so it should not hold a credential that
 * can read messages or act as the bot. The URL itself is the secret, so it
 * lives in the root-only env file and never in the repo.
 *
 * Deliberately best-effort: a failed alert must never stop the standby parking
 * someone. Losing a notification is an annoyance; not parking is a fine.
 */

export type Alerter = (text: string) => Promise<void>;

export function alerterFromEnv(env = process.env): Alerter {
  const url = env.FLUXER_WEBHOOK_URL;
  if (!url) {
    console.warn('FLUXER_WEBHOOK_URL absent, alerts will only be logged');
    return async (text) => console.log(`[alert, not sent] ${text}`);
  }
  return async (text) => {
    console.log(`[alert] ${text.replace(/\n/g, ' | ')}`);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: text }),
        signal: AbortSignal.timeout(10_000),
      });
      // Fluxer returns 204 on success.
      if (!res.ok) {
        console.error(`fluxer webhook failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
      }
    } catch (e) {
      console.error('fluxer webhook threw:', (e as Error).message);
    }
  };
}

export const msg = {
  primaryDown: (staleMinutes: number) => {
    const since = Number.isFinite(staleMinutes)
      ? `for ${staleMinutes} minutes`
      : `at all yet (the standby has never had a successful sync)`;
    return `🔴 **Parking primary unreachable**\nNo replication from parkering.smallapp.cc ${since}. The standby on the home network has taken over and will park scheduled cars itself.`;
  },
  primaryBack: (downMinutes: number) =>
    `🟢 **Parking primary is back**\nReplication resumed after ${downMinutes} minutes. The standby is idle again.`,
  failoverPark: (plate: string, reason: string, dryRun = false) =>
    dryRun
      ? `🧪 **DRY RUN, nothing was actually registered**\nThe standby would have parked ${plate}.\n${reason}`
      : `🅿️ **Standby parked ${plate}**\n${reason}`,
  failoverFailed: (plate: string, detail: string) =>
    `⚠️ **Standby failed to park ${plate}**\n${detail}\nThis car may be unparked. Check it manually.`,
  standbyStarted: () => `▶️ Parking standby started on the home network.`,
  replicationFailing: (attempts: number, detail: string) =>
    `🟠 **Parking replication failing**\n${attempts} consecutive failures pulling from the primary. Last error: ${detail}`,
};
