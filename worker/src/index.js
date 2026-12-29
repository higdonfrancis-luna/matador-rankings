// Matador Rankings worker: team sign-in, client sheets, ranking runs, export.

import {importSheet, exportSheet} from '../../engine/src/importer.js';
import {parseCSV} from '../../engine/src/csv.js';
import {writeXlsx} from '../../engine/src/xlsx.js';
import {resolveGeo, mainState, COUNTRY_CODES} from '../../engine/src/locations.js';
import {SERPAPI} from '../../engine/src/serpapi.js';
import {SERPER} from '../../engine/src/serper.js';
import {signIn, signOutCookie, isSignedIn} from './auth.js';
import {processDue, PACE_PER_MINUTE, providerName} from './processor.js';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {status, headers: {'Content-Type': 'application/json', ...headers}});
const fail = (message, status = 400) => json({error: message}, status);

const PENDING = `('queued', 'running', 'recheck')`;
const MONTH = /^\d{4}-\d{2}$/;
const NO_MONTH = '9999-99';   // sorts after every real month
const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const chunks = (list, size) => Array.from({length: Math.ceil(list.length / size)}, (_, i) => list.slice(i * size, (i + 1) * size));
const isDuplicate = e => /UNIQUE constraint failed/i.test(String(e?.message));

// Google's list of places a search can be made from. Free to query. Returns null when it cannot be reached.
async function findLocations(q) {
  try {
    const r = await fetch(`${SERPAPI}/locations.json?limit=10&q=${encodeURIComponent(q)}`, {signal: AbortSignal.timeout(15000)});
    if (!r.ok) return null;
    const list = await r.json();
    return Array.isArray(list) ? list.filter(l => COUNTRY_CODES.includes(l.country_code)) : null;
  } catch { return null; }
}

const lookupFor = () => {
  const cache = new Map();
  return async q => {
    if (!cache.has(q)) cache.set(q, (await findLocations(q)) || []);
    return cache.get(q);
  };
};

