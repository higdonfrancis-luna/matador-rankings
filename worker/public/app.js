// Matador Rankings screens: sign-in, clients, one client (locations, checks, results), proof.
//
// A client page is built once and then only its changing parts are updated, so a refresh
// never wipes what someone is typing or swaps a row out from under a click.

const app = document.getElementById('app');
const dlg = document.getElementById('evidence');
const signout = document.getElementById('signout');
const banner = document.getElementById('banner');
const toast = document.getElementById('toast');

let view = 0;       // bumps on every navigation; work started for an older view stops itself
let timer = null;   // the one refresh timer for the page on screen
let build = null;   // the server build this tab was loaded with
let stale = false;  // the server has been updated since then
let cur = null;     // the client on screen (see openClient)
let dlgUse = 0;     // bumps each time the pop-up window is reused
let saving = false; // a batch of sheets is being saved; the page stays where it is until the last one is done

class SignedOut extends Error {}

const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };
const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const pretty = canonical => canonical ? canonical.replaceAll(',', ', ') : 'the whole United States';
const MONTH = /^\d{4}-\d{2}$/;
const thisMonth = () => new Date().toLocaleString('en-CA', {timeZone: 'America/Chicago'}).slice(0, 7);
const monthName = k => new Date(k + '-15T12:00:00Z').toLocaleString('en-US', {month: 'long', year: 'numeric', timeZone: 'UTC'});
const shortMonth = k => new Date(k + '-15T12:00:00Z').toLocaleString('en-US', {month: 'short', timeZone: 'UTC'}) + ' ' + k.slice(2, 4);
const monthBefore = k => new Date(Date.UTC(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 2, 15)).toISOString().slice(0, 7);
const localTime = s => new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z')
  .toLocaleString('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
const PENDING = ['queued', 'running', 'recheck'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ordinal = n => n + (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th');
const scheduleText = (schedule, day) => schedule === 'weekly' ? `every ${WEEKDAYS[day]}`
  : schedule === 'monthly' ? `on the ${ordinal(day)} of every month` : '';

async function api(path, opts = {}) {
  let res;
  try { res = await fetch(path, {...opts, headers: {'Content-Type': 'application/json', ...(opts.headers || {})}}); }
  catch { throw new Error('Could not reach the server. Check your connection and try again.'); }
  const v = res.headers.get('X-App-Version');
  if (v) { if (build === null) build = v; else if (v !== build) markStale(); }
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new SignedOut('Please sign in again.'); }
  const data = res.headers.get('Content-Type')?.includes('json') ? await res.json().catch(() => null) : null;
  if (!res.ok) throw new Error(data?.error || `Something went wrong (${res.status}). Please try again.`);
  return data;
}

// ---------- Messages ----------
let toastTimer = null;
function say(text) {
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 8000);
}
window.addEventListener('unhandledrejection', e => {
  if (!(e.reason instanceof SignedOut)) say(e.reason?.message || 'Something went wrong. Please try again.');
});
window.addEventListener('error', () => say('Something went wrong on this page. Refresh and try again.'));

function markStale() {
  if (stale) return;
  stale = true;
  banner.hidden = false;
}
$('reloadBtn').onclick = () => {
  if (saving) say('Sheets are still being saved. Refresh when they are done.');
  else location.reload();
};
// Asked by the browser before the tab is closed, reloaded or sent elsewhere while a batch is saving.
const keepPage = e => { e.preventDefault(); e.returnValue = ''; };

// ---------- Getting around ----------
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

function leavePage() {
  clearTimeout(timer); timer = null; cur = null; view++;
  signout.disabled = false;       // a sheet preview still under way on the page being left no longer holds it
  dlgUse++;                       // a proof still loading belongs to the page being left
  if (dlg.open) dlg.close();
}

function route() {
  if (saving) {   // Back, Forward or a typed address mid-batch: stay with the batch
    if (location.hash.startsWith('#/client/')) location.hash = '#/';
    setText('bulkMsg', 'Still saving. This page stays here until every sheet is done.');
    return;
  }
  if (stale) { location.reload(); return; }   // moving between pages is a safe moment to pick up the new version
  leavePage();
  const mine = view;
  const m = location.hash.match(/^#\/client\/(\d+)/);
  // A page that was abandoned before it loaded must not put its error over the page now on screen.
  (m ? openClient(Number(m[1])) : showClients()).catch(err => { if (mine === view) showLoadError(err); });
}
window.addEventListener('hashchange', route);

function showLoadError(err) {
  if (err instanceof SignedOut) return;
  app.innerHTML = `<div class="card panel" style="margin-top:26px"><h1>This page did not load</h1>
    <p class="sub">${esc(err.message)}</p><p><button class="btn red" id="retryBtn">Try again</button>
    <button class="btn" id="homeBtn">All clients</button></p></div>`;
  $('retryBtn').onclick = route;
  $('homeBtn').onclick = () => go('#/');
}

signout.addEventListener('click', async () => {
  try { await api('/api/logout', {method: 'POST'}); } catch { /* signed out either way */ }
  showLogin();
});

function showLogin() {
  leavePage();
  signout.hidden = true;
  app.innerHTML = `<form class="card login" id="loginForm">
    <h1>Sign in</h1><p class="sub">Matador team access</p>
    <label class="lbl" for="pw" style="display:block;margin-top:18px">Password</label>
    <input id="pw" type="password" autocomplete="current-password" required>
    <button class="btn red" style="width:100%">Sign in</button>
    <p class="err" id="loginErr" role="alert"></p></form>`;
  $('loginForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/login', {method: 'POST', body: JSON.stringify({password: $('pw').value})});
      route();
    } catch (err) { setText('loginErr', err.message); }
  });
}

