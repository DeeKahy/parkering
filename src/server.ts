import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { readFileSync } from 'node:fs';
import { openDb, isRateLimited, logPark } from './db.ts';
import { encrypt, decrypt } from './crypto.ts';
import {
  createLoginToken, consumeLoginToken, sessionUser, destroySession,
  isAdmin, purgeExpired, NotAStudentError, LOGIN_TTL_MINUTES,
} from './auth.ts';
import { isValidDanishPhone, isValidDanishPlate, isValidTime } from './validate.ts';
import { areaConfigFromEnv, registerParking } from './parking.ts';
import { mailerFromEnv, magicLinkEmail } from './mail.ts';
import { configureVapid, saveSubscription, sendToUser, parkSuccessPush, parkFailurePush } from './push.ts';
import { verificationState, VERIFY_DAYS } from './verification.ts';
import { loginPage, dashboard, adminPage, page } from './views.ts';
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

if (!pushOn) console.warn('VAPID keys absent — push notifications disabled');

const app = new Hono();

const dec = (v: string | null) => (v ? decrypt(v, key) : null);
const me = (c: { req: { raw: Request } }) => sessionUser(db, getCookie(c as never, COOKIE));

function schedFor(userId: number) {
  return db.prepare('SELECT hour, minute, enabled FROM schedules WHERE user_id = ?').get(userId) as
    | { hour: number; minute: number; enabled: number }
    | undefined;
}

app.get('/', (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const flash = c.req.query('ok') ?? undefined;
  return c.html(
    dashboard({
      email: u.email,
      plate: dec(u.plate_enc),
      phone: dec(u.phone_enc),
      schedule: schedFor(u.id) ?? null,
      state: u.state as 'ok' | 'grace',
      lastVerifiedAt: u.last_verified_at,
      pushConfigured: pushOn,
      flash,
    }),
  );
});

app.get('/login', (c) => c.html(loginPage(c.req.query('sent') ? undefined : undefined)));

app.post('/login', async (c) => {
  const form = await c.req.parseBody();
  const email = String(form.email ?? '');
  let token: string;
  try {
    token = createLoginToken(db, email);
  } catch (e) {
    if (e instanceof NotAStudentError) {
      return c.html(loginPage(undefined, 'Kun adresser der ender på @student.aau.dk kan bruges.'));
    }
    throw e;
  }
  const link = `${BASE_URL}/auth?token=${encodeURIComponent(token)}`;
  const { subject, text } = magicLinkEmail(link, LOGIN_TTL_MINUTES);
  try {
    await mailer(email.trim().toLowerCase(), subject, text);
  } catch (e) {
    console.error('mail send failed:', (e as Error).message);
    return c.html(loginPage(undefined, 'Kunne ikke sende mailen lige nu. Prøv igen om lidt.'));
  }
  // Same response whether or not the address exists — no account enumeration.
  return c.html(loginPage(`Vi har sendt et link til ${email}. Det virker i ${LOGIN_TTL_MINUTES} minutter.`));
});

app.get('/auth', (c) => {
  const token = c.req.query('token');
  if (!token) return c.redirect('/login');
  const r = consumeLoginToken(db, token);
  if (!r.ok) {
    const msg = { invalid: 'Linket er ugyldigt.', expired: 'Linket er udløbet.', used: 'Linket er allerede brugt.' }[r.reason];
    return c.html(loginPage(undefined, `${msg} Bed om et nyt herunder.`));
  }
  setCookie(c, COOKIE, r.session, {
    httpOnly: true, secure: SECURE, sameSite: 'Lax', path: '/',
    maxAge: Math.floor((VERIFY_DAYS + 30) * 86_400),
  });
  return c.redirect('/');
});

app.post('/reverify', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const token = createLoginToken(db, u.email);
  const { subject, text } = magicLinkEmail(`${BASE_URL}/auth?token=${encodeURIComponent(token)}`, LOGIN_TTL_MINUTES);
  try {
    await mailer(u.email, subject, text);
  } catch (e) {
    console.error('reverify mail failed:', (e as Error).message);
  }
  return c.redirect('/?ok=' + encodeURIComponent('Vi har sendt et nyt link til din studiemail.'));
});

app.post('/vehicle', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const f = await c.req.parseBody();
  const plate = String(f.plate ?? '').trim().toUpperCase();
  const phone = String(f.phone ?? '').trim();
  if (!isValidDanishPlate(plate) || !isValidDanishPhone(phone)) {
    return c.html(page('Fejl', `<h1>Ugyldige oplysninger</h1>
      <p>Nummerpladen skal være 2–10 tegn, og telefonnummeret præcis 8 cifre uden +45.</p>
      <p><a href="/">Tilbage</a></p>`));
  }
  db.prepare('UPDATE users SET plate_enc = ?, phone_enc = ? WHERE id = ?')
    .run(encrypt(plate, key), encrypt(phone, key), u.id);
  return c.redirect('/?ok=' + encodeURIComponent('Gemt.'));
});

