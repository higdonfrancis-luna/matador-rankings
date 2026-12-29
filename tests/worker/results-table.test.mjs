// The results table as Eduardo asked for it: column order, month labels, sorting, and the Excel file.
// From the repo root: node --test tests/worker/results-table.test.mjs      All data is made up.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { parseCSV } from '../../engine/src/csv.js';
import { readXlsx } from '../../engine/test/read-xlsx.js';
import { password, startApp } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');

let app, browser;
before(async () => {
  app = await startApp();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
});
after(async () => {
  await browser?.close();
  await app?.dispose();
});

test('the table reads Geo, Keyword, This check, Last month, Change, Map Pack, sorts, and exports to Excel', { timeout: 60000 }, async t => {
  const created = await app.addClient('Table fixture', [
    'USA,,alpha,9,keep', 'USA,,bravo,3,keep', 'USA,,charlie,,keep', 'USA,,delta,60,keep', 'USA,,echo,2,keep']);
  const { id } = await created.json();
  const { db } = app;
  const confirm = async (month, keyword, previous, rank, mapRank = null) => {
    const run = await db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes, finished_at)
      VALUES (?, ?, 180, datetime('now')) RETURNING id`).bind(id, month).first('id');
    await db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, rank, map_rank, status)
      SELECT ?, id, ?, ?, ?, 'confirmed' FROM keywords WHERE client_id = ? AND keyword = ?`)
      .bind(run, previous, rank, mapRank, id, keyword).run();
  };
  await confirm('2026-10', 'charlie', null, 7);   // November's cell is blank, so charlie's last rank is October's
  await confirm('2026-12', 'alpha', 9, 4, 3);
  await confirm('2026-12', 'bravo', 3, 8);
  await confirm('2026-12', 'charlie', 7, 5);
  await confirm('2026-12', 'delta', 50, 50);      // echo is not checked in December

  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await context.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/#/client/' + id);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('row', { name: /alpha/ }).getByText('Up 5').waitFor();

  assert.deepEqual(await page.locator('#head th').allTextContents(),
    ['Geo', 'Keyword', 'This check (Dec 26)', 'Last month (Nov 26)', 'Change', 'Map Pack']);
  assert.deepEqual(await page.getByRole('row', { name: /alpha/ }).locator('td').allTextContents(),
    ['USA', 'alpha', '#4', '#9', 'Up 5', '#3']);
  assert.equal(await page.getByRole('row', { name: /charlie/ }).locator('td').nth(3).textContent(), '#7 Oct 26');

  const order = () => page.locator('#rows tr td:nth-child(2)').allTextContents();
  const sortBy = name => page.getByRole('button', { name, exact: false }).click();
  assert.deepEqual(await order(), ['alpha', 'bravo', 'charlie', 'delta', 'echo']);
  await sortBy('This check');
  assert.deepEqual(await order(), ['alpha', 'charlie', 'bravo', 'delta', 'echo']);
  assert.equal(await page.locator('#head th').nth(2).getAttribute('aria-sort'), 'ascending');
  await sortBy('This check');
  assert.deepEqual(await order(), ['delta', 'bravo', 'charlie', 'alpha', 'echo'], 'a keyword not checked stays at the bottom');
  await sortBy('This check');
  assert.deepEqual(await order(), ['alpha', 'bravo', 'charlie', 'delta', 'echo'], 'a third click goes back to the sheet order');
  assert.equal(await page.locator('#head th').nth(2).getAttribute('aria-sort'), null);
  await sortBy('Change');
  assert.deepEqual(await order(), ['alpha', 'charlie', 'delta', 'bravo', 'echo'], 'biggest gain first');
  assert.equal(await page.locator('#head th').nth(2).getAttribute('aria-sort'), null);
  await sortBy('Last month');
  assert.deepEqual(await order(), ['echo', 'bravo', 'charlie', 'alpha', 'delta']);
  await page.getByRole('button', { name: 'Drops' }).click();
  assert.deepEqual(await order(), ['bravo'], 'filters still apply to a sorted table');
  await page.getByRole('button', { name: 'All', exact: true }).click();

  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export December 2026 Excel' }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), 'Table fixture 2026-12.xlsx');
  const book = readXlsx(await readFile(await file.path()));
  assert.deepEqual(Object.keys(book), ['Results', 'Rank sheet']);
  assert.deepEqual(book.Results, [
    ['Geo', 'Keyword', 'This check (Dec 26)', 'Last month (Nov 26)', 'Change', 'Map Pack'],
    ['USA', 'alpha', 4, 9, 5, 3],
    ['USA', 'bravo', 8, 3, -5],
    ['USA', 'charlie', 5, '7 (Oct 26)', 2],
    ['USA', 'delta', 'Not in top 50', 'Not in top 50', 0],
    ['USA', 'echo', 'Not checked', 2],
  ]);
  const csv = await (await app.api('GET', `/api/clients/${id}/export?month=2026-12`)).text();
  const asNumbers = rows => rows.map((r, i) => r.map(v => i && /^(0|[1-9]\d*)$/.test(v) ? Number(v) : v));
  const trim = rows => rows.map(r => { const c = [...r]; while (c.length && c.at(-1) === '') c.pop(); return c; });
  assert.deepEqual(book['Rank sheet'], trim(asNumbers(parseCSV(csv))), 'the second tab is the CSV export');
});
