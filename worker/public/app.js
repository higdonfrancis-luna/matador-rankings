// Matador Rankings screens: sign-in, clients, client keywords, evidence.
const app = document.getElementById('app');
const dlg = document.getElementById('evidence');
const signout = document.getElementById('signout');
let poller = null;
let view = 0; // bumps on every navigation, so a page the user has left never draws over the current one

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const thisMonth = () => new Date().toLocaleString('en-CA', {timeZone: 'America/Chicago'}).slice(0, 7);
const monthName = k => new Date(k + '-15').toLocaleString('en-US', {month: 'long', year: 'numeric'});
const localTime = s => new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z').toLocaleString('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});

async function api(path, opts = {}) {
  const res = await fetch(path, {...opts, headers: {'Content-Type': 'application/json', ...(opts.headers || {})}});
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('Sign in required'); }
  const data = res.headers.get('Content-Type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

function stopPolling() { if (poller) clearInterval(poller); poller = null; }

function route() {
  stopPolling();
  view++;
  const m = location.hash.match(/^#\/client\/(\d+)/);
  return m ? showClient(Number(m[1])) : showClients();
}
window.addEventListener('hashchange', route);

signout.addEventListener('click', async () => { await api('/api/logout', {method: 'POST'}); showLogin(); });

function showLogin() {
  stopPolling();
  view++;
  signout.hidden = true;
  app.innerHTML = `<form class="card login" id="loginForm">
    <h1>Sign in</h1><p class="sub">Matador team access</p>
    <label class="lbl" for="pw" style="display:block;margin-top:18px">Password</label>
    <input id="pw" type="password" autocomplete="current-password" required>
    <button class="btn red" style="width:100%">Sign in</button>
    <p class="err" id="loginErr" role="alert"></p></form>`;
  document.getElementById('loginForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/login', {method: 'POST', body: JSON.stringify({password: document.getElementById('pw').value})});
      route();
    } catch (err) { document.getElementById('loginErr').textContent = err.message; }
  });
}

// ---------- Clients ----------
async function showClients() {
  const mine = view;
  const clients = await api('/api/clients');
  if (mine !== view) return;
  signout.hidden = false;
  app.innerHTML = `<div class="headrow"><div><h1>Clients</h1><p class="sub">${clients.length} client${clients.length === 1 ? '' : 's'} with rank sheets</p></div>
    <button class="btn red" id="addBtn">Add client</button></div>
    <form class="card form" id="addForm" hidden>
      <label>Client name<input name="name" required placeholder="Brandy Austin Law Firm"></label>
      <label>Website<input name="domain" placeholder="brandyaustinlaw.com"></label>
      <label>Name on Google Maps<input name="firmName" placeholder="Brandy Austin Law Firm"></label>
      <label>Rank sheet (CSV)<input name="csv" type="file" accept=".csv,text/csv" required></label>
      <div class="full"><button class="btn red" id="saveBtn">Save client</button><button class="btn" type="button" id="cancelBtn">Cancel</button>
      <span class="note">Every location in the sheet is matched to a Google city. Anything unclear is flagged for you to choose.</span></div>
      <p class="err full" id="addErr" role="alert"></p>
    </form>
    <div class="grid">${clients.map(clientCard).join('') || '<p class="note">No clients yet. Add one with its rank sheet.</p>'}</div>`;

  const form = document.getElementById('addForm');
  document.getElementById('addBtn').onclick = () => { form.hidden = false; form.name.focus(); };
  document.getElementById('cancelBtn').onclick = () => { form.hidden = true; };
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = document.getElementById('saveBtn');
    btn.disabled = true; btn.textContent = 'Reading the sheet...';
    try {
      const csv = await form.csv.files[0].text();
      const res = await api('/api/clients', {method: 'POST', body: JSON.stringify({name: form.name.value, domain: form.domain.value, firmName: form.firmName.value, csv})});
      location.hash = `#/client/${res.id}`;
    } catch (err) {
      document.getElementById('addErr').textContent = err.message;
      btn.disabled = false; btn.textContent = 'Save client';
    }
  });
  app.querySelectorAll('[data-client]').forEach(b => b.onclick = () => { location.hash = `#/client/${b.dataset.client}`; });
}

function clientCard(c) {
  let state = '<span class="muted">No checks yet</span>';
  if (c.run_id && !c.finished_at) state = `<span class="badge b-warn">Checking ${c.settled} of ${c.jobs}</span>`;
  else if (c.run_id) state = `<span class="badge b-flat">${monthName(c.month)} checked</span>`;
  const review = c.geos_to_review ? ` <span class="badge b-warn">${c.geos_to_review} location${c.geos_to_review > 1 ? 's' : ''} to confirm</span>` : '';
  return `<button class="client" data-client="${c.id}"><h2>${esc(c.name)}</h2>
    <div class="meta">${esc(c.domain)} · ${c.keywords} keywords</div><div class="state">${state}${review}</div></button>`;
}

