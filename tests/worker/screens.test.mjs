// The team's everyday tasks, clicked through in a real browser against the local app.
// From the repo root: npm ci --prefix worker && npm exec --prefix worker -- playwright install chromium
// node --test tests/worker/screens.test.mjs      All data is made up.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { importSheet } from '../../engine/src/importer.js';
import { password, startApp } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');
const HEADER = "GEO,Pop,Primary Keywords,Nov '26,Notes";

// The client's site always shows up fourth.
function fourth() {
  return Response.json({ organic_results: Array.from({ length: 4 }, (_, i) => ({
    link: i === 3 ? 'https://example.test/firm' : 'https://directory' + i + '.test/listing',
  })) });
}

let app, browser;
before(async () => {
  app = await startApp({ search: fourth });
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
});
after(async () => {
  await browser?.close();
  await app?.dispose();
});

async function newPage(t) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await context.route(url => url.origin !== app.url, route => route.abort());   // fonts and the like are not needed
  return page;
}

async function signIn(page, hash = '') {
  await page.goto(app.url + '/' + hash);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function openClient(t, name, rows) {
  const created = await app.addClient(name, rows);
  assert.equal(created.ok, true);
  const { id } = await created.json();
  const page = await newPage(t);
  await signIn(page, '#/client/' + id);
  await page.getByRole('heading', { name, exact: true }).waitFor();
  return { id, page };
}

test('a wrong password is explained on the page, and signing out returns to sign-in', async t => {
  const page = await newPage(t);
  await page.goto(app.url + '/');
  await page.getByLabel('Password').fill('not the password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByText('Wrong password').waitFor();
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Sign Out' }).click();
  await page.getByLabel('Password').waitFor();
  await page.reload();
  await page.getByLabel('Password').waitFor();
});

test('a client is added from a CSV file, and the same name again is refused on the page', async t => {
  const page = await newPage(t);
  await signIn(page);
  const csv = [HEADER, '"Springfield, IL",,car accident lawyer,4,keep', 'USA,,injury lawyer,4,keep'].join('\n');
  const add = async () => {
    await page.getByRole('button', { name: 'Add client' }).click();
    await page.getByLabel('Client name').fill('Screen fixture');
    await page.getByLabel('Website').fill('example.test');
    await page.getByLabel('Rank sheet (CSV)').setInputFiles({ name: 'sheet.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.getByRole('button', { name: 'Save client' }).click();
  };
  await add();
  await page.getByRole('heading', { name: 'Screen fixture', exact: true }).waitFor();
  await page.getByText('2 keywords · 2 locations').waitFor();
  await page.getByRole('button', { name: /All clients/ }).click();
  await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  await add();
  await page.getByText(/already exists/).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Screen fixture/ }).count(), 1);
});

test('a location Google does not know: nothing is preselected, and a ZIP code can be typed, found, saved and later changed', async t => {
  const { id, page } = await openClient(t, 'Location fixture', ['"Biltmore, AZ",,injury lawyer Biltmore,4,keep', 'USA,,injury lawyer,4,keep']);
  const saved = () => app.db.prepare("SELECT status, canonical FROM geos WHERE client_id = ? AND geo = 'Biltmore, AZ'").bind(id).first();
  let row = page.locator('form.finder');
  assert.equal(await row.getByRole('combobox').inputValue(), '', 'no location is chosen on the user\'s behalf');
  assert.deepEqual(await row.locator('option').allTextContents(), ['Choose a location', 'Biltmore Forest, North Carolina, United States']);
  const use = row.getByRole('button', { name: 'Use this' });
  assert.equal(await use.isDisabled(), true, 'nothing can be saved until a location is chosen');

  // Choosing the suggestion and then searching for something else must not leave the suggestion in play.
  await row.getByRole('combobox').selectOption('Biltmore Forest,North Carolina,United States');
  assert.equal(await use.isDisabled(), false);
  await row.getByPlaceholder('City, ZIP or postal code').fill('99999');
  assert.equal(await row.getByRole('combobox').inputValue(), '');
  assert.equal(await use.isDisabled(), true);
  await row.getByRole('button', { name: 'Find' }).click();
  await row.getByText('Google has no place matching "99999".').waitFor();
  assert.equal(await use.isDisabled(), true);
  assert.equal((await saved()).status, 'needs_review');

  // An answer that arrives after the text has changed is ignored.
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/locations', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await row.getByPlaceholder('City, ZIP or postal code').fill('Biltmore');
  await row.getByRole('button', { name: 'Find' }).click();
  await held.promise;
  await row.getByPlaceholder('City, ZIP or postal code').fill('850');
  const answered = page.waitForResponse(r => new URL(r.url()).pathname === '/api/locations');
  release.resolve();
  await (await answered).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.deepEqual(await row.locator('option').allTextContents(), ['Press Find to look this up']);
  assert.equal(await use.isDisabled(), true);

  await row.getByPlaceholder('City, ZIP or postal code').fill('85016');
  // The page refreshing while someone types leaves the box alone.
  await page.getByLabel('Month').fill('2027-03');
  await page.getByText('No checks yet for March 2027.').waitFor();
  assert.equal(await row.getByPlaceholder('City, ZIP or postal code').inputValue(), '85016');

  await row.getByRole('button', { name: 'Find' }).click();
  await row.getByText('One match found.').waitFor();
  assert.equal(await row.getByRole('combobox').inputValue(), '85016,Arizona,United States');
  await row.getByRole('button', { name: 'Use this' }).click();
  await page.getByText('Saved. Biltmore, AZ is searched from 85016, Arizona, United States.').waitFor();
  assert.deepEqual(await saved(), { status: 'ok', canonical: '85016,Arizona,United States' });

  await page.getByText('Where each location is searched from (2)').click();
  await page.getByRole('button', { name: 'Change' }).first().click();
  row = page.locator('form.finder');
  await row.getByPlaceholder('City, ZIP or postal code').fill('Shelbyville');
  await row.getByPlaceholder('City, ZIP or postal code').press('Enter');
  await row.getByText('One match found.').waitFor();
  await row.getByRole('button', { name: 'Use this' }).click();
  await page.getByText('Saved. Biltmore, AZ is searched from Shelbyville, Illinois, United States.').waitFor();
  assert.equal((await saved()).canonical, 'Shelbyville,Illinois,United States');
});

test('running checks from the screen: confirm, watch results arrive, open the proof, filter and export', { timeout: 60000 }, async t => {
  const { page } = await openClient(t, 'Run fixture', ['USA,,first keyword,9,keep', 'USA,,second keyword,4,keep', 'NYC,,third keyword,2,keep']);
  await page.getByLabel('Month').fill('2026-12');
  await page.getByText('No checks yet for December 2026.').waitFor();
  await page.evaluate(() => { document.getElementById('rows').dataset.kept = 'yes'; });
  await page.getByLabel('Keywords').selectOption('USA');
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Check 2 keywords?').waitFor();
  await dialog.getByText('SerpApi searches left: 10,000').waitFor();
  await dialog.getByRole('button', { name: 'Run checks', exact: true }).click();
  await page.getByText('Started 2 keywords for December 2026.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Stop checks' }).isVisible(), true);

  await app.tick();
  await page.getByRole('row', { name: /first keyword/ }).getByText('Up 5').waitFor({ timeout: 15000 });
  await page.getByRole('row', { name: /second keyword/ }).getByText('No change').waitFor();
  await page.getByRole('row', { name: /third keyword/ }).getByText('Not checked').waitFor();
  await page.getByText('December 2026: 2 of 2 done').waitFor();
  assert.equal(await page.evaluate(() => document.getElementById('rows').dataset.kept), 'yes', 'the table was updated in place, not rebuilt');
  assert.equal(await page.getByRole('button', { name: 'Stop checks' }).isVisible(), false);

  await page.getByText('first keyword', { exact: true }).click();
  await dialog.getByText('Found at #4').waitFor();
  await dialog.getByText('Recorded: #4.').waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('button', { name: 'Gains' }).click();
  assert.equal(await page.locator('#rows tr').count(), 1);
  await page.getByRole('button', { name: 'Drops' }).click();
  await page.getByText('Nothing here.').waitFor();
  await page.getByRole('button', { name: 'All', exact: true }).click();

  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export December 2026 CSV' }).click();
  const sheet = importSheet(await readFile(await (await download).path(), 'utf8'));
  assert.deepEqual(sheet.months.map(m => m.key), ['2026-12', '2026-11']);
  assert.deepEqual(sheet.keywords.map(k => k.history['2026-12'].rank), [4, 4, undefined]);
  assert.deepEqual(sheet.keywords.map(k => k.history['2026-11'].rank), [9, 4, 2]);
});