const cleanDomain = d => String(d || '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();

// Last confirmed rank before a month, and the month it is from: our own confirmed result or the sheet's,
// whichever is more recent.
function lastConfirmed(history, month, ours) {
  for (const k of Object.keys(history).filter(k => k < month).sort().reverse()) {
    if (ours && ours.month >= k) break;
    const c = history[k];
    if (c.kind === 'rank') return {rank: c.rank, month: k};
    if (c.kind === 'new') return {rank: null, month: null};
  }
  return ours ? {rank: ours.rank, month: ours.month} : {rank: null, month: null};
}

// Each keyword's most recent rank that we confirmed ourselves in a month before the given one.
async function confirmedBefore(db, clientId, month) {
  const rows = (await db.prepare(`SELECT j.keyword_id, r.month, j.rank FROM jobs j JOIN runs r ON r.id = j.run_id
    WHERE r.client_id = ? AND r.month < ? AND j.status = 'confirmed' ORDER BY r.month, j.id`).bind(clientId, month).all()).results;
  return new Map(rows.map(r => [r.keyword_id, {month: r.month, rank: r.rank}]));
}

// Where each of these locations in a sheet is searched from, as rows for the geos table.
async function locate(geos, sheet) {
  const state = mainState([...new Set(sheet.keywords.map(k => k.geo))]);
  const lookup = lookupFor();
  const rows = [];
  for (const g of geos) {
    const kw = sheet.keywords.find(k => k.geo === g).keyword;
    let r;
    try { r = await resolveGeo(g, {lookup, defaultState: state, keyword: kw}); }
    catch { r = {status: 'needs_review', reason: 'Location lookup failed', candidates: []}; }
    rows.push({geo: g, status: r.status, canonical: r.canonical ?? null, note: r.note || r.reason || null,
      candidates: JSON.stringify(r.candidates || [])});
  }
  return rows;
}

async function createClient(env, body) {
  const name = String(body.name || '').trim();
  if (!name) return fail('Client name is required');
  let sheet;
  try { sheet = importSheet(String(body.csv || '')); } catch (e) { return fail(`Could not read the sheet: ${e.message}`); }
  const domain = cleanDomain(body.domain) || sheet.domain;
  if (!domain) return fail('Website is required (the sheet does not list one)');

  const db = env.DB;
  const taken = () => fail(`A client named "${name}" already exists. Open it from the Clients page.`, 409);
  if (await db.prepare(`SELECT 1 AS found FROM clients WHERE lower(name) = lower(?)`).bind(name).first()) return taken();

  const geoRows = await locate([...new Set(sheet.keywords.map(k => k.geo))], sheet);
  const kwRows = sheet.keywords.map(k => ({row: k.row, geo: k.geo, keyword: k.keyword, history: JSON.stringify(k.history)}));

  // One transaction, so the client arrives complete or not at all. Inside it, the newest client is this one.
  const mine = `(SELECT MAX(id) FROM clients)`;
  let res;
  try {
    res = await db.batch([
      db.prepare(`INSERT INTO clients (name, domain, firm_name, sheet_csv) VALUES (?,?,?,?) RETURNING id`)
        .bind(name, domain, String(body.firmName || name).trim(), String(body.csv)),
      db.prepare(`INSERT INTO geos (client_id, geo, status, canonical, note, candidates)
        SELECT ${mine}, json_extract(value, '$.geo'), json_extract(value, '$.status'), json_extract(value, '$.canonical'),
          json_extract(value, '$.note'), json_extract(value, '$.candidates') FROM json_each(?)`).bind(JSON.stringify(geoRows)),
      ...chunks(kwRows, 200).map(part => db.prepare(`INSERT INTO keywords (client_id, sheet_row, geo, keyword, history)
        SELECT ${mine}, json_extract(value, '$.row'), json_extract(value, '$.geo'), json_extract(value, '$.keyword'),
          json_extract(value, '$.history') FROM json_each(?)`).bind(JSON.stringify(part))),
    ]);
  } catch (e) {
    if (isDuplicate(e)) return taken();   // two people added the same client at the same moment
    throw e;
  }
  return json({id: res[0].results[0].id, keywords: sheet.keywords.length, months: sheet.months.length});
}

// What a sheet holds, without saving anything: used to review many sheets before adding them.
function previewSheet(body) {
  let sheet;
  try { sheet = importSheet(String(body.csv || '')); } catch (e) { return fail(`Could not read the sheet: ${e.message}`); }
  return json({keywords: sheet.keywords.length, locations: new Set(sheet.keywords.map(k => k.geo)).size, domain: sheet.domain || ''});
}

const SHEET_BUSY = 'This client still has checks in progress. Wait for them to finish, or press Stop checks, then upload the sheet again.';
const openJobs = `SELECT 1 FROM jobs j JOIN runs r ON r.id = j.run_id WHERE r.client_id = ?1 AND j.status IN ${PENDING}`;

// Compares a new sheet with the client's keywords: {sheet, version, matched, added, removed, newGeos}, or {error}.
// The same location and keyword, whatever the capitals or spacing, is the same keyword. Duplicate rows pair up in order.
async function compareSheet(db, id, csv) {
  const client = await db.prepare(`SELECT sheet_version FROM clients WHERE id = ?`).bind(id).first();
  if (!client) return {error: fail('Client not found', 404)};
  if (await db.prepare(openJobs).bind(id).first()) return {error: fail(SHEET_BUSY, 409)};
  let sheet;
  try { sheet = importSheet(String(csv || '')); } catch (e) { return {error: fail(`Could not read the sheet: ${e.message}`)}; }
  if (!sheet.keywords.length) return {error: fail('This sheet has no keywords in it')};

  const plain = s => s.toLowerCase().replace(/\s+/g, ' ');
  // A location already on file keeps its spelling, and with it the place the team confirmed.
  const geos = (await db.prepare(`SELECT geo FROM geos WHERE client_id = ?`).bind(id).all()).results.map(g => g.geo);
  const onFile = new Map(geos.map(g => [plain(g), g]));
  for (const k of sheet.keywords) if (!geos.includes(k.geo)) k.geo = onFile.get(plain(k.geo)) ?? k.geo;

  const keyOf = k => JSON.stringify([plain(k.geo), plain(k.keyword)]);
  const existing = (await db.prepare(`SELECT id, geo, keyword, history, retired_at FROM keywords WHERE client_id = ?
    ORDER BY retired_at IS NOT NULL, retired_at DESC, sheet_row`).bind(id).all()).results;
  const unclaimed = new Map();
  for (const k of existing) unclaimed.set(keyOf(k), [...(unclaimed.get(keyOf(k)) || []), k]);
  const matched = [], added = [];
  for (const k of sheet.keywords) {
    const old = unclaimed.get(keyOf(k))?.shift();
    if (!old) { added.push(k); continue; }
    // The new sheet's ranks win, but a month it leaves blank or leaves out never erases one already on file.
    const history = JSON.parse(old.history);
    for (const [month, cell] of Object.entries(k.history)) if (cell.kind !== 'blank' || !history[month]) history[month] = cell;
    matched.push({...k, id: old.id, returning: Boolean(old.retired_at), history});
  }
  const removed = [...unclaimed.values()].flat().filter(k => !k.retired_at);
  const newGeos = [...new Set(sheet.keywords.map(k => k.geo))].filter(g => !geos.includes(g));
  return {sheet, version: client.sheet_version, matched, added, removed, newGeos};
}

// What a new sheet would change for a client, without saving anything.
async function previewNewSheet(env, id, body) {
  const c = await compareSheet(env.DB, id, body.csv);
  if (c.error) return c.error;
  const label = ({geo, keyword}) => ({geo, keyword});
  return json({version: c.version, matched: c.matched.filter(k => !k.returning).length, returning: c.matched.filter(k => k.returning).map(label),
    added: c.added.map(label), removed: c.removed.map(label), newLocations: c.newGeos.length});
}

// Replaces a client's sheet: its order, its keywords and its other columns. version is the one the preview showed.
async function replaceSheet(env, id, body) {
  const db = env.DB;
  const c = await compareSheet(db, id, body.csv);
  if (c.error) return c.error;
  const changed = () => fail('This client was changed by someone else in the meantime. Choose the sheet again to see what it would change now.', 409);
  if (body.version !== c.version) return changed();
  const geoRows = await locate(c.newGeos, c.sheet);
  const rows = list => list.map(k => ({id: k.id, row: k.row, geo: k.geo, keyword: k.keyword, history: JSON.stringify(k.history)}));

  // One transaction, and every statement in it does nothing if another sheet was saved or a check was started
  // since the comparison above. The version moves last, so the statements before it all see the same one.
  const unchanged = `EXISTS (SELECT 1 FROM clients WHERE id = ?1 AND sheet_version = ?2) AND NOT EXISTS (${openJobs})`;
  const write = (sql, data) => db.prepare(sql).bind(id, c.version, typeof data === 'string' ? data : JSON.stringify(data));
  const res = await db.batch([
    write(`UPDATE keywords SET retired_at = datetime('now') WHERE client_id = ?1 AND id IN (SELECT value FROM json_each(?3))
      AND ${unchanged}`, c.removed.map(k => k.id)),
    ...chunks(rows(c.matched), 200).map(part => write(`UPDATE keywords SET sheet_row = json_extract(n.value, '$.row'),
        geo = json_extract(n.value, '$.geo'), keyword = json_extract(n.value, '$.keyword'), history = json_extract(n.value, '$.history'),
        retired_at = NULL
      FROM json_each(?3) n WHERE keywords.client_id = ?1 AND keywords.id = json_extract(n.value, '$.id') AND ${unchanged}`, part)),
    write(`INSERT INTO geos (client_id, geo, status, canonical, note, candidates)
      SELECT ?1, json_extract(value, '$.geo'), json_extract(value, '$.status'), json_extract(value, '$.canonical'),
        json_extract(value, '$.note'), json_extract(value, '$.candidates') FROM json_each(?3) WHERE ${unchanged}`, geoRows),
    ...chunks(rows(c.added), 200).map(part => write(`INSERT INTO keywords (client_id, sheet_row, geo, keyword, history)
      SELECT ?1, json_extract(value, '$.row'), json_extract(value, '$.geo'), json_extract(value, '$.keyword'),
        json_extract(value, '$.history') FROM json_each(?3) WHERE ${unchanged}`, part)),
    write(`UPDATE clients SET sheet_csv = ?3, sheet_version = sheet_version + 1 WHERE id = ?1 AND ${unchanged}`, String(body.csv)),
  ]);
  return res.at(-1).meta.changes ? json({ok: true}) : changed();
}

async function listClients(env) {
  const rows = (await env.DB.prepare(`
    SELECT c.id, c.name, c.domain, c.schedule, c.schedule_day,
      (SELECT COUNT(*) FROM keywords k WHERE k.client_id = c.id AND k.retired_at IS NULL) AS keywords,
      (SELECT COUNT(*) FROM geos g WHERE g.client_id = c.id AND g.status = 'needs_review'
        AND EXISTS (SELECT 1 FROM keywords k WHERE k.client_id = g.client_id AND k.geo = g.geo AND k.retired_at IS NULL)) AS geos_to_review,
      (SELECT month FROM runs WHERE client_id = c.id ORDER BY id DESC LIMIT 1) AS month,
      (SELECT COUNT(*) FROM jobs j JOIN runs r ON r.id = j.run_id WHERE r.client_id = c.id AND j.status IN ('queued', 'running')) AS checking,
      (SELECT COUNT(*) FROM jobs j JOIN runs r ON r.id = j.run_id WHERE r.client_id = c.id AND j.status = 'recheck') AS rechecks,
      (SELECT COUNT(DISTINCT j.keyword_id) FROM jobs j JOIN runs r ON r.id = j.run_id JOIN keywords k ON k.id = j.keyword_id
        WHERE r.client_id = c.id AND k.retired_at IS NULL AND j.status = 'confirmed'
        AND r.month = (SELECT month FROM runs WHERE client_id = c.id ORDER BY id DESC LIMIT 1)) AS confirmed
    FROM clients c ORDER BY c.name`).all()).results;
  return json(rows);
}

async function getClient(env, id, wanted) {
  const db = env.DB;
  const client = await db.prepare(`SELECT id, name, domain, firm_name, created_at, schedule, schedule_day FROM clients WHERE id = ?`).bind(id).first();
  if (!client) return fail('Client not found', 404);
  const geos = (await db.prepare(`SELECT geo, status, canonical, note, candidates FROM geos g WHERE client_id = ?
      AND EXISTS (SELECT 1 FROM keywords k WHERE k.client_id = g.client_id AND k.geo = g.geo AND k.retired_at IS NULL) ORDER BY geo`).bind(id).all())
    .results.map(g => ({...g, candidates: JSON.parse(g.candidates)}));
  // The month on screen: the one asked for, else the month of the newest run.
  const newest = await db.prepare(`SELECT month, recheck_minutes FROM runs WHERE client_id = ? ORDER BY id DESC LIMIT 1`).bind(id).first();
  const month = MONTH.test(wanted || '') ? wanted : newest?.month ?? null;
  // A month can hold several runs (one per location, or a rerun). Each keyword shows its latest job that month,
  // except that a stopped job never hides an earlier result, and a job left waiting for a location that has since
  // been confirmed counts as not checked. The page works out what is in progress from those jobs.
  const ours = await confirmedBefore(db, id, month ?? NO_MONTH);
  const keywords = (await db.prepare(`
    SELECT k.id, k.geo, k.keyword, k.history, j.id AS job_id, j.status, j.rank, j.previous, j.reason, j.map_rank, j.due_at, j.updated_at
    FROM keywords k JOIN geos g ON g.client_id = k.client_id AND g.geo = k.geo
    LEFT JOIN jobs j ON j.id = (SELECT j2.id FROM jobs j2 JOIN runs r2 ON r2.id = j2.run_id
      WHERE j2.keyword_id = k.id AND r2.month = ? AND NOT (j2.status = 'needs_location' AND g.status = 'ok')
      ORDER BY j2.status = 'stopped', j2.id DESC LIMIT 1)
    WHERE k.client_id = ? AND k.retired_at IS NULL ORDER BY k.sheet_row`).bind(month ?? '', id).all()).results
    .map(({history, ...k}) => ({...k, history: JSON.parse(history)}))
    .map(k => {
      const found = lastConfirmed(k.history, month ?? NO_MONTH, ours.get(k.id));
      // A job keeps the rank it was compared with; its month is shown only while it is still the same rank.
      const last = k.job_id ? k.previous : found.rank;
      return {...k, last, last_month: last != null && last === found.rank ? found.month : null};
    });
  // Work still open in other months, so it is never out of sight.
  const elsewhere = (await db.prepare(`SELECT r.month, SUM(j.status IN ('queued', 'running')) AS checking, SUM(j.status = 'recheck') AS rechecks
    FROM jobs j JOIN runs r ON r.id = j.run_id WHERE r.client_id = ? AND r.month != ? AND j.status IN ${PENDING}
    GROUP BY r.month ORDER BY r.month DESC`).bind(id, month ?? '').all()).results;
  // Searches that were already under way when the team pressed Stop; they finish and then the run is over.
  const stopping = await db.prepare(`SELECT COUNT(*) AS n FROM jobs j JOIN runs r ON r.id = j.run_id
    WHERE r.client_id = ? AND r.stopped_at IS NOT NULL AND j.status = 'running'`).bind(id).first('n');
  const page = {client, geos, month, elsewhere, stopping, pace: PACE_PER_MINUTE, provider: providerName(env)};
  if (wanted !== null) return json({...page, keywords: keywords.map(({history, previous, ...k}) => k)});

  // A tab opened before pages could notice a new version asks without a month and reads the older shape
  // (run, history, previous). It keeps getting those so it carries on working until it is refreshed.
  // This branch can go once no such tab can still be open.
  const active = elsewhere.length > 0 || keywords.some(k => ['queued', 'running', 'recheck'].includes(k.status));
  const lastUpdate = keywords.map(k => k.updated_at).filter(Boolean).sort().at(-1) || sqlNow();
  const run = month ? {month, active, recheck_minutes: newest.recheck_minutes, finished_at: active ? null : lastUpdate} : null;
  return json({...page, run, keywords});
}

async function searchLocations(q) {
  q = String(q || '').trim();
  if (q.length < 2) return fail('Type at least two letters or a ZIP code');
  const found = await findLocations(q);
  if (found === null) return fail('Could not reach the location list just now. Please try again.', 503);
  return json({results: found.map(l => ({canonical: l.canonical_name, type: l.target_type || ''}))});
}

async function setGeo(env, id, body) {
  const db = env.DB;
  const geo = String(body.geo ?? '');
  const canonical = String(body.canonical || '').trim();
  if (!canonical) return fail('Choose a location first');
  const row = await db.prepare(`SELECT 1 AS found FROM geos WHERE client_id = ? AND geo = ?`).bind(id, geo).first();
  if (!row) return fail("That location is not in this client's sheet", 404);

  // Only places Google knows can be searched from; a mistyped one would make every check fail.
  const same = l => l.canonical_name.toLowerCase() === canonical.toLowerCase();
  const known = await findLocations(canonical);
  if (known === null) return fail('Could not reach the location list just now. Please try again.', 503);
  // The full name only reaches the first 10 places that contain it, so a state can be crowded out by its own
  // towns ("Maryland,United States"); its name alone ("Maryland") is the search Find used, which lists it.
  let match = known.find(same);
  if (!match && canonical.includes(',')) {
    const byName = await findLocations(canonical.split(',')[0]);
    if (byName === null) return fail('Could not reach the location list just now. Please try again.', 503);
    match = byName.find(same);
  }
  if (!match) return fail(`Google has no location called "${canonical}". Use Find and choose one from the list.`);

  // Keywords waiting on this location in the client's newest reporting month can be checked now: for each keyword
  // its newest waiting job is queued, unless the keyword is already being checked. Earlier months (even if their run
  // was started more recently) and stopped runs stay as they are.
  const waiting = `SELECT j.id FROM jobs j JOIN keywords k ON k.id = j.keyword_id JOIN runs r ON r.id = j.run_id
    WHERE j.status = 'needs_location' AND k.client_id = ? AND k.geo = ? AND k.retired_at IS NULL AND r.stopped_at IS NULL
      AND r.month = (SELECT MAX(month) FROM runs WHERE client_id = ?)
      AND NOT EXISTS (SELECT 1 FROM jobs o WHERE o.keyword_id = j.keyword_id AND o.status IN ${PENDING})
      AND j.id = (SELECT MAX(n.id) FROM jobs n JOIN runs rn ON rn.id = n.run_id
        WHERE n.keyword_id = j.keyword_id AND n.status = 'needs_location' AND rn.stopped_at IS NULL AND rn.month = r.month)`;
  // One transaction: either the location and its waiting keywords all change, or nothing does.
  const [, requeued] = await db.batch([
    db.prepare(`UPDATE runs SET finished_at = NULL WHERE id IN (SELECT run_id FROM jobs WHERE id IN (${waiting}))`).bind(id, geo, id),
    db.prepare(`UPDATE jobs SET status = 'queued', due_at = datetime('now'), reason = NULL, location = ? WHERE id IN (${waiting})`)
      .bind(match.canonical_name, id, geo, id),
    // A duplicate still waiting in that same month and run state was superseded by the job just queued (or by a
    // check already under way). Earlier months and stopped runs are history and are left exactly as they are.
    db.prepare(`DELETE FROM jobs WHERE status = 'needs_location' AND id IN (
      SELECT j.id FROM jobs j JOIN keywords k ON k.id = j.keyword_id JOIN runs r ON r.id = j.run_id
      WHERE k.client_id = ? AND k.geo = ? AND k.retired_at IS NULL AND r.stopped_at IS NULL
        AND r.month = (SELECT MAX(month) FROM runs WHERE client_id = ?))`).bind(id, geo, id),
    db.prepare(`UPDATE geos SET status = 'ok', canonical = ?, note = 'Chosen by the team' WHERE client_id = ? AND geo = ?`)
      .bind(match.canonical_name, id, geo),
  ]);
  return json({ok: true, canonical: match.canonical_name, requeued: requeued.meta.changes});
}

async function startRun(env, id, body) {
  const db = env.DB;
  const month = String(body.month || '');
  if (!MONTH.test(month)) return fail('Month must look like 2026-12');
  // A run spends money, so it starts only from a confirmation that named its keywords, and only those may start.
  // One that was still being checked then, and so was not in the approved count, is not checked again just because
  // it has finished since. A tab on an older build names none: it is asked to refresh rather than left to start
  // more than its confirmation showed. It can still read results, export and stop.
  if (!Array.isArray(body.keywords) || !body.keywords.every(Number.isInteger)) {
    return fail('This page is out of date. Refresh it, then confirm the run again.', 409);
  }
  const approved = new Set(body.keywords);
  const keywords = (await db.prepare(`SELECT k.id, k.geo, k.history, g.status AS geo_status,
      EXISTS (SELECT 1 FROM jobs o WHERE o.keyword_id = k.id AND o.status IN ${PENDING}) AS open,
      EXISTS (SELECT 1 FROM jobs o JOIN runs r ON r.id = o.run_id WHERE o.keyword_id = k.id AND o.status = 'needs_location'
        AND r.month = ? AND r.stopped_at IS NULL) AS waiting
    FROM keywords k JOIN geos g ON g.client_id = k.client_id AND g.geo = k.geo
    WHERE k.client_id = ? AND k.retired_at IS NULL`).bind(month, id).all()).results
    .filter(k => (!body.geo || k.geo === body.geo) && approved.has(k.id));
  if (!keywords.length) return fail('No keywords match');
  // Keywords still being checked, or already waiting this month for their location, are left alone; the rest can start now.
  const ready = keywords.filter(k => !k.open && !(k.geo_status !== 'ok' && k.waiting));
  if (!ready.length) return fail(keywords.some(k => k.open) ? 'These keywords are already being checked'
    : 'These keywords are already waiting for their location to be confirmed');
  const minutes = Number(env.RECHECK_DELAY_MINUTES) > 0 ? Number(env.RECHECK_DELAY_MINUTES) : 180;
  const ours = await confirmedBefore(db, id, month);
  const jobs = ready.map(k => ({k: k.id, p: lastConfirmed(JSON.parse(k.history), month, ours.get(k.id)).rank}));
  // One transaction: the run and all of its jobs, or nothing. Inside it, the newest run is this one, and each
  // job takes its location from the location list as it stands at that moment, so a location confirmed
  // while this request was being prepared is never missed.
  let res;
  try {
    res = await db.batch([
      db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes) VALUES (?,?,?) RETURNING id`).bind(id, month, minutes),
      ...chunks(jobs, 200).map(part => db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, status, reason, location)
        SELECT (SELECT MAX(id) FROM runs), k.id, json_extract(value, '$.p'),
          CASE WHEN g.status = 'ok' THEN 'queued' ELSE 'needs_location' END,
          CASE WHEN g.status = 'ok' THEN NULL ELSE 'Choose a search location first' END,
          CASE WHEN g.status = 'ok' THEN g.canonical END
        FROM json_each(?) JOIN keywords k ON k.id = json_extract(value, '$.k') AND k.retired_at IS NULL
          JOIN geos g ON g.client_id = k.client_id AND g.geo = k.geo`).bind(JSON.stringify(part))),
      db.prepare(`SELECT COUNT(*) AS total, COUNT(CASE WHEN status = 'needs_location' THEN 1 END) AS waiting
        FROM jobs WHERE run_id = (SELECT MAX(id) FROM runs WHERE client_id = ?)`).bind(id),
    ]);
  } catch (e) {
    // A second click raced this one; the database allows one open job per keyword.
    if (isDuplicate(e)) return fail('These keywords were just started by someone else', 409);
    throw e;
  }
  const {total, waiting} = res.at(-1).results[0];
  return json({id: res[0].results[0].id, jobs: total, skipped: keywords.length - total,
    queued: total - waiting, waiting});
}

