// Records the walkthrough video: plays the clickable demo (../index.html) in a headless
// browser in time with the voice clips, with a pretend cursor, click ripples, and a title
// card and an end card. Run it with: node record.js (about 4 minutes, it plays in real
// time), then python3 finish.py. The recording and its timing log go to work/run/.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, 'work', 'run') + '/';
const URL = 'file://' + path.resolve(__dirname, '..', 'index.html');
const clips = JSON.parse(fs.readFileSync(path.join(__dirname, 'clips', 'clips.json'), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1280, height: 800 }, recordVideo: { dir: OUT, size: { width: 1280, height: 800 } } });
  const p = await ctx.newPage();
  const t0 = Date.now();
  const T = () => (Date.now() - t0) / 1000;
  const marks = {};
  await p.goto(URL);
  await p.addStyleTag({ content: `
    #vcur{position:fixed;left:0;top:0;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;background:rgba(198,40,40,.92);border:3px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,.4);z-index:99999;pointer-events:none;transition:transform .7s cubic-bezier(.4,0,.2,1)}
    .vrip{position:fixed;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;border:3px solid #C62828;z-index:99999;pointer-events:none;animation:vrip .6s ease-out forwards}
    @keyframes vrip{from{transform:scale(1);opacity:1}to{transform:scale(3.4);opacity:0}}
    #vcard{position:fixed;inset:0;background:#151210;color:#fff;display:grid;place-items:center;text-align:center;z-index:100000;transition:opacity .6s;font-family:'DM Sans',system-ui,sans-serif}
    #vcard img{height:70px;margin-bottom:30px}
    #vcard h1{font-size:50px;margin:0 0 14px;letter-spacing:-.01em}
    #vcard p{font-size:26px;color:#d6cfcb;margin:0 auto;max-width:860px;line-height:1.45}`});
  await p.evaluate(() => {
    const c = document.createElement('div'); c.id = 'vcard';
    c.innerHTML = '<div><img src="assets/matador-logo-white.png" alt=""><h1>Matador Rankings</h1><p>A walk through one weekly review in the clickable mock-up.<br>Fictional law firms, simulated rankings.</p></div>';
    document.body.appendChild(c);
    const cur = document.createElement('div'); cur.id = 'vcur'; cur.style.transform = 'translate(700px,330px)'; document.body.appendChild(cur);
  });
  await p.evaluate(() => document.fonts.ready);
  await p.waitForFunction(() => { const i = document.querySelector('#vcard img'); return i && i.complete; });
  await sleep(300);
  const trim = T();

  const show = async sel => {
    const r = await p.$eval(sel, e => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; });
    if (r.top < 90 || r.bottom > 610) {
      await p.evaluate(sel => { const e = document.querySelector(sel), b = e.getBoundingClientRect(); window.scrollTo({ top: Math.max(0, window.scrollY + b.top + b.height / 2 - window.innerHeight * 0.42), behavior: 'smooth' }); }, sel);
      await sleep(900);
    }
  };
  const move = async sel => { await show(sel); const bb = await (await p.$(sel)).boundingBox(); const c = { x: bb.x + bb.width / 2, y: bb.y + bb.height / 2 }; await p.evaluate(({ x, y }) => { document.getElementById('vcur').style.transform = `translate(${x}px,${y}px)`; }, c); await sleep(800); return c; };
  const click = async sel => { const c = await move(sel); await p.evaluate(({ x, y }) => { const r = document.createElement('div'); r.className = 'vrip'; r.style.left = x + 'px'; r.style.top = y + 'px'; document.body.appendChild(r); setTimeout(() => r.remove(), 700); }, c); await p.click(sel); await sleep(350); };
  const top = async () => { await p.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' })); await sleep(900); };
  const ripple = c => p.evaluate(({ x, y }) => { const r = document.createElement('div'); r.className = 'vrip'; r.style.left = x + 'px'; r.style.top = y + 'px'; document.body.appendChild(r); setTimeout(() => r.remove(), 700); }, c);
  const pick = async (sel, value) => { const c = await move(sel); await ripple(c); await p.selectOption(sel, value); await sleep(350); };
  const upload = async (sel, file) => { const c = await move(sel); await ripple(c); const [fc] = await Promise.all([p.waitForEvent('filechooser'), p.click(sel)]); await fc.setFiles(file); await sleep(350); };
  const CSV = OUT + 'rank-sheet-nov-30.csv';
  fs.writeFileSync(CSV, 'Keyword,Device,Type,Target URL,Last position\ntruck accident lawyer,Desktop,Organic,/truck-accidents/,12\nslip and fall lawyer,Mobile,Organic,/slip-and-fall/,9\npersonal injury lawyer near me,Mobile,Map pack,Google Business Profile,4\nmotorcycle accident attorney,Desktop,Organic,/motorcycle-accidents/,15\nwrongful death lawyer,Desktop,Organic,/wrongful-death/,7\ndog bite lawyer,Mobile,Organic,/dog-bites/,11\n');

  // One step = one voice clip. Actions start with the step; the voice starts `pre` seconds later.
  // cue(phrase, lead) waits until shortly before that phrase is spoken (estimated from its place in the text).
  const log = [];
  const step = async (id, opts, fn) => {
    const c = clips[id];
    const start = T() + (opts.pre || 0);
    log.push({ id, at: start });
    const speak = c.dur - c.lead - c.trail;
    const cue = async (phrase, lead = 0.5) => {
      const i = c.text.indexOf(phrase);
      if (i < 0) throw new Error(`"${phrase}" is not in clip ${id}`);
      const w = start + c.lead + speak * i / c.text.length - lead - T();
      if (w > 0) await sleep(w * 1000);
    };
    await fn(cue);
    const w = start + c.dur + (opts.gap ?? 0.4) - T();
    if (w > 0) await sleep(w * 1000); else console.error(`step ${id} ran ${(-w).toFixed(2)}s past its voice`);
  };

  await step('title', { pre: 0.5, gap: 0.5 }, async () => {});
  await step('intro', { pre: 0.4 }, async () => {
    marks.titleFade = T();
    await p.evaluate(() => { const c = document.getElementById('vcard'); c.style.opacity = '0'; setTimeout(() => c.remove(), 650); });
  });
  await step('tiles', {}, async cue => {
    await cue('how many checks ran'); await move('#tiles .tile:nth-child(1)');
    await cue('how many had a problem'); await move('#tiles .tile:nth-child(3)');
    await cue('what the run cost'); await move('#tiles .tile:nth-child(4)');
  });
  await step('rows', {}, async cue => {
    await cue('keyword that moved'); await move('[data-i="i1"] .kw');
    await cue('where it was last week'); await move('[data-i="i1"] .pos');
    await cue('a tag'); await move('[data-i="i1"] .badge');
  });
  await step('hartwell', {}, async cue => {
    await cue('Click a row', 0.9); await click('[data-i="i1"]');
    await cue('Hartwell dropped'); await move('#ev .msg');
  });
  await step('hartwell2', {}, async cue => {
    await cue('different page'); await move('#ev .urls');
  });
  await step('history', {}, async cue => {
    await cue('six weeks'); await move('#ev svg');
    await cue('the actual Google results'); await move('#ev .serp .me');
  });
  await step('brennan', { pre: 0.9 }, async cue => {
    await show('[data-i="i4"]');
    await cue('Brennan', 0.9); await click('[data-i="i4"]');
    await cue('Their check failed'); await move('#ev .msg');
    await cue('the red button'); await move('#retry');
  });
  await step('retry', { pre: 1.0 }, async cue => {
    await click('#retry');
    await cue("they're still at number seven"); await move('#ev .msg');
  });
  await step('delgado', { pre: 0.9 }, async cue => {
    await show('[data-i="i5"]');
    await cue('Now Delgado', 0.9); await click('[data-i="i5"]');
    await cue('asked Google for twenty'); await move('[data-i="i5"] .pos');
    await cue('but only got ten back'); await move('#ev .msg + .box');
  });
  await step('delgado2', {}, async cue => {
    await cue("Their site wasn't"); await move('#ev .msg');
  });
  await step('deeperbtn', {}, async cue => {
    await cue('the red button'); await move('#deeper');
  });
  await step('deeper', { pre: 1.0 }, async cue => {
    await click('#deeper');
    await cue('finds them'); await move('#ev .msg');
    await cue('client report'); await move('#addRep');
  });
  await step('note', {}, async cue => {
    await click('#note');
    await p.type('#note', 'Slipped 3 spots. We are updating the motorcycle accident page and will recheck Monday.', { delay: 26 });
    await cue('then click', 0.9); await click('#addRep');
  });
  await step('reports', { pre: 0.9 }, async cue => {
    await top();
    await cue('The Client reports tab', 0.9); await click('#tabs a[data-t="reports"]');
    await cue('exactly what'); await move('#repBody .ent');
    await cue('copy it'); await move('#copyRep');
  });
  await step('clients', { pre: 0.6 }, async cue => {
    await click('#tabs a[data-t="clients"]');
    await cue("each firm's keywords", 0.9); await click('[data-firm="dp"]');
    await cue('six weeks'); await move('#kwTable tbody tr:nth-child(5)');
  });
  await step('clients2', {}, async cue => {
    await cue('map results', 0.9); await click('[data-m="map"]');
    await cue('back to regular', 0.9); await click('[data-m="organic"]');
  });
  await step('runs', { pre: 0.9 }, async cue => {
    await top();
    await cue('Run history', 0.9); await click('#tabs a[data-t="runs"]');
    await cue('the estimated cost'); await move('#runTable tbody tr:nth-child(1) td:nth-child(5)');
    await cue('the actual cost'); await move('#runTable tbody tr:nth-child(2) td:nth-child(6)');
  });
  await step('runs2', {}, async cue => {
    await cue('Retries'); await move('#runTable tbody tr:nth-child(2) td:nth-child(4)');
    await cue('type in'); await move('#rate');
  });
  await step('add1', {}, async cue => {
    await cue('On the Clients tab', 0.9); await click('#tabs a[data-t="clients"]');
    await cue('click Add client', 0.9); await click('#addClient');
  });
  await step('add2', {}, async cue => {
    await cue("the firm's name", 0.9); await click('#nfName'); await p.type('#nfName', 'Marlowe & Pike Injury Law', { delay: 28 });
    await cue('their website', 0.9); await click('#nfSite'); await p.type('#nfSite', 'marlowepikelaw.com', { delay: 28 });
    await cue('the city to search from', 0.9); await click('#nfCity'); await p.type('#nfCity', 'Aurora, IL', { delay: 28 });
    await cue('Searching from the right city'); await move('#nfCity + .hint');
  });
  await step('add3', {}, async cue => {
    await cue('connect their', 0.9); await click('#gscBtn');
    await p.waitForSelector('#gscRow .ok');
    await cue('trend data'); await move('#gscRow .ok');
  });
  await step('add4', {}, async cue => {
    await cue('type them in', 0.9); await click('#nfKws'); await p.type('#nfKws', 'car accident lawyer\npersonal injury attorney', { delay: 30 });
    await click('#nfAdd');
  });
  await step('add5', {}, async cue => {
    await cue('upload', 0.9); await upload('label.upl', CSV);
    await cue('picks up'); await move('#nfMsg');
    await cue('the device'); await move('#nfTable tbody tr:nth-child(3) td:nth-child(2)');
    await cue('the result type'); await move('#nfTable tbody tr:nth-child(5) td:nth-child(3)');
  });
  await step('add6', {}, async cue => {
    await cue('desktop or mobile', 0.9); await pick('[data-kd="1"]', 'Mobile');
    await cue('organic or map pack', 0.9); await pick('[data-kt="0"]', 'Both');
  });
  await step('add7', {}, async cue => {
    await cue('weekly checks'); await move('#nfSum .big');
    await cue("what they'll cost"); await move('#nfSum .box .v');
  });
  await step('add8', {}, async cue => {
    await cue('Click Save', 0.9); await click('#nfSave');
    await cue('first check'); await move('.firm.on .badge');
  });
  await step('add9', {}, async cue => {
    await cue('Run history', 0.9); await click('#tabs a[data-t="runs"]');
    await cue("next week's run"); await move('#runTable tbody tr:nth-child(1) td:nth-child(2)');
  });
  await step('end', { pre: 0.8, gap: 2.4 }, async () => {
    marks.endCard = T();
    await p.evaluate(() => { document.getElementById('vcur').style.opacity = '0'; const c = document.createElement('div'); c.id = 'vcard'; c.style.opacity = '0'; c.innerHTML = '<div><img src="assets/matador-logo-white.png" alt=""><h1>Try it yourself</h1><p style="font-size:34px;color:#fff;font-weight:600">matador-rankings.netlify.app</p></div>'; document.body.appendChild(c); requestAnimationFrame(() => requestAnimationFrame(() => { c.style.opacity = '1'; })); });
  });
  const total = T();
  const v = p.video();
  await ctx.close();
  const res = { video: await v.path(), trim, total, marks, log };
  fs.writeFileSync(OUT + 'log.json', JSON.stringify(res, null, 1));
  console.log(JSON.stringify({ video: res.video, trim, total, marks }));
  await b.close();
})();
