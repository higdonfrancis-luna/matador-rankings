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
  const run = await db.prepare(`SELECT * FROM runs WHERE client_id = ? ORDER BY id DESC LIMIT 1`).bind(id).first();
  const keywords = (await db.prepare(`
    SELECT k.id, k.sheet_row, k.geo, k.keyword, k.history, j.id AS job_id, j.status, j.rank, j.previous, j.reason, j.map_rank, j.due_at,
      (SELECT COUNT(*) FROM checks x WHERE x.job_id = j.id) AS checks
    FROM keywords k LEFT JOIN jobs j ON j.keyword_id = k.id AND j.run_id = ?
    WHERE k.client_id = ? ORDER BY k.sheet_row`).bind(run?.id ?? -1, id).all()).results
    .map(k => ({...k, history: JSON.parse(k.history)}));
  return json({client, geos, run, keywords});
}

async function setGeo(env, id, body) {
  const canonical = String(body.canonical || '').trim();
  if (!canonical) return fail('Choose a location');
  const r = await env.DB.prepare(`UPDATE geos SET status = 'ok', canonical = ?, note = 'Chosen by the team' WHERE client_id = ? AND geo = ?`)
    .bind(canonical, id, String(body.geo)).run();
  if (!r.meta.changes) return fail('Location not found', 404);
  // Keywords that were waiting on this location can be checked now.
  await env.DB.prepare(`UPDATE jobs SET status = 'queued', due_at = datetime('now'), reason = NULL WHERE status = 'needs_location'
    AND keyword_id IN (SELECT id FROM keywords WHERE client_id = ? AND geo = ?)`).bind(id, String(body.geo)).run();
  return json({ok: true});
}

async function startRun(env, id, body) {
  const db = env.DB;
  const month = String(body.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return fail('Month must look like 2026-12');
  const active = await db.prepare(`SELECT id FROM runs WHERE client_id = ? AND finished_at IS NULL`).bind(id).first();
  if (active) return fail('A run is already in progress for this client');
  const minutes = Math.max(1, Number(body.recheckMinutes) || Number(env.RECHECK_DELAY_MINUTES || 180));
  const run = await db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes) VALUES (?,?,?) RETURNING id`).bind(id, month, minutes).first();

  const keywords = (await db.prepare(`SELECT k.id, k.geo, k.history, g.status AS geo_status FROM keywords k
    JOIN geos g ON g.client_id = k.client_id AND g.geo = k.geo WHERE k.client_id = ?`).bind(id).all()).results
    .filter(k => !body.geo || k.geo === body.geo);
  if (!keywords.length) return fail('No keywords match');
  const earlier = new Map((await db.prepare(`SELECT j.keyword_id, j.rank FROM jobs j JOIN runs r ON r.id = j.run_id
    WHERE r.client_id = ? AND r.id < ? AND j.status = 'confirmed' ORDER BY r.id`).bind(id, run.id).all()).results.map(r => [r.keyword_id, r.rank]));
  const stmts = keywords.map(k => {
    const previous = earlier.has(k.id) ? earlier.get(k.id) : previousFromSheet(JSON.parse(k.history), month);
    const status = k.geo_status === 'ok' ? 'queued' : 'needs_location';
    return db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, status, reason) VALUES (?,?,?,?,?)`)
      .bind(run.id, k.id, previous, status, status === 'needs_location' ? 'Choose a search location first' : null);
  });
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return json({id: run.id, jobs: keywords.length});
}

async function getJob(env, id) {
  const job = await env.DB.prepare(`SELECT j.*, k.keyword, k.geo, g.canonical FROM jobs j JOIN keywords k ON k.id = j.keyword_id
    JOIN geos g ON g.client_id = k.client_id AND g.geo = k.geo WHERE j.id = ?`).bind(id).first();
  if (!job) return fail('Not found', 404);
  const checks = (await env.DB.prepare(`SELECT * FROM checks WHERE job_id = ? ORDER BY id`).bind(id).all()).results
    .map(c => ({...c, top_results: JSON.parse(c.top_results || '[]'), pages: JSON.parse(c.pages || '[]')}));
  return json({job, checks});
}

async function exportCsv(env, id, month) {
  const client = await env.DB.prepare(`SELECT name, sheet_csv FROM clients WHERE id = ?`).bind(id).first();
  if (!client) return fail('Client not found', 404);
  const run = await env.DB.prepare(`SELECT id FROM runs WHERE client_id = ? AND month = ? ORDER BY id DESC LIMIT 1`).bind(id, month).first();
  if (!run) return fail('No run for that month', 404);
  const rows = (await env.DB.prepare(`SELECT k.sheet_row, j.rank FROM jobs j JOIN keywords k ON k.id = j.keyword_id
    WHERE j.run_id = ? AND j.status = 'confirmed'`).bind(run.id).all()).results;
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
  if ((m = path.match(/^\/api\/clients\/(\d+)\/export$/)) && method === 'GET') return exportCsv(env, Number(m[1]), url.searchParams.get('month'));
  if ((m = path.match(/^\/api\/jobs\/(\d+)$/)) && method === 'GET') return getJob(env, Number(m[1]));
  if (path === '/api/process' && method === 'POST') return json(await processDue(env));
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
