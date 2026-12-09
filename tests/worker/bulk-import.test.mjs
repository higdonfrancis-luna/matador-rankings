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

// Holds the save of one named client until released.
async function holdSave(page, name) {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/clients', async route => {
    const request = route.request();
    if (request.method() !== 'POST' || request.postDataJSON().name !== name) return route.fallback();
    arrived.resolve();
    await release.promise;
    await route.fallback();
  });
  return { arrived: arrived.promise, release: release.resolve };
}

async function openBulkWithThree(t) {
  const app = await startApp();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(async () => { await browser.close(); await app.dispose(); });
  assert.equal((await app.addClient('Existing', ['USA,,existing keyword,4,keep'])).ok, true);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Add many clients' }).click();
  await page.getByLabel('Rank sheets (CSV files)').setInputFiles(['First', 'Second', 'Third'].map(n => sheet(n + '.csv', ['USA,,' + n + ' keyword,4,keep'])));
  for (const n of ['First', 'Second', 'Third']) await page.getByLabel('Website for ' + n + '.csv').fill(n.toLowerCase() + '.example.test');
  const names = () => app.db.prepare('SELECT name FROM clients ORDER BY name').all().then(r => r.results.map(c => c.name));
  return { app, page, names };
}

test('while a batch is saving, nothing on the page can be clicked to leave it, and every approved sheet is saved', { timeout: 40000 }, async t => {
  const { page, names } = await openBulkWithThree(t);
  const second = await holdSave(page, 'Second');
  await page.getByRole('button', { name: 'Save all' }).click();
  await second.arrived;
  assert.equal(await page.getByRole('link', { name: 'Saved' }).count(), 0, 'no link to a saved client while the batch is running');
  assert.equal(await page.getByRole('button', { name: /^Existing/ }).isDisabled(), true, 'client cards wait for the batch');
  assert.equal(await page.getByRole('button', { name: 'Close' }).isDisabled(), true);
  second.release();
  await page.getByText('3 clients saved.').waitFor();
  assert.equal(await page.getByRole('link', { name: 'Saved' }).count(), 3);
  assert.deepEqual(await names(), ['Existing', 'First', 'Second', 'Third']);
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByText('4 clients with rank sheets').waitFor();
});

test('Back, a refresh request or closing the tab mid-batch cannot cut it short, and a sheet that fails stays on screen to fix', { timeout: 40000 }, async t => {
  const { app, page, names } = await openBulkWithThree(t);
  await page.getByLabel('Website for Third.csv').fill('');   // Third will be refused: no website
  // The first save's answer arrives from a newer build, so the "new version" notice is showing mid-batch.
  await page.route(url => url.pathname === '/api/clients', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'x-app-version': 'a-newer-build' } });
  }, { times: 1 });
  const second = await holdSave(page, 'Second');
  await page.evaluate(() => { window.keptSinceLoad = true; });
  await page.getByRole('button', { name: 'Save all' }).click();
  await second.arrived;
  await page.getByText('A new version of Matador Rankings is ready.').waitFor();

  await page.getByRole('button', { name: 'Refresh now' }).click();
  await page.getByText('Sheets are still being saved. Refresh when they are done.').waitFor();
  await page.evaluate(() => { location.hash = '#/client/1'; });   // what Back, Forward or a typed address does
  await page.getByText('Still saving. This page stays here until every sheet is done.').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Clients', exact: true }).isVisible(), true);
  assert.equal(await page.evaluate(() => {
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    return leaving.defaultPrevented;
  }), true, 'the browser is asked to confirm before the tab is closed or reloaded');
  assert.equal(await page.getByRole('button', { name: 'Sign Out' }).isDisabled(), true);

  second.release();
  await page.getByText('2 clients saved. 1 need a fix: correct the row and press Save all again.').waitFor();
  assert.equal(await page.evaluate(() => window.keptSinceLoad), true, 'the page was never reloaded');
  await page.getByRole('row', { name: /Third\.csv/ }).getByText(/Website is required/).waitFor();
  assert.deepEqual(await names(), ['Existing', 'First', 'Second']);

  // Closing with a sheet still unsaved asks first.
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('dialog').getByText('1 sheet on this list has not been saved.').waitFor();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByLabel('Website for Third.csv').fill('third.example.test');
  await page.getByRole('button', { name: 'Save all' }).click();
  await page.getByText('1 client saved.').waitFor();
  assert.deepEqual(await names(), ['Existing', 'First', 'Second', 'Third']);
  assert.equal(await page.evaluate(() => {
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    return leaving.defaultPrevented;
  }), false, 'once the batch is done the page can be left freely');
});