// ---------- Clients ----------
async function showClients() {
  const mine = view;
  const clients = await api('/api/clients');
  if (mine !== view) return;
  signout.hidden = false;
  app.innerHTML = `<div class="headrow"><div><h1>Clients</h1><p class="sub">${plural(clients.length, 'client')} with rank sheets</p></div>
    <div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn" id="bulkBtn">Add many clients</button>
    <button class="btn red" id="addBtn">Add client</button></div></div>
    <form class="card form" id="addForm" hidden>
      <label>Client name<input name="name" required placeholder="Brandy Austin Law Firm"></label>
      <label>Website<input name="domain" placeholder="brandyaustinlaw.com"></label>
      <label>Name on Google Maps<input name="firmName" placeholder="Brandy Austin Law Firm"></label>
      <label>Rank sheet (CSV)<input name="csv" type="file" accept=".csv,text/csv" required></label>
      <div class="full"><button class="btn red" id="saveBtn">Save client</button><button class="btn" type="button" id="cancelBtn">Cancel</button>
      <span class="note">Every location in the sheet is matched to a Google city. Anything unclear is flagged for you to choose.</span></div>
      <p class="err full" id="addErr" role="alert"></p>
    </form>
    <form class="card panel bulk" id="bulkForm" hidden>
      <div class="lbl">Add many clients</div>
      <p class="note">Choose all the rank sheets at once (CSV files). Check each name and website, then save.
        Adding clients searches nothing and costs nothing.</p>
      <input type="file" id="bulkFiles" accept=".csv,text/csv" multiple aria-label="Rank sheets (CSV files)">
      <div class="tablewrap" id="bulkWrap" style="margin:14px 0" hidden><table><thead><tr><th>File</th><th>Client name</th><th>Website</th>
        <th>Keywords</th><th>Locations</th><th>Status</th></tr></thead><tbody id="bulkRows"></tbody></table></div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button class="btn red" id="bulkSave" disabled>Save all</button>
        <button class="btn" type="button" id="bulkClose">Close</button><span class="msg" id="bulkMsg" role="status" style="margin:0"></span></div>
    </form>
    <div class="grid">${clients.map(clientCard).join('') || '<p class="note">No clients yet. Add one with its rank sheet.</p>'}</div>`;

  const form = $('addForm');
  $('addBtn').onclick = () => { form.hidden = false; form.elements.name.focus(); };
  $('cancelBtn').onclick = () => { form.hidden = true; };
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $('saveBtn');
    btn.disabled = true; btn.textContent = 'Reading the sheet...';
    setText('addErr', '');
    try {
      const csv = await form.elements.csv.files[0].text();
      const res = await api('/api/clients', {method: 'POST', body: JSON.stringify({
        name: form.elements.name.value, domain: form.elements.domain.value, firmName: form.elements.firmName.value, csv})});
      go(`#/client/${res.id}`);
    } catch (err) {
      if (err instanceof SignedOut) return;
      setText('addErr', err.message);
      btn.disabled = false; btn.textContent = 'Save client';
    }
  });
  app.querySelectorAll('[data-client]').forEach(b => { b.onclick = () => go(`#/client/${b.dataset.client}`); });
  const bulk = $('bulkForm');
  $('bulkBtn').onclick = () => { bulk.hidden = false; $('bulkFiles').focus(); };
  $('bulkClose').onclick = async () => {
    const left = sheets.filter(s => s.info && !s.saved).length;
    if (left && !(await confirmAction({title: 'Close without saving?', confirm: 'Close',
      body: `${plural(left, 'sheet')} on this list ${left === 1 ? 'has' : 'have'} not been saved.`}))) return;
    sheets = [];
    route();   // back to a fresh list, with anything just saved on it
  };
  $('bulkFiles').addEventListener('change', e => reviewSheets([...e.target.files], mine));
  bulk.addEventListener('submit', e => { e.preventDefault(); saveSheets(mine); });

  // Keep the cards current while checks are running, unless someone is filling in a form.
  if (clients.some(c => c.checking)) {
    timer = setTimeout(() => { if (mine === view && form.hidden && bulk.hidden) route(); }, 15000);
  }
}

// ---------- Adding many clients at once ----------
let sheets = [];     // the files under review: {file, csv, info, error, saved}
let selection = 0;   // bumps with every file choice; an answer for an older choice is ignored

