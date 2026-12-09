// Matador Rankings worker: team sign-in, client sheets, ranking runs, export.

import {importSheet, exportSheet} from '../../engine/src/importer.js';
import {resolveGeo, mainState} from '../../engine/src/locations.js';
import {signIn, signOutCookie, isSignedIn} from './auth.js';
import {processDue} from './processor.js';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {status, headers: {'Content-Type': 'application/json', ...headers}});
const fail = (message, status = 400) => json({error: message}, status);

const lookupFor = () => {
  const cache = new Map();
  return async q => {
    if (!cache.has(q)) {
      const r = await fetch('https://serpapi.com/locations.json?limit=10&q=' + encodeURIComponent(q));
      cache.set(q, r.ok ? await r.json() : []);
    }
    return cache.get(q);
  };
};

const cleanDomain = d => String(d || '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();

// Last confirmed rank before this month: an earlier run of ours, else the sheet.
function previousFromSheet(history, month) {
  for (const k of Object.keys(history).filter(k => k < month).sort().reverse()) {
    const c = history[k];
    if (c.kind === 'rank') return c.rank;
    if (c.kind === 'new') return null;
  }
  return null;
}

async function createClient(env, body) {
  const name = String(body.name || '').trim();
  if (!name) return fail('Client name is required');
  let sheet;
  try { sheet = importSheet(String(body.csv || '')); } catch (e) { return fail(`Could not read the sheet: ${e.message}`); }
  const domain = cleanDomain(body.domain) || sheet.domain;
  if (!domain) return fail('Website is required (the sheet does not list one)');

  const db = env.DB;
  const client = await db.prepare(`INSERT INTO clients (name, domain, firm_name, sheet_csv) VALUES (?,?,?,?) RETURNING id`)
    .bind(name, domain, String(body.firmName || name).trim(), String(body.csv)).first();

  const geos = [...new Set(sheet.keywords.map(k => k.geo))];
  const state = mainState(geos);
  const lookup = lookupFor();
  const geoRows = [];
  for (const g of geos) {
    const kw = sheet.keywords.find(k => k.geo === g).keyword;
    let r;
    try { r = await resolveGeo(g, {lookup, defaultState: state, keyword: kw}); }
    catch { r = {status: 'needs_review', reason: 'Location lookup failed', candidates: []}; }
    geoRows.push(db.prepare(`INSERT INTO geos (client_id, geo, status, canonical, note, candidates) VALUES (?,?,?,?,?,?)`)
      .bind(client.id, g, r.status, r.canonical ?? null, r.note || r.reason || null, JSON.stringify(r.candidates || [])));
  }
  const kwRows = sheet.keywords.map(k => db.prepare(`INSERT INTO keywords (client_id, sheet_row, geo, keyword, history) VALUES (?,?,?,?,?)`)
    .bind(client.id, k.row, k.geo, k.keyword, JSON.stringify(k.history)));
  const all = [...geoRows, ...kwRows];
  for (let i = 0; i < all.length; i += 50) await db.batch(all.slice(i, i + 50));
  return json({id: client.id, keywords: sheet.keywords.length, months: sheet.months.length});
}

async function listClients(env) {
  const rows = (await env.DB.prepare(`
    SELECT c.id, c.name, c.domain,
      (SELECT COUNT(*) FROM keywords k WHERE k.client_id = c.id) AS keywords,
      (SELECT COUNT(*) FROM geos g WHERE g.client_id = c.id AND g.status = 'needs_review') AS geos_to_review,
      r.id AS run_id, r.month, r.created_at AS run_started, r.finished_at,
      (SELECT COUNT(*) FROM jobs j WHERE j.run_id = r.id) AS jobs,
      (SELECT COUNT(*) FROM jobs j WHERE j.run_id = r.id AND j.status IN ('confirmed','unresolved','needs_location')) AS settled
    FROM clients c LEFT JOIN runs r ON r.id = (SELECT MAX(id) FROM runs WHERE client_id = c.id)
    ORDER BY c.name`).all()).results;
  return json(rows);
}

async function getClient(env, id) {
  const db = env.DB;
  const client = await db.prepare(`SELECT id, name, domain, firm_name, created_at FROM clients WHERE id = ?`).bind(id).first();
  if (!client) return fail('Client not found', 404);
  const geos = (await db.prepare(`SELECT geo, status, canonical, note, candidates FROM geos WHERE client_id = ? ORDER BY geo`).bind(id).all())
    .results.map(g => ({...g, candidates: JSON.parse(g.candidates)}));
  // A month can hold several runs (one per location, or a rerun). Each keyword shows its latest job that month.
  const latest = await db.prepare(`SELECT month FROM runs WHERE client_id = ? ORDER BY id DESC LIMIT 1`).bind(id).first();
  const month = latest?.month ?? null;
  const runs = month ? (await db.prepare(`SELECT id, recheck_minutes, finished_at FROM runs WHERE client_id = ? AND month = ? ORDER BY id`)
    .bind(id, month).all()).results : [];
  const active = runs.some(r => !r.finished_at);
  const run = month ? {month, active, recheck_minutes: runs.at(-1).recheck_minutes,
    finished_at: active ? null : runs.map(r => r.finished_at).sort().at(-1)} : null;
  const keywords = (await db.prepare(`
    SELECT k.id, k.sheet_row, k.geo, k.keyword, k.history, j.id AS job_id, j.status, j.rank, j.previous, j.reason, j.map_rank, j.due_at,
      (SELECT COUNT(*) FROM checks x WHERE x.job_id = j.id) AS checks
    FROM keywords k LEFT JOIN jobs j ON j.id = (SELECT MAX(j2.id) FROM jobs j2 JOIN runs r2 ON r2.id = j2.run_id
      WHERE j2.keyword_id = k.id AND r2.month = ?)
    WHERE k.client_id = ? ORDER BY k.sheet_row`).bind(month ?? '', id).all()).results
    .map(k => ({...k, history: JSON.parse(k.history)}));
  return json({client, geos, run, keywords});
}

async function setGeo(env, id, body) {
  const canonical = String(body.canonical || '').trim();
  if (!canonical) return fail('Choose a location');
  const r = await env.DB.prepare(`UPDATE geos SET status = 'ok', canonical = ?, note = 'Chosen by the team' WHERE client_id = ? AND geo = ?`)
    .bind(canonical, id, String(body.geo)).run();
  if (!r.meta.changes) return fail('Location not found', 404);
  // This month's keywords that were waiting on this location can be checked now, and their runs reopen.
  // Older months stay as they were.
  const waiting = `SELECT j.id FROM jobs j JOIN keywords k ON k.id = j.keyword_id JOIN runs r ON r.id = j.run_id
    WHERE j.status = 'needs_location' AND k.client_id = ?1 AND k.geo = ?2
      AND r.month = (SELECT month FROM runs WHERE client_id = ?1 ORDER BY id DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM jobs o WHERE o.keyword_id = j.keyword_id AND o.status IN ('queued','running','recheck'))`;
  await env.DB.batch([
    env.DB.prepare(`UPDATE runs SET finished_at = NULL WHERE id IN (SELECT run_id FROM jobs WHERE id IN (${waiting}))`).bind(id, String(body.geo)),
    env.DB.prepare(`UPDATE jobs SET status = 'queued', due_at = datetime('now'), reason = NULL, location = ?3 WHERE id IN (${waiting})`)
      .bind(id, String(body.geo), canonical),
  ]);
  return json({ok: true});
}

async function startRun(env, id, body) {
  const db = env.DB;
  const month = String(body.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return fail('Month must look like 2026-12');
  const keywords = (await db.prepare(`SELECT k.id, k.geo, k.history, g.status AS geo_status, g.canonical,
      EXISTS (SELECT 1 FROM jobs o WHERE o.keyword_id = k.id AND o.status IN ('queued','running','recheck')) AS open
    FROM keywords k JOIN geos g ON g.client_id = k.client_id AND g.geo = k.geo WHERE k.client_id = ?`).bind(id).all()).results
    .filter(k => !body.geo || k.geo === body.geo);
  if (!keywords.length) return fail('No keywords match');
  // Keywords still being checked are left alone; the rest can start now.
  const ready = keywords.filter(k => !k.open);
  if (!ready.length) return fail('These keywords are already being checked');
  const minutes = Math.max(1, Number(body.recheckMinutes) || Number(env.RECHECK_DELAY_MINUTES || 180));
  const run = await db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes) VALUES (?,?,?) RETURNING id`).bind(id, month, minutes).first();
  const earlier = new Map((await db.prepare(`SELECT j.keyword_id, j.rank FROM jobs j JOIN runs r ON r.id = j.run_id
    WHERE r.client_id = ? AND r.id < ? AND j.status = 'confirmed' ORDER BY j.id`).bind(id, run.id).all()).results.map(r => [r.keyword_id, r.rank]));
  const stmts = ready.map(k => {
    const previous = earlier.has(k.id) ? earlier.get(k.id) : previousFromSheet(JSON.parse(k.history), month);
    const status = k.geo_status === 'ok' ? 'queued' : 'needs_location';
    return db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, status, reason, location) VALUES (?,?,?,?,?,?)`)
      .bind(run.id, k.id, previous, status, status === 'needs_location' ? 'Choose a search location first' : null,
        status === 'queued' ? k.canonical : null);
  });
  try {
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  } catch (e) {
    // A second click raced this one; the database allows one open job per keyword.
    await db.batch([db.prepare(`DELETE FROM jobs WHERE run_id = ?`).bind(run.id), db.prepare(`DELETE FROM runs WHERE id = ?`).bind(run.id)]);
    return fail('These keywords were just started by someone else', 409);
  }
  return json({id: run.id, jobs: ready.length, skipped: keywords.length - ready.length});
}

