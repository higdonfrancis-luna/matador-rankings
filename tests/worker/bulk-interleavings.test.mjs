import assert from 'node:assert/strict';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { password, startApp } from './local-app.mjs';

const fromWorker = createRequire(new URL('../../worker/package.json', import.meta.url));
const { chromium } = fromWorker('playwright');
const picker = page => page.getByLabel('Rank sheets (CSV files)');
const save = page => page.getByRole('button', { name: 'Save all' });

function sheet(name, keyword, domain) {
  const csv = "GEO,Pop,Primary Keywords,Nov '26,Website\nUSA,," + keyword + ',4,https://' + domain;
  return { name, mimeType: 'text/csv', buffer: Buffer.from(csv) };
}

async function openBulk(t) {
  const app = await startApp();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(async () => { await browser.close(); await app.dispose(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Add many clients' }).click();
  const pending = new Set();
  let lastChange = Date.now();
  page.on('request', request => {
    if (!new URL(request.url()).pathname.startsWith('/api/')) return;
    pending.add(request);
    lastChange = Date.now();
  });
  const finished = request => {
    if (pending.delete(request)) lastChange = Date.now();
  };
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  async function settle() {
    const deadline = Date.now() + 7000;
    do {
      await new Promise(resolve => setTimeout(resolve, 30));
      if (!pending.size && Date.now() - lastChange > 180) return;
    } while (Date.now() < deadline);
    assert.fail('API requests did not settle: ' + [...pending].map(r => r.url()).join(', '));
  }
  return { app, page, settle };
}

// Delay one successful response to reproduce two ordinary user actions overlapping.
async function holdFirstPost(page, path, { beforeWrite = false } = {}) {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  let held = false;
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'POST' || held) return route.continue();
    held = true;
    if (beforeWrite) {
      arrived.resolve();
      await release.promise;
      return route.continue();
    }
    const response = await route.fetch();
    arrived.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  return { arrived: arrived.promise, release: release.resolve };
}

test('replacing the file selection during a save never gives a client another sheet', async t => {
  const { app, page, settle } = await openBulk(t);
  const first = [sheet('First.csv','first original','first.test'), sheet('Second.csv','second original','second.test')];
  const next = [sheet('Replacement A.csv','new A','newa.test'), sheet('Replacement B.csv','new B','newb.test')];
  await picker(page).setInputFiles(first);
  await page.getByLabel('Website for Second.csv').waitFor();
  const pending = await holdFirstPost(page, '/api/clients');
  await save(page).click();
  try {
    await pending.arrived;
    if (await picker(page).isEnabled()) {
      await picker(page).setInputFiles(next);
      // A page may defer the replacement, or it may render the new review immediately.
      await page.getByLabel('Website for Replacement B.csv').waitFor({ timeout: 1800 }).catch(() => {});
    }
  } finally { pending.release(); }
  await settle();
  const rows = (await app.db.prepare('SELECT c.name,c.domain,k.keyword FROM clients c JOIN keywords k ON k.client_id=c.id ORDER BY c.id').all()).results;
  const approved = [
    { name: 'First', domain: 'first.test', keyword: 'first original' },
    { name: 'Second', domain: 'second.test', keyword: 'second original' },
  ];
  assert.ok(rows.length >= 1, 'The first approved save committed before the response was released');
  assert.deepEqual(rows, approved.slice(0, rows.length), 'Every committed client must match a row approved in the original batch');
});

test('a late preview cannot replace the most recent file selection', async t => {
  const { page, settle } = await openBulk(t);
  const slow = await holdFirstPost(page, '/api/clients/preview');
  await picker(page).setInputFiles(sheet('Earlier.csv','earlier phrase','earlier.test'));
  let replaced = false;
  try {
    await slow.arrived;
    if (await picker(page).isEnabled()) {
      await picker(page).setInputFiles(sheet('Latest.csv','latest phrase','latest.test'));
      replaced = true;
      await page.getByLabel('Website for Latest.csv').waitFor({ timeout: 1800 }).catch(() => {});
    }
  } finally { slow.release(); }
  await settle();
  if (!replaced) {
    await picker(page).setInputFiles(sheet('Latest.csv','latest phrase','latest.test'));
    await page.getByLabel('Website for Latest.csv').waitFor();
  }
  const chosen = await picker(page).evaluate(el => Array.from(el.files, f => f.name));
  const displayed = await page.locator('#bulkRows tr td:first-child').allTextContents();
  assert.deepEqual(displayed, chosen, 'The visible review must describe the files the analyst selected');
});

test('one selected file becoming unreadable does not strand the other uploads', async t => {
  const { app, page, settle } = await openBulk(t);
  const dir = await mkdtemp(join(tmpdir(), 'matador-csv-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = [
    sheet('First.csv', 'first phrase', 'first.test'),
    sheet('Unavailable.csv', 'unavailable phrase', 'unavailable.test'),
    sheet('Last.csv', 'last phrase', 'last.test'),
  ];
  const paths = files.map(f => join(dir, f.name));
  await Promise.all(files.map((f, i) => writeFile(paths[i], f.buffer)));
  const pending = await holdFirstPost(page, '/api/clients/preview');
  await picker(page).setInputFiles(paths);
  try {
    await pending.arrived;
    await unlink(paths[1]);
  } finally { pending.release(); }
  await settle();
  const status = await page.locator('#bulkMsg').innerText();
  assert.equal(await save(page).isEnabled(), true, 'Two readable files should still be saveable. Screen says: ' + status);
  await save(page).click();
  await settle();
  const rows = (await app.db.prepare('SELECT name FROM clients ORDER BY name').all()).results;
  assert.deepEqual(rows, [{ name: 'First' }, { name: 'Last' }]);
});

test('a row marked Saved shows the name and website actually committed', async t => {
  const { app, page, settle } = await openBulk(t);
  const name = 'Pending.csv';
  await picker(page).setInputFiles(sheet(name, 'approved phrase', 'original.test'));
  const clientName = page.getByLabel('Client name for ' + name);
  const website = page.getByLabel('Website for ' + name);
  await website.waitFor();
  const pending = await holdFirstPost(page, '/api/clients');
  await save(page).click();
  try {
    await pending.arrived;
    if (await clientName.isEditable()) await clientName.fill('Late correction');
    if (await website.isEditable()) await website.fill('correction.test');
  } finally { pending.release(); }
  await settle();
  const row = await app.db.prepare('SELECT name,domain FROM clients').first();
  assert.ok(row, 'The submitted client was saved');
  if (await page.getByRole('link', { name: 'Saved', exact: true }).isVisible()) {
    assert.deepEqual({ name: await clientName.inputValue(), domain: await website.inputValue() }, row,
      'The saved receipt must show the committed client, or flag unapplied edits');
  }
});

test('closing during a save leaves the Clients list consistent with D1', async t => {
  const { app, page, settle } = await openBulk(t);
  await picker(page).setInputFiles([sheet('First.csv','first phrase','first.test'), sheet('Later.csv','later phrase','later.test')]);
  await page.getByLabel('Website for Later.csv').waitFor();
  const pending = await holdFirstPost(page, '/api/clients', { beforeWrite: true });
  const close = page.getByRole('button', { name: 'Close', exact: true });
  await save(page).click();
  try {
    await pending.arrived;
    if (await close.isEnabled()) {
      await close.click();
      // The implementation may defer closing until the request has settled.
      await page.locator('#bulkForm').waitFor({ state: 'hidden', timeout: 1000 }).catch(() => {});
    }
  } finally { pending.release(); }
  await settle();
  if (await close.isVisible()) {
    await close.click();
    await settle();
  }
  const stored = (await app.db.prepare('SELECT name FROM clients ORDER BY name').all()).results.map(r => r.name);
  const displayed = (await page.locator('[data-client] h2').allTextContents()).sort();
  assert.deepEqual(displayed, stored, 'After Close, every committed client should be present on the Clients page');
});