// The date and time where the team works; schedules are in Central time.
function centralNow(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: 'America/Chicago', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short'}).formatToParts(now).map(x => [x.type, x.value]));
  return {date: `${p.year}-${p.month}-${p.day}`, month: `${p.year}-${p.month}`, day: Number(p.day), hour: Number(p.hour),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday)};
}

// The team chooses, per client, whether checks start on their own: off, every week on a weekday, or every month on a day.
async function setSchedule(env, id, body) {
  const schedule = String(body.schedule || '');
  const day = Number(body.day);
  if (!['off', 'weekly', 'monthly'].includes(schedule)) return fail('Choose Off, Every week or Every month');
  if (schedule === 'weekly' && !(Number.isInteger(day) && day >= 0 && day <= 6)) return fail('Choose a day of the week');
  if (schedule === 'monthly' && !(Number.isInteger(day) && day >= 1 && day <= 28)) return fail('Choose a day from 1 to 28');
  // Today counts as already handled, so saving a schedule never starts a run on the spot; the first one is the next due day.
  const today = centralNow(new Date(env.SCHEDULE_NOW || Date.now())).date;
  const r = await env.DB.prepare(`UPDATE clients SET schedule = ?, schedule_day = ?, last_scheduled = ? WHERE id = ?`)
    .bind(schedule, schedule === 'off' ? null : day, today, id).run();
  if (!r.meta.changes) return fail('Client not found', 404);
  return json({ok: true, schedule, day: schedule === 'off' ? null : day});
}

