import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { startApp, password } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');

test('the run receipt tells an analyst how many keywords can start and how many still need a ZIP', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const client = await app.addClient('Mixed approval receipt', [
    'USA,,ready one,4,keep', 'USA,,ready two,6,keep',
    'Biltmore,,waiting three,2,keep', 'Biltmore,,waiting four,7,keep',
  ]);
  assert.equal(client.status, 200);
  const { id } = await client.json();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/#/client/' + id);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Mixed approval receipt' }).waitFor();
  await page.getByLabel('Month').fill('2026-12');
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  const dialog = page.getByRole('dialog');
  assert.match(await dialog.innerText(), /Check 2 keywords\?/i);
  await dialog.getByRole('button', { name: 'Run checks', exact: true }).click();
  const receipt = page.locator('#runMsg');
  await receipt.filter({ hasText: /started|queued|added|scheduled/i }).waitFor();
  const message = await receipt.innerText();
  const rows = await app.db.prepare('SELECT status, COUNT(*) AS total FROM jobs GROUP BY status ORDER BY status').all();
  assert.deepEqual(rows.results, [{ status: 'needs_location', total: 2 }, { status: 'queued', total: 2 }]);
  assert.match(message, /(?:started|queued|added|scheduled)\D{0,25}2\b|\b2\b\D{0,25}(?:started|queued|scheduled)/i, message);
  assert.match(message, /\b2\b[^.]{0,50}(?:wait|need)|(?:wait|need)[^.]{0,45}\b2\b/i, message);
  assert.doesNotMatch(message, /(?:started|queued)\s+4\b/i);
});
