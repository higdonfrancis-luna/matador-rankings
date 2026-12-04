const { chromium } = require('playwright');
const assert = (cond, msg) => { if (!cond) { console.log('FAIL: ' + msg); process.exitCode = 1; } else console.log('ok: ' + msg); };
const URL = 'file://' + require('path').resolve(__dirname, '..', 'index.html');
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1280, height: 1000 } });
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  await p.goto(URL); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(300);
  const acts = async id => { await p.click('[data-i="' + id + '"]'); return p.$$eval('#ev .acts button', bs => bs.map(x => x.textContent + (x.classList.contains('red') ? ' [red]' : '') + (x.disabled ? ' [disabled]' : ''))); };
  const expect = { i1: 'Mark reviewed|Add to client report [red]', i2: 'Mark reviewed|Add to client report [red]', i3: 'Mark reviewed|Add to client report [red]', i4: 'Mark reviewed|Retry check [red]', i5: 'Mark reviewed|Check deeper [red]', i6: 'Mark reviewed|Add to client report [red]' };
  for (const id of Object.keys(expect)) { const a = (await acts(id)).join('|'); assert(a === expect[id], id + ' buttons: ' + a); }
  const tiles = async () => p.$$eval('#tiles .tile', ts => ts.map(t => t.innerText.replace(/\s+/g, ' ')));
  assert((await tiles())[2].includes('2'), 'Check issues tile starts at 2');
  // Check deeper on Delgado
  await p.click('[data-i="i5"]');
  await p.click('#deeper');
  const mid = await p.$eval('#deeper', x => [x.textContent, x.disabled]);
  assert(mid[0] === 'Checking deeper…' && mid[1] === true, 'button shows Checking deeper… and is disabled while waiting');
  await p.waitForTimeout(1200);
  let t = await p.$eval('#ev', e => e.innerText);
  assert(t.includes('Found this page at #19'), 'Delgado found at #19 after Check deeper');
  assert(t.includes('Requested 50, provider returned 50, match at #19.'), 'Delgado check depth after deeper');
  assert(t.includes('/motorcycle-accidents/ moved from #16 to #19.'), 'Delgado observation after deeper');
  assert(t.includes('Checked the top 50. Found /motorcycle-accidents/ at #19.'), 'toast after deeper');
  assert((await p.$$eval('#ev .acts button', bs => bs.map(x => x.textContent)).then(a => a.join('|'))) === 'Mark reviewed|Add to client report', 'Delgado now offers Add to client report');
  const row5 = await p.$eval('[data-i="i5"]', e => e.innerText.replace(/\s+/g, ' '));
  assert(row5.includes('Down 3') && row5.includes('50 of 50 returned') && row5.includes('#19'), 'queue row after deeper: ' + row5);
  assert((await tiles())[2].startsWith('CHECK ISSUES 1'), 'Check issues tile drops to 1: ' + (await tiles())[2]);
  await p.click('[data-f="drop"]');
  const drops = await p.$$eval('#queue .item', is => is.map(i => i.dataset.i));
  assert(drops.includes('i5'), 'Delgado listed under Drops: ' + drops);
  await p.click('[data-f="issue"]');
  const issues = await p.$$eval('#queue .item', is => is.map(i => i.dataset.i));
  assert(JSON.stringify(issues) === '["i4"]', 'only Brennan left under Check issues: ' + issues);
  // Retry on Brennan
  await p.click('#retry');
  await p.waitForTimeout(1200);
  await p.click('[data-f="all"]');
  assert((await acts('i4')).join('|') === 'Mark reviewed|Add to client report [red]', 'Brennan offers Add to client report after retry');
  // Add Delgado to report
  await p.click('[data-i="i5"]');
  await p.fill('#note', 'Test note');
  await p.click('#addRep');
  t = await p.$eval('#ev', e => e.innerText);
  assert(t.includes('In client report') && t.includes('Added. See it under Client reports.'), 'Add to client report works');
  await p.goto(URL + '#reports'); await p.waitForTimeout(300);
  const rep = await p.$eval('#repBody', e => e.innerText);
  assert(rep.includes('Delgado Injury Partners') && rep.includes('/motorcycle-accidents/ moved from #16 to #19.') && rep.includes('Down 3'), 'client report shows Delgado finding');
  // Persistence
  await p.goto(URL + '#review'); await p.reload(); await p.waitForTimeout(300);
  await p.click('[data-i="i5"]');
  t = await p.$eval('#ev', e => e.innerText);
  assert(t.includes('Found this page at #19'), 'deeper result persists after reload');
  const ls = await p.evaluate(() => JSON.parse(localStorage.getItem('matadorRank')));
  assert(ls.deeper && ls.deeper.i5 === true && ls.retried.i4 === true, 'localStorage saves deeper and retried');
  // Clients tab
  await p.goto(URL + '#clients'); await p.waitForTimeout(200);
  await p.click('[data-firm="dp"]');
  const kw = await p.$eval('#kwTable', e => e.innerText);
  const line = kw.split('\n').find(l => l.startsWith('motorcycle accident lawyer'));
  assert(line && line.includes('#19') && line.includes('Down 3'), 'Clients tab row: ' + line);
  // Race: start deeper then switch item before it finishes
  await p.goto(URL + '#review'); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(300);
  await p.click('[data-i="i5"]'); await p.click('#deeper'); await p.click('[data-i="i1"]');
  await p.waitForTimeout(1200);
  t = await p.$eval('#ev', e => e.innerText);
  assert(t.includes('car accident lawyer') && !t.includes('Checked the top 50'), 'no Delgado toast on another item');
  const r5 = await p.$eval('[data-i="i5"]', e => e.innerText);
  assert(r5.includes('#19'), 'Delgado still updated when user switched items');
  // Old saved state without a deeper key
  await p.evaluate(() => localStorage.setItem('matadorRank', JSON.stringify({ notes: {}, reviewed: { i1: true }, report: {}, retried: {}, rate: 0.001 })));
  await p.reload(); await p.waitForTimeout(300);
  await p.click('[data-i="i5"]');
  assert((await p.$eval('#ev', e => e.innerText)).includes('Check deeper'), 'old saved state loads fine');
  assert(errs.length === 0, 'no console errors ' + JSON.stringify(errs));
  await b.close();
})();
