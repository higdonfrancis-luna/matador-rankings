// Renders the real app locally with made-up data and screenshots each screen for the user guide.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { places, password, startApp } from '../../../tests/worker/local-app.mjs';
const { chromium, devices } = createRequire(new URL('../../../worker/package.json', import.meta.url))('playwright');
const OUT = fileURLToPath(new URL('img/', import.meta.url));

places.push(
  { name: 'Arlington', country_code: 'US', target_type: 'City', canonical_name: 'Arlington,Texas,United States', reach: 900000 },
  { name: 'Fort Worth', country_code: 'US', target_type: 'City', canonical_name: 'Fort Worth,Texas,United States', reach: 1900000 },
  { name: 'Dallas', country_code: 'US', target_type: 'City', canonical_name: 'Dallas,Texas,United States', reach: 3100000 },
  { name: 'Houston', country_code: 'US', target_type: 'City', canonical_name: 'Houston,Texas,United States', reach: 5000000 },
  { name: 'Austin', country_code: 'US', target_type: 'City', canonical_name: 'Austin,Texas,United States', reach: 2000000 },
  { name: '76011', country_code: 'US', target_type: 'Postal Code', canonical_name: '76011,Texas,United States', reach: 60000 },
);

const DOMAIN = 'sampleinjurylaw.com';
// Each keyword's rank on each successive check (null = not found). Map pack position on page one.
const plan = {
  'car accident lawyer arlington tx': { ranks: [2], map: 2 },
  'truck accident lawyer arlington tx': { ranks: [7], map: 3 },
  'personal injury attorney arlington tx': { ranks: [15, 4, 3], map: 1 },
  'motorcycle accident lawyer arlington tx': { ranks: [9] },
  'wrongful death lawyer arlington tx': { ranks: [null, null] },
  'slip and fall lawyer arlington tx': { ranks: [35, 33] },
  'car accident lawyer fort worth': { ranks: [6], map: 2 },
  'injury lawyer fort worth': { ranks: [1], map: 1 },
  'dog bite lawyer fort worth': { ranks: [28, 11, 40] },
  '18 wheeler accident attorney fort worth': { ranks: [5] },
  'car wreck lawyer dallas': { ranks: [24] },
  'uber accident lawyer dallas': { ranks: [19] },
  'personal injury lawyer mid-cities': { ranks: [5], map: 2 },
};
const others = ['rival-injury-firm.com', 'legal-directory-site.com', 'attorney-reviews-site.com', 'big-national-firm.com',
  'another-law-group.com', 'local-news-site.com', 'lawyer-ratings-site.com', 'texas-trial-lawyers.com', 'accident-help-site.com',
  'injury-attorney-network.com', 'state-bar-directory.com', 'free-consult-lawyers.com'];
const calls = {};
const TOTAL = 45;   // Google serves only about 41 to 48 real results over 5 pages
function search(params) {
  const q = params.get('q'), start = Number(params.get('start') || 0);
  const p = plan[q] || { ranks: [null] };
  if (start === 0) calls[q] = (calls[q] || 0) + 1;
  const n = calls[q] - 1;
  const rank = p.ranks[Math.min(n, p.ranks.length - 1)];
  const organic = [];
  for (let pos = start + 1; pos <= Math.min(start + 10, TOTAL); pos++) {
    const host = pos === rank ? DOMAIN : others[(pos + q.length) % others.length];
    organic.push({ position: pos, link: `https://www.${host}/${pos === rank ? 'arlington-injury-lawyer/' : 'page-' + pos}` });
  }
  const body = { search_metadata: { id: 'fake-' + q.length + '-' + start }, organic_results: organic };
  if (start + 10 < TOTAL) body.serpapi_pagination = { next: `https://serpapi.com/search.json?start=${start + 10}` };
  if (start === 0) {
    const names = ['Rival Injury Firm', 'Another Law Group', 'Texas Trial Lawyers'];
    if (p.map) names[p.map - 1] = 'Sample Injury Law';
    body.local_results = { places: names.map((t, i) => ({ position: i + 1, title: t,
      links: { website: 'https://' + (t === 'Sample Injury Law' ? DOMAIN : others[i]) } })) };
  }
  return Response.json(body);
}

