const { chromium } = require('playwright');
const assert = (cond, msg) => { if (!cond) { console.log('FAIL: ' + msg); process.exitCode = 1; } else console.log('ok: ' + msg); };
const URL = 'file://' + require('path').resolve(__dirname, '..', 'index.html');
const rows = p => p.$$eval('#runTable tbody tr', trs => trs.map(tr => [...tr.cells].map(td => td.innerText.replace(/\s+/g, ' ').trim()).join(' | ')));
const tile = p => p.$eval('#tiles .tile:nth-child(4)', t => t.innerText.replace(/\s+/g, ' ').trim());
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1280, height: 1000 } });
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  await p.goto(URL); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(300);
  assert((await tile(p)) === 'COST THIS RUN · SIMULATED $0.774 Actual · estimated $0.768', 'cost tile fresh: ' + await tile(p));
  await p.goto(URL + '#runs'); await p.waitForTimeout(300);
  const head = await p.$$eval('#runTable th', ths => ths.map(t => t.innerText.trim()).join('|'));
  assert(head === 'RUN|CHECKS|PAGES|RETRIES|SIMULATED ESTIMATE|SIMULATED ACTUAL|STATUS', 'headers: ' + head);
  const label = await p.$eval('label[for="rate"]', l => l.textContent);
  assert(label === 'Rate per page of 10 results ($)', 'rate label');
  let r = await rows(p);
  const want = [
    'Dec 7, 2026 Next weekly check · 6:00 AM CT | 384 | 768 planned |  | $0.768 | After the run | Scheduled',
    'Nov 30, 2026 Weekly check · 6:00 AM CT | 384 | 774 | 6 | $0.768 | $0.774 | 1 failed · 1 returned 10 of 20',
    'Nov 23, 2026 Weekly check · 6:00 AM CT | 384 | 770 | 2 | $0.768 | $0.770 | Complete',
    'Nov 16, 2026 Weekly check · 6:00 AM CT | 384 | 769 | 1 | $0.768 | $0.769 | Complete',
    'Nov 9, 2026 Weekly check · 6:00 AM CT | 376 | 756 | 4 | $0.752 | $0.756 | 1 failed',
    'Nov 2, 2026 Weekly check · 6:00 AM CT | 376 | 752 | 0 | $0.752 | $0.752 | Complete',
    'Oct 26, 2026 Weekly check · 6:00 AM CT | 368 | 739 | 3 | $0.736 | $0.739 | Complete'];
  want.forEach((w, i) => assert(r[i] === w, 'row ' + i + ': ' + r[i]));
  // Retry Brennan, then Check deeper on Delgado: both add to this week's actual
  await p.goto(URL + '#review'); await p.waitForTimeout(200);
  await p.click('[data-i="i4"]'); await p.click('#retry'); await p.waitForTimeout(1200);
  assert((await tile(p)).includes('$0.776'), 'tile after retry: ' + await tile(p));
  await p.click('[data-i="i5"]'); await p.click('#deeper'); await p.waitForTimeout(1200);
  assert((await tile(p)) === 'COST THIS RUN · SIMULATED $0.781 Actual · estimated $0.768', 'tile after retry and deeper: ' + await tile(p));
  await p.goto(URL + '#runs'); await p.waitForTimeout(300);
  r = await rows(p);
  assert(r[1] === 'Nov 30, 2026 Weekly check · 6:00 AM CT | 384 | 781 | 7 | $0.768 | $0.781 | 1 failed · 1 returned 10 of 20', 'Nov 30 after rechecks: ' + r[1]);
  assert(r[2].includes('| 770 | 2 |'), 'older runs unchanged by rechecks');
  // Rate change updates everything and persists
  await p.fill('#rate', '0.002'); await p.waitForTimeout(200);
  r = await rows(p);
  assert(r[0].includes('$1.536') && r[1].includes('$1.536 | $1.562'), 'rate change: ' + r[0] + ' / ' + r[1]);
  await p.reload(); await p.waitForTimeout(300);
  assert((await p.$eval('#rate', i => i.value)) === '0.002', 'rate persists after reload');
  await p.goto(URL + '#review'); await p.waitForTimeout(200);
  assert((await tile(p)).includes('$1.562') && (await tile(p)).includes('estimated $1.536'), 'tile uses new rate: ' + await tile(p));
  // Phone layout
  await p.evaluate(() => localStorage.clear());
  await p.setViewportSize({ width: 390, height: 900 });
  await p.goto(URL + '#runs'); await p.reload(); await p.waitForTimeout(300);
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow <= 0, 'no sideways scroll on phone for Run history (' + overflow + ')');
  await p.goto(URL + '#review'); await p.waitForTimeout(300);
  const overflow2 = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert(overflow2 <= 0, 'no sideways scroll on phone for Weekly review (' + overflow2 + ')');
  assert(errs.length === 0, 'no console errors ' + JSON.stringify(errs));
  await b.close();
})();