// A starting name from the file name; the team corrects it in the table.
const nameFromFile = file => file.replace(/\.csv$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

// While sheets are being read or saved, nothing on the screen can be changed: what is saved is exactly what was shown.
function lockBulk(locked) {
  $('bulkFiles').disabled = $('bulkClose').disabled = $('bulkBtn').disabled = $('addBtn').disabled = signout.disabled = locked;
  app.querySelectorAll('[data-client]').forEach(card => { card.disabled = locked; });   // no leaving the page mid-batch by a click
  sheets.forEach((s, i) => {
    if (!s.info) return;
    const form = $('bulkForm');
    form.elements[`name${i}`].disabled = form.elements[`domain${i}`].disabled = locked || s.saved;
  });
  $('bulkSave').disabled = locked || !sheets.some(s => s.info && !s.saved);
}

async function reviewSheets(files, mine) {
  if (mine !== view) return;   // this page is already on its way out
  const chosen = ++selection;
  sheets = [];
  $('bulkWrap').hidden = true;
  lockBulk(true);
  setText('bulkMsg', `Reading ${plural(files.length, 'sheet')}...`);
  const read = [];
  for (const f of files) {
    // Each file stands alone: one that cannot be opened or read is listed as skipped and the rest carry on.
    let csv = '', info = null, error = '';
    try {
      csv = await f.text();
      info = await api('/api/clients/preview', {method: 'POST', body: JSON.stringify({csv})});
    } catch (err) {
      if (err instanceof SignedOut) return;
      error = err instanceof DOMException ? 'This file could not be opened. Choose it again.' : err.message;
    }
    read.push({file: f.name, csv, info, error, saved: false});
  }
  if (mine !== view || chosen !== selection) return;
  sheets = read;
  $('bulkRows').innerHTML = sheets.map((s, i) => s.info
    ? `<tr><td class="muted">${esc(s.file)}</td>
        <td><input name="name${i}" value="${esc(nameFromFile(s.file))}" aria-label="Client name for ${esc(s.file)}"></td>
        <td><input name="domain${i}" value="${esc(s.info.domain)}" placeholder="clientsite.com" aria-label="Website for ${esc(s.file)}"></td>
        <td class="num">${s.info.keywords.toLocaleString()}</td><td class="num">${s.info.locations}</td>
        <td id="bulkState${i}" class="muted">Ready</td></tr>`
    : `<tr><td class="muted">${esc(s.file)}</td><td colspan="4" class="err">${esc(s.error)}</td><td class="muted">Skipped</td></tr>`).join('');
  $('bulkWrap').hidden = false;
  lockBulk(false);
  const good = sheets.filter(s => s.info).length;
  setText('bulkMsg', good === sheets.length ? `${plural(good, 'sheet')} ready to save.`
    : `${good} of ${sheets.length} can be saved. The others could not be read.`);
}

// Saves one client at a time, so one problem sheet never holds up the rest; a row that fails says why and can be saved again.
async function saveSheets(mine) {
  // A click on this form after another page has started loading is ignored: the batch would be cut off
  // when that page arrives. A batch that has started cannot be left (see route).
  if (mine !== view) return;
  const form = $('bulkForm');
  // Everything to be saved is fixed here, before the first request, and the screen is locked until the last one ends.
  const approved = sheets.map((s, i) => ({s, i, name: s.info ? form.elements[`name${i}`].value : '', domain: s.info ? form.elements[`domain${i}`].value : ''}))
    .filter(row => row.s.info && !row.s.saved);
  lockBulk(true);
  saving = true;
  window.addEventListener('beforeunload', keepPage);
  let saved = 0, failed = 0;
  const links = [];
  try {
    for (const {s, i, name, domain} of approved) {
      const cell = $(`bulkState${i}`);
      cell.className = 'muted'; cell.textContent = 'Saving...';
      try {
        const r = await api('/api/clients', {method: 'POST', body: JSON.stringify({name, domain, csv: s.csv})});
        s.saved = true; saved++;
        links.push([i, r.id]);
        cell.textContent = 'Saved';
      } catch (err) {
        if (err instanceof SignedOut) return;   // the sign-in screen has replaced this one
        failed++;
        cell.className = 'err'; cell.textContent = err.message;
      }
    }
  } finally {
    saving = false;
    window.removeEventListener('beforeunload', keepPage);
  }
  // Links to the new clients appear only now, when following one can no longer interrupt anything.
  for (const [i, id] of links) $(`bulkState${i}`).innerHTML = `<a href="#/client/${id}">Saved</a>`;
  lockBulk(false);
  setText('bulkMsg', `${plural(saved, 'client')} saved.` + (failed ? ` ${failed} need a fix: correct the row and press Save all again.` : ''));
}

function clientCard(c) {
  let state = '<span class="muted">No checks yet</span>';
  if (c.checking) state = `<span class="badge b-warn">Checking ${plural(c.checking, 'keyword')}</span>`;
  else if (c.rechecks) state = `<span class="badge b-warn">${plural(c.rechecks, 'recheck')} waiting</span>`;
  else if (c.month) state = `<span class="badge b-flat">${esc(monthName(c.month))}: ${c.confirmed.toLocaleString()} checked</span>`;
  const review = c.geos_to_review ? ` <span class="badge b-warn">${plural(c.geos_to_review, 'location')} to confirm</span>` : '';
  const auto = c.schedule !== 'off' ? `<div class="meta">Checked automatically ${esc(scheduleText(c.schedule, c.schedule_day))}</div>` : '';
  return `<button class="client" data-client="${c.id}"><h2>${esc(c.name)}</h2>
    <div class="meta">${esc(c.domain)} · ${c.keywords.toLocaleString()} keywords</div>${auto}<div class="state">${state}${review}</div></button>`;
}

// ---------- One client ----------
async function openClient(id) {
  const mine = view;
  const data = await api(`/api/clients/${id}?month=newest`);   // the month of the newest run, if there is one
  if (mine !== view) return;
  signout.hidden = false;
  // month: the month on screen. started/applied/inflight keep refreshes in order.
  cur = {id, month: data.month || thisMonth(), data, filter: 'all', sort: null, rowKeys: null, rowHtml: new Map(), locKey: null,
    editing: new Set(), started: 0, applied: 0, inflight: 0};
  renderShell(data);
  paint();
  arm();
}

// Fetch fresh data for the client on screen and update the parts that change.
async function reload() {
  const c = cur;
  if (!c) return;
  const n = ++c.started;
  c.inflight++;
  let data;
  try { data = await api(`/api/clients/${c.id}?month=${c.month}`); }
  finally { c.inflight--; }
  // Drop the answer if the page has moved on, the month was switched meanwhile, or a newer answer is already shown.
  if (cur !== c || data.month !== c.month || n < c.applied) return;
  c.applied = n;
  c.data = data;
  paint();
  arm();
}

// One timer at a time: quick while checks run, slow while only rechecks wait, none when idle.
function arm() {
  clearTimeout(timer); timer = null;
  const c = cur;
  if (!c) return;
  const s = summarize(c.data);
  const wait = s.checking ? 4000 : s.recheck || c.data.elsewhere.length ? 60000 : null;
  if (wait === null) return;
  timer = setTimeout(() => {
    if (cur !== c) return;
    if (c.inflight) { arm(); return; }   // one refresh at a time
    reload().catch(() => { if (cur === c) arm(); });
  }, wait);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && cur && !cur.inflight && !dlg.open) reload().catch(() => {});
});

async function viewMonth(month) {
  const c = cur;
  if (!c || month === c.month) return;
  c.month = month;
  $('month').value = month;
  setText('runMsg', '');
  await reload();
}

function summarize(data) {
  const jobs = data.keywords.filter(k => k.job_id);
  const n = status => jobs.filter(k => k.status === status).length;
  const confirmed = jobs.filter(k => k.status === 'confirmed');
  const s = {total: jobs.length, confirmed: confirmed.length, unresolved: n('unresolved'), queued: n('queued'), running: n('running'),
    recheck: n('recheck'), needsLocation: n('needs_location'), stopped: n('stopped')};
  s.checking = s.queued + s.running;
  s.done = s.confirmed + s.unresolved;
  s.outOf = s.total - s.stopped;
  s.top3 = confirmed.filter(k => k.rank <= 3).length;
  s.up = confirmed.filter(k => k.last != null && k.rank < k.last).length;
  s.down = confirmed.filter(k => k.last != null && k.rank > k.last).length;
  s.nextRecheck = jobs.filter(k => k.status === 'recheck' && k.due_at).map(k => k.due_at).sort()[0] || null;
  s.lastUpdate = jobs.map(k => k.updated_at).filter(Boolean).sort().at(-1) || null;
  s.paused = jobs.some(k => k.status === 'queued' && k.reason);   // the provider refused a search; the server is waiting it out
  return s;
}

