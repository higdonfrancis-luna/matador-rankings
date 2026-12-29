// Uploading a new sheet for an existing client: order, history, and what is refused.
// From the repo root: node --test tests/worker/new-sheet.test.mjs      All data is made up.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { parseCSV } from '../../engine/src/csv.js';
import { readXlsx } from '../../engine/test/read-xlsx.js';
import { password, startApp } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');

let app;
before(async () => { app = await startApp(); });
after(() => app?.dispose());

const HEAD = "GEO,Pop,Primary Keywords,Nov '26,Notes";
const sheet = (...rows) => [HEAD, ...rows].join('\n');
const add = async (name, ...rows) => (await (await app.addClient(name, rows)).json()).id;
const preview = (id, csv) => app.api('POST', `/api/clients/${id}/sheet/preview`, { csv });
const save = (id, csv, version) => app.api('PUT', `/api/clients/${id}/sheet`, { csv, version });
async function upload(id, csv) {
  const p = await (await preview(id, csv)).json();
  const res = await save(id, csv, p.version);
  assert.equal(res.status, 200, await res.clone().text());
  return p;
}
const page = async (id, month = '2026-12') => (await app.api('GET', `/api/clients/${id}?month=${month}`)).json();
const order = data => data.keywords.map(k => k.keyword);
const rowsOf = id => app.db.prepare('SELECT * FROM keywords WHERE client_id = ? ORDER BY id').bind(id).all().then(r => r.results);
const job = async (id, keyword, status, rank = null, month = '2026-12') => {
  const run = await app.db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes) VALUES (?, ?, 180) RETURNING id`).bind(id, month).first('id');
  await app.db.prepare(`INSERT INTO jobs (run_id, keyword_id, status, rank, due_at)
    SELECT ?, id, ?, ?, datetime('now', '+2 hours') FROM keywords WHERE client_id = ? AND keyword = ?`).bind(run, status, rank, id, keyword).run();
};

test('table and downloads follow the new sheet, matched keywords keep their results, missing ones come back with theirs', async () => {
  const id = await add('Order', 'USA,,alpha,9,a', 'USA,,bravo,3,b', 'USA,,charlie,5,c');
  await job(id, 'alpha', 'confirmed', 4);
  await job(id, 'bravo', 'confirmed', 2);
  await job(id, 'charlie', 'confirmed', 6);
  const ids = Object.fromEntries((await rowsOf(id)).map(k => [k.keyword, k.id]));

  const next = sheet('USA,,charlie,,new note', ',,,,', 'USA,,delta,8,d', 'usa,,Alpha  ,7,a');
  const p = await (await preview(id, next)).json();
  assert.deepEqual([p.matched, p.added, p.returning, p.removed, p.newLocations],
    [2, [{ geo: 'USA', keyword: 'delta' }], [], [{ geo: 'USA', keyword: 'bravo' }], 0]);
  assert.deepEqual(order(await page(id)), ['alpha', 'bravo', 'charlie'], 'a preview saves nothing');

  await upload(id, next);
  const data = await page(id);
  assert.deepEqual(order(data), ['charlie', 'delta', 'Alpha']);
  assert.deepEqual(data.keywords.map(k => k.id === ids[k.keyword.toLowerCase()]), [true, false, true]);
  assert.deepEqual(data.keywords.map(k => k.rank), [6, null, 4]);
  const history = JSON.parse((await rowsOf(id)).find(k => k.id === ids.charlie).history);
  assert.deepEqual(history['2026-11'], { kind: 'rank', rank: 5 }, 'a blank cell does not erase a rank on file');
  assert.deepEqual(JSON.parse((await rowsOf(id)).find(k => k.id === ids.alpha).history)['2026-11'], { kind: 'rank', rank: 7 });

  const csv = await (await app.api('GET', `/api/clients/${id}/export?month=2026-12`)).text();
  assert.deepEqual(parseCSV(csv), [
    ['GEO', 'Pop', 'Primary Keywords', "Dec '26", "Nov '26", 'Notes'],
    ['USA', '', 'charlie', '6', '', 'new note'], ['', '', '', '', '', ''],
    ['USA', '', 'delta', '', '8', 'd'], ['usa', '', 'Alpha  ', '4', '7', 'a']]);
  const book = readXlsx(Buffer.from(await (await app.api('GET', `/api/clients/${id}/excel?month=2026-12`)).arrayBuffer()));
  assert.deepEqual(book.Results.slice(1).map(r => r[1]), ['charlie', 'delta', 'Alpha']);
  assert.equal((await (await app.api('GET', '/api/clients')).json()).find(c => c.id === id).keywords, 3);

  const back = await upload(id, sheet('USA,,bravo,3,b', 'USA,,alpha,7,a'));
  assert.deepEqual(back.returning, [{ geo: 'USA', keyword: 'bravo' }]);
  const again = await page(id);
  assert.deepEqual(again.keywords.map(k => [k.id, k.rank]), [[ids.bravo, 2], [ids.alpha, 4]]);
});

test('duplicate rows stay separate rows and pair up in order', async () => {
  const id = await add('Duplicates', 'USA,,twin,1,', 'USA,,solo,2,', 'USA,,twin,3,');
  const [first, solo, second] = (await rowsOf(id)).map(k => k.id);
  await upload(id, sheet('USA,,solo,2,', 'USA,,twin,1,', 'USA,,twin,3,', 'USA,,twin,4,'));
  const ids = (await page(id)).keywords.map(k => k.id);
  assert.deepEqual(ids.slice(0, 3), [solo, first, second]);
  assert.equal(ids.length, 4);
  await upload(id, sheet('USA,,twin,1,', 'USA,,solo,2,'));
  assert.deepEqual((await page(id)).keywords.map(k => k.id), [first, solo]);
});

test('confirmed locations stay confirmed, new ones are matched, and unused ones are not asked about', async () => {
  const id = await add('Places', '85018,,alpha,9,', 'Nowhereville,,bravo,3,');
  assert.equal((await app.api('PUT', `/api/clients/${id}/geos`, { geo: '85018', canonical: '85016,Arizona,United States' })).status, 200);
  const p = await upload(id, sheet('"Springfield, IL",,charlie,1,', '85018,,alpha,9,'));
  assert.equal(p.newLocations, 1);
  assert.deepEqual((await page(id)).geos.map(g => [g.geo, g.status, g.canonical]),
    [['85018', 'ok', '85016,Arizona,United States'], ['Springfield, IL', 'ok', 'Springfield,Illinois,United States']]);
  assert.equal((await (await app.api('GET', '/api/clients')).json()).find(c => c.id === id).geos_to_review, 0);
});

test('removed keywords are never checked again', async () => {
  const id = await add('Runs', 'USA,,alpha,9,', 'USA,,bravo,3,', 'Nowhereville,,lost,3,', 'Nowhereville,,kept,3,');
  await job(id, 'lost', 'needs_location');
  await job(id, 'kept', 'needs_location');
  await upload(id, sheet('USA,,alpha,9,', 'Nowhereville,,kept,3,'));
  const set = await (await app.api('PUT', `/api/clients/${id}/geos`, { geo: 'Nowhereville', canonical: '85018,Arizona,United States' })).json();
  assert.equal(set.requeued, 1, 'only the keyword still in the sheet starts');
  const run = await (await app.run(id, { month: '2026-12' })).json();   // names every keyword, as a page opened earlier would
  assert.equal(run.jobs, 1);
});

test('refused: checks in progress, unreadable or empty sheets, and a client that changed after the preview', async () => {
  const id = await add('Refusals', 'USA,,alpha,9,');
  const next = sheet('USA,,bravo,1,', 'USA,,alpha,9,');
  assert.equal((await preview(id, 'just,words\n1,2')).status, 400);
  assert.equal((await preview(id, HEAD)).status, 400);
  assert.equal((await preview(999999, next)).status, 404);

  const { version } = await (await preview(id, next)).json();
  const both = await Promise.all([save(id, next, version), save(id, next, version)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], 'a double click saves once');
  assert.deepEqual(order(await page(id)), ['bravo', 'alpha']);

  const after = await (await preview(id, sheet('USA,,alpha,9,'))).json();
  await job(id, 'alpha', 'recheck');
  for (const res of [await preview(id, next), await save(id, sheet('USA,,alpha,9,'), after.version)]) {
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /checks in progress/);
  }
  assert.deepEqual(order(await page(id)), ['bravo', 'alpha']);
});

test('on the page: choose a file, see what changes, cancel or save', { timeout: 60000 }, async t => {
  const id = await add('On screen', 'USA,,alpha,9,', 'USA,,bravo,3,');
  await job(id, 'alpha', 'confirmed', 4);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const screen = await (await browser.newContext()).newPage();
  screen.setDefaultTimeout(8000);
  await screen.route(url => url.origin !== app.url, route => route.abort());
  const errors = [];
  screen.on('pageerror', e => errors.push(e.message));
  await screen.goto(app.url + '/#/client/' + id);
  await screen.getByLabel('Password').fill(password);
  await screen.getByRole('button', { name: 'Sign in' }).click();
  const shown = () => screen.locator('#rows tr td:nth-child(2)').allTextContents();
  const choose = async csv => {
    const chooser = screen.waitForEvent('filechooser');
    await screen.getByRole('button', { name: 'Upload new sheet' }).click();
    await (await chooser).setFiles({ name: 'december.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  };
  const next = sheet('USA,,<b>charlie</b>,1,', 'USA,,alpha,9,');

  await choose(next);
  const dialog = screen.getByRole('dialog');
  await dialog.getByText('1 matched').waitFor();
  assert.match(await dialog.textContent(), /1 new: <b>charlie<\/b> \(USA\).*1 removed.*bravo \(USA\)/s);
  if (process.env.SHOT) await screen.screenshot({ path: process.env.SHOT });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(await shown(), ['alpha', 'bravo']);

  await choose(next);
  await dialog.getByRole('button', { name: 'Use this sheet' }).click();
  await screen.getByText("Saved. The table and downloads now follow this sheet's order.").waitFor();
  assert.deepEqual(await shown(), ['<b>charlie</b>', 'alpha']);

  await choose('nothing useful');
  await screen.getByText(/Could not read the sheet/).waitFor();
  assert.deepEqual(await shown(), ['<b>charlie</b>', 'alpha']);
  assert.deepEqual(errors, []);
});
