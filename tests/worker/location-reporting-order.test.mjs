// From the repo root: node --test tests/worker/location-reporting-order.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp, zip } from './local-app.mjs';

test('a later-created backdated run does not take a location check from the newest reporting month', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const rows = ['USA,,ready keyword,2,note', '"Biltmore, AZ",,waiting keyword,2,note'];
  const { id } = await (await app.addClient('Backdated location fixture', rows)).json();
  const path = '/api/clients/' + id;
  for (const month of ['2027-01', '2026-12']) {
    const start = await app.api('POST', path + '/runs', { month });
    assert.equal(start.status, 200);
    assert.equal((await start.json()).jobs, 2);
    await app.tick();
  }
  const saved = await app.api('PUT', path + '/geos', { geo: 'Biltmore, AZ', canonical: zip.canonical_name });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).requeued, 1);
  const jobs = await app.db.prepare(`
    SELECT r.month, j.status, j.location FROM jobs j
    JOIN runs r ON r.id = j.run_id JOIN keywords k ON k.id = j.keyword_id
    WHERE r.client_id = ? AND k.keyword = 'waiting keyword' ORDER BY r.month DESC
  `).bind(id).all();
  assert.deepEqual(jobs.results, [
    { month: '2027-01', status: 'queued', location: zip.canonical_name },
    { month: '2026-12', status: 'needs_location', location: null },
  ]);
});