function renderShell(data) {
  const {client, keywords} = data;
  const geoNames = [...new Set(keywords.map(k => k.geo))];
  app.innerHTML = `<button class="back" id="backBtn">&larr; All clients</button>
  <div class="headrow"><div><h1>${esc(client.name)}</h1>
    <p class="sub">${esc(client.domain)} · ${keywords.length.toLocaleString()} keywords · ${plural(geoNames.length, 'location')}</p></div>
    <div class="exports"><button class="btn" id="sheetBtn">Upload new sheet</button>
      <input type="file" id="sheetFile" accept=".csv,text/csv" aria-label="New rank sheet (CSV file)" hidden>
      <a class="btn" id="exportBtn" hidden></a><a class="btn" id="excelBtn" hidden></a></div></div>
  <p class="msg" id="sheetMsg" role="status" style="margin:0 0 14px"></p>

  <section class="card panel" id="locPanel"></section>

  <section class="card panel">
    <div class="runbar">
      <label>Month<input type="month" id="month" value="${esc(cur.month)}"></label>
      <label>Keywords<select id="geoPick"><option value="">All locations (${keywords.length.toLocaleString()})</option>
        ${geoNames.map(g => `<option value="${esc(g)}">${esc(g)} (${keywords.filter(k => k.geo === g).length})</option>`).join('')}</select></label>
      <button class="btn red" id="runBtn">Run checks</button>
      <button class="btn" id="stopBtn" hidden>Stop checks</button>
    </div>
    <div id="progressBox"></div>
    <p class="msg" id="runMsg" role="status"></p>
    <form class="runbar sched" id="schedForm">
      <div class="field"><span>Automatic checks</span><select id="schedPick" aria-label="Automatic checks">
        <option value="off">Off (run by hand)</option><option value="weekly">Every week</option><option value="monthly">Every month</option></select></div>
      <div class="field" id="schedDayWrap" hidden><span>On</span><select id="schedDay" aria-label="Day"></select></div>
      <button class="btn" id="schedSave">Save schedule</button>
      <span class="msg" id="schedMsg" role="status" style="margin:0"></span>
    </form>
  </section>

  <div class="tiles" id="tiles" hidden></div>

  <div class="seg" id="filters">${[['all', 'All'], ['down', 'Drops'], ['up', 'Gains'], ['attention', 'Needs attention']]
    .map(([k, l]) => `<button data-f="${k}" class="${k === 'all' ? 'on' : ''}">${l}</button>`).join('')}</div>
  <div class="tablewrap card"><table><thead id="head"><tr><th>Geo</th><th>Keyword</th>
    <th><button type="button" class="sort" data-sort="now" id="nowHead">This check</button></th>
    <th><button type="button" class="sort" data-sort="last" id="lastHead">Last month</button></th>
    <th><button type="button" class="sort" data-sort="change">Change</button></th><th>Map Pack</th></tr></thead>
    <tbody id="rows"></tbody></table></div>`;

  $('backBtn').onclick = () => go('#/');
  setupSchedule(client);
  $('sheetBtn').onclick = () => $('sheetFile').click();
  $('sheetFile').addEventListener('change', e => { if (e.target.files[0]) uploadSheet(e.target.files[0]); });
  $('runBtn').onclick = runChecks;
  $('stopBtn').onclick = stopChecks;
  $('month').addEventListener('change', e => { if (MONTH.test(e.target.value)) viewMonth(e.target.value); });
  $('progressBox').addEventListener('click', e => {
    const b = e.target.closest('[data-view]');
    if (b) viewMonth(b.dataset.view);
  });

  $('filters').addEventListener('click', e => {
    const b = e.target.closest('[data-f]');
    if (!b || !cur) return;
    cur.filter = b.dataset.f;
    $('filters').querySelectorAll('[data-f]').forEach(x => x.classList.toggle('on', x === b));
    paintRows(true);
  });

  // Ranks sort best first and Change biggest gain first; a second click turns the order around,
  // and a third goes back to the sheet's own order.
  $('head').addEventListener('click', e => {
    const b = e.target.closest('[data-sort]');
    if (!b || !cur) return;
    const col = b.dataset.sort;
    const flip = d => d === 'ascending' ? 'descending' : 'ascending';
    const first = col === 'change' ? 'descending' : 'ascending';
    cur.sort = cur.sort?.col !== col ? {col, dir: first} : cur.sort.dir === first ? {col, dir: flip(first)} : null;
    $('head').querySelectorAll('[data-sort]').forEach(x => x === b && cur.sort
      ? x.parentElement.setAttribute('aria-sort', cur.sort.dir) : x.parentElement.removeAttribute('aria-sort'));
    paintRows(true);
  });

  const rows = $('rows');
  rows.addEventListener('click', e => {
    const tr = e.target.closest('tr[data-job]');
    if (tr) showEvidence(Number(tr.dataset.job));
  });
  rows.addEventListener('keydown', e => {
    const tr = e.target.closest('tr[data-job]');
    if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); showEvidence(Number(tr.dataset.job)); }
  });

  const panel = $('locPanel');
  const formFor = geo => [...panel.querySelectorAll('form.geo')].find(f => f.dataset.geo === geo);
  panel.addEventListener('click', e => {
    if (!cur) return;
    const find = e.target.closest('[data-find]');
    if (find) { findLocation(find.closest('form')); return; }
    const toggle = e.target.closest('[data-change], [data-cancel]');
    if (!toggle) return;
    const opening = 'change' in toggle.dataset;
    const geo = opening ? toggle.dataset.change : toggle.dataset.cancel;
    if (opening) cur.editing.add(geo); else cur.editing.delete(geo);
    cur.locKey = null;
    paintLocations();
    if (opening) formFor(geo)?.elements.q.focus();
  });
  panel.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.name === 'q') { e.preventDefault(); findLocation(e.target.closest('form')); }
  });
  panel.addEventListener('input', e => {
    if (e.target.name === 'q') resetFinder(e.target.closest('form'), 'Press Find to look this up');
  });
  panel.addEventListener('change', e => {
    if (e.target.name === 'pick') syncFinder(e.target.closest('form'));
  });
  panel.addEventListener('submit', e => { e.preventDefault(); saveLocation(e.target); });
}

function paint() {
  const c = cur;
  const s = summarize(c.data);
  const ex = $('exportBtn');
  ex.hidden = !s.confirmed;
  if (s.confirmed) {
    ex.href = `/api/clients/${c.id}/export?month=${c.month}`;
    ex.textContent = `Export ${monthName(c.month)} CSV`;
  }
  const xl = $('excelBtn');
  xl.hidden = !s.confirmed;
  if (s.confirmed) {
    xl.href = `/api/clients/${c.id}/excel?month=${c.month}`;
    xl.textContent = `Export ${monthName(c.month)} Excel`;
  }
  setText('nowHead', `This check (${shortMonth(c.month)})`);
  setText('lastHead', `Last month (${shortMonth(monthBefore(c.month))})`);

  paintLocations();
  paintProgress(s);
  // Once a stop has taken effect there is nothing left to stop: only searches already under way remain.
  const stoppable = s.queued + s.recheck + s.running - c.data.stopping > 0 || c.data.elsewhere.length > 0;
  $('stopBtn').hidden = !stoppable;

  const tiles = $('tiles');
  tiles.hidden = !s.total;
  if (s.total) tiles.innerHTML = `
    <div class="card tile"><div class="lbl">Top 3</div><div class="n">${s.top3}</div></div>
    <div class="card tile"><div class="lbl">Moved up</div><div class="n" style="color:var(--green)">${s.up}</div></div>
    <div class="card tile"><div class="lbl">Confirmed drops</div><div class="n" style="color:var(--red)">${s.down}</div></div>
    <div class="card tile"><div class="lbl">Needs attention</div><div class="n">${s.unresolved + s.needsLocation + s.recheck}</div></div>`;

  paintRows(false);
}