// Called by the cron tick. From 6 AM Central on a client's due day, start its checks for the current month, once.
async function startScheduled(env) {
  const t = centralNow(new Date(env.SCHEDULE_NOW || Date.now()));
  if (t.hour < 6) return;
  // Marking the day and picking the clients is one statement, so overlapping ticks cannot start a client twice.
  const due = (await env.DB.prepare(`UPDATE clients SET last_scheduled = ?
    WHERE (last_scheduled IS NULL OR last_scheduled != ?)
      AND ((schedule = 'weekly' AND schedule_day = ?) OR (schedule = 'monthly' AND schedule_day = ?))
    RETURNING id`).bind(t.date, t.date, t.weekday, t.day).all()).results;
  for (const c of due) {
    const keywords = (await env.DB.prepare(`SELECT id FROM keywords WHERE client_id = ? AND retired_at IS NULL`).bind(c.id).all()).results.map(k => k.id);
    const res = await startRun(env, c.id, {month: t.month, keywords});
    if (!res.ok) console.log('scheduled run not started', c.id, await res.text());
  }
}

// Stop a client's runs that still have work: keywords not yet checked are dropped (nothing was spent
// on them), rechecks are cancelled, and checks already in flight finish and keep their result.
async function stopRuns(env, id) {
  const db = env.DB;
  const stoppedRuns = `SELECT id FROM runs WHERE client_id = ? AND stopped_at IS NOT NULL`;
  const [, dropped, cancelled] = await db.batch([
    db.prepare(`UPDATE runs SET stopped_at = datetime('now') WHERE client_id = ? AND stopped_at IS NULL AND EXISTS
      (SELECT 1 FROM jobs WHERE jobs.run_id = runs.id AND jobs.status IN ('queued', 'running', 'recheck', 'needs_location'))`).bind(id),
    db.prepare(`DELETE FROM jobs WHERE status IN ('queued', 'needs_location') AND run_id IN (${stoppedRuns})
      AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.job_id = jobs.id)`).bind(id),
    db.prepare(`UPDATE jobs SET status = 'stopped', reason = 'Stopped by the team', updated_at = datetime('now')
      WHERE status IN ('queued', 'recheck', 'needs_location') AND run_id IN (${stoppedRuns})`).bind(id),
  ]);
  return json({dropped: dropped.meta.changes, cancelled: cancelled.meta.changes});
}

