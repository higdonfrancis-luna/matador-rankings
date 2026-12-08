# Rankings engine

The checking engine behind Matador Rankings. Plain JavaScript modules with no
dependencies, written to run in a Cloudflare Worker. API keys come from the
environment (a Worker secret), never from this repo.

## What it does

- `src/importer.js` reads a rank sheet exactly as the team keeps it today
  (month columns in every format used, "New" cells, population rows, side
  blocks) and writes it back changing only the reporting month's cells.
- `src/locations.js` turns a sheet GEO into the Google location to search
  from. Typos are fixed from the keyword. Anything it cannot match is flagged
  for a person to choose; it never falls back to a US-wide search on its own.
- `src/engine.js` runs one check through SerpApi from the keyword's city, page
  by page, stopping when the client is found. Every check ends in one state:
  - found: rank 1-50 and the matching URL
  - absent: not in the results Google served (recorded as 50)
  - incomplete: the check could not finish; never recorded, never alerts
  It matches results Google hides behind google.com/goto through the displayed
  link, and records the map pack separately from organic.
- `src/confirm.js` is the double-check rule. Drops of more than 10 places,
  leaving the top 3 or top 10, or disappearing trigger a recheck. A change is
  only confirmed when two valid checks agree. In production, rechecks run
  hours apart and every check is fresh (no cached copies).
- `src/runSheet.js` ties them together for one sheet.

## Why these rules

Live tests on Dec 8, 2026 compared Serper, SerpApi and DataForSEO on real
keywords. Google's results shift between searches; Serper returned #3, #21,
#39 and #3 for the same keyword within minutes, which is how good rankings get
recorded as 50. SerpApi was the most consistent but still moved on some
keywords, so no single check is trusted for a drop.

## Tests

`npm test` (Node 20 or later). All test data is fictional.
