import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../worker/src/index.js';
import { signIn } from '../../worker/src/auth.js';
import { password, startApp } from './local-app.mjs';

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

test('Stop between insert batches cannot strand later keywords on a stopped run', { timeout: 15000 }, async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const rows = Array.from({ length: 61 }, (_, i) => 'USA,,batch fixture ' + i + ',2,note');
  const { id } = await (await app.addClient('Stop during queueing', rows)).json();
  const paused = Promise.withResolvers();
  const release = Promise.withResolvers();
  let canPause = true;
  const db = new Proxy(app.db, {
    get(target, prop) {
      if (prop !== 'batch') {
        const member = target[prop];
        return typeof member === 'function' ? member.bind(target) : member;
      }
      return async statements => {
        if (canPause) {
          const visible = await target.prepare(`SELECT COUNT(*) AS n FROM jobs j JOIN runs r ON r.id = j.run_id
            WHERE r.client_id = ?`).bind(id).first('n');
          if (visible > 0 && visible < rows.length) {
            canPause = false;
            paused.resolve();
            await release.promise;
          }
        }
        return target.batch(statements);
      };
    },
  });
  // Exercise the same Worker entry point, pausing between real D1 batches when they exist.
  const env = { DB: db, TEAM_PASSWORD: password, SESSION_SECRET: 'fixture-secret', SERPAPI_KEY: 'fixture-key' };
  const signed = await signIn(env, password);
  const request = new Request(app.url + '/api/clients/' + id + '/runs', {
    method: 'POST', headers: { Cookie: signed.split(';')[0], 'Content-Type': 'application/json' },
    body: JSON.stringify({ month: '2026-12', keywords: (await app.db.prepare('SELECT id FROM keywords WHERE client_id = ?').bind(id).all()).results.map(k => k.id) }),
  });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === 'serpapi.com' ? Promise.resolve(resultAt(2)) : nativeFetch(input, options);
  });
  const background = [];
  const start = worker.fetch(request, env, { waitUntil(promise) { background.push(promise); } });
  try {
    await Promise.race([paused.promise, start]);
    assert.equal((await app.api('POST', '/api/clients/' + id + '/stop')).ok, true);
  } finally { release.resolve(); }
  await start;
  await Promise.all(background);
  const stranded = await app.db.prepare(`SELECT COUNT(*) AS n FROM jobs j JOIN runs r ON r.id = j.run_id
    WHERE r.client_id = ? AND r.stopped_at IS NOT NULL AND j.status IN ('queued', 'recheck')`).bind(id).first('n');
  assert.equal(stranded, 0, 'a cron claim excludes stopped runs, so these keywords can never finish');
});