// The provider's own account endpoint is free; it tells the team how many searches are left before a run.
async function usage(env) {
  try {
    if (providerName(env) === 'Serper') {
      const r = await fetch(`${SERPER}/account`, {headers: {'X-API-KEY': env.SERPER_API_KEY}, signal: AbortSignal.timeout(10000)});
      const a = r.ok ? await r.json() : {};
      return json({searchesLeft: a.balance ?? null});
    }
    const r = await fetch(`${SERPAPI}/account.json?api_key=${encodeURIComponent(env.SERPAPI_KEY)}`, {signal: AbortSignal.timeout(10000)});
    const a = r.ok ? await r.json() : {};
    return json({searchesLeft: a.total_searches_left ?? null});
  } catch { return json({searchesLeft: null}); }
}

async function getJob(env, id) {
  const job = await env.DB.prepare(`SELECT j.*, j.location AS canonical, k.keyword, k.geo FROM jobs j
    JOIN keywords k ON k.id = j.keyword_id WHERE j.id = ?`).bind(id).first();
  if (!job) return fail('Not found', 404);
  const checks = (await env.DB.prepare(`SELECT * FROM checks WHERE job_id = ? ORDER BY id`).bind(id).all()).results
    .map(c => ({...c, top_results: JSON.parse(c.top_results || '[]'), pages: JSON.parse(c.pages || '[]')}));
  return json({job, checks});
}

