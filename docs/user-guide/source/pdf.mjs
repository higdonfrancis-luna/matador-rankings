import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(new URL('../../../worker/package.json', import.meta.url))('playwright');
const b = await chromium.launch(); const p = await b.newPage();
await p.goto(new URL('guide.html', import.meta.url).href, { waitUntil: 'networkidle' });
await p.evaluate(() => document.fonts.ready);
await p.pdf({ path: fileURLToPath(new URL('../Matador Rankings User Guide.pdf', import.meta.url)), format: 'Letter', printBackground: true, preferCSSPageSize: true,
  displayHeaderFooter: true, headerTemplate: '<span></span>',
  footerTemplate: '<div style="width:100%;font-size:8px;color:#888;padding:0 0.65in;display:flex;justify-content:space-between;font-family:sans-serif"><span>Matador Rankings User Guide</span><span class="pageNumber"></span></div>' });
await b.close();
