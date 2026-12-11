import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const workerRoot = new URL('../../worker/', import.meta.url);
const publicRoot = new URL('public/', workerRoot);
const fromWorker = createRequire(new URL('package.json', workerRoot));
const { build } = fromWorker('esbuild');
const { Miniflare, convertV4MiniflareOptions } = fromWorker('miniflare');
const { unstable_splitSqlQuery } = fromWorker('wrangler');

export const zip = {
  name: '85018', country_code: 'US', target_type: 'Postal Code',
  canonical_name: '85018,Arizona,United States', google_id: 1,
};
export const password = 'local-test-only';

// The made-up places the stand-in for Google's location list knows.
export const places = [zip,
  { name: '85016', country_code: 'US', target_type: 'Postal Code', canonical_name: '85016,Arizona,United States', reach: 422000 },
  { name: 'Biltmore Forest', country_code: 'US', target_type: 'City', canonical_name: 'Biltmore Forest,North Carolina,United States', reach: 12000 },
  { name: 'Springfield', country_code: 'US', target_type: 'City', canonical_name: 'Springfield,Illinois,United States', reach: 1400000 },
  { name: 'Shelbyville', country_code: 'US', target_type: 'City', canonical_name: 'Shelbyville,Illinois,United States', reach: 20000 },
  { name: 'Los Angeles', country_code: 'US', target_type: 'City', canonical_name: 'Los Angeles,California,United States', reach: 3900000 },
];

function provider(request, search) {
  const url = new URL(request.url);
  if (url.hostname === 'serpapi.com') {
    if (url.pathname === '/locations.json') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      return Response.json(places.filter(p => p.canonical_name.toLowerCase().includes(q)));
    }
    if (url.pathname === '/search.json') {
      return search(url.searchParams);
    }
    if (url.pathname === '/account.json') return Response.json({ total_searches_left: 10000 });
  }
  throw new Error('Unexpected outbound request: ' + url.pathname);
}

async function asset(request, root) {
  const { pathname } = new URL(request.url);
  const path = pathname === '/' ? '/index.html' : pathname;
  const file = new URL('.' + path, root);
  if (!file.href.startsWith(root.href)) return new Response(null, { status: 404 });
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml' };
  const type = types[file.pathname.split('.').pop()];
  if (!type) return new Response(null, { status: 404 });
  try {
    return new Response(await readFile(file), { headers: { 'Content-Type': type } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

// screens: a folder of page files to serve in place of the current ones, for testing an older build of the page.
export async function startApp({ search = () => Response.json({ organic_results: [{ link: 'https://example.test/firm' }] }),
  screens = publicRoot, bindings = {} } = {}) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('src/index.js', workerRoot))],
    format: 'esm', bundle: true, write: false, external: ['node:*'],
  });
  const runtime = new Miniflare(convertV4MiniflareOptions({
    name: 'rankings-regression-test', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-11-01', cf: false, d1Databases: ['DB'],
    // A real cron tick keeps working for most of a minute; tests use a short one.
    bindings: { TEAM_PASSWORD: password, SESSION_SECRET: 'fixture-secret', SERPAPI_KEY: 'fixture-key', TICK_BUDGET_MS: '300', ...bindings },
    serviceBindings: { ASSETS: request => asset(request, screens) }, outboundService: request => provider(request, search),
  }));
  try {
    const db = await runtime.getD1Database('DB');
    const dir = new URL('migrations/', workerRoot);
    for (const file of (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, dir), 'utf8');
      await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
    }
    const url = (await runtime.ready).origin;
    let cookie;
    function api(method, path, data, auth = cookie) {
      const headers = { 'Content-Type': 'application/json' };
      if (auth) headers.Cookie = auth;
      return runtime.dispatchFetch(url + path, { method, headers,
        ...(data ? { body: JSON.stringify(data) } : {}) });
    }
    const login = await api('POST', '/api/login', { password });
    assert.equal(login.status, 200);
    cookie = login.headers.get('Set-Cookie').split(';')[0];
    function addClient(name, rows) {
      const csv = ["GEO,Pop,Primary Keywords,Nov '26,Notes", ...rows].join('\n');
      return api('POST', '/api/clients', { name, domain: 'example.test', csv });
    }
    // Starts a run the way the current page does: naming the keywords being approved
    // (all of the client's, or all of those in one location).
    async function run(clientId, { month, geo } = {}) {
      const all = (await db.prepare('SELECT id, geo FROM keywords WHERE client_id = ?').bind(clientId).all()).results;
      const keywords = all.filter(k => !geo || k.geo === geo).map(k => k.id);
      return api('POST', '/api/clients/' + clientId + '/runs', { month, ...(geo ? { geo } : {}), keywords });
    }
    async function tick() {
      return (await runtime.getWorker()).scheduled({ cron: '* * * * *' });
    }
    return { db, api, addClient, run, url, tick, dispose: () => runtime.dispose() };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