// Stop a client's open runs: keywords not yet checked are dropped (nothing was spent on them),
// rechecks are cancelled, and checks already in flight finish and keep their result.
async function stopRuns(env, id) {
  const db = env.DB;
  const open = `SELECT id FROM runs WHERE client_id = ? AND finished_at IS NULL AND stopped_at IS NULL`;
  const [, dropped, cancelled] = await db.batch([
    db.prepare(`UPDATE runs SET stopped_at = datetime('now') WHERE id IN (${open})`).bind(id),
    db.prepare(`DELETE FROM jobs WHERE status IN ('queued', 'needs_location') AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.job_id = jobs.id)
      AND run_id IN (SELECT id FROM runs WHERE client_id = ? AND finished_at IS NULL)`).bind(id),
    db.prepare(`UPDATE jobs SET status = 'stopped', reason = 'Stopped by the team' WHERE status IN ('queued', 'recheck', 'needs_location')
      AND run_id IN (SELECT id FROM runs WHERE client_id = ? AND finished_at IS NULL)`).bind(id),
  ]);
  return json({dropped: dropped.meta.changes, cancelled: cancelled.meta.changes});
}

// SerpApi's own account endpoint is free; it tells the team how many searches are left before a run.
async function usage(env) {
  const r = await fetch('https://serpapi.com/account.json?api_key=' + encodeURIComponent(env.SERPAPI_KEY));
  if (!r.ok) return json({searchesLeft: null});
  const a = await r.json();
  return json({searchesLeft: a.total_searches_left ?? null});
}

