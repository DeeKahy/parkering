/**
 * Pluggable sender so development never needs a provider account and prod never
 * needs a code change. MAIL_DRIVER=console logs the link; MAIL_DRIVER=resend sends.
 */

export type Mailer = (to: string, subject: string, text: string) => Promise<void>;

const consoleMailer: Mailer = async (to, subject, text) => {
  console.log(`\n--- mail (console driver) ---\nto: ${to}\nsubject: ${subject}\n\n${text}\n---\n`);
};

function resendMailer(apiKey: string, from: string): Mailer {
  return async (to, subject, text) => {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ from, to, subject, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // Body may echo the recipient; keep it short and let the caller decide
      // what reaches the user (never surface provider errors to the browser).
      throw new Error(`resend ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    }
  };
}

export function mailerFromEnv(env = process.env): Mailer {
  const driver = env.MAIL_DRIVER ?? 'console';
  if (driver === 'console') return consoleMailer;
  if (driver === 'resend') {
    const key = env.RESEND_API_KEY;
    const from = env.MAIL_FROM;
    if (!key) throw new Error('MAIL_DRIVER=resend requires RESEND_API_KEY');
    if (!from) throw new Error('MAIL_DRIVER=resend requires MAIL_FROM');
    return resendMailer(key, from);
  }
  throw new Error(`unknown MAIL_DRIVER: ${driver}`);
}

export function magicLinkEmail(link: string, ttlMinutes: number): { subject: string; text: string } {
  return {
    subject: 'Your sign-in link for parking',
    text: [
      'Open this link and press Sign in:',
      '',
      link,
      '',
      `The link works for ${ttlMinutes} minutes and can only be used once.`,
      'If you did not ask to sign in, you can ignore this email.',
    ].join('\n'),
  };
}
