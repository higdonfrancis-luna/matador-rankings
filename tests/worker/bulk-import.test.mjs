// Adding many clients at once, clicked through in a real browser. All data is made up.
// From the repo root: node --test tests/worker/bulk-import.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { password, startApp } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');
const HEADER = "GEO,Pop,Primary Keywords,Nov '26,Notes";
const sheet = (name, rows) => ({ name, mimeType: 'text/csv', buffer: Buffer.from([HEADER, ...rows].join('\n')) });

test('many sheets are reviewed and saved together; a bad sheet or a missing website holds up only itself', { timeout: 40000 }, async t => {
  let searches = 0;
  const app = await startApp({ search() { searches++; return Response.json({ organic_results: [] }); } });
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(async () => { await browser.close(); await app.dispose(); });
  assert.equal((await app.addClient('Already Here', ['USA,,existing keyword,4,keep'])).ok, true);

  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Add many clients' }).click();
  await page.getByLabel('Rank sheets (CSV files)').setInputFiles([
    sheet('North_Fixture-Law.csv', ['"Springfield, IL",,car accident lawyer,4,keep', 'USA,,injury lawyer,4,keep']),
    sheet('South Fixture Law.csv', ['USA,,truck accident lawyer,7,keep']),
    sheet('Already Here.csv', ['USA,,another keyword,2,keep']),
    { name: 'not-a-sheet.csv', mimeType: 'text/csv', buffer: Buffer.from('just,some,text\n1,2,3\n') },
  ]);
  await page.getByText('3 of 4 can be saved. The others could not be read.').waitFor();
  assert.equal(await page.getByLabel('Client name for North_Fixture-Law.csv').inputValue(), 'North Fixture Law');
  await page.getByRole('row', { name: /not-a-sheet\.csv/ }).getByText(/Sheet needs GEO and Primary Keywords columns/).waitFor();

  await page.getByLabel('Website for North_Fixture-Law.csv').fill('north.example.test');
  await page.getByLabel('Website for Already Here.csv').fill('here.example.test');
  await page.getByRole('button', { name: 'Save all' }).click();
  await page.getByText('1 client saved. 2 need a fix: correct the row and press Save all again.').waitFor();
  await page.getByRole('row', { name: /South Fixture Law\.csv/ }).getByText(/Website is required/).waitFor();
  await page.getByRole('row', { name: /Already Here\.csv/ }).getByText(/already exists/).waitFor();

  await page.getByLabel('Website for South Fixture Law.csv').fill('south.example.test');
  await page.getByLabel('Client name for Already Here.csv').fill('Third Fixture Law');
  await page.getByRole('button', { name: 'Save all' }).click();
  await page.getByText('2 clients saved.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Save all' }).isDisabled(), true);

  const saved = await app.db.prepare(`SELECT c.name, c.domain, (SELECT COUNT(*) FROM keywords k WHERE k.client_id = c.id) AS keywords
    FROM clients c ORDER BY c.name`).all();
  assert.deepEqual(saved.results, [
    { name: 'Already Here', domain: 'example.test', keywords: 1 },
    { name: 'North Fixture Law', domain: 'north.example.test', keywords: 2 },
    { name: 'South Fixture Law', domain: 'south.example.test', keywords: 1 },
    { name: 'Third Fixture Law', domain: 'here.example.test', keywords: 1 },
  ]);
  assert.equal(searches, 0, 'adding clients spends nothing');

  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByText('4 clients with rank sheets').waitFor();
});
