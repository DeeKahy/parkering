import { VERIFY_DAYS, GRACE_DAYS, graceDaysLeft } from './verification.ts';
import { WEEKDAYS, type Slot } from './db.ts';
import { loadChangelog, type Entry } from './changelog.ts';

const CHANGES = loadChangelog();

const CPH = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Copenhagen",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
});

/**
 * Admin timestamps in Copenhagen time, which is the timezone people actually
 * set their schedules in. This used to be toISOString(), which renders UTC and
 * so read two hours slow all summer.
 */
export function formatCopenhagen(t: number | null): string {
  return t ? CPH.format(t).replace(",", "") : "-";
}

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
button:disabled{opacity:.45;cursor:not-allowed}
.mut{color:var(--mut);font-size:.85rem}
.warn{border-left:3px solid var(--bad)}
.notice{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--acc);border-radius:8px;padding:.8rem;font-size:.88rem}
table{width:100%;border-collapse:collapse;font-size:.82rem}
td,th{text-align:left;padding:.4rem .35rem;border-bottom:1px solid var(--line);white-space:nowrap}
th{color:var(--mut);font-weight:600}
.wrap{overflow-x:auto}
a{color:var(--acc)}
.day{display:grid;grid-template-columns:1.4rem 6rem 1fr;gap:.5rem;align-items:center;padding:.35rem 0;border-bottom:1px solid var(--line)}
.day:last-child{border-bottom:0}
.day input[type=checkbox]{width:1.1rem;height:1.1rem;margin:0}
.day input[type=time]{padding:.35rem}
.day.off input[type=time]{opacity:.4}
.pill{display:inline-block;padding:.1rem .45rem;border-radius:999px;font-size:.75rem;border:1px solid var(--line)}
.pill.ok{color:var(--ok);border-color:var(--ok)}.pill.grace{color:var(--bad);border-color:var(--bad)}
.step{display:flex;gap:.6rem;align-items:baseline}
.news{display:flex;justify-content:space-between;gap:.5rem;align-items:center;text-decoration:none;color:var(--fg);background:var(--card);border:1px solid var(--line);border-left:3px solid var(--acc);border-radius:8px;padding:.55rem .8rem;margin:0 0 .75rem;font-size:.9rem}
.news:hover{border-color:var(--acc)}.news .more{color:var(--acc);white-space:nowrap}
.num{flex:0 0 1.5rem;height:1.5rem;border-radius:50%;background:var(--acc);color:#fff;display:grid;place-items:center;font-size:.8rem;font-weight:700}
`;

/** The newest changelog title, linking to the full list. Empty if there is none. */
function newsBanner(changes: Entry[] = CHANGES): string {
  const latest = changes[0];
  if (!latest) return '';
  return `<a class="news" href="/changelog"><span><strong>New:</strong> ${esc(latest.title)}</span><span class="more">Read more</span></a>`;
}

export function page(title: string, body: string, wide = false, news = true): string {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#1f6feb">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>${esc(title)}</title><style>${STYLE}</style>
</head><body><main${wide ? ' class="wide"' : ''}>${news ? newsBanner() : ''}${body}</main></body></html>`;
}

/**
 * Shown before anyone types an address. The operator can see every field stored
 * here, and students are told so plainly rather than in a buried policy.
 */
export const DISCLOSURE = `
<div class="notice">
  <strong>Read this before you sign up</strong>
  <p style="margin:.5rem 0 0">
    This site is run by a fellow student, and after I finish at uni, by whoever
    takes it over (please apply, I'm done soon). It has nothing to do with AAU
    or APCOA officially. Questions or problems: LKAHN@student.aau.dk.
  </p>
  <p style="margin:.5rem 0 0">
    <strong>What I store:</strong> your student email, phone number, number plate,
    weekly schedule, and a log of every time parking was registered for you. I can
    see all of it. I need it to run the service and to help you when something
    breaks. Your phone number and plate are encrypted in the database, but I hold
    the keys, so that only protects your data if someone steals the server or a
    backup. It doesn't hide anything from me.
  </p>
  <p style="margin:.5rem 0 0">
    <strong>Who else gets it:</strong> every time parking is registered, your plate
    and phone number go to APCOA, the parking company, plus your receipt email if
    receipts are on. That's how the permit gets made, and their own terms and
    privacy policy apply. Apart from that, I only share your info if the law makes
    me, or to sort out a disagreement about your own parking. I don't sell it or
    use it for anything else. Pinky promise I won't do weird stuff with it.
  </p>
  <p style="margin:.5rem 0 0">
    <strong>You're still the driver:</strong> check your receipts. If a registration
    fails, the fine goes to you, not me. Don't assume it worked just because it
    usually does.
  </p>
  <p style="margin:.5rem 0 0">
    <strong>Getting your data deleted:</strong> your data stays until you ask me to
    remove it. To get it gone, email me at LKAHN@student.aau.dk from the email
    address on your account, or text me at +45 53 33 35 76 from the phone number on
    your account, and I'll delete everything.
  </p>
</div>`;