async function getJob(env, id) {
  const job = await env.DB.prepare(`SELECT j.*, j.location AS canonical, k.keyword, k.geo FROM jobs j
    JOIN keywords k ON k.id = j.keyword_id WHERE j.id = ?`).bind(id).first();
  if (!job) return fail('Not found', 404);
  const checks = (await env.DB.prepare(`SELECT * FROM checks WHERE job_id = ? ORDER BY id`).bind(id).all()).results
    .map(c => ({...c, top_results: JSON.parse(c.top_results || '[]'), pages: JSON.parse(c.pages || '[]')}));
  return json({job, checks});
}

async function exportCsv(env, id, month) {
  const client = await env.DB.prepare(`SELECT name, sheet_csv FROM clients WHERE id = ?`).bind(id).first();
  if (!client) return fail('Client not found', 404);
  // Every keyword's latest confirmed rank this month, whichever run produced it.
  const rows = (await env.DB.prepare(`SELECT k.sheet_row, j.rank FROM keywords k JOIN jobs j ON j.id = (
      SELECT MAX(j2.id) FROM jobs j2 JOIN runs r2 ON r2.id = j2.run_id
      WHERE j2.keyword_id = k.id AND r2.month = ? AND j2.status = 'confirmed')
    WHERE k.client_id = ?`).bind(month, id).all()).results;
  if (!rows.length) return fail('Nothing confirmed for that month yet', 404);
  const csv = exportSheet(importSheet(client.sheet_csv), month, new Map(rows.map(r => [r.sheet_row, r.rank])));
  const file = `${client.name.replace(/[^A-Za-z0-9 _.-]/g, '').trim()} ${month}.csv`;
  return new Response(csv, {headers: {'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${file}"`}});
}

async function api(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;

  if (path === '/api/login' && method === 'POST') {
    const cookie = await signIn(env, (await request.json().catch(() => ({}))).password);
    return cookie ? json({ok: true}, 200, {'Set-Cookie': cookie}) : fail('Wrong password', 401);
  }
  if (path === '/api/logout' && method === 'POST') return json({ok: true}, 200, {'Set-Cookie': signOutCookie});
  if (!(await isSignedIn(request, env))) return fail('Sign in required', 401);

  const body = method === 'POST' || method === 'PUT' ? await request.json().catch(() => ({})) : {};
  let m;
  if (path === '/api/clients' && method === 'GET') return listClients(env);
  if (path === '/api/clients' && method === 'POST') return createClient(env, body);
  if ((m = path.match(/^\/api\/clients\/(\d+)$/)) && method === 'GET') return getClient(env, Number(m[1]));
  if ((m = path.match(/^\/api\/clients\/(\d+)\/geos$/)) && method === 'PUT') return setGeo(env, Number(m[1]), body);
  if ((m = path.match(/^\/api\/clients\/(\d+)\/runs$/)) && method === 'POST') {
    const res = await startRun(env, Number(m[1]), body);
    if (res.ok) ctx.waitUntil(processDue(env)); // start the first batch right away
    return res;
  }
  if ((m = path.match(/^\/api\/clients\/(\d+)\/stop$/)) && method === 'POST') return stopRuns(env, Number(m[1]));
  if (path === '/api/usage' && method === 'GET') return usage(env);
  if ((m = path.match(/^\/api\/clients\/(\d+)\/export$/)) && method === 'GET') return exportCsv(env, Number(m[1]), url.searchParams.get('month'));
  if ((m = path.match(/^\/api\/jobs\/(\d+)$/)) && method === 'GET') return getJob(env, Number(m[1]));
  return fail('Not found', 404);
}

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname.startsWith('/api/')) {
      try { return await api(request, env, ctx); }
      catch (e) { console.error(e); return fail('Something went wrong on our side', 500); }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processDue(env));
  },
};