function paintProgress(s) {
  const c = cur;
  const m = esc(monthName(c.month));
  const pct = s.outOf ? Math.round(s.done / s.outOf * 100) : 0;
  let line;
  const finishing = c.data.stopping;
  if (!s.total) line = `No checks yet for ${m}.`;
  else if (finishing && !s.queued) {
    line = `Stopped. ${m}: ${s.done} of ${s.outOf} done. ${plural(finishing, 'search', 'searches')} already under way `
      + `${finishing === 1 ? 'is' : 'are'} finishing; nothing new will start.`;
  } else if (s.checking) {
    const mins = Math.max(1, Math.ceil(s.checking / c.data.pace));
    line = `Checking ${m}: ${s.done} of ${s.outOf} done. About ${plural(mins, 'minute')} left.`;
  } else if (s.recheck) {
    line = `${m}: ${s.done} of ${s.outOf} done. ${plural(s.recheck, 'possible drop')} ${s.recheck === 1 ? 'gets' : 'get'} a second check`
      + `${s.nextRecheck ? ` around ${esc(localTime(s.nextRecheck))}` : ''} before ${s.recheck === 1 ? 'it counts' : 'they count'}.`;
  } else {
    line = `${m}: ${s.done} of ${s.outOf} done${s.lastUpdate ? `, last checked ${esc(localTime(s.lastUpdate))}` : ''}.`;
  }
  if (s.paused) line += ` ${esc(c.data.provider)} is limiting searches right now (hourly limit reached, or no searches left), so checks are paused and pick up again on their own.`;
  if (s.needsLocation) line += ` ${plural(s.needsLocation, 'keyword')} waiting for a location to be confirmed above.`;
  if (s.stopped) line += ` ${s.stopped} stopped.`;
  const other = c.data.elsewhere.map(o => {
    const parts = [];
    if (o.checking) parts.push(`${o.checking} being checked`);
    if (o.rechecks) parts.push(`${plural(o.rechecks, 'recheck')} waiting`);
    return `<button type="button" class="link" data-view="${esc(o.month)}">${esc(monthName(o.month))}</button> (${parts.join(', ')})`;
  });
  $('progressBox').innerHTML = `${s.total ? `<div class="progress" aria-hidden="true"><i style="width:${pct}%"></i></div>` : ''}
    <p class="note" id="progressLine" style="margin-top:12px">${line}</p>
    ${other.length ? `<p class="note" id="elsewhere">Also in progress: ${other.join('; ')}.</p>` : ''}`;
}

// ---------- A new sheet for this client ----------
// Shows what the sheet would change first; nothing is saved until the team says so.
async function uploadSheet(file) {
  const c = cur, btn = $('sheetBtn');
  btn.disabled = true;
  setText('sheetMsg', 'Reading the sheet...');
  try {
    const csv = await file.text();
    const p = await api(`/api/clients/${c.id}/sheet/preview`, {method: 'POST', body: JSON.stringify({csv})});
    if (cur !== c) return;
    setText('sheetMsg', '');
    const names = list => list.slice(0, 5).map(k => `${esc(k.keyword)} (${esc(k.geo)})`).join(', ') + (list.length > 5 ? ` and ${plural(list.length - 5, 'other')}` : '');
    const lines = [`<b>${p.matched.toLocaleString()} matched</b>, keeping their history`];
    if (p.added.length) lines.push(`<b>${p.added.length.toLocaleString()} new</b>: ${names(p.added)}`);
    if (p.returning.length) lines.push(`<b>${p.returning.length.toLocaleString()} returning</b> with their history: ${names(p.returning)}`);
    if (p.removed.length) lines.push(`<b>${p.removed.length.toLocaleString()} removed</b> from the table, downloads and future checks (history is kept): ${names(p.removed)}`);
    if (p.newLocations) lines.push(`<b>${plural(p.newLocations, 'new location')}</b>, matched to Google when you save`);
    const ok = await confirmAction({title: 'Use this sheet?', confirm: 'Use this sheet',
      body: `${esc(c.data.client.name)} · ${esc(file.name)}<br>${lines.join('<br>')}<br>The table and downloads will follow this sheet's order. Nothing is searched.`});
    if (!ok || cur !== c) return;
    setText('sheetMsg', 'Saving the sheet...');
    await api(`/api/clients/${c.id}/sheet`, {method: 'PUT', body: JSON.stringify({csv, version: p.version})});
    if (cur !== c) return;
    const {month} = c;
    await openClient(c.id);   // the keyword and location counts all over the page may have changed
    if (cur?.id !== c.id) return;
    await viewMonth(month);
    setText('sheetMsg', "Saved. The table and downloads now follow this sheet's order.");
  } catch (err) {
    if (err instanceof SignedOut || cur?.id !== c.id) return;
    setText('sheetMsg', err instanceof DOMException ? 'This file could not be opened. Choose it again.' : err.message);
  } finally {
    btn.disabled = false;
    if (cur === c) $('sheetFile').value = '';   // so the same file can be chosen again
  }
}

