import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { readFileSync } from 'node:fs';
import { openDb, slotsFor, replaceSlots, WEEKDAYS } from './db.ts';
import { encrypt, decrypt } from './crypto.ts';
import {
  createLoginToken, consumeLoginToken, peekLoginToken, sessionUser, destroySession,
  isAdmin, purgeExpired, NotAStudentError, TooManyLinksError,
  LOGIN_TTL_MINUTES, RESEND_COOLDOWN_SECONDS,
} from './auth.ts';
import { isValidDanishPhone, isValidDanishPlate, isValidTime, isValidEmail, normalizeEmail } from './validate.ts';
import { areaConfigFromEnv } from './parking.ts';
import { mailerFromEnv, magicLinkEmail } from './mail.ts';
import { configureVapid, saveSubscription } from './push.ts';
import { verificationState, VERIFY_DAYS, GRACE_DAYS } from './verification.ts';
import { UpstreamQueue, throttleFromEnv } from './throttle.ts';
import { ParkService } from './parkservice.ts';
import { loginPage, dashboard, adminPage, confirmPage, linkSentPage, page, formatCopenhagen, type AdminRow, changelogPage } from './views.ts';
import { startScheduler } from './scheduler.ts';

const PORT = Number(process.env.PORT ?? 8120);
const BASE_URL = process.env.BASE_URL ?? `http://localhost:${PORT}`;
const SECURE = BASE_URL.startsWith('https://');
const COOKIE = 'sid';

const db = openDb(process.env.DB_PATH ?? './data/parkering.db');
const key = readFileSync(process.env.ENCRYPTION_KEY_FILE ?? './data/parking_key');
const mailer = mailerFromEnv();
const pushOn = configureVapid();
const area = areaConfigFromEnv();
const throttle = throttleFromEnv();
const svc = new ParkService(db, key, area, new UpstreamQueue(db, throttle), pushOn);

if (!pushOn) console.warn('VAPID keys absent, push notifications disabled');
if (area.dryRun) console.warn('PARKING_DRY_RUN=1, no real parking requests will be sent');

const app = new Hono();
const dec = (v: string | null) => (v ? decrypt(v, key) : null);
const me = (c: Parameters<typeof getCookie>[0]) => sessionUser(db, getCookie(c, COOKIE));
const fmt = formatCopenhagen;

function receiptSettings(userId: number): { receiptOn: boolean; receiptTo: string | null } {
  const r = db.prepare('SELECT receipt_email, receipt_to_enc FROM users WHERE id = ?')
    .get(userId) as { receipt_email: number; receipt_to_enc: string | null };
  return { receiptOn: !!r.receipt_email, receiptTo: dec(r.receipt_to_enc) };
}

app.get('/', (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  return c.html(
    dashboard({
      email: u.email,
      plate: dec(u.plate_enc),
      phone: dec(u.phone_enc),
      ...receiptSettings(u.id),
      slots: slotsFor(db, u.id),
      state: u.state as 'ok' | 'grace',
      lastVerifiedAt: u.last_verified_at,
      pushConfigured: pushOn,
      isAdmin: isAdmin(u.email),
      flash: c.req.query('ok') ?? undefined,
    }),
  );
});

app.get('/login', (c) => c.html(loginPage()));

// Public on purpose: the banner linking here is shown on the sign-in page too.
app.get('/changelog', (c) => c.html(changelogPage()));

app.post('/login', async (c) => {
  const form = await c.req.parseBody();
  const email = String(form.email ?? '').trim().toLowerCase();
  let token: string;
  try {
    token = createLoginToken(db, email);
  } catch (e) {
    if (e instanceof NotAStudentError) {
      return c.html(loginPage('Only addresses ending in @student.aau.dk can be used.'));
    }
    if (e instanceof TooManyLinksError) {
      return c.html(loginPage(
        'Too many sign-in links requested for that address. Wait an hour and try again, ' +
        'or check your inbox for the one already sent.'));
    }
    throw e;
  }
  const { subject, text } = magicLinkEmail(
    `${BASE_URL}/auth?token=${encodeURIComponent(token)}`, LOGIN_TTL_MINUTES);
  try {
    await mailer(email, subject, text);
  } catch (e) {
    console.error('mail send failed:', (e as Error).message);
    return c.html(loginPage('Could not send the email right now. Try again shortly.'));
  }
  return c.html(linkSentPage(email, RESEND_COOLDOWN_SECONDS));
});

