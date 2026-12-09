// A tab opened before this release keeps running the page code it loaded then. This drives that older page
// (kept in fixtures/screens-bdb8fd9) against today's server, to make sure it still works until it is refreshed.
// Remove this file and its fixture together with the older-shape branch in getClient.
// From the repo root: node --test tests/worker/older-tab.test.mjs      All data is made up.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { password, startApp } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');

test('a tab still running the previous build can open clients, but is asked to refresh before starting a run', { timeout: 30000 }, async t => {
  const app = await startApp({ screens: new URL('fixtures/screens-bdb8fd9/', import.meta.url) });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(async () => { await browser.close(); await app.dispose(); });

  assert.equal((await app.addClient('Never checked', ['USA,,unchecked keyword,7,keep'])).ok, true);
  const { id } = await (await app.addClient('Has checks', ['USA,,settled keyword,2,keep', 'USA,,waiting keyword,2,keep'])).json();
  const run = await app.db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes) VALUES (?, '2026-12', 180) RETURNING id`).bind(id).first('id');
  await app.db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, rank, status, due_at)
    SELECT ?, id, 2, CASE keyword WHEN 'settled keyword' THEN 5 END, CASE keyword WHEN 'settled keyword' THEN 'confirmed' ELSE 'recheck' END,
      datetime('now', '+2 hours') FROM keywords WHERE client_id = ?`).bind(run, id).run();

  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await context.route(url => url.origin !== app.url, route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.goto(app.url + '/');
  await page.locator('#pw').fill(password);
  await page.locator('#loginForm button').click();
  await page.getByRole('button', { name: /^Never checked/ }).click();
  await page.getByRole('heading', { name: 'Never checked', exact: true }).waitFor();
  await page.getByRole('row', { name: /unchecked keyword/ }).getByText('#7').waitFor();

  await page.getByRole('button', { name: /All clients/ }).click();
  await page.getByRole('button', { name: /^Has checks/ }).click();
  await page.getByRole('heading', { name: 'Has checks', exact: true }).waitFor();
  await page.getByRole('row', { name: /settled keyword/ }).getByText('Down 3').waitFor();
  await page.getByRole('row', { name: /waiting keyword/ }).getByText(/^Recheck/).waitFor();
  await page.getByText(/Checking December 2026: 1 of 2 settled/).waitFor();

  // Starting a run spends money, so the older page is asked to refresh first; nothing is queued.
  const before = await app.db.prepare('SELECT COUNT(*) AS n FROM jobs').first('n');
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Run checks', exact: true }).click();
  await page.getByText('This page is out of date. Refresh it, then confirm the run again.').waitFor();
  assert.equal(await app.db.prepare('SELECT COUNT(*) AS n FROM jobs').first('n'), before);
  assert.deepEqual(errors, []);
});
