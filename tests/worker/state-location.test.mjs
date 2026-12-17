import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../worker/src/index.js';
import { signIn } from '../../worker/src/auth.js';
import { password, startApp } from './local-app.mjs';

// Google's location list returns at most 10 places. Searched by its full name, a state is crowded out by its own
// towns, which all contain "Delaware,United States"; searched by its name alone, it is listed.
const towns = Array.from({ length: 10 }, (_, i) => ({ name: `Town ${i}`, country_code: 'US', target_type: 'City',
  canonical_name: `Town ${i},Delaware,United States` }));
const state = { name: 'Delaware', country_code: 'US', target_type: 'State', canonical_name: 'Delaware,United States' };

test('a state chosen with Find can be saved even when its towns crowd it out of the full-name lookup', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const client = await app.addClient('State location', ['"Fixture District, AZ",,state keyword,3,keep']);
  const { id } = await client.json();
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'serpapi.com') return nativeFetch(input, options);
    const q = url.searchParams.get('q');
    return Promise.resolve(Response.json(q.includes(',') ? towns : q === 'Delaware' ? [state, ...towns.slice(0, 9)] : []));
  });
  const env = { DB: app.db, TEAM_PASSWORD: password, SESSION_SECRET: 'fixture-secret', SERPAPI_KEY: 'fixture-key' };
  const cookie = (await signIn(env, password)).split(';')[0];
  const save = canonical => worker.fetch(new Request(app.url + '/api/clients/' + id + '/geos', {
    method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ geo: 'Fixture District, AZ', canonical }),
  }), env, { waitUntil() {} });

  const typo = await save('Delawhere,United States');
  assert.equal(typo.status, 400, 'a place Google does not know is still turned away');
  const saved = await save('Delaware,United States');
  assert.equal(saved.status, 200);
  assert.equal(await app.db.prepare('SELECT canonical FROM geos WHERE client_id = ?').bind(id).first('canonical'),
    'Delaware,United States');
});