// ---------- Locations ----------
function paintLocations() {
  const panel = $('locPanel');
  const geos = cur.data.geos;
  const key = JSON.stringify(geos.map(g => [g.geo, g.status, g.canonical]));
  if (key === cur.locKey) return;
  // Someone is working in this box; leave it alone until they are done.
  if (cur.locKey !== null && panel.contains(document.activeElement)) return;
  cur.locKey = key;
  const review = geos.filter(g => g.status === 'needs_review');
  const ok = geos.filter(g => g.status !== 'needs_review');
  const wasOpen = panel.querySelector('details')?.open;
  panel.innerHTML = `${review.length ? `<div class="lbl">Locations to confirm</div>
      <p class="note">Google has no exact match for ${review.length === 1 ? 'this place' : 'these places'}. Type a city or ZIP code, press Find,
      choose the right match, then click Use this. ${review.length === 1 ? 'Its' : 'Their'} keywords are skipped until you do.</p>
      ${review.map(g => finderRow(g, true)).join('')}` : ''}
    <details id="locList"${wasOpen ? ' open' : ''}><summary>Where each location is searched from (${ok.length})</summary>
      ${ok.map(g => cur.editing.has(g.geo) ? finderRow(g, false)
        : `<div class="geo"><b>${esc(g.geo)}</b><span class="where">${esc(pretty(g.canonical))}</span>
           <button type="button" class="link" data-change="${esc(g.geo)}">Change</button></div>`).join('')}</details>
    <p class="msg" id="locMsg" role="status"></p>`;
}

function finderRow(g, review) {
  const opts = (g.candidates || []).map(c => `<option value="${esc(c)}">${esc(pretty(c))}</option>`).join('');
  return `<form class="geo finder" data-geo="${esc(g.geo)}">
    <b>${esc(g.geo)}</b>
    <input name="q" placeholder="City, ZIP or postal code" autocomplete="off" aria-label="City, ZIP or postal code to search from for ${esc(g.geo)}">
    <button type="button" class="btn" data-find>Find</button>
    <select name="pick" aria-label="Matching Google locations for ${esc(g.geo)}">
      <option value="">${opts ? 'Choose a location' : 'Find a location first'}</option>${opts}</select>
    <button class="btn red" disabled>Use this</button>
    ${review ? '' : `<button type="button" class="link" data-cancel="${esc(g.geo)}">Cancel</button>`}
    <span class="msg" role="status"></span>
  </form>`;
}

// "Use this" only works while a location from the current search is chosen.
function syncFinder(form) { form.querySelector('button.red').disabled = !form.elements.pick.value; }

// A new search throws the old matches away, so an earlier choice can never be saved by mistake,
// and answers to earlier searches are ignored.
function resetFinder(form, hint) {
  form.dataset.search = Number(form.dataset.search || 0) + 1;
  form.elements.pick.innerHTML = `<option value="">${esc(hint)}</option>`;
  syncFinder(form);
}

async function findLocation(form) {
  const msg = form.querySelector('.msg');
  const q = form.elements.q.value.trim();
  if (q.length < 2) { msg.textContent = 'Type a city or ZIP code first.'; form.elements.q.focus(); return; }
  resetFinder(form, 'Looking...');
  const search = form.dataset.search;
  const current = () => form.isConnected && form.dataset.search === search;
  msg.textContent = 'Looking...';
  try {
    const {results} = await api('/api/locations?q=' + encodeURIComponent(q));
    if (!current()) return;
    if (!results.length) {
      form.elements.pick.innerHTML = '<option value="">No matches</option>';
      msg.textContent = `Google has no place matching "${q}". Try a nearby city or a ZIP code.`;
      return;
    }
    form.elements.pick.innerHTML = '<option value="">Choose a location</option>' + results.map(r =>
      `<option value="${esc(r.canonical)}">${esc(pretty(r.canonical))}${r.type ? ` (${esc(r.type)})` : ''}</option>`).join('');
    if (results.length === 1) form.elements.pick.value = results[0].canonical;
    syncFinder(form);
    msg.textContent = results.length === 1 ? 'One match found. Click Use this to save it.' : `${results.length} matches. Choose one, then click Use this.`;
    form.elements.pick.focus();
  } catch (err) {
    if (!(err instanceof SignedOut) && current()) msg.textContent = err.message;
  }
}

async function saveLocation(form) {
  const c = cur;
  const msg = form.querySelector('.msg');
  const geo = form.dataset.geo;
  const canonical = form.elements.pick.value;
  if (!canonical) return;
  const btn = form.querySelector('button.red');
  btn.disabled = true;
  msg.textContent = 'Saving...';
  try {
    const r = await api(`/api/clients/${c.id}/geos`, {method: 'PUT', body: JSON.stringify({geo, canonical})});
    if (cur !== c) return;
    c.editing.delete(geo);
    c.locKey = null;
    await reload();
    if (cur !== c) return;
    setText('locMsg', `Saved. ${geo} is searched from ${pretty(r.canonical)}.`
      + (r.requeued ? ` ${plural(r.requeued, 'keyword')} that ${r.requeued === 1 ? 'was' : 'were'} waiting ${r.requeued === 1 ? 'is' : 'are'} now being checked.` : ''));
  } catch (err) {
    syncFinder(form);
    if (!(err instanceof SignedOut) && form.isConnected) msg.textContent = err.message;
  }
}

// ---------- Automatic checks ----------
function setupSchedule(client) {
  const pick = $('schedPick'), dayPick = $('schedDay');
  const fillDays = keep => {
    $('schedDayWrap').hidden = pick.value === 'off';
    dayPick.innerHTML = pick.value === 'weekly' ? WEEKDAYS.map((d, i) => `<option value="${i}">${d}</option>`).join('')
      : pick.value === 'monthly' ? Array.from({length: 28}, (_, i) => `<option value="${i + 1}">the ${ordinal(i + 1)}</option>`).join('') : '';
    if (keep != null) dayPick.value = String(keep);
  };
  pick.value = client.schedule;
  fillDays(client.schedule_day);
  if (client.schedule !== 'off') setText('schedMsg', `Checks start on their own ${scheduleText(client.schedule, client.schedule_day)}.`);
  pick.onchange = () => { fillDays(1); setText('schedMsg', 'Not saved yet.'); };
  dayPick.onchange = () => setText('schedMsg', 'Not saved yet.');
  $('schedForm').addEventListener('submit', async e => {
    e.preventDefault();
    const c = cur;
    const schedule = pick.value, day = schedule === 'off' ? null : Number(dayPick.value);
    try {
      await api(`/api/clients/${c.id}/schedule`, {method: 'PUT', body: JSON.stringify({schedule, day})});
      if (cur !== c) return;
      setText('schedMsg', schedule === 'off' ? 'Saved. Checks only run when someone presses Run checks.'
        : `Saved. Checks start on their own ${scheduleText(schedule, day)}, from 6 AM Central, for every keyword of that month. The first run is the next time that day comes around.`);
    } catch (err) {
      if (!(err instanceof SignedOut)) setText('schedMsg', err.message);
    }
  });
}

