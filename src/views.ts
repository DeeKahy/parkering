import { VERIFY_DAYS, GRACE_DAYS, graceDaysLeft } from './verification.ts';

export function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

const STYLE = `
:root{--bg:#fff;--fg:#16181d;--mut:#5c6370;--line:#e3e6ea;--acc:#1f6feb;--bad:#c0362c;--ok:#1a7f47;--card:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e6e8eb;--mut:#9aa3ad;--line:#272b33;--acc:#589bff;--bad:#ff6b5e;--ok:#4ade80;--card:#161920}}
*{box-sizing:border-box}
body{margin:0;padding:1.25rem;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:34rem;margin:0 auto}
h1{font-size:1.35rem;margin:.2rem 0 1rem}h2{font-size:1.05rem;margin:1.5rem 0 .5rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem;margin:.75rem 0}
label{display:block;font-size:.85rem;color:var(--mut);margin:.6rem 0 .2rem}
input,select{width:100%;padding:.6rem;font-size:1rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
button{width:100%;padding:.7rem;font-size:1rem;font-weight:600;border:0;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer;margin-top:.75rem}
button.sec{background:transparent;color:var(--fg);border:1px solid var(--line)}
.mut{color:var(--mut);font-size:.85rem}
.warn{border-left:3px solid var(--bad);padding-left:.75rem}
.notice{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--acc);border-radius:8px;padding:.8rem;font-size:.88rem}
table{width:100%;border-collapse:collapse;font-size:.82rem}
td,th{text-align:left;padding:.4rem .3rem;border-bottom:1px solid var(--line);white-space:nowrap}
.wrap{overflow-x:auto}
a{color:var(--acc)}
.step{display:flex;gap:.6rem;align-items:baseline}
.num{flex:0 0 1.5rem;height:1.5rem;border-radius:50%;background:var(--acc);color:#fff;display:grid;place-items:center;font-size:.8rem;font-weight:700}
`;

export function page(title: string, body: string, opts: { head?: string } = {}): string {
  return `<!doctype html><html lang="da"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#1f6feb">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>${esc(title)}</title><style>${STYLE}</style>${opts.head ?? ''}
</head><body><main>${body}</main></body></html>`;
}

/**
 * Shown before anyone types an address. The operator sees every field stored
 * here, and students are told so plainly rather than in a buried policy.
 */
export const DISCLOSURE = `
<div class="notice">
  <strong>Læs dette før du opretter dig</strong>
  <p style="margin:.5rem 0 0">
    Administratoren af denne side kan se <strong>alt</strong> hvad der er gemt om dig:
    din e-mailadresse, dit telefonnummer, din nummerplade, og hvornår du har
    registreret parkering. Det er nødvendigt for at kunne drive og administrere
    tjenesten og hjælpe dig, hvis noget går galt.
  </p>
  <p style="margin:.5rem 0 0">
    Hvis universitetet eller parkeringsselskabet beder om oplysninger, bliver de
    udleveret. Opret dig kun, hvis det er i orden med dig.
  </p>
</div>`;

export function loginPage(msg?: string, error?: string): string {
  return page(
    'Log ind — parkering',
    `<h1>Parkering</h1>
     ${error ? `<div class="card warn">${esc(error)}</div>` : ''}
     ${msg ? `<div class="card">${esc(msg)}</div>` : ''}
     <div class="card">
       <form method="post" action="/login">
         <label for="email">Din studiemail</label>
         <input id="email" name="email" type="email" required autocapitalize="off"
                autocomplete="email" placeholder="abc22@student.aau.dk" inputmode="email">
         <p class="mut">Kun adresser på <code>student.aau.dk</code>. Du får et link — ingen adgangskode.</p>
         <button type="submit">Send login-link</button>
       </form>
     </div>
     ${DISCLOSURE}
     <p class="mut">Du skal bekræfte din studiemail igen hver ${VERIFY_DAYS}. dag.</p>`,
  );
}