export function loginPage(error?: string): string {
  return page(
    'Sign in - Parking',
    `<h1>Parking</h1>
     ${error ? `<div class="card warn">${esc(error)}</div>` : ''}
     <div class="card">
       <form method="post" action="/login">
         <label for="email">Your student email</label>
         <input id="email" name="email" type="email" required autocapitalize="off"
                autocomplete="email" placeholder="abc22@student.aau.dk" inputmode="email">
         <p class="mut">Only <code>student.aau.dk</code> addresses. You get a link, no password.</p>
         <button type="submit">Send sign-in link</button>
       </form>
     </div>
     ${DISCLOSURE}
     <p class="mut">You confirm your student email again every ${VERIFY_DAYS} days.</p>`,
  );
}

/**
 * After a link is sent there is no email field to retype into. Resending is a
 * separate button that stays disabled for a cooldown, because every extra
 * request burns a send from the mail quota and invites people to sit clicking.
 * The server enforces its own cap regardless of what this page allows.
 */
export function linkSentPage(email: string, cooldownSeconds: number): string {
  return page(
    'Check your email - Parking',
    `<h1>Check your email</h1>
     <div class="card">
       <p>We sent a sign-in link to <strong>${esc(email)}</strong>.
       It works for 15 minutes and can only be used once.</p>
       <p class="mut">Open the email and press <strong>Sign in</strong>. If it is not there in a
       minute, check your spam folder before asking for another one.</p>
     </div>
     <div class="card">
       <form method="post" action="/login">
         <input type="hidden" name="email" value="${esc(email)}">
         <button id="again" type="submit" disabled>Send another link (<span id="left">${cooldownSeconds}</span>s)</button>
       </form>
       <p class="mut">Asking for a new link makes the previous one stop working.</p>
     </div>
     <script>
       (function () {
         var left = ${cooldownSeconds};
         var btn = document.getElementById('again');
         var span = document.getElementById('left');
         var t = setInterval(function () {
           left--;
           if (left <= 0) {
             clearInterval(t);
             btn.disabled = false;
             btn.textContent = 'Send another link';
           } else {
             span.textContent = left;
           }
         }, 1000);
       })();
     </script>`,
  );
}

/**
 * The landing page for a sign-in link. Deliberately a form: mail scanners fetch
 * the URL to check it, and if that GET signed you in it would spend the token
 * before you ever clicked. The button below is what actually signs you in.
 */
export function confirmPage(token: string, email: string): string {
  return page(
    'Confirm sign-in - Parking',
    `<h1>Sign in</h1>
     <div class="card">
       <p>You are about to sign in as <strong>${esc(email)}</strong>.</p>
       <form method="post" action="/auth">
         <input type="hidden" name="token" value="${esc(token)}">
         <button type="submit">Sign in</button>
       </form>
       <p class="mut">This link can only be used once.</p>
     </div>`,
  );
}

function dayPicker(slots: Slot[]): string {
  const rows = WEEKDAYS.map((name, i) => {
    const daySlots = slots.filter(s => s.weekday === i);
    const on = daySlots.length > 0;

    const times = on
      ? daySlots.map(s =>
          `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`)
      : ['07:30'];

    return `<div class="day${on ? '' : ' off'}">
      <input type="checkbox" id="d${i}" name="day" value="${i}"
        ${on ? 'checked' : ''}
        onchange="this.closest('.day').classList.toggle('off', !this.checked)">

      <label for="d${i}" style="margin:0">${name}</label>

      <div>
        <div class="times">
          ${times.map(time => `
            <div class="slot">
              <input type="time" name="time${i}" value="${time}" required>
              <button type="button" class="sec"
                onclick="this.parentElement.remove()">Remove</button>
            </div>
          `).join('')}
        </div>

        <button type="button" class="sec" onclick="
          const container = this.previousElementSibling;
          container.insertAdjacentHTML('beforeend',
            '<div class=&quot;slot&quot;>' +
            '<input type=&quot;time&quot; name=&quot;time${i}&quot; value=&quot;12:00&quot; required>' +
            '<button type=&quot;button&quot; class=&quot;sec&quot; onclick=&quot;this.parentElement.remove()&quot;>Remove</button>' +
            '</div>');
        ">+ Add time slot</button>
      </div>
    </div>`;
  }).join('');

  return `<form method="post" action="/schedule">${rows}
    <button type="submit">Save days and times</button>
    <p class="mut">Each day can have multiple time slots.</p>
  </form>`;
}