// ---------- Running and stopping checks ----------
async function runChecks() {
  const c = cur;
  // What gets checked is fixed here, when the button is pressed; the confirmation shows exactly this.
  const month = $('month').value;
  const geo = $('geoPick').value;
  setText('runMsg', '');
  if (!MONTH.test(month)) { setText('runMsg', 'Choose a month first.'); return; }
  if (month !== c.month) {
    try { await viewMonth(month); } catch (err) { if (!(err instanceof SignedOut)) setText('runMsg', err.message); return; }
    if (cur !== c) return;
  }
  const needsReview = new Set(c.data.geos.filter(g => g.status === 'needs_review').map(g => g.geo));
  const list = c.data.keywords.filter(k => !geo || k.geo === geo);
  const approved = list.filter(k => !PENDING.includes(k.status));   // what the confirmation is about, and all that is sent
  const busy = list.length - approved.length;
  const waiting = approved.filter(k => needsReview.has(k.geo)).length;
  const count = approved.length - waiting;
  if (!count && !waiting) { setText('runMsg', 'These keywords are already being checked.'); return; }
  if (!count) { setText('runMsg', 'Confirm the location above first. These keywords cannot be searched until then.'); return; }

  const extras = [];
  if (busy) extras.push(`${plural(busy, 'keyword')} already being checked ${busy === 1 ? 'is' : 'are'} left as ${busy === 1 ? 'it is' : 'they are'}.`);
  if (waiting) extras.push(`${plural(waiting, 'keyword')} will wait until ${waiting === 1 ? 'its' : 'their'} location is confirmed.`);
  const ok = await confirmAction({
    title: `Check ${plural(count, 'keyword')}?`,
    body: `${esc(c.data.client.name)} · ${geo ? esc(geo) : 'all locations'} · ${esc(monthName(month))}<br>
      This uses about <b>${(count * 3).toLocaleString()} ${esc(c.data.provider)} searches</b> (1 to 6 per keyword; more for keywords that are not found).
      ${extras.length ? `<br>${extras.map(esc).join(' ')}` : ''}`,
    usage: c.data.provider, confirm: 'Run checks'});
  if (!ok || cur !== c) return;

  const btn = $('runBtn');
  btn.disabled = true;
  try {
    const r = await api(`/api/clients/${c.id}/runs`, {method: 'POST',
      body: JSON.stringify({month, geo: geo || undefined, keywords: approved.map(k => k.id)})});
    if (cur !== c) return;
    if (c.month === month) await reload();
    const started = `Started ${plural(r.queued, 'keyword')} for ${monthName(month)}.`;
    const waiting = r.waiting ? ` ${plural(r.waiting, 'keyword')} ${r.waiting === 1 ? 'is' : 'are'} waiting for a location.` : '';
    const timing = r.queued ? ' The first results show within a minute.' : '';
    setText('runMsg', started + waiting + timing);
  } catch (err) {
    if (!(err instanceof SignedOut)) setText('runMsg', err.message);
  } finally {
    if (btn.isConnected) btn.disabled = false;
  }
}

async function stopChecks() {
  const c = cur;
  const others = c.data.elsewhere.map(o => monthName(o.month));
  const ok = await confirmAction({title: 'Stop all checks for this client?',
    body: `Keywords not checked yet are skipped and scheduled rechecks are cancelled. Searches already running finish and keep their results.
      ${others.length ? `<br>This also stops the checks still open in ${esc(others.join(', '))}.` : ''}`,
    confirm: 'Stop checks'});
  if (!ok || cur !== c) return;
  try {
    const r = await api(`/api/clients/${c.id}/stop`, {method: 'POST'});
    if (cur !== c) return;
    await reload();
    // A second press finds nothing left to stop; the first message, with the real counts, stays.
    if (r.dropped || r.cancelled || !$('runMsg').textContent.startsWith('Stopped.')) {
      setText('runMsg', `Stopped. ${plural(r.dropped, 'keyword')} not started, ${plural(r.cancelled, 'recheck')} cancelled.`);
    }
  } catch (err) {
    if (!(err instanceof SignedOut)) setText('runMsg', err.message);
  }
}

// ---------- The keyword table ----------
function matchesFilter(k, filter) {
  if (filter === 'all') return true;
  if (filter === 'attention') return ['unresolved', 'needs_location', 'recheck'].includes(k.status);
  if (k.status !== 'confirmed' || k.last == null) return false;
  return filter === 'up' ? k.rank < k.last : k.rank > k.last;
}

// Rows are only replaced when their content changes, so a refresh cannot swallow a click or drop keyboard focus.
function paintRows(rebuild) {
  const c = cur;
  const body = $('rows');
  const list = sortRows(c.data.keywords.filter(k => matchesFilter(k, c.filter)), c.sort);
  const keys = list.map(k => k.id).join(',');
  if (rebuild || keys !== c.rowKeys) {
    c.rowKeys = keys;
    c.rowHtml = new Map(list.map(k => [k.id, rowHtml(k)]));
    body.innerHTML = list.map(k => c.rowHtml.get(k.id)).join('') || '<tr><td colspan="6" class="muted">Nothing here.</td></tr>';
    return;
  }
  for (const k of list) {
    const html = rowHtml(k);
    if (c.rowHtml.get(k.id) === html) continue;
    c.rowHtml.set(k.id, html);
    const find = () => body.querySelector(`tr[data-k="${k.id}"]`);
    const tr = find();
    const focused = document.activeElement === tr;
    tr.outerHTML = html;
    if (focused) find().focus();
  }
}

// What each sortable column sorts by. A row with nothing to sort by stays at the bottom either way.
const SORT_KEY = {
  now: k => k.status === 'confirmed' ? k.rank : null,
  last: k => k.last,
  change: k => k.status === 'confirmed' && k.last != null ? k.last - k.rank : null,
};
function sortRows(list, sort) {
  if (!sort) return list;
  const key = SORT_KEY[sort.col], sign = sort.dir === 'ascending' ? 1 : -1;
  return list.map(k => [key(k), k]).sort(([a], [b]) => a == null ? (b == null ? 0 : 1) : b == null ? -1 : sign * (a - b)).map(([, k]) => k);
}

const rankText = n => n == null ? '-' : n >= 50 ? 'Not in top 50' : `#${n}`;
const rankCell = n => n == null ? '<span class="muted">-</span>' : rankText(n);