// Holds one answer from the server until released.
async function holdAnswer(page, matches) {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    if (!matches(route.request())) return route.fallback();
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  return { arrived: arrived.promise, release: release.resolve };
}

test('Save all pressed while another page is loading saves nothing rather than part of the batch', { timeout: 40000 }, async t => {
  const { app, page, names } = await openBulkWithThree(t);
  let saves = 0;
  page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/clients') saves++; });
  const existing = await app.db.prepare("SELECT id FROM clients WHERE name = 'Existing'").first('id');
  const clientPage = await holdAnswer(page, r => r.method() === 'GET' && new URL(r.url()).pathname === '/api/clients/' + existing);
  await page.getByRole('button', { name: /^Existing/ }).click();
  await clientPage.arrived;
  await page.getByRole('button', { name: 'Save all' }).click();   // still on screen while the client page loads
  clientPage.release();
  await page.getByRole('heading', { name: 'Existing', exact: true }).waitFor();
  await page.locator('#rows tr').first().waitFor();
  assert.equal(saves, 0, 'no sheet was sent');
  assert.deepEqual(await names(), ['Existing']);
  assert.equal(await page.getByRole('button', { name: 'Sign Out' }).isEnabled(), true);
});

test('leaving while sheets are still being read does not leave Sign Out switched off', { timeout: 40000 }, async t => {
  const app = await startApp();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(async () => { await browser.close(); await app.dispose(); });
  const { id } = await (await app.addClient('Existing', ['USA,,existing keyword,4,keep'])).json();
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Add many clients' }).click();
  const preview = await holdAnswer(page, r => new URL(r.url()).pathname === '/api/clients/preview');
  await page.getByLabel('Rank sheets (CSV files)').setInputFiles(sheet('Slow.csv', ['USA,,slow keyword,4,keep']));
  await preview.arrived;
  await page.evaluate(n => { location.hash = '#/client/' + n; }, id);   // Back, Forward or a typed address
  await page.getByRole('heading', { name: 'Existing', exact: true }).waitFor();
  preview.release();
  await page.evaluate(() => new Promise(done => setTimeout(done, 300)));
  assert.equal(await page.getByRole('button', { name: 'Sign Out' }).isEnabled(), true, 'on the client page');
  await page.getByRole('button', { name: /All clients/ }).click();
  await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Sign Out' }).isEnabled(), true, 'back on the Clients page');
  assert.equal(await page.getByRole('button', { name: 'Add many clients' }).isEnabled(), true);
});

test('an abandoned page that fails late cannot replace an import in progress; a failing current page still says so', { timeout: 40000 }, async t => {
  const app = await startApp();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(async () => { await browser.close(); await app.dispose(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();

  // Open a client that does not exist, and go back before its "not found" answer arrives.
  const missing = await holdAnswer(page, r => new URL(r.url()).pathname === '/api/clients/9999');
  await page.evaluate(() => { location.hash = '#/client/9999'; });
  await missing.arrived;
  await page.evaluate(() => { location.hash = '#/'; });
  await page.getByRole('button', { name: 'Add many clients' }).click();
  await page.getByLabel('Rank sheets (CSV files)').setInputFiles(['First', 'Second', 'Third'].map(n => sheet(n + '.csv', ['USA,,' + n + ' keyword,4,keep'])));
  for (const n of ['First', 'Second', 'Third']) await page.getByLabel('Website for ' + n + '.csv').fill(n.toLowerCase() + '.example.test');
  const second = await holdSave(page, 'Second');
  await page.getByRole('button', { name: 'Save all' }).click();
  await second.arrived;
  const answered = page.waitForResponse(r => new URL(r.url()).pathname === '/api/clients/9999');
  missing.release();
  await (await answered).finished();
  await page.evaluate(() => new Promise(done => setTimeout(done, 300)));
  assert.equal(await page.getByText('This page did not load').isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Save all' }).isVisible(), true, 'the import is still on screen');
  second.release();
  await page.getByText('3 clients saved.').waitFor();
  const names = (await app.db.prepare('SELECT name FROM clients ORDER BY name').all()).results.map(c => c.name);
  assert.deepEqual(names, ['First', 'Second', 'Third']);

  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByText('3 clients with rank sheets').waitFor();
  await page.evaluate(() => { location.hash = '#/client/9999'; });
  await page.getByText('This page did not load').waitFor();
});
