import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp } from './local-app.mjs';

for (const [scenario, selection] of [
  ['an older tab sends only the month', {}],
  ['the keyword selection is null', { keywords: null }],
]) {
  test('Run refuses to spend without a verifiable selection when ' + scenario, async t => {
    const app = await startApp();
    t.after(() => app.dispose());
    const added = await app.addClient('Stale approval', ['USA,,first phrase,4,keep', 'USA,,second phrase,4,keep']);
    assert.equal(added.status, 200);
    const { id } = await added.json();
    const response = await app.api('POST', '/api/clients/' + id + '/runs', { month: '2026-12', ...selection });
    const { total } = await app.db.prepare(`SELECT COUNT(*) AS total FROM jobs j
      JOIN runs r ON r.id = j.run_id WHERE r.client_id = ?`).bind(id).first();
    assert.equal(total, 0, 'An ambiguous request must not leave jobs for cron to pick up');
    assert.ok(response.status >= 400 && response.status < 500, 'The analyst needs to refresh or confirm a selection');
  });
}
