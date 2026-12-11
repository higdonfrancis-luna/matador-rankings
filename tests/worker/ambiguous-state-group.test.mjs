import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp } from './local-app.mjs';

const explicit = 'injury lawyer Los Angeles, CA';

for (const [title, keywords] of [
  ['generic keyword before the explicit city', ['injury lawyer', explicit]],
  ['explicit city before the generic keyword', [explicit, 'injury lawyer']],
  ['explicit city and region in lowercase', [explicit.toLowerCase()]],
]) {
  test(title + ' cannot silently send an LA sheet to Louisiana', async t => {
    const searches = [];
    const app = await startApp({ search: params => {
      searches.push(params.get('location'));
      return Response.json({ organic_results: [{ link: 'https://example.test/firm' }] });
    } });
    t.after(() => app.dispose());
    const rows = keywords.map(q => 'LA,,"' + q + '",1,keep');
    const created = await app.addClient('Synthetic California office', rows);
    assert.equal(created.status, 200);
    const { id } = await created.json();
    const geo = await app.db.prepare("SELECT status, canonical FROM geos WHERE geo = 'LA' AND client_id = ?").bind(id).first();
    await app.run(id, { month: '2026-12' });
    await app.tick();
    // A bare code is never saved on a guess: it waits for the team, and nothing is searched until then.
    assert.deepEqual({ ...geo }, { status: 'needs_review', canonical: null });
    assert.deepEqual(searches, []);
  });
}