const TOKEN_PROBLEM = {
  invalid: 'That link is not valid.',
  expired: 'That link has expired.',
  used: 'That link has already been used.',
} as const;

/**
 * Peek only, see peekLoginToken. AAU's mail scanner fetches this URL within
 * seconds of delivery, so consuming here would spend the token before the
 * student ever clicked.
 */
app.get('/auth', (c) => {
  const token = c.req.query('token');
  if (!token) return c.redirect('/login');
  const p = peekLoginToken(db, token);
  if (!p.ok) return c.html(loginPage(`${TOKEN_PROBLEM[p.reason]} Ask for a new one below.`));
  return c.html(confirmPage(token, p.email));
});

app.post('/auth', async (c) => {
  const f = await c.req.parseBody();
  const token = String(f.token ?? '');
  const r = consumeLoginToken(db, token);
  if (!r.ok) return c.html(loginPage(`${TOKEN_PROBLEM[r.reason]} Ask for a new one below.`));
  setCookie(c, COOKIE, r.session, {
    httpOnly: true, secure: SECURE, sameSite: 'Lax', path: '/',
    maxAge: (VERIFY_DAYS + GRACE_DAYS) * 86_400,
  });
  return c.redirect('/');
});

app.post('/reverify', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const token = createLoginToken(db, u.email);
  const { subject, text } = magicLinkEmail(
    `${BASE_URL}/auth?token=${encodeURIComponent(token)}`, LOGIN_TTL_MINUTES);
  try {
    await mailer(u.email, subject, text);
  } catch (e) {
    console.error('reverify mail failed:', (e as Error).message);
  }
  return c.redirect('/?ok=' + encodeURIComponent('We sent a new link to your student email.'));
});

app.post('/vehicle', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const f = await c.req.parseBody();
  const plate = String(f.plate ?? '').trim().toUpperCase();
  const phone = String(f.phone ?? '').trim();
  if (!isValidDanishPlate(plate) || !isValidDanishPhone(phone)) {
    return c.html(page('Error', `<h1>Invalid details</h1>\n      <p>The number plate must be 2 to 10 characters, and the phone number exactly 8 digits with no country code.</p>\n      <p><a href="/">Back</a></p>`));
  }
  db.prepare('UPDATE users SET plate_enc = ?, phone_enc = ? WHERE id = ?')
    .run(encrypt(plate, key), encrypt(phone, key), u.id);
  return c.redirect('/?ok=' + encodeURIComponent('Saved.'));
});

app.post('/receipt', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const f = await c.req.parseBody();
  const on = f.receipt === 'on';
  const to = normalizeEmail(String(f.receipt_to ?? ''));
  if (to && !isValidEmail(to)) {
    return c.redirect('/?ok=' + encodeURIComponent('That receipt email address does not look right.'));
  }
  // Blank, or the student email typed out, both mean "use the student email".
  const toEnc = to && to !== u.email ? encrypt(to, key) : null;
  db.prepare('UPDATE users SET receipt_email = ?, receipt_to_enc = ? WHERE id = ?')
    .run(on ? 1 : 0, toEnc, u.id);
  return c.redirect('/?ok=' + encodeURIComponent(
    on ? `APCOA will email receipts to ${toEnc ? to : u.email}.` : 'APCOA receipts turned off.'));
});

app.post('/schedule', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');

  const f = await c.req.parseBody({ all: true });
  const raw = f.day;
  const picked = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(Number);

  const slots: { weekday: number; hour: number; minute: number }[] = [];

  for (const d of new Set(picked)) {
    if (!Number.isInteger(d) || d < 0 || d > 6) continue;

    const rawTimes = f[`time${d}`];
    const times = [...new Set(
      Array.isArray(rawTimes)
        ? rawTimes
        : rawTimes === undefined ? [] : [rawTimes]
    )];

    if (times.length === 0 || times.length > 4) {
      return c.redirect('/?ok=' + encodeURIComponent(
        `Select between 1 and 4 times for ${WEEKDAYS[d]}.`
      ));
    }

    for (const time of times) {
      const value = String(time);

      const h = Number(value.slice(0, 2));
      const m = Number(value.slice(3, 5));

      if (!/^\d{2}:\d{2}$/.test(value) || !isValidTime(h, m)) {
        return c.redirect('/?ok=' + encodeURIComponent(
          `Invalid time for ${WEEKDAYS[d]}.`
        ));
      }

      slots.push({ weekday: d, hour: h, minute: m });
    }
  }

  replaceSlots(db, u.id, slots);

  return c.redirect('/?ok=' + encodeURIComponent(
    slots.length ? 'Days and times saved.' : 'Automatic parking turned off.'
  ));
});

