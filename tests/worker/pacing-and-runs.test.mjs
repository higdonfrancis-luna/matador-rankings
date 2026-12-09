// From the repo root: npm ci --prefix worker && node --test tests/worker/pacing-and-runs.test.mjs
// How checks are paced, paused and compared with last month. No browser needed. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp } from './local-app.mjs';

function resultAt(rank) {
  return Response.json({ organic_results: Array.from({ length: rank }, (_, i) => ({
    link: i === rank - 1 ? 'https://example.test/firm' : 'https://directory' + i + '.test/listing',
  })) });
}

test('overlapping cron ticks never run more than 12 checks at once, and each keyword gets one search and one vote', { timeout: 60000 }, async t => {
  let inFlight = 0, most = 0;
  const searched = new Map();
  const app = await startApp({ async search(params) {
    const q = params.get('q');
    searched.set(q, (searched.get(q) || 0) + 1);
    most = Math.max(most, ++inFlight);
    await new Promise(r => setTimeout(r, 400));
    inFlight--;
    return resultAt(2);
  } });
  t.after(() => app.dispose());
  const created = await app.addClient('Pacing fixture', Array.from({ length: 30 }, (_, i) => 'USA,,keyword ' + i + ',2,note'));
  const { id } = await created.json();
  assert.equal((await app.api('POST', '/api/clients/' + id + '/runs', { month: '2026-12' })).ok, true);

  await Promise.all([app.tick(), app.tick(), app.tick(), app.tick()]);
  for (let i = 0; i < 20 && inFlight === 0; i++) {
    const left = await app.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status != 'confirmed'").first('n');
    if (!left) break;
    await app.tick();
  }
  assert.ok(most > 6, 'the ticks really overlapped (saw ' + most + ' at once)');
  assert.ok(most <= 12, 'never more than 12 at once (saw ' + most + ')');
  assert.equal(searched.size, 30);
  assert.deepEqual([...new Set(searched.values())], [1], 'one search per keyword');
  const votes = await app.db.prepare('SELECT COUNT(*) AS checks, COUNT(DISTINCT job_id) AS jobs FROM checks').first();
  assert.deepEqual(votes, { checks: 30, jobs: 30 });
  const states = await app.db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all();
  assert.deepEqual(states.results, [{ status: 'confirmed', n: 30 }]);
});