// The team's rank sheet with every confirmed month up to the one asked for filled in: {name, csv}, or {error}.
async function filledSheet(env, id, month) {
  if (!MONTH.test(String(month))) return {error: fail('Month must look like 2026-12')};
  const client = await env.DB.prepare(`SELECT name, sheet_csv FROM clients WHERE id = ?`).bind(id).first();
  if (!client) return {error: fail('Client not found', 404)};
  // Every month up to the one asked for gets its confirmed ranks, so last month's results are still there
  // in this month's file. Within a month, a keyword's latest confirmed rank wins, whichever run produced it.
  const rows = (await env.DB.prepare(`SELECT r.month, k.sheet_row, j.rank FROM jobs j JOIN runs r ON r.id = j.run_id
      JOIN keywords k ON k.id = j.keyword_id
    WHERE r.client_id = ? AND r.month <= ? AND j.status = 'confirmed' AND k.retired_at IS NULL ORDER BY r.month, j.id`).bind(id, month).all()).results;
  const byMonth = new Map();
  for (const r of rows) {
    if (!byMonth.has(r.month)) byMonth.set(r.month, new Map());
    byMonth.get(r.month).set(r.sheet_row, r.rank);
  }
  if (!byMonth.has(month)) return {error: fail('Nothing confirmed for that month yet', 404)};
  let csv = client.sheet_csv;
  for (const [m, values] of byMonth) csv = exportSheet(importSheet(csv), m, values);
  return {name: client.name, csv};
}

