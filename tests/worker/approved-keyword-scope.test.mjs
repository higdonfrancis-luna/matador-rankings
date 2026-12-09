import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { password, startApp } from './local-app.mjs';

const fromWorker = createRequire(new URL('../../worker/package.json', import.meta.url));
const { chromium } = fromWorker('playwright');

test('a keyword that finishes while the Run dialog is open cannot be charged to the new run', async t => {
  const searches = [];
  const app = await startApp({ search(params) {
    searches.push(params.get('q'));
    return Response.json({ organic_results: [{ link: 'https://example.test/firm' }] });
  } });
  t.after(() => app.dispose());
  const month = '2026-12';
  const name = 'Concurrent keyword approval';
  const added = await app.addClient(name, ['USA,,already running,4,keep', 'NYC,,ready for approval,4,keep']);
  assert.equal(added.status, 200);
  const { id } = await added.json();
  const initialRun = await app.db.prepare('INSERT INTO runs (client_id, month, recheck_minutes) VALUES (?, ?, 180) RETURNING id')
    .bind(id, month).first('id');
  await app.db.prepare(`INSERT INTO jobs (run_id, keyword_id, previous, status)
    SELECT ?, id, 4, 'queued' FROM keywords WHERE client_id = ? AND keyword = 'already running'`)
    .bind(initialRun, id).run();

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(url => url.origin !== app.url, route => route.abort());
  await page.goto(app.url + '/#/client/' + id);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
  await page.getByLabel('Month').fill(month);
  await page.getByRole('button', { name: 'Run checks', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const approval = await dialog.innerText();
  assert.match(approval, /Check 1 keyword\?/i);
  assert.match(approval, /1 keyword already being checked/i);

  await app.tick();
  const first = await app.db.prepare('SELECT status FROM jobs WHERE run_id = ?').bind(initialRun).first('status');
  assert.equal(first, 'confirmed');
  assert.deepEqual(searches, ['already running']);

  const submitting = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/clients/' + id + '/runs');
  await dialog.getByRole('button', { name: 'Run checks', exact: true }).click();
  const response = await submitting;
  const scheduled = (await app.db.prepare(`SELECT k.keyword FROM jobs j JOIN keywords k ON k.id = j.keyword_id
    JOIN runs r ON r.id = j.run_id WHERE r.client_id = ? AND j.run_id <> ? ORDER BY k.id`)
    .bind(id, initialRun).all()).results.map(row => row.keyword);

  // Either honor the original selection or require the analyst to confirm a fresh one.
  if (response.status() === 409) {
    assert.deepEqual(scheduled, []);
  } else {
    assert.ok(response.ok(), 'Unexpected run response ' + response.status());
    assert.deepEqual(scheduled, ['ready for approval'], 'The second run must contain only the keyword the analyst approved');
  }
  await app.tick();
  assert.equal(searches.filter(q => q === 'already running').length, 1, 'An excluded keyword got a second search');
});
