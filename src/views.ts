import { VERIFY_DAYS, GRACE_DAYS, graceDaysLeft } from './verification.ts';
import { WEEKDAYS, type Slot } from './db.ts';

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
main{max-width:34rem;margin:0 auto}main.wide{max-width:72rem}
h1{font-size:1.35rem;margin:.2rem 0 1rem}h2{font-size:1.05rem;margin:1.5rem 0 .5rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem;margin:.75rem 0}
label{display:block;font-size:.85rem;color:var(--mut);margin:.6rem 0 .2rem}
input,select{width:100%;padding:.6rem;font-size:1rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
button{width:100%;padding:.7rem;font-size:1rem;font-weight:600;border:0;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer;margin-top:.75rem}
button.sec{background:transparent;color:var(--fg);border:1px solid var(--line)}
button.danger{background:var(--bad)}
.mut{color:var(--mut);font-size:.85rem}
.warn{border-left:3px solid var(--bad)}
.notice{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--acc);border-radius:8px;padding:.8rem;font-size:.88rem}
table{width:100%;border-collapse:collapse;font-size:.82rem}
td,th{text-align:left;padding:.4rem .35rem;border-bottom:1px solid var(--line);white-space:nowrap}
th{color:var(--mut);font-weight:600}
.wrap{overflow-x:auto}
a{color:var(--acc)}
.day{display:grid;grid-template-columns:1.4rem 5.5rem 1fr;gap:.5rem;align-items:center;padding:.35rem 0;border-bottom:1px solid var(--line)}
.day:last-child{border-bottom:0}
.day input[type=checkbox]{width:1.1rem;height:1.1rem;margin:0}
.day input[type=time]{padding:.35rem}
.day.off input[type=time]{opacity:.4}
.pill{display:inline-block;padding:.1rem .45rem;border-radius:999px;font-size:.75rem;border:1px solid var(--line)}
.pill.ok{color:var(--ok);border-color:var(--ok)}.pill.grace{color:var(--bad);border-color:var(--bad)}
.step{display:flex;gap:.6rem;align-items:baseline}
.num{flex:0 0 1.5rem;height:1.5rem;border-radius:50%;background:var(--acc);color:#fff;display:grid;place-items:center;font-size:.8rem;font-weight:700}
`;

export function page(title: string, body: string, wide = false): string {
  return `<!doctype html><html lang="da"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#1f6feb">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>${esc(title)}</title><style>${STYLE}</style>
</head><body><main${wide ? ' class="wide"' : ''}>${body}</main></body></html>`;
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

/**
 * The landing page for a magic link. Deliberately a form: mail scanners fetch
 * the URL to check it, and if that GET logged you in it would spend the token
 * before you ever clicked. The button below is what actually signs you in.
 */
export function confirmPage(token: string, email: string): string {
  return page(
    'Bekræft login — parkering',
    `<h1>Log ind</h1>
     <div class="card">
       <p>Du er ved at logge ind som <strong>${esc(email)}</strong>.</p>
       <form method="post" action="/auth">
         <input type="hidden" name="token" value="${esc(token)}">
         <button type="submit">Log ind</button>
       </form>
       <p class="mut">Linket kan kun bruges én gang.</p>
     </div>`,
  );
}

function dayPicker(slots: Slot[]): string {
  const by = new Map(slots.map((s) => [s.weekday, s]));
  const rows = WEEKDAYS.map((name, i) => {
    const s = by.get(i);
    const on = !!s;
    const time = s ? `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}` : '07:30';
    return `<div class="day${on ? '' : ' off'}">
      <input type="checkbox" id="d${i}" name="day" value="${i}" ${on ? 'checked' : ''}
             onchange="this.closest('.day').classList.toggle('off', !this.checked)">
      <label for="d${i}" style="margin:0">${name}</label>
      <input type="time" name="time${i}" value="${time}" aria-label="Tidspunkt ${name}">
    </div>`;
  }).join('');
  return `<form method="post" action="/schedule">${rows}
    <button type="submit">Gem dage og tidspunkter</button>
    <p class="mut">Fjern fluebenet for at slå en dag fra. Hver dag kan have sit eget tidspunkt.</p>
  </form>`;
}

export function dashboard(o: {
  email: string;
  plate: string | null;
  phone: string | null;
  slots: Slot[];
  state: 'ok' | 'grace';
  lastVerifiedAt: number;
  pushConfigured: boolean;
  isAdmin: boolean;
  flash?: string;
}): string {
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
       <p class="mut">Bagefter vælger du dage, tidspunkter og notifikationer.</p>`,
    );
  }

  const active = o.slots.length
    ? `<p>Parkerer automatisk: <strong>${o.slots.map((s) => `${WEEKDAYS[s.weekday]!.slice(0, 3)} ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`).join(', ')}</strong></p>`
    : `<p class="mut">Ingen dage valgt — der sker ikke noget automatisk.</p>`;

  return page(
    'Parkering',
    `<h1>Parkering</h1>${graceBanner}
     ${o.flash ? `<div class="card">${esc(o.flash)}</div>` : ''}
     <div class="card">
       <p><strong>${esc(o.plate)}</strong> · +45 ${esc(o.phone)}</p>
       <form method="post" action="/park"><button type="submit">Parkér nu (10 timer)</button></form>
       <p class="mut">Højst 3 gange i timen.</p>
       <details><summary class="mut">Ret bil eller telefon</summary>
         <form method="post" action="/vehicle">
           <label for="plate2">Nummerplade</label>
           <input id="plate2" name="plate" required value="${esc(o.plate)}" autocapitalize="characters">
           <label for="phone2">Telefonnummer</label>
           <input id="phone2" name="phone" required value="${esc(o.phone)}" inputmode="numeric" pattern="[0-9]{8}">
           <button class="sec" type="submit">Gem</button>
         </form>
       </details>
     </div>
     <div class="card">
       <h2 style="margin-top:0">Dage og tidspunkter</h2>
       ${active}
       ${dayPicker(o.slots)}
     </div>
     ${notificationCard(o.pushConfigured)}
     <div class="card">
       <p class="mut">Logget ind som ${esc(o.email)}. Bekræftes igen hver ${VERIFY_DAYS}. dag
       (${GRACE_DAYS} dages frist hvis du glemmer det).</p>
       ${o.isAdmin ? '<p class="mut"><a href="/admin">Adminpanel</a></p>' : ''}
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

/* ---------------- admin ---------------- */

export type AdminRow = {
  id: number; email: string; plate: string; phone: string; discord_id: string | null;
  days: string; state: string; parks: number; fails: number; lastPark: string; pushSubs: number;
  createdAt: string; verifiedAt: string;
};

export function adminPage(o: {
  rows: AdminRow[];
  recent: { at: string; email: string; trigger: string; ok: number; detail: string | null }[];
  stats: { lastHour: number; lastDay: number; maxHour: number; maxDay: number; spacingMs: number; queued: number };
  dryRun: boolean;
  flash?: string;
}): string {
  const rows = o.rows
    .map(
      (r) => `<tr>
        <td>${r.id}</td><td>${esc(r.email)}</td><td>${esc(r.plate)}</td><td>${esc(r.phone)}</td>
        <td>${esc(r.days)}</td>
        <td><span class="pill ${r.state === 'ok' ? 'ok' : 'grace'}">${esc(r.state)}</span></td>
        <td>${r.parks}${r.fails ? ` <span style="color:var(--bad)">(${r.fails} fejl)</span>` : ''}</td>
        <td>${esc(r.lastPark)}</td><td>${r.pushSubs}</td>
        <td>${esc(r.verifiedAt)}</td><td>${esc(r.createdAt)}</td><td>${esc(r.discord_id ?? '—')}</td>
      </tr>`,
    )
    .join('');

  const log = o.recent
    .map(
      (l) => `<tr><td>${esc(l.at)}</td><td>${esc(l.email)}</td><td>${esc(l.trigger)}</td>
        <td>${l.ok ? '<span class="pill ok">ok</span>' : '<span class="pill grace">fejl</span>'}</td>
        <td style="white-space:normal">${esc(l.detail ?? '')}</td></tr>`,
    )
    .join('');

  return page(
    'Admin — parkering',
    `<h1>Adminpanel</h1>
     ${o.flash ? `<div class="card">${esc(o.flash)}</div>` : ''}
     ${o.dryRun ? '<div class="card warn"><strong>TØRKØRSEL AKTIV</strong> — der sendes ingen rigtige forespørgsler til parkerings-API\'et.</div>' : ''}

     <div class="card">
       <h2 style="margin-top:0">Forbrug mod parkerings-API'et</h2>
       <p>Sidste time: <strong>${o.stats.lastHour}</strong> / ${o.stats.maxHour}
          &nbsp;·&nbsp; sidste døgn: <strong>${o.stats.lastDay}</strong> / ${o.stats.maxDay}
          &nbsp;·&nbsp; i kø: <strong>${o.stats.queued}</strong></p>
       <p class="mut">Alle kald går gennem én kø med mindst ${o.stats.spacingMs / 1000} sekunder
       mellem hver. Rammes loftet, springes resten over — der sendes aldrig en byge.</p>
     </div>

     <div class="card">
       <h2 style="margin-top:0">Parkér alle nu</h2>
       <p class="mut">Sætter alle med bil og telefon i kø, ét ad gangen med
       ${o.stats.spacingMs / 1000} sekunders mellemrum. ${o.rows.length} brugere tager ca.
       ${Math.ceil((o.rows.length * o.stats.spacingMs) / 60000)} minut(ter).
       Hver bruger tæller mod sin egen grænse på 3 i timen.</p>
       <form method="post" action="/admin/park-all"
             onsubmit="return confirm('Parkér alle ${o.rows.length} brugere nu?')">
         <button class="danger" type="submit">Parkér alle</button>
       </form>
     </div>

     <div class="card wrap">
       <h2 style="margin-top:0">Brugere (${o.rows.length})</h2>
       <table>
         <tr><th>#</th><th>E-mail</th><th>Plade</th><th>Telefon</th><th>Dage</th><th>Status</th>
             <th>Parkeringer</th><th>Sidst</th><th>Push</th><th>Bekræftet</th><th>Oprettet</th><th>Discord</th></tr>
         ${rows || '<tr><td colspan="12">Ingen brugere endnu.</td></tr>'}
       </table>
     </div>

     <div class="card wrap">
       <h2 style="margin-top:0">Seneste parkeringer</h2>
       <table>
         <tr><th>Tid</th><th>Bruger</th><th>Udløst af</th><th>Resultat</th><th>Detalje</th></tr>
         ${log || '<tr><td colspan="5">Ingen endnu.</td></tr>'}
       </table>
     </div>
     <p class="mut"><a href="/">Tilbage til din egen side</a></p>`,
    true,
  );
}
