// From the repo root: npm ci --prefix worker && node --test tests/worker/api-regressions.test.mjs
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { importSheet } from '../../engine/src/importer.js';
import { startApp, zip } from './local-app.mjs';

let app, db, api, addClient;
before(async () => {
  app = await startApp();
  ({ db, api, addClient } = app);
});
after(async () => { await app?.dispose(); });

test('the API requires sign-in and accepts the test team session', async () => {
  assert.equal((await api('GET', '/api/clients', undefined, '')).status, 401);
  assert.equal((await api('GET', '/api/clients')).status, 200);
});

test('a failed import can be retried without exposing a second, partial client', async () => {
  const name = 'Interrupted import';
  const rows = Array.from({ length: 61 }, (_, i) => 'USA,,fixture-' + i + ',3,keep');
  await db.prepare(`CREATE TRIGGER interrupt_import BEFORE INSERT ON keywords
    WHEN NEW.keyword = 'fixture-55' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`).run();
  try {
    assert.equal((await addClient(name, rows)).ok, false);
  } finally {
    await db.prepare('DROP TRIGGER interrupt_import').run();
  }
  const failedList = await (await api('GET', '/api/clients')).json();
  const retry = await addClient(name, rows);
  assert.equal(retry.ok, true);
  const retriedList = await (await api('GET', '/api/clients')).json();
  const visibleCounts = list => list.filter(c => c.name === name).map(c => c.keywords);
  assert.deepEqual({ afterFailure: visibleCounts(failedList), afterRetry: visibleCounts(retriedList) },
    { afterFailure: [], afterRetry: [61] });
});

test('confirming a GEO blocked twice queues a single check and leaves no stranded keyword', async () => {
  const client = await addClient('Two blocked runs', ['"Fixture District, AZ",,fixture keyword,3,keep']);
  assert.equal(client.ok, true);
  const { id } = await client.json();
  const endpoint = '/api/clients/' + id;
  const first = await api('POST', endpoint + '/runs', { month: '2026-12' });
  assert.equal(first.ok, true);
  const repeat = await api('POST', endpoint + '/runs', { month: '2026-12' });
  if (!repeat.ok) assert.match((await repeat.json()).error, /already|pending|in progress/i);
  const save = await api('PUT', endpoint + '/geos', {
    geo: 'Fixture District, AZ', canonical: zip.canonical_name,
  });
  const geo = await db.prepare('SELECT status FROM geos WHERE client_id = ?').bind(id).first('status');
  const jobs = (await db.prepare(`SELECT j.status FROM jobs j JOIN keywords k ON k.id = j.keyword_id
    WHERE k.client_id = ?`).bind(id).all()).results.map(j => j.status);
  assert.deepEqual({ http: save.status, geo, waiting: jobs.filter(s => s === 'needs_location').length,
    eligible: jobs.filter(s => ['queued', 'running', 'recheck', 'confirmed'].includes(s)).length },
  { http: 200, geo: 'ok', waiting: 0, eligible: 1 });
});

test('January export retains December, the last confirmed rerun, and unrelated sheet cells', async () => {
  const client = await addClient('Monthly export', ['USA,,stable keyword,9,unchanged']);
  assert.equal(client.ok, true);
  const { id } = await client.json();
  const keyword = await db.prepare('SELECT id FROM keywords WHERE client_id = ?').bind(id).first('id');
  for (const [month, status, rank] of [
    ['2026-12', 'confirmed', 7], ['2027-01', 'confirmed', 4], ['2027-01', 'unresolved', null],
  ]) {
    const run = await db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes, finished_at)
      VALUES (?, ?, 180, datetime('now')) RETURNING id`).bind(id, month).first('id');
    await db.prepare('INSERT INTO jobs (run_id, keyword_id, status, rank) VALUES (?, ?, ?, ?)')
      .bind(run, keyword, status, rank).run();
  }
  const response = await api('GET', '/api/clients/' + id + '/export?month=2027-01');
  assert.equal(response.status, 200);
  const sheet = importSheet(await response.text());
  const history = sheet.keywords[0].history;
  assert.deepEqual(sheet.months.map(m => m.key), ['2027-01', '2026-12', '2026-11']);
  assert.deepEqual(sheet.months.map(m => history[m.key].rank), [4, 7, 9]);
  assert.equal(sheet.table[1][sheet.table[0].indexOf('Notes')], 'unchanged');
});

test('saving a location queues the newest month and leaves an earlier month\'s waiting keyword in place', async () => {
  const client = await addClient('Two waiting months', ['"Fixture District, AZ",,fixture keyword,3,keep']);
  const { id } = await client.json();
  const endpoint = '/api/clients/' + id;
  assert.equal((await api('POST', endpoint + '/runs', { month: '2026-12' })).ok, true);
  assert.equal((await api('POST', endpoint + '/runs', { month: '2027-01' })).ok, true);
  const save = await api('PUT', endpoint + '/geos', { geo: 'Fixture District, AZ', canonical: zip.canonical_name });
  assert.equal(save.status, 200);
  const jobs = (await db.prepare(`SELECT r.month, j.status, j.location FROM jobs j JOIN runs r ON r.id = j.run_id
    WHERE r.client_id = ? ORDER BY r.month`).bind(id).all()).results;
  assert.deepEqual(jobs, [
    { month: '2026-12', status: 'needs_location', location: null },
    { month: '2027-01', status: 'queued', location: zip.canonical_name },
  ]);
  // December is history: on the page it now reads as not checked, with nothing left to choose.
  const december = await (await api('GET', endpoint + '?month=2026-12')).json();
  assert.deepEqual(december.keywords.map(k => [k.job_id, k.status]), [[null, null]]);
});
