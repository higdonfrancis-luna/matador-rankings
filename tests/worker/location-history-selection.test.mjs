import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { password, startApp, zip } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');

test('resolving the current month leaves an earlier pending location in its original report', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const created = await app.addClient('Historical location', ['Biltmore,,sample keyword,5,note']);
  assert.equal(created.ok, true);
  const { id } = await created.json();
  const base = '/api/clients/' + id;
  for (const month of ['2026-12', '2027-01']) {
    assert.equal((await app.api('POST', base + '/runs', { month, geo: 'Biltmore' })).ok, true);
  }
  const jobs = async () => (await app.db.prepare(`SELECT r.month, j.id, j.status FROM jobs j
    JOIN runs r ON r.id = j.run_id WHERE r.client_id = ? ORDER BY r.month`).bind(id).all()).results;
  const before = await jobs();
  assert.equal(before.length, 2);
  const save = await app.api('PUT', base + '/geos', { geo: 'Biltmore', canonical: zip.canonical_name });
  assert.equal(save.ok, true);
  assert.deepEqual(await jobs(), [before[0], { ...before[1], status: 'queued' }]);
});

test('a lookup with zero matches cannot save the previous lookup’s location', async t => {
  const app = await startApp();
  t.after(() => app.dispose());
  const client = await app.addClient('No match after selection', ['Biltmore,,sample keyword,5,note']);
  assert.equal(client.ok, true);
  const { id } = await client.json();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/#/client/' + id);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();

  const finder = page.locator('form.finder').filter({ hasText: 'Biltmore' });
  const input = finder.getByRole('textbox');
  const pick = finder.getByRole('combobox');
  const use = finder.getByRole('button', { name: 'Use this' });
  await input.fill(zip.name);
  await finder.getByRole('button', { name: 'Find', exact: true }).click();
  await pick.locator('option').filter({ hasText: zip.name }).waitFor({ state: 'attached' });
  await pick.selectOption(zip.canonical_name);

  await input.fill('No matching town');
  await finder.getByRole('button', { name: 'Find', exact: true }).click();
  await finder.getByRole('status').filter({ hasText: /no place matching|no match|no results/i }).waitFor();
  assert.ok(!(await use.isEnabled()) || !(await pick.inputValue()),
    'Use this is active with a stale location selected');
  const record = await app.db.prepare('SELECT status, canonical FROM geos WHERE client_id = ?').bind(id).first();
  assert.deepEqual(record, { status: 'needs_review', canonical: null });
});