// ---------- One client ----------
let filter = 'all';

async function showClient(id) {
  const mine = view;
  const data = await api(`/api/clients/${id}`);
  if (mine !== view) return;
  stopPolling();
  signout.hidden = false;
  const {client, geos, run, keywords} = data;
  const jobs = keywords.filter(k => k.job_id);
  const active = run?.active;
  const settled = jobs.filter(k => ['confirmed', 'unresolved', 'needs_location'].includes(k.status)).length;
  const counts = {
    up: jobs.filter(k => k.status === 'confirmed' && k.previous != null && k.rank < k.previous).length,
    down: jobs.filter(k => k.status === 'confirmed' && k.previous != null && k.rank > k.previous).length,
    attention: jobs.filter(k => ['unresolved', 'needs_location', 'recheck'].includes(k.status)).length,
    top3: jobs.filter(k => k.status === 'confirmed' && k.rank <= 3).length,
  };
  const review = geos.filter(g => g.status === 'needs_review');
  const geoNames = [...new Set(keywords.map(k => k.geo))];

  app.innerHTML = `<button class="back" onclick="location.hash='#/'">&larr; All clients</button>
  <div class="headrow"><div><h1>${esc(client.name)}</h1><p class="sub">${esc(client.domain)} · ${keywords.length} keywords · ${geoNames.length} locations</p></div>
    ${run ? `<a class="btn" href="/api/clients/${client.id}/export?month=${run.month}">Export ${esc(monthName(run.month))} CSV</a>` : ''}</div>

  ${review.length ? `<section class="card panel"><div class="lbl">Locations to confirm</div>
    <p class="note">Google has no exact match for these. Pick where their keywords should be searched from; they are skipped until you do.</p>
    ${review.map(g => `<form class="geo" data-geo="${esc(g.geo)}"><b>${esc(g.geo)}</b>
      <select name="pick">${g.candidates.map(c => `<option value="${esc(c)}">${esc(c.replaceAll(',', ', '))}</option>`).join('')}<option value="__other">Other (ZIP code or city)</option></select>
      <input name="other" placeholder="e.g. 85018,Arizona,United States" hidden>
      <button class="btn">Use this</button></form>`).join('')}</section>` : ''}

  <section class="card panel">
    <div class="runbar">
      <label>Month<input type="month" id="month" value="${run?.month || thisMonth()}" style="border:1px solid var(--line);border-radius:8px;padding:8px 12px;min-height:42px"></label>
      <label>Keywords<select id="geoPick"><option value="">All locations (${keywords.length})</option>
        ${geoNames.map(g => `<option value="${esc(g)}">${esc(g)} (${keywords.filter(k => k.geo === g).length})</option>`).join('')}</select></label>
      <button class="btn red" id="runBtn">Run checks</button>
      ${active ? '<button class="btn" id="stopBtn">Stop checks</button>' : ''}
    </div>
    ${run ? `<div class="progress" aria-hidden="true"><i style="width:${jobs.length ? Math.round(settled / jobs.length * 100) : 0}%"></i></div>
      <p class="note">${active ? `Checking ${esc(monthName(run.month))}: ${settled} of ${jobs.length} settled. Drops are rechecked ${run.recheck_minutes >= 60 ? Math.round(run.recheck_minutes / 60) + ' hours' : run.recheck_minutes + ' minutes'} later before they count.`
        : `${esc(monthName(run.month))} finished ${localTime(run.finished_at)}.`}</p>` : '<p class="note" style="margin:12px 0 0">No checks yet for this client.</p>'}
    <p class="err" id="runErr" role="alert"></p>
  </section>

  ${run ? `<div class="tiles">
    <div class="card tile"><div class="lbl">Top 3</div><div class="n">${counts.top3}</div></div>
    <div class="card tile"><div class="lbl">Moved up</div><div class="n" style="color:var(--green)">${counts.up}</div></div>
    <div class="card tile"><div class="lbl">Confirmed drops</div><div class="n" style="color:var(--red)">${counts.down}</div></div>
    <div class="card tile"><div class="lbl">Needs attention</div><div class="n">${counts.attention}</div></div></div>` : ''}

  <div class="seg" role="tablist">${[['all', 'All'], ['down', 'Drops'], ['up', 'Gains'], ['attention', 'Needs attention']]
    .map(([k, l]) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}">${l}</button>`).join('')}</div>
  <div class="tablewrap card"><table><thead><tr><th>Location</th><th>Keyword</th><th>Last</th><th>This check</th><th>Change</th><th>Map pack</th></tr></thead>
    <tbody>${keywords.filter(k => matchesFilter(k)).map(row).join('') || '<tr><td colspan="6" class="muted">Nothing here.</td></tr>'}</tbody></table></div>`;

  app.querySelectorAll('[data-f]').forEach(b => b.onclick = () => { filter = b.dataset.f; showClient(id); });
  app.querySelectorAll('tr[data-job]').forEach(tr => tr.onclick = () => showEvidence(Number(tr.dataset.job)));
  app.querySelectorAll('form.geo').forEach(f => {
    f.pick.onchange = () => { f.other.hidden = f.pick.value !== '__other'; };
    f.onsubmit = async e => {
      e.preventDefault();
      const canonical = f.pick.value === '__other' ? f.other.value : f.pick.value;
      try { await api(`/api/clients/${id}/geos`, {method: 'PUT', body: JSON.stringify({geo: f.dataset.geo, canonical})}); showClient(id); }
      catch (err) { alert(err.message); }
    };
  });
  document.getElementById('runBtn').onclick = async () => {
    const btn = document.getElementById('runBtn');
    const geo = document.getElementById('geoPick').value;
    const count = keywords.filter(k => !geo || k.geo === geo).length;
    const ok = await confirmAction({
      title: `Check ${count} keyword${count === 1 ? '' : 's'}?`,
      body: `${esc(client.name)} · ${geo ? esc(geo) : 'all locations'} · ${esc(monthName(document.getElementById('month').value))}<br>
        This uses about <b>${(count * 3).toLocaleString()} SerpApi searches</b> (1 to 6 per keyword, more for keywords that are not found).`,
      usage: true, confirm: 'Run checks'});
    if (!ok) return;
    btn.disabled = true;
    try {
      const res = await api(`/api/clients/${id}/runs`, {method: 'POST', body: JSON.stringify({month: document.getElementById('month').value, geo: document.getElementById('geoPick').value || undefined})});
      await showClient(id);
      if (res.skipped) document.getElementById('runErr').textContent = `${res.skipped} keyword${res.skipped > 1 ? 's were' : ' was'} already being checked and left as is.`;
    } catch (err) { document.getElementById('runErr').textContent = err.message; btn.disabled = false; }
  };

  const stopBtn = document.getElementById('stopBtn');
  if (stopBtn) stopBtn.onclick = async () => {
    const ok = await confirmAction({title: 'Stop checks for this client?',
      body: 'Keywords not checked yet are skipped and scheduled rechecks are cancelled. Searches already running finish and keep their results.',
      confirm: 'Stop checks'});
    if (!ok) return;
    try {
      const r = await api(`/api/clients/${id}/stop`, {method: 'POST'});
      await showClient(id);
      document.getElementById('runErr').textContent = `Stopped: ${r.dropped} not started, ${r.cancelled} rechecks cancelled.`;
    } catch (err) { document.getElementById('runErr').textContent = err.message; }
  };

  // While checks run, refresh this page's view. The checks themselves run on the server's schedule.
  if (active) {
    poller = setInterval(() => {
      if (mine === view && !dlg.open) showClient(id).catch(() => {});
    }, 10000);
  }
}

function matchesFilter(k) {
  if (filter === 'all') return true;
  if (filter === 'attention') return ['unresolved', 'needs_location', 'recheck'].includes(k.status);
  if (k.status !== 'confirmed' || k.previous == null) return false;
  return filter === 'up' ? k.rank < k.previous : k.rank > k.previous;
}

function rankText(n) { return n == null ? '<span class="muted">-</span>' : n >= 50 ? 'Not in top 50' : `#${n}`; }