app.post('/schedule', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const f = await c.req.parseBody();
  const [h, m] = String(f.time ?? '').split(':').map(Number);
  if (h === undefined || m === undefined || !isValidTime(h, m)) {
    return c.redirect('/?ok=' + encodeURIComponent('Ugyldigt tidspunkt.'));
  }
  db.prepare(
    `INSERT INTO schedules (user_id, hour, minute, enabled) VALUES (?, ?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET hour = excluded.hour, minute = excluded.minute, enabled = 1`,
  ).run(u.id, h, m);
  return c.redirect('/?ok=' + encodeURIComponent('Tidspunkt gemt.'));
});

app.post('/schedule/disable', (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  db.prepare('UPDATE schedules SET enabled = 0 WHERE user_id = ?').run(u.id);
  return c.redirect('/?ok=' + encodeURIComponent('Automatisk parkering slået fra.'));
});

app.post('/park', async (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  const plate = dec(u.plate_enc);
  const phone = dec(u.phone_enc);
  if (!plate || !phone) return c.redirect('/');
  if (isRateLimited(db, u.id)) {
    return c.redirect('/?ok=' + encodeURIComponent('Du kan kun parkere 3 gange i timen. Prøv igen senere.'));
  }
  const r = await registerParking(plate, phone, area);
  logPark(db, u.id, 'manual', r.ok, r.ok ? null : r.detail);
  if (pushOn) {
    await sendToUser(db, u.id, r.ok ? parkSuccessPush(plate, area.durationMinutes / 60) : parkFailurePush(plate));
  }
  return c.redirect(
    '/?ok=' + encodeURIComponent(r.ok ? 'Parkering registreret. Tjek din SMS.' : 'Parkeringen mislykkedes. Prøv igen om lidt.'),
  );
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

app.get('/admin', (c) => {
  const u = me(c);
  if (!u) return c.redirect('/login');
  if (!isAdmin(u.email)) return c.text('Ikke tilladt', 403);
  const users = db.prepare('SELECT * FROM users ORDER BY id').all() as Record<string, never>[];
  const rows = users.map((raw) => {
    const r = raw as unknown as {
      id: number; email: string; plate_enc: string | null; phone_enc: string | null;
      discord_id: string | null; last_verified_at: number;
    };
    const s = schedFor(r.id);
    const stats = db
      .prepare('SELECT COUNT(*) n, MAX(at) last FROM park_log WHERE user_id = ?')
      .get(r.id) as { n: number; last: number | null };
    return {
      id: r.id,
      email: r.email,
      plate: dec(r.plate_enc) ?? '—',
      phone: dec(r.phone_enc) ?? '—',
      discord_id: r.discord_id,
      sched: s?.enabled ? `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}` : '—',
      state: verificationState(r.last_verified_at),
      parks: stats.n,
      lastPark: stats.last ? new Date(stats.last).toISOString().slice(0, 16).replace('T', ' ') : '—',
    };
  });
  return c.html(adminPage(rows));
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
    200, { 'content-type': 'image/svg+xml' },
  ));

app.get('/sw.js', (c) =>
  c.body(SERVICE_WORKER, 200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }));

app.get('/push.js', (c) =>
  c.body(PUSH_CLIENT, 200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }));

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

/**
 * Nothing here requests permission on load. iOS is handled first because it
 * cannot subscribe at all until the site is installed to the Home Screen.
 */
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
  html('<p class="mut">Beder om tilladelse…</p>');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    html('<p class="mut">Du sagde nej til notifikationer. Du kan slå dem til i browserens indstillinger for denne side.</p>');
    return;
  }
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const { key } = await (await fetch('/api/push/key')).json();
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) });
  const res = await fetch('/api/push/subscribe', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sub),
  });
  html(res.ok ? '<p class="mut">✓ Notifikationer er slået til.</p>'
              : '<p class="mut">Noget gik galt. Prøv igen.</p>');
}

if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
  if (isIOS && !installed) {
    html('<p class="mut">På iPhone og iPad skal siden først lægges på hjemmeskærmen:</p>' +
         '<p class="mut">Tryk på <strong>Del</strong> nederst i Safari → <strong>Føj til hjemmeskærm</strong>. ' +
         'Åbn derefter siden derfra, og kom tilbage hertil for at slå notifikationer til.</p>');
  } else {
    html('<p class="mut">Din browser understøtter ikke notifikationer.</p>');
  }
} else if (Notification.permission === 'granted') {
  html('<p class="mut">✓ Notifikationer er slået til.</p>');
} else if (Notification.permission === 'denied') {
  html('<p class="mut">Notifikationer er blokeret for denne side. Slå dem til i browserens indstillinger, hvis du vil bruge dem.</p>');
} else {
  const b = document.createElement('button');
  b.textContent = 'Slå notifikationer til';
  b.onclick = subscribe;
  box.innerHTML = '';
  box.appendChild(b);
}
`;

setInterval(() => purgeExpired(db), 6 * 3600_000).unref?.();
startScheduler(db, key, area, pushOn);

serve({ fetch: app.fetch, port: PORT }, (i) => console.log(`parkering on :${i.port} (${BASE_URL})`));