function rowHtml(k) {
  const status = {
    queued: '<span class="muted">Waiting</span>',
    running: '<span class="badge b-warn">Checking</span>',
    recheck: `<span class="badge b-warn">Recheck ${k.due_at ? esc(localTime(k.due_at)) : ''}</span>`,
    unresolved: '<span class="badge b-warn">Results unstable</span>',
    needs_location: '<span class="badge b-warn">Choose location</span>',
    stopped: '<span class="badge b-flat">Stopped</span>',
  }[k.status];
  const now = k.status === 'confirmed' ? `<td class="num">${rankCell(k.rank)}</td>` : `<td>${status || '<span class="muted">Not checked</span>'}</td>`;
  let change = '';
  if (k.status === 'confirmed' && k.last != null) {
    const d = k.last - k.rank;
    change = d > 0 ? `<span class="badge b-up">Up ${d}</span>` : d < 0 ? `<span class="badge b-down">Down ${-d}</span>` : '<span class="badge b-flat">No change</span>';
  } else if (k.status === 'confirmed') change = '<span class="badge b-flat">First check</span>';
  const map = k.map_rank ? `#${k.map_rank}` : '<span class="muted">-</span>';
  // A last rank from before last month says which month it is from.
  const from = k.last != null && k.last_month && k.last_month !== monthBefore(cur.month) ? ` <span class="from">${esc(shortMonth(k.last_month))}</span>` : '';
  const open = k.job_id ? ` class="row" data-job="${k.job_id}" tabindex="0" title="Show the proof for this keyword"` : '';
  return `<tr data-k="${k.id}"${open}>
    <td class="muted">${esc(k.geo)}</td><td>${esc(k.keyword)}</td>${now}<td class="num">${rankCell(k.last)}${from}</td>
    <td>${change}</td><td>${map}</td></tr>`;
}

// ---------- Pop-up windows ----------
dlg.addEventListener('click', e => {
  if (e.target === dlg || e.target.closest('[data-close]')) dlg.close();   // the X, or anywhere outside the window
});

// A small yes/no window. With usage (the provider's name), it also shows how many of its searches are left.
function confirmAction({title, body, confirm, usage = ''}) {
  return new Promise(resolve => {
    const mine = ++dlgUse;
    dlg.innerHTML = `<div class="dlghead"><h2 style="margin:0;font-size:20px">${esc(title)}</h2></div>
      <div class="ev"><p style="margin:6px 0 0">${body}</p>${usage ? `<p class="note" id="usageLine">Checking your ${esc(usage)} balance...</p>` : ''}
      <div style="display:flex;gap:10px;justify-content:flex-end;margin:18px 0 14px">
        <button class="btn" id="dlgNo">Cancel</button><button class="btn red" id="dlgYes">${esc(confirm)}</button></div></div>`;
    let answer = false;
    $('dlgYes').onclick = () => { answer = true; dlg.close(); };
    $('dlgNo').onclick = () => dlg.close();
    dlg.addEventListener('close', () => resolve(answer), {once: true});
    if (!dlg.open) dlg.showModal();
    const showUsage = text => { if (mine === dlgUse) setText('usageLine', text); };
    if (usage) api('/api/usage')
      .then(u => showUsage(u.searchesLeft == null ? `${usage} balance unavailable right now.` : `${usage} searches left: ${u.searchesLeft.toLocaleString()}`))
      .catch(() => showUsage(`${usage} balance unavailable right now.`));
  });
}

// The proof behind one keyword's number: every check, when it ran, and what Google showed.
async function showEvidence(jobId) {
  const mine = ++dlgUse;
  dlg.innerHTML = `<div class="dlghead"><div><h2 style="margin:4px 0 0;font-size:20px">Loading the proof...</h2></div>
    <button class="x" aria-label="Close" data-close>&times;</button></div><div class="ev"></div>`;
  if (!dlg.open) dlg.showModal();
  const current = () => mine === dlgUse && dlg.open;   // still the window this request was for
  try {
    const {job, checks} = await api(`/api/jobs/${jobId}`);
    if (!current()) return;
    const verdict = {
      confirmed: `Recorded: ${rankText(job.rank)}`,
      unresolved: "Not recorded: the checks disagreed, so last month's number stays",
      recheck: `Waiting for a second check around ${localTime(job.due_at)}`,
      needs_location: 'Waiting for a search location',
      stopped: 'Stopped by the team; not recorded',
    }[job.status] || 'Waiting to be checked';
    const from = job.status === 'needs_location' ? 'search location not chosen yet' : `searched from ${esc(pretty(job.canonical))}`;
    dlg.innerHTML = `<div class="dlghead"><div><div class="lbl">${esc(job.geo)} · ${from}</div>
        <h2 style="margin:4px 0 0;font-size:20px">${esc(job.keyword)}</h2>
        <p class="sub">Last confirmed: ${rankText(job.previous)}. ${esc(verdict)}.</p></div>
      <button class="x" aria-label="Close" data-close>&times;</button></div>
      <div class="ev">${checks.map(checkBlock).join('') || '<p class="note">No checks yet.</p>'}</div>`;
  } catch (err) {
    if (!current() || err instanceof SignedOut) return;
    dlg.querySelector('h2').textContent = 'The proof did not load';
    dlg.querySelector('.ev').innerHTML = `<p class="err">${esc(err.message)}</p>`;
  }
}

function checkBlock(c) {
  const what = c.state === 'found' ? `Found at #${c.rank}` : c.state === 'absent' ? `Not in the ${c.results_seen} results Google served`
    : `Check did not finish: ${esc(c.reason || 'no reason recorded')}`;
  const map = c.map_rank ? `In the map pack at #${c.map_rank}` : c.map_shown ? 'Map pack shown, client not in it' : 'No map pack on this search';
  let site = '';
  try { site = c.matched_url ? new URL(c.matched_url).hostname.replace(/^www\./, '') : ''; } catch { /* leave it unmarked */ }
  return `<div class="check"><div><b>${what}</b> <span class="muted">· ${esc(localTime(c.checked_at))} · ${plural(c.searches, 'search', 'searches')} · ${map}</span></div>
    ${c.matched_url ? `<div class="note">Page: <a href="${esc(c.matched_url)}" target="_blank" rel="noopener">${esc(c.matched_url)}</a></div>` : ''}
    ${c.top_results.length ? `<div class="note" style="margin-top:6px">What Google showed first:</div>
      <ol>${c.top_results.map(h => `<li class="${h && site && (h === site || h.endsWith('.' + site) || site.endsWith('.' + h)) ? 'hit' : ''}">${esc(h || 'unidentified result')}</li>`).join('')}</ol>` : ''}</div>`;
}

route();