const HEAD = "GEO,Pop,Primary Keywords,Oct '26,Nov '26,Dec '26,Notes";
const sample = [HEAD,
  '"Arlington, TX",,car accident lawyer arlington tx,5,4,,',
  '"Arlington, TX",,truck accident lawyer arlington tx,8,7,,',
  '"Arlington, TX",,personal injury attorney arlington tx,3,3,,',
  '"Arlington, TX",,motorcycle accident lawyer arlington tx,14,12,,',
  '"Arlington, TX",,wrongful death lawyer arlington tx,38,41,,',
  '"Arlington, TX",,slip and fall lawyer arlington tx,20,22,,',
  '"Fort Worth, TX",,car accident lawyer fort worth,11,9,,',
  '"Fort Worth, TX",,injury lawyer fort worth,2,2,,',
  '"Fort Worth, TX",,dog bite lawyer fort worth,17,15,,',
  '"Fort Worth, TX",,18 wheeler accident attorney fort worth,5,5,,',
  '"Dallas, TX",,car wreck lawyer dallas,33,31,,',
  '"Dallas, TX",,uber accident lawyer dallas,,,,',
  '"Mid-Cities, TX",,personal injury lawyer mid-cities,7,6,,',
].join('\n');
const small = (city, n) => [HEAD, ...Array.from({ length: n }, (_, i) => `"${city}, TX",,keyword ${i + 1} ${city.toLowerCase()},${i + 3},${i + 2},,`)].join('\n');