function row(k) {
  const status = {
    queued: '<span class="muted">Waiting</span>',
    running: '<span class="badge b-warn">Checking</span>',
    recheck: `<span class="badge b-warn">Recheck ${k.due_at ? localTime(k.due_at) : ''}</span>`,
    unresolved: '<span class="badge b-warn">Results unstable</span>',
    needs_location: '<span class="badge b-warn">Choose location</span>',
    stopped: '<span class="badge b-flat">Stopped</span>',
  }[k.status];
  const now = k.status === 'confirmed' ? `<td class="num">${rankText(k.rank)}</td>` : `<td>${status || '<span class="muted">Not checked</span>'}</td>`;
  let change = '';
  if (k.status === 'confirmed' && k.previous != null) {
    const d = k.previous - k.rank;
    change = d > 0 ? `<span class="badge b-up">Up ${d}</span>` : d < 0 ? `<span class="badge b-down">Down ${-d}</span>` : '<span class="badge b-flat">No change</span>';
  } else if (k.status === 'confirmed') change = '<span class="badge b-flat">First check</span>';
  const map = k.map_rank ? `#${k.map_rank}` : '<span class="muted">-</span>';
  return `<tr class="${k.job_id ? 'row' : ''}" ${k.job_id ? `data-job="${k.job_id}" tabindex="0"` : ''}>
    <td class="muted">${esc(k.geo)}</td><td>${esc(k.keyword)}</td><td class="num">${rankText(k.job_id ? k.previous : lastFromSheet(k.history))}</td>
    ${now}<td>${change}</td><td>${map}</td></tr>`;
}