const download = (name, month, type, kind) => ({'Content-Type': type,
  'Content-Disposition': `attachment; filename="${name.replace(/[^A-Za-z0-9 _.-]/g, '').trim()} ${month}.${kind}"`});

async function exportCsv(env, id, month) {
  const sheet = await filledSheet(env, id, month);
  if (sheet.error) return sheet.error;
  return new Response(sheet.csv, {headers: download(sheet.name, month, 'text/csv; charset=utf-8', 'csv')});
}

// "2026-11" -> "Nov 26", and the month before a month.
const shortMonth = k => new Date(k + '-15T12:00:00Z').toLocaleString('en-US', {month: 'short', timeZone: 'UTC'}) + ' ' + k.slice(2, 4);
const monthBefore = k => new Date(Date.UTC(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 2, 15)).toISOString().slice(0, 7);

const NOT_CHECKED = {queued: 'Waiting', running: 'Checking', recheck: 'Recheck', unresolved: 'Results unstable',
  needs_location: 'Choose location', stopped: 'Stopped'};
const rankValue = n => n >= 50 ? 'Not in top 50' : n;
// Rank sheet cells that are plain numbers go in as numbers so they sort; a ZIP code like 02134 stays as text.
const NUMBER_TEXT = /^(0|-?[1-9]\d*)(\.\d+)?$/;