export function dashboard(o: {
  email: string;
  plate: string | null;
  phone: string | null;
  schedule: { hour: number; minute: number; enabled: number } | null;
  state: 'ok' | 'grace';
  lastVerifiedAt: number;
  pushConfigured: boolean;
  flash?: string;
}): string {
  const t = (n: number) => String(n).padStart(2, '0');
  const graceBanner =
    o.state === 'grace'
      ? `<div class="card warn"><strong>Bekræft din studiemail</strong>
         <p class="mut" style="margin:.4rem 0 0">Din bekræftelse er udløbet. Automatisk parkering
         stopper om ${graceDaysLeft(o.lastVerifiedAt)} dage, hvis du ikke logger ind igen.</p>
         <form method="post" action="/reverify"><button type="submit">Send nyt link</button></form></div>`
      : '';

  if (!o.plate || !o.phone) {
    return page(
      'Kom i gang — parkering',
      `<h1>Kom i gang</h1>${graceBanner}
       ${o.flash ? `<div class="card">${esc(o.flash)}</div>` : ''}
       <div class="card">
         <div class="step"><span class="num">1</span><div>
           <strong>Bil og telefon</strong>
           <p class="mut" style="margin:.2rem 0 0">Gemmes krypteret. Bruges kun til at registrere din parkering.</p>
         </div></div>
         <form method="post" action="/vehicle">
           <label for="plate">Nummerplade</label>
           <input id="plate" name="plate" required autocapitalize="characters" placeholder="AB12345">
           <label for="phone">Telefonnummer (8 cifre, uden +45)</label>
           <input id="phone" name="phone" required inputmode="numeric" pattern="[0-9]{8}" placeholder="12345678">
           <button type="submit">Gem og fortsæt</button>
         </form>
       </div>
       <p class="mut">Trin 2 og 3 (fast tidspunkt og notifikationer) kommer bagefter.</p>`,
    );
  }

  const sched = o.schedule?.enabled
    ? `<p>Automatisk parkering hver hverdag kl. <strong>${t(o.schedule.hour)}:${t(o.schedule.minute)}</strong>.</p>
       <form method="post" action="/schedule/disable"><button class="sec" type="submit">Slå fra</button></form>`
    : `<p class="mut">Ingen automatisk parkering. Vælg et tidspunkt, så sker det af sig selv på hverdage.</p>`;

  return page(
    'Parkering',
    `<h1>Parkering</h1>${graceBanner}
     ${o.flash ? `<div class="card">${esc(o.flash)}</div>` : ''}
     <div class="card">
       <p><strong>${esc(o.plate)}</strong> · +45 ${esc(o.phone)}</p>
       <form method="post" action="/park"><button type="submit">Parkér nu (10 timer)</button></form>
       <p class="mut">Højst 3 gange i timen.</p>
     </div>
     <div class="card">
       <h2 style="margin-top:0">Fast tidspunkt</h2>
       ${sched}
       <form method="post" action="/schedule">
         <label for="time">Tidspunkt på hverdage</label>
         <input id="time" name="time" type="time" required
                value="${o.schedule ? `${t(o.schedule.hour)}:${t(o.schedule.minute)}` : '07:30'}">
         <button type="submit">Gem tidspunkt</button>
       </form>
     </div>
     ${notificationCard(o.pushConfigured)}
     <div class="card">
       <p class="mut">Logget ind som ${esc(o.email)}. Bekræftes igen hver ${VERIFY_DAYS}. dag
       (${GRACE_DAYS} dages frist hvis du glemmer det).</p>
       <form method="post" action="/logout"><button class="sec" type="submit">Log ud</button></form>
     </div>
     ${DISCLOSURE}`,
  );
}

/**
 * Permission is never requested on load — the button below is the only trigger.
 * iOS additionally refuses push unless the site is on the Home Screen, so that
 * case swaps the button for install instructions.
 */
function notificationCard(pushConfigured: boolean): string {
  if (!pushConfigured) {
    return `<div class="card"><h2 style="margin-top:0">Notifikationer</h2>
      <p class="mut">Ikke aktiveret på serveren endnu.</p></div>`;
  }
  return `<div class="card" id="notif">
    <h2 style="margin-top:0">Notifikationer</h2>
    <p class="mut">Få besked når din parkering er registreret — og hvis den mislykkes,
    så du kan nå at gøre noget ved det. Også en påmindelse når din studiemail skal bekræftes igen.</p>
    <div id="notif-body"><p class="mut">Indlæser…</p></div>
  </div>
  <script type="module" src="/push.js"></script>`;
}

export function adminPage(rows: {
  id: number;
  email: string;
  plate: string;
  phone: string;
  discord_id: string | null;
  sched: string;
  state: string;
  parks: number;
  lastPark: string;
}[]): string {
  const body = rows
    .map(
      (r) => `<tr><td>${r.id}</td><td>${esc(r.email)}</td><td>${esc(r.plate)}</td>
      <td>${esc(r.phone)}</td><td>${esc(r.sched)}</td><td>${esc(r.state)}</td>
      <td>${r.parks}</td><td>${esc(r.lastPark)}</td><td>${esc(r.discord_id ?? '—')}</td></tr>`,
    )
    .join('');
  return page(
    'Admin — parkering',
    `<h1>Admin</h1>
     <p class="mut">${rows.length} brugere. Telefonnumre og plader er dekrypteret her.</p>
     <div class="card wrap"><table>
       <tr><th>#</th><th>E-mail</th><th>Plade</th><th>Telefon</th><th>Plan</th>
           <th>Status</th><th>Parkeringer</th><th>Sidst</th><th>Discord</th></tr>
       ${body || '<tr><td colspan="9">Ingen brugere endnu.</td></tr>'}
     </table></div>
     <p class="mut"><a href="/">Tilbage</a></p>`,
  );
}