export function dashboard(o: {
  email: string;
  plate: string | null;
  phone: string | null;
  receiptOn: boolean;
  receiptTo: string | null;
  slots: Slot[];
  state: 'ok' | 'grace';
  lastVerifiedAt: number;
  pushConfigured: boolean;
  isAdmin: boolean;
  flash?: string;
}): string {
  const graceBanner =
    o.state === 'grace'
      ? `<div class="card warn"><strong>Confirm your student email</strong>
         <p class="mut" style="margin:.4rem 0 0">Your confirmation has expired. Automatic parking
         stops in ${graceDaysLeft(o.lastVerifiedAt)} days unless you sign in again.</p>
         <form method="post" action="/reverify"><button type="submit">Send a new link</button></form></div>`
      : '';

  if (!o.plate || !o.phone) {
    return page(
      'Get started - Parking',
      `<h1>Get started</h1>${graceBanner}
       ${o.flash ? `<div class="card">${esc(o.flash)}</div>` : ''}
       <div class="card">
         <div class="step"><span class="num">1</span><div>
           <strong>Car and phone</strong>
           <p class="mut" style="margin:.2rem 0 0">Stored encrypted. Used only to register your parking.</p>
         </div></div>
         <form method="post" action="/vehicle">
           <label for="plate">Number plate</label>
           <input id="plate" name="plate" required autocapitalize="characters" placeholder="AB12345">
           <label for="phone">Phone number (8 digits, no country code)</label>
           <input id="phone" name="phone" required inputmode="numeric" pattern="[0-9]{8}" placeholder="12345678">
           <button type="submit">Save and continue</button>
         </form>
       </div>
       <p class="mut">Next you pick days, times and notifications.</p>`,
    );
  }

  const active = o.slots.length
    ? `<p>Parking automatically: <strong>${o.slots.map((s) => `${WEEKDAYS[s.weekday]!.slice(0, 3)} ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`).join(', ')}</strong></p>`
    : `<p class="mut">No days selected, so nothing happens automatically.</p>`;

  return page(
    'Parking',
    `<h1>Parking</h1>${graceBanner}
     ${o.flash ? `<div class="card">${esc(o.flash)}</div>` : ''}
     <div class="card">
       <p><strong>${esc(o.plate)}</strong> &middot; +45 ${esc(o.phone)}</p>
       <form method="post" action="/park"><button type="submit">Park now (10 hours)</button></form>
       <p class="mut">Maximum 3 times per hour.</p>
       <details><summary class="mut">Change car or phone</summary>
         <form method="post" action="/vehicle">
           <label for="plate2">Number plate</label>
           <input id="plate2" name="plate" required value="${esc(o.plate)}" autocapitalize="characters">
           <label for="phone2">Phone number</label>
           <input id="phone2" name="phone" required value="${esc(o.phone)}" inputmode="numeric" pattern="[0-9]{8}">
           <button class="sec" type="submit">Save</button>
         </form>
       </details>
     </div>
     ${receiptCard(o.email, o.receiptOn, o.receiptTo)}
     <div class="card">
       <h2 style="margin-top:0">Days and times</h2>
       ${active}
       ${dayPicker(o.slots)}
     </div>
     ${notificationCard(o.pushConfigured)}
     <div class="card">
       <p class="mut">Signed in as ${esc(o.email)}. Confirmed again every ${VERIFY_DAYS} days,
       with ${GRACE_DAYS} days of grace if you forget.</p>
       ${o.isAdmin ? '<p class="mut"><a href="/admin">Admin panel</a></p>' : ''}
       <form method="post" action="/logout"><button class="sec" type="submit">Sign out</button></form>
     </div>
     ${DISCLOSURE}`,
  );
}

/**
 * The receipt comes from APCOA, not from this site: it is APCOA's own record
 * that the permit exists, which is the point of recommending it.
 */
function receiptCard(studentEmail: string, on: boolean, to: string | null): string {
  return `<div class="card">
    <h2 style="margin-top:0">Receipt from APCOA</h2>
    <p class="mut">APCOA, the parking company, can email you a receipt every time your car is
    registered. It is their own confirmation that the permit exists.</p>
    <form method="post" action="/receipt">
      <div class="day" style="grid-template-columns:1.4rem 1fr;border:0">
        <input type="checkbox" id="receipt" name="receipt" ${on ? 'checked' : ''}>
        <label for="receipt" style="margin:0;color:var(--fg);font-size:1rem">Email me APCOA's receipt (recommended)</label>
      </div>
      <label for="receipt_to">Send receipts to</label>
      <input id="receipt_to" name="receipt_to" type="email" value="${esc(to ?? '')}" placeholder="${esc(studentEmail)}">
      <p class="mut" style="margin:.3rem 0 0">Leave empty to use your student email. Whichever address
      you use is given to APCOA.</p>
      <button class="sec" type="submit">Save</button>
    </form>
  </div>`;
}