app.post('/park', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const outcome = await svc.parkUser(u.id, 'manual');
  const msg = {
    ok: receiptSettings(u.id).receiptOn
      ? 'Parking registered. APCOA will email you a receipt.'
      : 'Parking registered.',
    failed: 'Parking failed. Try again shortly.',
    'no-vehicle': 'You still need to save your car and phone.',
    'rate-limited': 'You can only park 3 times per hour. Try again later.',
    capped: 'The service has hit its limit right now. Try again shortly.',
  }[outcome];
  return c.redirect('/?ok=' + encodeURIComponent(msg));
});

app.post('/logout', (c) => {
  const sid = getCookie(c, COOKIE);
  if (sid) destroySession(db, sid);
  deleteCookie(c, COOKIE, { path: '/' });
  return c.redirect('/login');
});

/* ---------- push ---------- */

app.get('/api/push/key', (c) =>
  pushOn ? c.json({ key: process.env.VAPID_PUBLIC_KEY }) : c.json({ error: 'disabled' }, 503));

app.post('/api/push/subscribe', async (c) => {
  const u = me(c);
  if (!u) return c.json({ error: 'unauthorized' }, 401);
  const sub = (await c.req.json()) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys.auth) return c.json({ error: 'bad subscription' }, 400);
  saveSubscription(db, u.id, sub as never);
  return c.json({ ok: true });
});

/* ---------- admin ---------- */

type Guard =
  | { kind: 'anon' }
  | { kind: 'forbidden' }
  | { kind: 'ok'; user: NonNullable<ReturnType<typeof me>> };

function requireAdmin(c: Parameters<typeof getCookie>[0]): Guard {
  const u = me(c);
  if (!u) return { kind: 'anon' };
  if (!isAdmin(u.email)) return { kind: 'forbidden' };
  return { kind: 'ok', user: u };
}

function adminModel(flash?: string) {
  const users = db.prepare('SELECT * FROM users ORDER BY id').all() as unknown as {
    id: number; email: string; plate_enc: string | null; phone_enc: string | null;
    discord_id: string | null; created_at: number; last_verified_at: number;
  }[];

  const rows: AdminRow[] = users.map((r) => {
    const slots = slotsFor(db, r.id);
    const stats = db
      .prepare('SELECT COUNT(*) n, SUM(ok = 0) fails, MAX(at) last FROM park_log WHERE user_id = ?')
      .get(r.id) as { n: number; fails: number | null; last: number | null };
    const subs = db
      .prepare('SELECT COUNT(*) n FROM push_subscriptions WHERE user_id = ? AND failed_at IS NULL')
      .get(r.id) as { n: number };
    return {
      id: r.id,
      email: r.email,
      plate: dec(r.plate_enc) ?? '-',
      phone: dec(r.phone_enc) ?? '-',
      discord_id: r.discord_id,
      days: slots.length
        ? slots.map((s) => `${WEEKDAYS[s.weekday]!.slice(0, 3)} ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`).join(', ')
        : '-',
      state: verificationState(r.last_verified_at),
      parks: stats.n,
      fails: stats.fails ?? 0,
      lastPark: fmt(stats.last),
      pushSubs: subs.n,
      createdAt: fmt(r.created_at),
      verifiedAt: fmt(r.last_verified_at),
    };
  });

  const recent = (
    db.prepare(
      `SELECT p.at, u.email, p.trigger, p.ok, p.detail
         FROM park_log p JOIN users u ON u.id = p.user_id
        ORDER BY p.at DESC LIMIT 50`,
    ).all() as { at: number; email: string; trigger: string; ok: number; detail: string | null }[]
  ).map((l) => ({ ...l, at: fmt(l.at) }));

  const n = (since: number) =>
    (db.prepare('SELECT COUNT(*) n FROM park_log WHERE at >= ?').get(since) as { n: number }).n;

  return {
    rows,
    recent,
    stats: {
      lastHour: n(Date.now() - 3600_000),
      lastDay: n(Date.now() - 86_400_000),
      maxHour: throttle.maxPerHour,
      maxDay: throttle.maxPerDay,
      spacingMs: throttle.minIntervalMs,
      queued: svc.queue.depth,
    },
    dryRun: !!area.dryRun,
    flash,
  };
}