test('checks still open in another month are shown and one click away', async t => {
  const { id, page: first } = await openClient(t, 'Two months fixture', ['USA,,older keyword,2,keep', 'USA,,newer keyword,2,keep']);
  await first.close();
  const seed = async (keyword, month, status, due) => {
    const run = await app.db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes) VALUES (?, ?, 180) RETURNING id`).bind(id, month).first('id');
    await app.db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, rank, status, due_at)
      SELECT ?, id, 2, ?, ?, datetime('now', ?) FROM keywords WHERE client_id = ? AND keyword = ?`)
      .bind(run, status === 'confirmed' ? 2 : null, status, due, id, keyword).run();
  };
  await seed('older keyword', '2026-12', 'recheck', '+2 hours');
  await seed('newer keyword', '2027-01', 'confirmed', '+0 hours');
  const page = await newPage(t);
  await signIn(page, '#/client/' + id);
  await page.getByText('January 2027: 1 of 1 done').waitFor();
  await page.getByText('Also in progress:').waitFor();
  await page.getByRole('button', { name: 'December 2026' }).click();
  await page.getByRole('row', { name: /older keyword/ }).getByText(/^Recheck/).waitFor();
  assert.equal(await page.getByLabel('Month').inputValue(), '2026-12');
});

test('when a new version is deployed, the open page offers a refresh and picks it up', async t => {
  const { page } = await openClient(t, 'Version fixture', ['USA,,only keyword,4,keep']);
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-app-version': 'a-newer-build' } });
  }, { times: 1 });
  const notice = page.getByText('A new version of Matador Rankings is ready.');
  assert.equal(await notice.isVisible(), false);
  await page.getByLabel('Month').fill('2027-05');   // anything that talks to the server
  await notice.waitFor();
  await page.getByRole('button', { name: 'Refresh now' }).click();
  await page.getByRole('heading', { name: 'Version fixture', exact: true }).waitFor();
  assert.equal(await notice.isVisible(), false);
});