/**
 * Permission is never requested on load; the button below is the only trigger.
 * iOS additionally refuses push unless the site is on the Home Screen, so that
 * case swaps the button for install instructions.
 */
function notificationCard(pushConfigured: boolean): string {
  if (!pushConfigured) {
    return `<div class="card"><h2 style="margin-top:0">Notifications</h2>
      <p class="mut">Not enabled on the server yet.</p></div>`;
  }
  return `<div class="card" id="notif">
    <h2 style="margin-top:0">Notifications</h2>
    <p class="mut">Get told when your parking is registered, and when it fails, so you have
    time to do something about it. Also a reminder when your student email needs confirming.</p>
    <div id="notif-body"><p class="mut">Loading...</p></div>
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
        <td>${r.parks}${r.fails ? ` <span style="color:var(--bad)">(${r.fails} failed)</span>` : ''}</td>
        <td>${esc(r.lastPark)}</td><td>${r.pushSubs}</td>
        <td>${esc(r.verifiedAt)}</td><td>${esc(r.createdAt)}</td><td>${esc(r.discord_id ?? '-')}</td>
      </tr>`,
    )
    .join('');

  const log = o.recent
    .map(
      (l) => `<tr><td>${esc(l.at)}</td><td>${esc(l.email)}</td><td>${esc(l.trigger)}</td>
        <td>${l.ok ? '<span class="pill ok">ok</span>' : '<span class="pill grace">failed</span>'}</td>
        <td style="white-space:normal">${esc(l.detail ?? '')}</td></tr>`,
    )
    .join('');

  return page(
    'Admin - Parking',
    `<h1>Admin panel</h1>
     ${o.flash ? `<div class="card">${esc(o.flash)}</div>` : ''}
     ${o.dryRun ? '<div class="card warn"><strong>DRY RUN ACTIVE</strong>: no real requests are being sent to the parking API.</div>' : ''}

     <div class="card">
       <h2 style="margin-top:0">Parking API usage</h2>
       <p>Last hour: <strong>${o.stats.lastHour}</strong> / ${o.stats.maxHour}
          &middot; last 24h: <strong>${o.stats.lastDay}</strong> / ${o.stats.maxDay}
          &middot; queued: <strong>${o.stats.queued}</strong></p>
       <p class="mut">Every call goes through one queue with at least ${o.stats.spacingMs / 1000}
       seconds between them. If a ceiling is hit the rest are skipped, so a burst can never go out.</p>
     </div>

     <div class="card">
       <h2 style="margin-top:0">Park everyone now</h2>
       <p class="mut">Queues everyone with a car and phone saved, one at a time,
       ${o.stats.spacingMs / 1000} seconds apart. ${o.rows.length} users takes about
       ${Math.ceil((o.rows.length * o.stats.spacingMs) / 60000)} minute(s).
       Each user still counts against their own limit of 3 per hour.</p>
       <form method="post" action="/admin/park-all"
             onsubmit="return confirm('Park all ${o.rows.length} users now?')">
         <button class="danger" type="submit">Park everyone</button>
       </form>
     </div>

     <div class="card wrap">
       <h2 style="margin-top:0">Users (${o.rows.length})</h2>
       <table>
         <tr><th>#</th><th>Email</th><th>Plate</th><th>Phone</th><th>Days</th><th>Status</th>
             <th>Parkings</th><th>Last</th><th>Push</th><th>Confirmed</th><th>Created</th><th>Discord</th></tr>
         ${rows || '<tr><td colspan="12">No users yet.</td></tr>'}
       </table>
     </div>

     <div class="card wrap">
       <h2 style="margin-top:0">Recent parkings</h2>
       <table>
         <tr><th>Time</th><th>User</th><th>Trigger</th><th>Result</th><th>Detail</th></tr>
         ${log || '<tr><td colspan="5">Nothing yet.</td></tr>'}
       </table>
     </div>
     <p class="mut"><a href="/">Back to your own page</a></p>`,
    true,
  );
}

export function changelogPage(changes: Entry[] = CHANGES): string {
  const entries = changes.map((e) => `<div class="card">
    <h2 style="margin-top:0">${esc(e.title)}</h2>
    ${e.blocks.map((b) => b.kind === 'p'
      ? `<p>${esc(b.text)}</p>`
      : `<ul>${b.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`).join('')}
  </div>`).join('');
  return page(
    'Changes - Parking',
    `<p><a href="/">Back</a></p>
     <h1>What's changed</h1>
     ${entries || '<p class="mut">Nothing yet.</p>'}`,
    false,
    false,
  );
}