test('when SerpApi refuses searches, checks pause and no attempt is used up', async t => {
  let searches = 0;
  const app = await startApp({ search() { searches++; return Response.json({ error: 'hourly limit' }, { status: 429 }); } });
  t.after(() => app.dispose());
  const created = await app.addClient('Throttle fixture', Array.from({ length: 10 }, (_, i) => 'USA,,keyword ' + i + ',2,note'));
  const { id } = await created.json();
  assert.equal((await app.api('POST', '/api/clients/' + id + '/runs', { month: '2026-12' })).ok, true);
  await app.tick();
  assert.ok(searches >= 1 && searches <= 6, 'one round of refusals, then it stops asking (asked ' + searches + ' times)');
  const paused = await app.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued' AND reason LIKE 'Paused%'
    AND due_at > datetime('now', '+4 minutes')`).first('n');
  assert.equal(paused, searches, 'every refused keyword waits a few minutes');
  assert.equal(await app.db.prepare('SELECT COUNT(*) AS n FROM checks').first('n'), 0, 'a refusal is not a check');
  assert.equal(await app.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status NOT IN ('queued')").first('n'), 0);
  const page = await (await app.api('GET', '/api/clients/' + id)).json();
  assert.ok(page.keywords.some(k => k.status === 'queued' && k.reason), 'the page is told checks are paused');
});

test('"Last" is last month\'s confirmed rank, even after a rerun in the same month', async t => {
  const app = await startApp({ search: () => resultAt(5) });
  t.after(() => app.dispose());
  const created = await app.addClient('Previous fixture', ['USA,,only keyword,9,note']);
  const { id } = await created.json();
  const endpoint = '/api/clients/' + id;
  const previous = month => app.db.prepare(`SELECT j.previous FROM jobs j JOIN runs r ON r.id = j.run_id
    WHERE r.client_id = ? AND r.month = ? ORDER BY j.id DESC LIMIT 1`).bind(id, month).first('previous');

  assert.equal((await app.api('POST', endpoint + '/runs', { month: '2026-12' })).ok, true);
  assert.equal(await previous('2026-12'), 9, 'the first run compares with the sheet');
  await app.tick();
  assert.equal((await app.api('POST', endpoint + '/runs', { month: '2027-01' })).ok, true);
  assert.equal(await previous('2027-01'), 5, 'the next month compares with what we confirmed in December');
  await app.tick();
  assert.equal((await app.api('POST', endpoint + '/runs', { month: '2027-01' })).ok, true);
  assert.equal(await previous('2027-01'), 5, 'a rerun in January still compares with December, not with itself');

  // A rerun that is stopped before it settles must not hide January's confirmed result.
  await app.db.prepare(`UPDATE jobs SET status = 'stopped' WHERE id = (SELECT MAX(id) FROM jobs)`).run();
  const january = await (await app.api('GET', endpoint + '?month=2027-01')).json();
  assert.deepEqual(january.keywords.map(k => [k.status, k.rank]), [['confirmed', 5]]);

  const december = await (await app.api('GET', endpoint + '?month=2026-12')).json();
  assert.equal(december.month, '2026-12');
  assert.deepEqual(december.keywords.map(k => [k.status, k.rank, k.last]), [['confirmed', 5, 9]]);
  const march = await (await app.api('GET', endpoint + '?month=2027-03')).json();
  assert.deepEqual(march.keywords.map(k => [k.status, k.last]), [[null, 5]], 'a month with no checks shows the latest confirmed rank as Last');
});

test('adding the same client twice is refused, and a location Google does not know cannot be saved', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const first = await app.addClient('Twice fixture', ['"Fixture District, AZ",,fixture keyword,3,keep']);
  assert.equal(first.ok, true);
  const again = await app.addClient('twice FIXTURE', ['USA,,another keyword,3,keep']);
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, /already exists/);
  assert.equal(await app.db.prepare("SELECT COUNT(*) AS n FROM clients WHERE lower(name) = 'twice fixture'").first('n'), 1);

  const { id } = await first.json();
  const bad = await app.api('PUT', '/api/clients/' + id + '/geos', { geo: 'Fixture District, AZ', canonical: 'Nowhere,Arizona,United States' });
  assert.equal(bad.status, 400);
  assert.equal(await app.db.prepare('SELECT status FROM geos WHERE client_id = ?').bind(id).first('status'), 'needs_review');
  // The case from the bug report: a client that has never run a check.
  const good = await app.api('PUT', '/api/clients/' + id + '/geos', { geo: 'Fixture District, AZ', canonical: '85016,Arizona,United States' });
  assert.equal(good.status, 200);
  assert.deepEqual(await app.db.prepare('SELECT status, canonical FROM geos WHERE client_id = ?').bind(id).first(),
    { status: 'ok', canonical: '85016,Arizona,United States' });
});

test('only the keywords shown in the confirmation are started, even if a busy one has finished since', async t => {
  const searched = [];
  const app = await startApp({ search(params) { searched.push(params.get('q')); return resultAt(2); } });
  t.after(() => app.dispose());
  const { id } = await (await app.addClient('Approval fixture', ['USA,,busy keyword,2,note', 'USA,,approved keyword,2,note'])).json();
  const endpoint = '/api/clients/' + id;
  const ids = Object.fromEntries((await app.db.prepare('SELECT id, keyword FROM keywords WHERE client_id = ?').bind(id).all())
    .results.map(k => [k.keyword, k.id]));

  // Someone is already checking the first keyword when the confirmation for the second one opens.
  assert.equal((await app.api('POST', endpoint + '/runs', { month: '2026-12', keywords: [ids['busy keyword']] })).ok, true);
  // It finishes while the confirmation is still on screen.
  await app.tick();
  assert.deepEqual(searched, ['busy keyword']);

  const started = await (await app.api('POST', endpoint + '/runs', { month: '2026-12', geo: 'USA', keywords: [ids['approved keyword']] })).json();
  assert.deepEqual({ jobs: started.jobs, queued: started.queued, waiting: started.waiting }, { jobs: 1, queued: 1, waiting: 0 });
  await app.tick();
  assert.deepEqual(searched, ['busy keyword', 'approved keyword'], 'the finished keyword is not searched a second time');
  const jobs = await app.db.prepare(`SELECT k.keyword, COUNT(*) AS jobs FROM jobs j JOIN keywords k ON k.id = j.keyword_id
    WHERE k.client_id = ? GROUP BY k.keyword ORDER BY k.keyword`).bind(id).all();
  assert.deepEqual(jobs.results, [{ keyword: 'approved keyword', jobs: 1 }, { keyword: 'busy keyword', jobs: 1 }]);

  const none = await app.api('POST', endpoint + '/runs', { month: '2026-12', keywords: [] });
  assert.equal(none.status, 400, 'an approval of nothing starts nothing');
});