test('after Stop the page says it stopped, counts what was dropped, and shows only the searches still finishing', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const slow = await startApp({ async search() { entered.resolve(); await release.promise; return fourth(); } });
  t.after(async () => { release.resolve(); await slow.dispose(); });
  const rows = Array.from({ length: 20 }, (_, i) => 'USA,,keyword ' + i + ',4,keep');
  const { id } = await (await slow.addClient('Stop fixture', rows)).json();
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await context.route(url => url.origin !== slow.url, route => route.abort());
  await page.goto(slow.url + '/#/client/' + id);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Month').fill('2026-12');
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Run checks', exact: true }).click();
  await page.getByText('Started 20 keywords').waitFor();
  const tick = slow.tick();
  await entered.promise;
  const inFlight = await slow.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").first('n');
  await page.getByRole('button', { name: 'Stop checks', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop checks' }).click();
  await page.getByText(`Stopped. ${20 - inFlight} keywords not started, 0 rechecks cancelled.`).waitFor();
  await page.getByText(new RegExp(`^Stopped\\. December 2026: 0 of ${inFlight} done\\. ${inFlight} searches already under way are finishing; nothing new will start\\.`)).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Stop checks', exact: true }).isVisible(), false, 'nothing is left to stop');
  release.resolve();
  await tick;
  await page.getByText(`December 2026: ${inFlight} of ${inFlight} done`).waitFor({ timeout: 15000 });
});