// One workbook, two tabs: the results as on screen, and the team's rank sheet as the CSV export gives it.
async function exportXlsx(env, id, month) {
  const sheet = await filledSheet(env, id, month);
  if (sheet.error) return sheet.error;
  const {keywords} = await (await getClient(env, id, month)).json();
  const before = monthBefore(month);
  const results = keywords.map(k => {
    const confirmed = k.status === 'confirmed';
    let last = k.last == null ? '' : rankValue(k.last);
    if (last !== '' && k.last_month && k.last_month !== before) last = `${last} (${shortMonth(k.last_month)})`;
    return [k.geo, k.keyword, confirmed ? rankValue(k.rank) : NOT_CHECKED[k.status] || 'Not checked', last,
      confirmed ? (k.last == null ? 'First check' : k.last - k.rank) : '', k.map_rank || ''];
  });
  const bytes = writeXlsx([
    {name: 'Results', signed: [4], rows: [['Geo', 'Keyword', `This check (${shortMonth(month)})`, `Last month (${shortMonth(before)})`,
      'Change', 'Map Pack'], ...results]},
    {name: 'Rank sheet', rows: parseCSV(sheet.csv).map(r => r.map(v => NUMBER_TEXT.test(v) ? Number(v) : v))},
  ]);
  return new Response(bytes, {headers: download(sheet.name, month, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx')});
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
  if (path === '/api/clients/preview' && method === 'POST') return previewSheet(body);
  if ((m = path.match(/^\/api\/clients\/(\d+)$/)) && method === 'GET') return getClient(env, Number(m[1]), url.searchParams.get('month'));
  if ((m = path.match(/^\/api\/clients\/(\d+)\/sheet\/preview$/)) && method === 'POST') return previewNewSheet(env, Number(m[1]), body);
  if ((m = path.match(/^\/api\/clients\/(\d+)\/sheet$/)) && method === 'PUT') return replaceSheet(env, Number(m[1]), body);
  if ((m = path.match(/^\/api\/clients\/(\d+)\/geos$/)) && method === 'PUT') return setGeo(env, Number(m[1]), body);
  if ((m = path.match(/^\/api\/clients\/(\d+)\/runs$/)) && method === 'POST') return startRun(env, Number(m[1]), body);
  if (path === '/api/locations' && method === 'GET') return searchLocations(url.searchParams.get('q'));
  if ((m = path.match(/^\/api\/clients\/(\d+)\/stop$/)) && method === 'POST') return stopRuns(env, Number(m[1]));
  if ((m = path.match(/^\/api\/clients\/(\d+)\/schedule$/)) && method === 'PUT') return setSchedule(env, Number(m[1]), body);
  if (path === '/api/usage' && method === 'GET') return usage(env);
  if ((m = path.match(/^\/api\/clients\/(\d+)\/export$/)) && method === 'GET') return exportCsv(env, Number(m[1]), url.searchParams.get('month'));
  if ((m = path.match(/^\/api\/clients\/(\d+)\/excel$/)) && method === 'GET') return exportXlsx(env, Number(m[1]), url.searchParams.get('month'));
  if ((m = path.match(/^\/api\/jobs\/(\d+)$/)) && method === 'GET') return getJob(env, Number(m[1]));
  return fail('Not found', 404);
}

// Every reply carries the build it came from, so an open tab can tell when it is out of date.
const stamp = (res, env) => {
  const out = new Response(res.body, res);
  out.headers.set('X-App-Version', env.APP_VERSION || 'dev');
  out.headers.set('Cache-Control', 'no-store');
  return out;
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return stamp(await api(request, env, ctx), env); }
      catch (e) {
        console.error('api error', request.method, url.pathname, e?.stack || e);
        return stamp(fail('Something went wrong on our side. Please try again in a moment.', 500), env);
      }
    }
    return env.ASSETS.fetch(request);
  },
  // Checks run here, on the schedule, never inside a page request: a request's background work
  // is cut off about 30 seconds after its reply, which would strand checks half-done.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(startScheduled(env).catch(e => console.error('startScheduled failed', e?.stack || e))
      .then(() => processDue(env)).catch(e => console.error('processDue failed', e?.stack || e)));
  },
};
