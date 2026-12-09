// Automatic checks chosen per client. From the repo root: node --test tests/worker/schedule.test.mjs   All data is made up.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { password, startApp } from './local-app.mjs';

const { chromium } = createRequire(new URL('../../worker/package.json', import.meta.url))('playwright');
const found = () => Response.json({ organic_results: [{ link: 'https://example.test/firm' }] });
const MONDAY_9AM = '2026-12-14T15:00:00Z';   // 9 AM Central on Monday, December 14, 2026
const runs = (app, id) => app.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE client_id = ?').bind(id).first('n');

test('a weekly client is started once on its day, for every keyword of the current month', async t => {
  const searched = [];
  const app = await startApp({ search(p) { searched.push(p.get('q')); return found(); }, bindings: { SCHEDULE_NOW: MONDAY_9AM } });
  t.after(() => app.dispose());
  const { id } = await (await app.addClient('Weekly fixture', ['USA,,first keyword,1,keep', 'USA,,second keyword,1,keep'])).json();
  const other = (await (await app.addClient('By hand fixture', ['USA,,manual keyword,1,keep'])).json()).id;
  const tuesday = (await (await app.addClient('Tuesday fixture', ['USA,,tuesday keyword,1,keep'])).json()).id;
  await app.db.prepare("UPDATE clients SET schedule = 'weekly', schedule_day = 1 WHERE id = ?").bind(id).run();
  await app.db.prepare("UPDATE clients SET schedule = 'weekly', schedule_day = 2 WHERE id = ?").bind(tuesday).run();

  await app.tick();
  await app.tick();
  assert.equal(await runs(app, id), 1, 'one run, however many ticks pass that day');
  assert.deepEqual(searched.sort(), ['first keyword', 'second keyword']);
  assert.equal(await app.db.prepare('SELECT month FROM runs WHERE client_id = ?').bind(id).first('month'), '2026-12');
  assert.equal(await runs(app, other), 0, 'a client left on Off is never started');
  assert.equal(await runs(app, tuesday), 0, 'a Tuesday client is not started on Monday');
});

test('saving a schedule never starts a run that same day; a monthly client waits for its date', async t => {
  let searches = 0;
  const app = await startApp({ search() { searches++; return found(); }, bindings: { SCHEDULE_NOW: MONDAY_9AM } });
  t.after(() => app.dispose());
  const { id } = await (await app.addClient('Saved today fixture', ['USA,,only keyword,1,keep'])).json();
  const path = '/api/clients/' + id + '/schedule';
  assert.equal((await app.api('PUT', path, { schedule: 'weekly', day: 1 })).status, 200);
  await app.tick();
  assert.equal(await runs(app, id), 0);
  assert.equal((await app.api('PUT', path, { schedule: 'monthly', day: 15 })).status, 200);
  await app.db.prepare('UPDATE clients SET last_scheduled = NULL WHERE id = ?').bind(id).run();
  await app.tick();
  assert.equal(await runs(app, id), 0, 'the 14th is not the 15th');
  assert.equal(searches, 0);
  assert.equal((await app.api('PUT', path, { schedule: 'monthly', day: 31 })).status, 400);
  assert.equal((await app.api('PUT', path, { schedule: 'sometimes' })).status, 400);
  assert.equal((await app.api('PUT', path, { schedule: 'off' })).status, 200);
  assert.deepEqual(await app.db.prepare('SELECT schedule, schedule_day FROM clients WHERE id = ?').bind(id).first(), { schedule: 'off', schedule_day: null });
});

test('the team sets a schedule on the client page and sees it on the client card', async t => {
  const app = await startApp();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(async () => { await browser.close(); await app.dispose(); });
  const { id } = await (await app.addClient('Schedule screen fixture', ['USA,,only keyword,1,keep'])).json();
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/#/client/' + id);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Automatic checks').selectOption('weekly');
  await page.getByLabel('Day', { exact: true }).selectOption({ label: 'Thursday' });
  await page.getByRole('button', { name: 'Save schedule' }).click();
  await page.getByText(/Saved\. Checks start on their own every Thursday, from 6 AM Central/).waitFor();
  assert.deepEqual(await app.db.prepare('SELECT schedule, schedule_day FROM clients WHERE id = ?').bind(id).first(), { schedule: 'weekly', schedule_day: 4 });
  await page.getByRole('button', { name: /All clients/ }).click();
  await page.getByText('Checked automatically every Thursday').waitFor();
  await page.getByRole('button', { name: /^Schedule screen fixture/ }).click();
  await page.getByText('Checks start on their own every Thursday.').waitFor();
  assert.equal(await page.getByLabel('Automatic checks').inputValue(), 'weekly');
});
