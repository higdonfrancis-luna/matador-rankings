import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp } from './local-app.mjs';

function resultAt(rank) {
  const organic_results = Array.from({ length: rank }, (_, i) => ({
    link: i === rank - 1 ? 'https://example.test/firm' : 'https://directory' + i + '.test/listing',
  }));
  return Response.json({ organic_results });
}

async function queueFixture(app, withFutureRecheck = false) {
  const created = await app.addClient('Pipeline fixture', ['USA,,check now,2,note', 'USA,,check later,2,note']);
  assert.equal(created.ok, true);
  const { id } = await created.json();
  const run = await app.db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes)
    VALUES (?, '2026-12', 180) RETURNING id`).bind(id).first('id');
  const job = await app.db.prepare(`INSERT INTO jobs (run_id, keyword_id, status, previous)
    SELECT ?, id, 'queued', 2 FROM keywords WHERE client_id = ? AND keyword = 'check now' RETURNING id`)
    .bind(run, id).first('id');
  if (withFutureRecheck) {
    const later = await app.db.prepare(`INSERT INTO jobs (run_id, keyword_id, status, previous, due_at)
      SELECT ?, id, 'recheck', 2, datetime('now','+2 hours') FROM keywords
      WHERE client_id = ? AND keyword = 'check later' RETURNING id`).bind(run, id).first('id');
    await app.db.prepare(`INSERT INTO checks (job_id, checked_at, state, rank, searches)
      VALUES (?, datetime('now'), 'found', 17, 1)`).bind(later).run();
  }
  return { id, run, job };
}

test('old tabs posting to /api/process leave queued jobs and the search budget untouched', async t => {
  let searches = 0;
  const app = await startApp({ search() { searches++; return resultAt(2); } });
  t.after(() => app.dispose());
  const { job } = await queueFixture(app);
  const requests = await Promise.all(Array.from({ length: 12 }, () => app.api('POST', '/api/process', {})));
  assert.ok(requests.every(r => r.ok || [404, 410].includes(r.status)));
  const state = await app.db.prepare('SELECT status, generation FROM jobs WHERE id = ?').bind(job).first();
  assert.deepEqual(state, { status: 'queued', generation: 0 });
  assert.equal(searches, 0);
});

test('Stop during a search preserves its evidence and cancels the future recheck', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const searches = [];
  const app = await startApp({ async search(params) {
    searches.push(params.get('q'));
    entered.resolve();
    await release.promise;
    return resultAt(17);
  } });
  t.after(async () => { release.resolve(); await app.dispose(); });
  const { id, run, job } = await queueFixture(app, true);
  const tick = app.tick();
  try {
    await Promise.race([entered.promise, tick.then(() => { throw new Error('Cron finished before making a search'); })]);
    assert.equal((await app.api('POST', '/api/clients/' + id + '/stop')).ok, true);
  } finally { release.resolve(); }
  await tick;
  await app.tick();
  assert.deepEqual(searches, ['check now']);
  const states = await app.db.prepare('SELECT status FROM jobs WHERE run_id = ? ORDER BY id').bind(run).all();
  assert.deepEqual(states.results.map(j => j.status), ['stopped', 'stopped']);
  const evidence = await app.db.prepare('SELECT state, rank FROM checks WHERE job_id = ?').bind(job).all();
  assert.deepEqual(evidence.results, [{ state: 'found', rank: 17 }]);
});

test('an expired worker finishing after its replacement contributes no second vote', { timeout: 15000 }, async t => {
  const firstCall = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  let searches = 0;
  const app = await startApp({ async search() {
    if (++searches === 1) {
      firstCall.resolve();
      await releaseFirst.promise;
      return resultAt(1);
    }
    return resultAt(2);
  } });
  t.after(async () => { releaseFirst.resolve(); await app.dispose(); });
  const { job } = await queueFixture(app);
  const firstTick = app.tick();
  try {
    await Promise.race([firstCall.promise, firstTick.then(() => { throw new Error('Cron finished before making a search'); })]);
    await app.db.prepare("UPDATE jobs SET updated_at = datetime('now','-1 day') WHERE id = ?").bind(job).run();
    await app.tick();
  } finally { releaseFirst.resolve(); }
  await firstTick;
  assert.equal(searches, 2);
  const state = await app.db.prepare('SELECT status, rank FROM jobs WHERE id = ?').bind(job).first();
  assert.deepEqual(state, { status: 'confirmed', rank: 2 });
  const checks = await app.db.prepare('SELECT rank FROM checks WHERE job_id = ?').bind(job).all();
  assert.deepEqual(checks.results, [{ rank: 2 }]);
});
