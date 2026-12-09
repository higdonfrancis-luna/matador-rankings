# Matador Rankings: handoff

Updated December 9, 2026. This replaces the December 4 handoff, which described only the clickable prototype.

**This repository is public.** Anyone can read everything in it. Never commit client names, keywords, rank results, people's names, costs, keys, passwords or database ids. Those live in Adam's private project notes.

## 1. What this is

Matador Rankings is a web app for Matador Solutions, an SEO agency for personal injury law firms. It checks where each client ranks on Google for every keyword in their rank sheet, searching from the city or ZIP in the sheet's GEO column, and writes the results back in the sheet's own layout.

It replaces manual rank checks and an older Chrome extension that used the Serper API and kept recording false "50" (not ranking) results.

Adam is building it for Matador. Explain things in plain language, lead with the conclusion, keep it short and upbeat.

## 2. Where things stand (December 9, 2026)

- **Live and working** at https://matador-rankings-worker.adam-d1a.workers.dev (build `4cafc0f`, the merge of PR #9).
- **Matador's team has started testing it** on a real client.
- **Handed over in part:** Matador has a how-to page and a draft PDF user guide (see section 9). The full handover waits on Matador's remaining sheets and their own SerpApi key.
- Day by day notes: [docs/sessions/](docs/sessions/).

## 3. What was decided, and the evidence

**Why the old tool recorded false 50s.** Not a code bug. The same keyword on Serper came back #3, #21, #39, #3 within minutes. One search per keyword on an unstable source will sometimes land on a bad one.

**Provider: SerpApi.** Tested live on December 8 against Serper and DataForSEO.
- SerpApi: most consistent, real result links, normally 1 to 2 seconds a search.
- Serper: swings wildly (above).
- DataForSEO: returned Google forwarding links (`google.com/goto`) instead of real addresses, plus spam results. Rejected.

**No cached results.** Every live search sends `no_cache=true` to SerpApi (`engine/src/engine.js`, called with `fresh: true` from `worker/src/processor.js`), so SerpApi's cache never applies.

**Facts about Google that shape the design.**
- Google has ignored the "100 results" setting since September 2025. It serves 10 results a page.
- Over 5 pages it serves only about 41 to 48 unique results, not 50.
- It sometimes hides the real link behind `google.com/goto`; the displayed link is used as a fallback.

**Three outcomes for every check.**
- `found`: the client's site at position 1 to 50.
- `absent`: checked all the way through and not there. Recorded as 50.
- `incomplete`: something interrupted the search. Never recorded, never counted.

