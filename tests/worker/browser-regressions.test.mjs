// From the repo root, install the Worker dependencies and the test browser:
// npm ci --prefix worker
// npm exec --prefix worker -- playwright install chromium
// node --test tests/worker/browser-regressions.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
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

async function clientFixture(name) {
  const res = await app.addClient(name, ['NYC,,first keyword,2,keep', 'USA,,second keyword,2,keep']);
  assert.equal(res.ok, true);
  return (await res.json()).id;
}

async function seedJob(client, keyword, month, status) {
  const active = status === 'recheck';
  const run = await app.db.prepare(`INSERT INTO runs (client_id, month, recheck_minutes, finished_at)
    VALUES (?, ?, 180, CASE WHEN ? THEN NULL ELSE datetime('now') END) RETURNING id`)
    .bind(client, month, Number(active)).first('id');
  const job = await app.db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, rank, status, due_at)
    SELECT ?, id, 2, ?, ?, datetime('now','+2 hours') FROM keywords
    WHERE client_id = ? AND keyword = ? RETURNING id`).bind(run, active ? null : 2, status, client, keyword).first('id');
  await app.db.prepare(`INSERT INTO checks (job_id, checked_at, state, rank, results_seen, searches)
    VALUES (?, datetime('now'), 'found', ?, 2, 1)`).bind(job, active ? 17 : 2).run();
  return job;
}

async function openClient(t, id, name, clock = false) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  // Google Fonts and every other external request are unnecessary for these interactions.
  await context.route(url => url.origin !== app.url, route => route.abort());
  if (clock) await page.clock.install();
  await page.goto(app.url + '/#/client/' + id);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
  return page;
}

async function holdNextResponse(page, path) {
  const release = Promise.withResolvers();
  const held = Promise.withResolvers();
  const finished = Promise.withResolvers();
  function settle(request) {
    if (new URL(request.url()).pathname !== path) return;
    page.off('requestfinished', settle);
    page.off('requestfailed', settle);
    finished.resolve();
  }
  page.on('requestfinished', settle);
  page.on('requestfailed', settle);
  // Matched on the path alone, because refreshes now carry the month on screen as a query.
  await page.route(url => url.pathname === path, async route => {
    try {
      const fetched = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response: fetched });
    } catch (error) {
      held.reject(error);
    }
  }, { times: 1 });
  return { held: held.promise, finished: finished.promise, release: () => release.resolve() };
}

test('a response arriving during Run confirmation cannot change the authorized month or location', { timeout: 20000 }, async t => {
  const name = 'Approval fixture';
  const id = await clientFixture(name);
  await seedJob(id, 'first keyword', '2027-02', 'recheck');
  const page = await openClient(t, id, name, true);
  const path = '/api/clients/' + id;
  const poll = await holdNextResponse(page, path);
  t.after(poll.release);
  await page.clock.fastForward(61000);   // a page with only a recheck waiting refreshes once a minute
  await poll.held;
  await page.getByLabel('Month').fill('2027-06');
  await page.getByLabel('Keywords').selectOption('USA');
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  const dialog = page.getByRole('dialog');
  assert.match(await dialog.innerText(), /June 2027/);
  assert.match(await dialog.innerText(), /USA/);
  poll.release();
  await poll.finished;
  await page.clock.runFor(100);
  const posted = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === path + '/runs');
  await dialog.getByRole('button', { name: 'Run checks', exact: true }).click();
  const { month, geo } = (await posted).postDataJSON();
  assert.deepEqual({ month, geo }, { month: '2027-06', geo: 'USA' });
});

test('late keyword proof stays closed after returning to All clients', { timeout: 20000 }, async t => {
  const name = 'Proof fixture';
  const id = await clientFixture(name);
  const job = await seedJob(id, 'first keyword', '2026-12', 'confirmed');
  const page = await openClient(t, id, name);
  const path = '/api/jobs/' + job;
  const proof = await holdNextResponse(page, path);
  t.after(proof.release);
  await page.getByText('first keyword', { exact: true }).click();
  await proof.held;
  // The proof window now opens at once and says it is loading, so it is closed before leaving the page.
  await page.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: /All clients/ }).or(page.getByRole('link', { name: /All clients/ })).click();
  await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  proof.release();
  await proof.finished;
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.getByRole('dialog').isVisible(), false);
});

test('staff can stop an older recheck after a newer month has finished', async t => {
  const name = 'Older active run';
  const id = await clientFixture(name);
  const oldJob = await seedJob(id, 'first keyword', '2026-12', 'recheck');
  await seedJob(id, 'second keyword', '2027-01', 'confirmed');
  const page = await openClient(t, id, name);
  const stop = page.getByRole('button', { name: 'Stop checks', exact: true });
  assert.equal(await stop.isVisible(), true, 'Stop must be reachable while the client has a pending recheck');
  await stop.click();
  const response = page.waitForResponse(r => r.url().endsWith('/stop') && r.request().method() === 'POST');
  await page.getByRole('dialog').getByRole('button', { name: 'Stop checks' }).click();
  assert.equal((await response).ok(), true);
  assert.equal(await app.db.prepare('SELECT status FROM jobs WHERE id = ?').bind(oldJob).first('status'), 'stopped');
});