const app = await startApp({ search });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function drain(times = 30) { for (let i = 0; i < times; i++) { await app.tick(); } }
try {
  for (const [name, domain, firmName, csv] of [
    ['Sample Injury Law', DOMAIN, 'Sample Injury Law', sample],
    ['Example Accident Attorneys', 'exampleaccident.com', '', small('Houston', 8)],
    ['Demo Law Group', 'demolawgroup.com', '', small('Austin', 6)],
  ]) {
    const r = await app.api('POST', '/api/clients', { name, domain, firmName, csv });
    if (!r.ok) throw new Error(name + ': ' + await r.text());
  }
  const ids = (await app.db.prepare('SELECT id, name FROM clients ORDER BY id').all()).results;
  const sid = ids[0].id;
  await app.api('PUT', `/api/clients/${ids[2].id}/schedule`, { schedule: 'weekly', day: 1 });

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, timezoneId: 'America/Chicago' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  const shot = async (name, opts = {}) => { await sleep(400); await page.screenshot({ path: OUT + name + '.png', ...opts }); console.log('shot', name); };
  const shotEl = async (name, loc) => { await sleep(400); await loc.screenshot({ path: OUT + name + '.png' }); console.log('shot', name); };

  // Sign in
  await page.goto(app.url + '/');
  await page.getByLabel('Password').waitFor();
  await shot('01-signin');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();

  // Add client form
  await page.getByRole('button', { name: 'Add client' }).click();
  await page.getByLabel('Client name').fill('Sample Injury Law');
  await page.getByLabel('Website').fill('sampleinjurylaw.com');
  await page.getByLabel('Name on Google Maps').fill('Sample Injury Law');
  await page.getByLabel('Rank sheet (CSV)').setInputFiles({ name: 'Sample Injury Law - Rank Sheet.csv', mimeType: 'text/csv', buffer: Buffer.from(sample) });
  await shotEl('03-add-client', page.locator('#addForm'));
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Add many clients
  await page.getByRole('button', { name: 'Add many clients' }).click();
  await page.locator('#bulkForm input[type=file]').setInputFiles([
    { name: 'Example Firm One.csv', mimeType: 'text/csv', buffer: Buffer.from(small('Dallas', 40)) },
    { name: 'Example Firm Two.csv', mimeType: 'text/csv', buffer: Buffer.from(small('Fort Worth', 25)) },
    { name: 'Notes from meeting.csv', mimeType: 'text/csv', buffer: Buffer.from('just,some,notes\n1,2,3') },
  ]);
  await page.locator('#bulkWrap').waitFor();
  await sleep(800);
  await shotEl('04-add-many', page.locator('#bulkForm'));
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  // Client page: confirm a location
  await page.goto(app.url + '/#/client/' + sid);
  await page.getByRole('heading', { name: 'Sample Injury Law', exact: true }).waitFor();
  await sleep(600);
  await shot('05-client-new');
  const finder = page.locator('form.finder').first();
  await finder.locator('input').fill('76011');
  await finder.getByRole('button', { name: 'Find' }).click();
  await sleep(1200);
  await shotEl('06-confirm-location', page.locator('#locPanel'));
  await finder.getByRole('button', { name: 'Use this' }).click();
  await page.locator('#locMsg').filter({ hasText: 'Saved' }).waitFor();
  await shotEl('07-location-saved', page.locator('#locPanel'));

  // Run checks
  await page.getByRole('button', { name: 'Run checks' }).click();
  await page.locator('#usageLine').filter({ hasText: 'left' }).waitFor();
  await shotEl('08-run-confirm', page.locator('#evidence'));
  await page.locator('#dlgYes').click();
  await sleep(800);
  await app.tick();
  await sleep(2500);
  await shot('09-running', { fullPage: true });
  await drain(10);
  await sleep(3000);
  await page.reload(); await page.getByRole('heading', { name: 'Sample Injury Law', exact: true }).waitFor(); await sleep(1500);
  await shot('10-after-first-pass', { fullPage: true });
  await page.locator('#filters button[data-f=attention]').click();
  await shot('11-needs-attention', { fullPage: true });

  // Bring the rechecks forward (they normally wait 3 hours) until everything settles.
  for (let i = 0; i < 4; i++) {
    await app.db.prepare("UPDATE jobs SET due_at = datetime('now', '-1 minute') WHERE status = 'recheck'").run();
    await drain(6);
  }
  await page.reload(); await page.getByRole('heading', { name: 'Sample Injury Law', exact: true }).waitFor(); await sleep(1500);
  await shot('12-results', { fullPage: true });
  await page.locator('#filters button[data-f=up]').click();
  await shot('13-gains', { fullPage: true });
  await page.locator('#filters button[data-f=all]').click();
  await page.locator('#filters button[data-f=attention]').click();
  await shot('14-unstable', { fullPage: true });
  await page.locator('#filters button[data-f=all]').click();

  // Proof windows
  for (const [kw, name] of [['slip and fall lawyer arlington tx', '15-proof-two-checks'], ['car accident lawyer arlington tx', '16-proof-one-check'],
    ['dog bite lawyer fort worth', '17-proof-unstable'], ['wrongful death lawyer arlington tx', '18-proof-not-found']]) {
    await page.locator('tr.row', { hasText: kw }).click();
    await page.locator('#evidence .check').first().waitFor();
    await shotEl(name, page.locator('#evidence'));
    await page.locator('#evidence [data-close]').click();
    await sleep(300);
  }

  // Automatic checks
  await page.locator('#schedPick').selectOption('weekly');
  await page.locator('#schedDay').selectOption('1');
  await page.getByRole('button', { name: 'Save schedule' }).click();
  await page.locator('#schedMsg').filter({ hasText: 'Saved' }).waitFor();
  await shotEl('19-schedule', page.locator('section.card.panel').nth(1));
  await shotEl('20-header-export', page.locator('.headrow'));

  // Clients list at the end
  await page.goto(app.url + '/');
  await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  await sleep(800);
  await shot('02-clients', { clip: { x: 0, y: 0, width: 1280, height: 400 } });

  // Phone view
  const phone = await browser.newContext({ ...devices['iPhone 13'], timezoneId: 'America/Chicago' });
  await phone.addCookies((await ctx.cookies()));
  const pp = await phone.newPage();
  await pp.goto(app.url + '/#/client/' + sid);
  await pp.getByRole('heading', { name: 'Sample Injury Law', exact: true }).waitFor(); await sleep(1500);
  await pp.screenshot({ path: OUT + '21-phone.png' }); console.log('shot 21-phone');

  // Export file
  const exp = await app.api('GET', `/api/clients/${sid}/export?month=2026-12`);
  console.log('EXPORT\n' + await exp.text());
  await browser.close();
} finally { await app.dispose(); }
