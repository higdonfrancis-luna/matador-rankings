const { chromium } = require('playwright');
const assert = (cond, msg) => { if (!cond) { console.log('FAIL: ' + msg); process.exitCode = 1; } else console.log('ok: ' + msg); };
const URL = 'file://' + require('path').resolve(__dirname, '..', 'index.html');
(async () => {
  const b = await chromium.launch();
  for (const vp of [{ width: 1280, height: 1000 }, { width: 390, height: 844 }]) {
    const ctx = await b.newContext({ viewport: vp, permissions: ['clipboard-read', 'clipboard-write'] });
    const p = await ctx.newPage();
    const errs = [];
    p.on('pageerror', e => errs.push(e.message));
    p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
    await p.goto(URL); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(300);
    for (const tab of ['review', 'clients', 'runs', 'reports']) {
      await p.goto(URL + '#' + tab); await p.waitForTimeout(200);
      const ow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(ow <= 0, vp.width + 'px ' + tab + ' has no sideways scroll (' + ow + ')');
    }
    await p.goto(URL + '#review'); await p.waitForTimeout(200);
    await p.selectOption('#firmPick', 'dp'); await p.waitForTimeout(100);
    const q = await p.$$eval('#queue .item', is => is.map(i => i.dataset.i));
    assert(JSON.stringify(q) === '["i5"]', vp.width + 'px firm filter shows only Delgado: ' + q);
    await p.selectOption('#firmPick', 'all');
    await p.goto(URL + '#clients'); await p.waitForTimeout(200);
    await p.click('[data-m="map"]'); await p.click('[data-firm="rc"]');
    const kt = await p.$eval('#kwTable', e => e.innerText);
    assert(kt.includes('truck accident attorney'), vp.width + 'px clients map pack view renders');
    await p.goto(URL + '#review'); await p.waitForTimeout(200);
    await p.click('[data-i="i3"]'); await p.fill('#note', 'Moved to the dedicated page.'); await p.click('#addRep');
    await p.goto(URL + '#reports'); await p.waitForTimeout(200);
    await p.click('#copyRep'); await p.waitForTimeout(200);
    const clip = await p.evaluate(() => navigator.clipboard.readText()).catch(() => 'n/a');
    assert(clip.includes('slip and fall lawyer') && clip.includes('Moved to the dedicated page.'), vp.width + 'px copy report text works');
    assert(errs.length === 0, vp.width + 'px no console errors ' + JSON.stringify(errs));
    await ctx.close();
  }
  await b.close();
})();
