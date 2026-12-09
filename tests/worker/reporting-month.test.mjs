import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp } from './local-app.mjs';

test('a backdated run compares each keyword to its latest rank before the reporting month', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const { db } = app;
  const client = await app.addClient('Reporting month sample', [
    'USA,,future result exists,13,keep',
    'USA,,import is newer,9,keep',
    'USA,,two November confirmations,5,keep',
  ]);
  assert.equal(client.ok, true);
  const { id } = await client.json();

  // Simulate imports and historical runs arriving out of calendar order.
  for (const [month, keyword, rank] of [
    ['2027-01', 'future result exists', 2],
    ['2026-09', 'import is newer', 1],
    ['2026-11', 'two November confirmations', 7],
    ['2026-11', 'two November confirmations', 6],
  ]) {
    const run = await db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes, finished_at)
      VALUES (?, ?, 180, datetime('now')) RETURNING id`).bind(id, month).first('id');
    await db.prepare(`INSERT INTO jobs (run_id, keyword_id, status, rank)
      SELECT ?, id, 'confirmed', ? FROM keywords WHERE client_id = ? AND keyword = ?`)
      .bind(run, rank, id, keyword).run();
  }

  const december = await app.api('POST', '/api/clients/' + id + '/runs', { month: '2026-12' });
  assert.equal(december.ok, true);
  const { results } = await db.prepare(`SELECT k.keyword, j.previous FROM jobs j
    JOIN runs r ON r.id = j.run_id JOIN keywords k ON k.id = j.keyword_id
    WHERE r.client_id = ? AND r.month = '2026-12' ORDER BY k.sheet_row`).bind(id).all();
  assert.deepEqual(results, [
    { keyword: 'future result exists', previous: 13 },
    { keyword: 'import is newer', previous: 9 },
    { keyword: 'two November confirmations', previous: 6 },
  ]);
});