app.get('/admin', (c) => {
  const g = requireAdmin(c);
  if (g.kind === 'anon') return c.redirect('/login');
  if (g.kind === 'forbidden') return c.text('Not allowed', 403);
  return c.html(adminPage(adminModel(c.req.query('ok') ?? undefined)));
});

/**
 * Queues everyone with a saved vehicle. Returns immediately, the queue drains
 * in the background at the configured spacing, so a click can never turn into a
 * burst against the parking API no matter how many users exist.
 */
app.post('/admin/park-all', (c) => {
  const g = requireAdmin(c);
  if (g.kind === 'anon') return c.redirect('/login');
  if (g.kind === 'forbidden') return c.text('Not allowed', 403);

  const targets = db
    .prepare('SELECT id FROM users WHERE plate_enc IS NOT NULL AND phone_enc IS NOT NULL ORDER BY id')
    .all() as { id: number }[];

  for (const t of targets) {
    svc.parkUser(t.id, 'manual')
      .then((o) => { if (o !== 'ok') console.warn(`park-all: user ${t.id} -> ${o}`); })
      .catch((e) => console.error(`park-all: user ${t.id} threw`, e));
  }

  const mins = Math.ceil((targets.length * throttle.minIntervalMs) / 60_000);
  return c.redirect('/admin?ok=' + encodeURIComponent(
    `${targets.length} users queued. This takes about ${mins} minute(s).`));
});

/* ---------- PWA assets ---------- */

app.get('/manifest.webmanifest', (c) =>
  c.json({
    name: 'Parkering', short_name: 'Parkering', start_url: '/', display: 'standalone',
    background_color: '#0f1115', theme_color: '#1f6feb',
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
  }));

app.get('/icon.svg', (c) =>
  c.body(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1f6feb"/><text x="32" y="45" font-family="system-ui" font-size="38" font-weight="700" fill="#fff" text-anchor="middle">P</text></svg>`,
    200, { 'content-type': 'image/svg+xml' }));

const SERVICE_WORKER = `
self.addEventListener('push', (e) => {
  const d = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(d.title || 'Parkering', {
    body: d.body || '', tag: d.tag, data: { url: d.url || '/' }, icon: '/icon.svg', badge: '/icon.svg',
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => {
    for (const w of ws) if ('focus' in w) return w.navigate(url).then(() => w.focus());
    return clients.openWindow(url);
  }));
});
`;

/** Nothing here requests permission on load; the button is the only trigger. */
const PUSH_CLIENT = `
const box = document.getElementById('notif-body');
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const html = (s) => { box.innerHTML = s; };

function b64(s) {
  const p = '='.repeat((4 - (s.length % 4)) % 4);
  const b = atob((s + p).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...b].map((c) => c.charCodeAt(0)));
}

async function subscribe() {
  html('<p class="mut">Asking for permission...</p>');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    html('<p class="mut">You declined notifications. You can turn them on in your browser settings for this site.</p>');
    return;
  }
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const { key } = await (await fetch('/api/push/key')).json();
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) });
  const res = await fetch('/api/push/subscribe', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sub),
  });
  html(res.ok ? '<p class="mut">Notifications are on.</p>'
              : '<p class="mut">Something went wrong. Try again.</p>');
}

if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
  if (isIOS && !installed) {
    html('<p class="mut">On iPhone and iPad the site has to be on your Home Screen first:</p>' +
         '<p class="mut">Tap <strong>Share</strong> at the bottom of Safari, then <strong>Add to Home Screen</strong>. ' +
         'Open the site from there and come back here to turn notifications on.</p>');
  } else {
    html('<p class="mut">Your browser does not support notifications.</p>');
  }
} else if (Notification.permission === 'granted') {
  html('<p class="mut">Notifications are on.</p>');
} else if (Notification.permission === 'denied') {
  html('<p class="mut">Notifications are blocked for this site. Turn them on in your browser settings if you want them.</p>');
} else {
  const b = document.createElement('button');
  b.textContent = 'Turn on notifications';
  b.onclick = subscribe;
  box.innerHTML = '';
  box.appendChild(b);
}
`;

app.get('/sw.js', (c) =>
  c.body(SERVICE_WORKER, 200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }));
app.get('/push.js', (c) =>
  c.body(PUSH_CLIENT, 200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }));

setInterval(() => purgeExpired(db), 6 * 3600_000).unref?.();
startScheduler(db, svc, pushOn);

serve({ fetch: app.fetch, port: PORT }, (i) => console.log(`parkering on :${i.port} (${BASE_URL})`));