function lastFromSheet(history) {
  const key = Object.keys(history).sort().reverse().find(m => history[m].kind === 'rank');
  return key ? history[key].rank : null;
}

// ---------- Confirm ----------
// A small yes/no window. With usage, it also shows how many SerpApi searches are left.
function confirmAction({title, body, confirm, usage = false}) {
  return new Promise(resolve => {
    dlg.innerHTML = `<div class="dlghead"><h2 style="margin:0;font-size:20px">${esc(title)}</h2></div>
      <div class="ev"><p style="margin:6px 0 0">${body}</p>${usage ? '<p class="note" id="usageLine">Checking your SerpApi balance...</p>' : ''}
      <div style="display:flex;gap:10px;justify-content:flex-end;margin:18px 0 14px">
        <button class="btn" id="dlgNo">Cancel</button><button class="btn red" id="dlgYes">${esc(confirm)}</button></div></div>`;
    const done = v => { dlg.close(); resolve(v); };
    dlg.querySelector('#dlgNo').onclick = () => done(false);
    dlg.querySelector('#dlgYes').onclick = () => done(true);
    dlg.oncancel = () => resolve(false);
    dlg.showModal();
    if (usage) api('/api/usage').then(u => {
      const line = dlg.querySelector('#usageLine');
      if (line) line.textContent = u.searchesLeft == null ? 'SerpApi balance unavailable right now.' : `SerpApi searches left: ${u.searchesLeft.toLocaleString()}`;
    }).catch(() => {});
  });
}

// ---------- Evidence ----------
async function showEvidence(jobId) {
  const {job, checks} = await api(`/api/jobs/${jobId}`);
  const verdict = {
    confirmed: `Recorded: ${rankText(job.rank).replace(/<[^>]+>/g, '')}`,
    unresolved: 'Not recorded: the checks disagreed, so last month\'s number stays',
    recheck: `Waiting for a recheck at ${localTime(job.due_at)}`,
    needs_location: 'Waiting for a search location',
    stopped: 'Stopped by the team; not recorded',
  }[job.status] || 'Waiting to be checked';
  dlg.innerHTML = `<div class="dlghead"><div><div class="lbl">${esc(job.geo)} · ${job.status === 'needs_location' ? 'search location not chosen yet' : `searched from ${esc((job.canonical || 'the whole US').replaceAll(',', ', '))}`}</div>
      <h2 style="margin:4px 0 0;font-size:20px">${esc(job.keyword)}</h2>
      <p class="sub">Last confirmed: ${rankText(job.previous).replace(/<[^>]+>/g, '')}. ${esc(verdict)}.</p></div>
    <button class="x" aria-label="Close" onclick="document.getElementById('evidence').close()">&times;</button></div>
    <div class="ev">${checks.map(c => checkBlock(c, job)).join('') || '<p class="note">No checks yet.</p>'}</div>`;
  dlg.showModal();
}

function checkBlock(c, job) {
  const what = c.state === 'found' ? `Found at #${c.rank}` : c.state === 'absent' ? `Not in the ${c.results_seen} results Google served` : `Check did not finish: ${esc(c.reason || '')}`;
  const map = c.map_rank ? `In the map pack at #${c.map_rank}` : c.map_shown ? 'Map pack shown, client not in it' : 'No map pack on this search';
  return `<div class="check"><div><b>${what}</b> <span class="muted">· ${localTime(c.checked_at)} · ${c.searches} search${c.searches === 1 ? '' : 'es'} · ${map}</span></div>
    ${c.matched_url ? `<div class="note">Page: <a href="${esc(c.matched_url)}" target="_blank" rel="noopener">${esc(c.matched_url)}</a></div>` : ''}
    ${c.top_results.length ? `<div class="note" style="margin-top:6px">What Google showed first:</div>
      <ol>${c.top_results.map(h => `<li class="${h && job.keyword && c.matched_url && c.matched_url.includes(h) ? 'hit' : ''}">${esc(h || 'unidentified result')}</li>`).join('')}</ol>` : ''}</div>`;
}

route().catch(() => {});