**The double-check rule** (`engine/src/confirm.js`).
- A result needs a second check when it drops more than 10 places, falls out of the top 3, falls off page one, or disappears. Gains and small moves are recorded at once.
- The second check runs 180 minutes later.
- Two checks agree when they are within 3 positions. The recorded rank is their rounded average. An absence only agrees with another absence.
- A shallow "not found" cannot vote about a deeper rank (seeing 43 results proves nothing about #48).
- If the checks still disagree after 3 real results (or 5 attempts), the keyword is marked "Results unstable", nothing is recorded and last month's number stays.

**What a run compares against.** The last confirmed rank from before the run's month: the sheet's or the tool's own, whichever is newer (`lastBefore` in `worker/src/index.js`). A second run in the same month does not compare against the first, so a confirmed drop is double checked again on every rerun that month. A change was offered on December 9 and not approved yet.

## 4. How it is built

**Engine** (`engine/`, plain JavaScript, no dependencies).
- `csv.js`, `importer.js`: read a rank sheet CSV and write it back unchanged apart from the checked month.
- `locations.js`: turns a sheet GEO into a Google location. Unclear places are flagged for a person, never guessed.
- `engine.js`: checks one keyword, up to 5 pages, and detects the client in the map pack on page one.
- `serpapi.js`: the SerpApi call. Waits up to 105 seconds. A timed-out search is not retried (it may still be billed).
- `confirm.js`: the double-check rule.

**App** (`worker/`, one Cloudflare Worker with static pages and a D1 database).
- `src/index.js`: sign-in and all API routes.
- `src/processor.js`: does the checking. Runs only from the every-minute cron trigger, never from a page request.
- `src/auth.js`: one shared team password, a signed cookie that lasts 30 days.
- `public/index.html`, `public/app.js`: the screens.

**How checks run.**
- A run creates one job per keyword. A pool of 6 workers claims due jobs for the first 45 seconds of each minute, at most 12 in flight across overlapping minutes and 60 jobs per tick.
- Each claim bumps the job's `generation`, and a result is only written if the generation still matches, so an abandoned worker can never vote twice.
- A claim that has not been updated for 16 minutes is reclaimed.
- If SerpApi refuses a search (HTTP 429), the keyword goes back in line for 5 minutes and no attempt is used up.

**Data model** (migrations `0001` to `0005` in `worker/migrations/`).
- `clients`, `geos`, `keywords`, `runs`, `jobs` (one per keyword per run), `checks` (the proof for each search).
- Job status is one of `queued`, `running`, `recheck`, `confirmed`, `unresolved`, `needs_location`, `stopped`.

**Rules built into the server that are easy to break by accident.**
- A run must name its keyword ids. A request without them gets HTTP 409 ("This page is out of date. Refresh it").
- Adding a client, starting a run and saving a location are each a single database transaction.
- A job takes its location from the location list inside the same transaction that creates it.
- Confirming a location releases waiting keywords only for the client's newest calendar month.
- Export fills every month up to the one requested with the latest confirmed rank.
- Every API reply carries `X-App-Version`. An open page that sees a new value shows a "new version" notice.
- A request for a client without `?month=` gets the older response shape, for pages from an older build. That branch and its fixture (`tests/worker/fixtures/screens-bdb8fd9`) can be removed once no old tab can still be open.

## 5. Tests and how a change goes live

- **Run the tests:**
  - `(cd engine && npm test)` (27 engine tests, all passing on December 9)
  - `npm ci --prefix worker && npm exec --prefix worker -- playwright install chromium`
  - `node --test tests/worker/*.test.mjs` (the real app locally, with a stand-in for SerpApi; spends no searches)
- **The harness** is `tests/worker/local-app.mjs`. Test data must be made up.
- **Deploys happen only through GitHub.** A push to `main` that touches `worker/`, `engine/`, `tests/` or the workflow runs all the tests, applies database migrations, then deploys (`.github/workflows/deploy-rankings-worker.yml`). A pull request runs the tests only. Changes to `docs/` or this file do not deploy anything. Never deploy by hand.
- Worker secrets are set by Adam in Cloudflare: `SERPAPI_KEY`, `TEAM_PASSWORD`, `SESSION_SECRET`. The deploy uses the GitHub secret `CLOUDFLARE_API_TOKEN`.

## 6. Not verified, and known rough edges

- **Not measured:** speed on a big run.
- **Not exercised on the live site:** a real multi-file bulk import, a schedule actually firing, SerpApi throttling.
- **Never explained:** a one-time "Something went wrong on our side" error when confirming a location on a client with no runs. Not reproducible; server logging is on.
- **Map rankings are not built.** The app only shows whether the client is in the three-business map pack on page one.
- About 15 seconds of each minute are idle (the claim window closes at second 45).
- Changing the team password does not sign anyone out. Changing `SESSION_SECRET` does.

## 7. Open items

1. Adam to approve the PDF user guide before it goes to Matador.
2. Decide on the same-month rerun change (section 3).
3. Waiting on Matador: the remaining rank sheets, a SerpApi key on their own account, and how map rankings should be measured.
4. When the sheets arrive: import them with Add many clients, then confirm flagged locations.
5. A real speed test on one full client, once Adam approves the searches.
6. Map rankings, once a method is chosen.
7. Later, if wanted: a monthly search cap for schedules, SerpApi's async mode, removing the older-page compatibility branch, cleaning the prototype out of the repo root.

## 8. Working rules

- Propose a change and wait for Adam's clear yes before building, deploying or changing anything.
- Flag problems; do not fix things that were not asked for.
- Be surgical: do not delete or override code unless certain it must go. Leave no dead code.
- Plain language, concise, upbeat. No em dashes anywhere.
- Claude never types, sets or reads passwords or API keys.
- Changes go through pull requests. A second reviewer (ChatGPT, via Adam) usually reviews them. Merge only when Adam says so.
- Keep this repo separate from other Matador repos.

## 9. Material for Matador

- **How-to page:** [docs/howto-page/](docs/howto-page/). Hosted on Netlify from Adam's account (https://jazzy-empanada-a35ebb.netlify.app, to be renamed `matador-rankings-guide`). To update it, zip `index.html` with the logo and drag the zip onto the site's Deploys page. Claude's workspace cannot upload to Netlify.
- **PDF user guide:** [docs/user-guide/](docs/user-guide/), with its source and rebuild steps.

## 10. The December 4 prototype (still in the repo root)

Before the real app, a clickable prototype with simulated data was built and shown to Matador. It is separate from the live app.

- `index.html` (the prototype), `assets/`, `walkthrough.html` (a narrated video page), `media/` (the video), `_headers` (asks search engines not to list the site), `video/` (tools that made the video), `tests/*.js` and `tests/run.sh` (its browser tests).
- Hosted on the Netlify project `matador-rankings`: https://matador-rankings.netlify.app/walkthrough. To republish, deploy a zip of only the site files: `git archive --format=zip -o site.zip HEAD index.html assets walkthrough.html media _headers`, then upload it to that Netlify project.
- To remake the video: edit `video/narration.json` if the words change and run `python3 video/voice.py <ids>`, then `node video/record.js` and `python3 video/finish.py`, and copy the results from `video/work/` into `media/`.
