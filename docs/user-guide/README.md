# Matador Rankings user guide

`Matador Rankings User Guide.pdf` is the 13-page guide for Matador's team. Everything in it uses made-up firms and keywords.

## Files

- `source/guide.html`: the guide's text and layout.
- `source/img/`: the screenshots the guide uses, plus the Matador logo.
- `source/shoot.mjs`: runs the real app locally with a stand-in for SerpApi and made-up data, then screenshots each screen into `source/img/`. It spends no searches.
- `source/pdf.mjs`: prints `guide.html` to the PDF.

## Rebuild

From the repository root:

1. `npm ci --prefix worker && npm exec --prefix worker -- playwright install chromium` (once)
2. Only if a screen changed: `node docs/user-guide/source/shoot.mjs`. It also writes a few extra screenshots the guide does not use; delete those instead of committing them.
3. `node docs/user-guide/source/pdf.mjs`. This overwrites the PDF.
4. Open the PDF and check every page before sending it.
