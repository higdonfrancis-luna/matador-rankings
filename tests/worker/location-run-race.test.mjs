import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../worker/src/index.js';
import { signIn } from '../../worker/src/auth.js';
import { password, startApp, zip } from './local-app.mjs';

test('confirming a location while Run is being created cannot strand the job', { timeout: 15000 }, async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const geo = 'Fixture District, AZ';
  const client = await app.addClient('Concurrent location confirmation', ['"Fixture District, AZ",,only keyword,2,keep']);
  assert.ok(client.ok);
  const { id } = await client.json();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let paused = false;
  const db = new Proxy(app.db, {
    get(target, prop) {
      if (prop !== 'batch') {
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async statements => {
        if (!paused) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        return target.batch(statements);
      };
    },
  });
  const env = { DB: db, TEAM_PASSWORD: password, SESSION_SECRET: 'fixture-secret', SERPAPI_KEY: 'fixture-key' };
  const cookie = (await signIn(env, password)).split(';')[0];
  const request = new Request(app.url + '/api/clients/' + id + '/runs', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ month: '2026-12', keywords: (await app.db.prepare('SELECT id FROM keywords WHERE client_id = ?').bind(id).all()).results.map(k => k.id) }),
  });
  const background = [];
  const start = worker.fetch(request, env, { waitUntil(promise) { background.push(promise); } });
  try {
    // Both orders are legal. If Run stages its writes before committing, let the city save first.
    await Promise.race([entered.promise, start]);
    const save = await app.api('PUT', '/api/clients/' + id + '/geos', { geo, canonical: zip.canonical_name });
    assert.ok(save.ok);
  } finally {
    release.resolve();
  }
  assert.ok((await start).ok);
  await Promise.all(background);
  const result = await app.db.prepare(`SELECT g.status AS geo_status, j.status AS job_status, j.location
    FROM jobs j JOIN keywords k ON k.id=j.keyword_id
    JOIN geos g ON g.client_id=k.client_id AND g.geo=k.geo WHERE k.client_id=?`).bind(id).all();
  assert.deepEqual(result.results, [{ geo_status: 'ok', job_status: 'queued', location: zip.canonical_name }]);
});
