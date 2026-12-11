import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp } from './local-app.mjs';

// "LA" can mean Los Angeles or Louisiana. The keyword settles it, from the sheet all the way to the search sent.
test('a bare code is read through the keyword: LA is Los Angeles when the keyword says Los Angeles, CA', async t => {
  const sent = [];
  const app = await startApp({ search: params => {
    sent.push([params.get('q'), params.get('location')]);
    return Response.json({ organic_results: [{ link: 'https://example.test/firm' }] });
  } });
  t.after(() => app.dispose());
  const client = await app.addClient('Bare codes', ['LA,,"injury lawyer Los Angeles, CA",3,keep']);
  assert.equal(client.status, 200);
  const { id } = await client.json();
  const geo = await app.db.prepare('SELECT status, canonical FROM geos WHERE client_id = ?').bind(id).first();
  assert.deepEqual({ ...geo }, { status: 'ok', canonical: 'Los Angeles,California,United States' });

  assert.equal((await app.run(id, { month: '2026-12' })).ok, true);
  await app.tick();
  assert.deepEqual(sent, [['injury lawyer Los Angeles, CA', 'Los Angeles,California,United States']]);
});

test('a bare code with nothing in the keyword to say otherwise is the whole state', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const { id } = await (await app.addClient('Whole state', ['LA,,injury lawyer louisiana,3,keep', 'MD,,dog bite lawyer,3,keep'])).json();
  const geos = (await app.db.prepare('SELECT geo, status, canonical FROM geos WHERE client_id = ? ORDER BY geo').bind(id).all()).results;
  assert.deepEqual(geos, [
    { geo: 'LA', status: 'ok', canonical: 'Louisiana,United States' },
    { geo: 'MD', status: 'ok', canonical: 'Maryland,United States' },
  ]);
});
