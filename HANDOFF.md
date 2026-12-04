# Matador Rankings: handoff

Clickable prototype of a Rankings product for Matador Solutions (SEO for personal injury law firms). It replaces the 40 to 50 CSV rank sheets Matador's team runs every week with a review desk: checks run on a schedule, and the analyst only looks at what moved, with the evidence behind it.

## Where we left off (Dec 4, 2026)

- The walkthrough link (see Hosting) went to Nick. Waiting on feedback from Nick and the team before changing anything.
- After that: stop adding features and show it to Eduardo. Ask him to bring three keywords his extension reported as "50+" and walk through what he would need to see before calling the client.
- All of this is on `main` (merged from `handoff-three-changes` on Dec 4, 2026, with Adam's OK). Start new work from `main`.

## Background

- Matador's technical SEO lead, Eduardo, built a Chrome extension that reads CSV rank sheets, sends keywords to the Serper.dev API and compares them with last month. It reports good rankings as "50+".
- Likely causes: no location set on the API calls (PI firms rank locally), result depth (Google dropped `num=100` in 2025, so a call returns about 10 results), loose URL matching, and mixing map pack with organic.
- Approach: Google Search Console API as the free, first-party trend source, plus one SERP API (Serper or DataForSEO) with city, device and depth set on every call. No VPN or self-scraping.

## Files

- `index.html`: the whole prototype. One self-contained page, vanilla JS, simulated data, review progress and added clients in localStorage.
- `assets/matador-logo-white.png`: Matador's white logo (from https://leads.matadorsolutions.net/assets/matador-logo-white.png).
- `walkthrough.html`: the page to share. A narrated video of the prototype (about four minutes, voiceover, no captions) and a button to the clickable demo.
- `media/matador-rankings-walkthrough.mp4` and `media/walkthrough-poster.jpg`: the video and its opening frame. The video was recorded from `index.html`, so it goes out of date if the screens it shows change.
- `_headers`: asks search engines not to list the site (`X-Robots-Tag: noindex`).
- `video/`: the tools and voice clips that made the video, so it can be remade after a screen or a line changes (see Remaking the video).
- `tests/`: automated checks of the demo in a headless browser (Playwright). `bash tests/run.sh` runs them all; all 119 passed on Dec 4, 2026.

## Hosting

- Netlify project `matador-rankings` (team LUNAPhone, site ID `5134ac08-da0d-4b2b-ab33-466a70065196`). Not linked to GitHub, no build step.
- Share link: https://matador-rankings.netlify.app/walkthrough (the video page). The demo on its own: https://matador-rankings.netlify.app/
- Live site: deployed Dec 4, 2026 from commit 86edf51. Later commits only changed files that are not on the site (these notes, `tests/`, `video/`).
- The GitHub repo is public (checked Dec 4, 2026), so anyone can read everything in it, these notes included.
- To publish a change, commit and push first, then deploy a zip of the committed site files only, so `HANDOFF.md` (internal notes) stays off the site:
  - `git archive --format=zip -o site.zip HEAD index.html assets walkthrough.html media _headers`
  - POST `site.zip` to `https://api.netlify.com/api/v1/sites/<site ID>/deploys` with `Content-Type: application/zip`

## Remaking the video

The voice is 29 short clips in `video/clips/`, one per line of `video/narration.json`. Each `step('id', ...)` in `video/record.js` plays one clip and does the clicks that go with it.

1. Only if the words change: edit `video/narration.json`, then run `python3 video/voice.py <id>,<id>` (or `all`). It needs OpenAI API access and checks each new clip by transcribing it back. The narration never names the client, so the name is not sent to the voice service.
2. Run `node video/record.js` (about 4 minutes, it plays in real time), then `python3 video/finish.py`. Both write to `video/work/`, which git ignores.
3. Watch `video/work/matador-rankings-walkthrough.mp4`, copy it and `video/work/walkthrough-poster.jpg` into `media/`, commit, and redeploy (see Hosting).

`record.js` and `finish.py` repeat the steps that made the current video, moved into the repo. They have not been run end to end from here yet, so check the first video they make closely.

## Brand

Match leads.matadorsolutions.net and Matador AI Visibility:
- Black top bar with the white logo and a "RANKINGS" product label, All Firms dropdown and Sign Out on the right
- Page `#F5F5F4`, white cards with `#E5E5E5` borders, red `#C62828`, text `#111` / `#555`
- DM Sans, tab row with a red underline on the active tab, red segmented toggles, uppercase stat labels
- Full color allowed in charts and status badges, as on the Leads site

## What is built

- Tabs: Weekly review, Clients, Run history, Client reports
- Weekly review: stat tiles, review queue (All / Drops / Gains / Check issues) on the left, evidence panel on the right that updates per click
- Evidence panel: result-state message, check depth (for example "Requested 20, provider returned 10, no match."), last week's URL beside this week's URL, Search Console labeled as a trend (supports a finding, cannot confirm one search), six-week history, what Google showed, analyst note, Mark reviewed, and one red action that follows the result state
- Three result states: Check failed (unknown), Not found in checked depth, Found at #X
- Red action by result state: Check failed gets Retry check, Not found gets Check deeper, Found gets Add to client report. Queue rows show how far each check got, for example "10 of 20 returned"
- Retry check on the failed item (Brennan Lakeside) returns #7, unchanged
- Check deeper on the not-found item (Delgado): its check asked for 20 and the provider returned 10. Checking the top 50 finds /motorcycle-accidents/ at #19, down 3
- Clients: firm cards, eight keywords per firm with sparklines, Organic / Map pack toggle
- Add client (button on the Clients tab, opens `#add`), in three steps with a running summary beside them:
  1. The firm: name, website, and the city to search from, plus Connect Search Console (simulated; it needs the website first, and changing the website disconnects it)
  2. Keywords to track: type them one per line, upload the weekly rank sheet as a CSV (reads the keyword, device and type columns and skips duplicates), or Try a sample sheet. Each keyword has Device (Desktop and mobile, Desktop, Mobile) and Results (Organic, Map pack, Organic and map pack); weekly checks per keyword = devices x result types
  3. Schedule: weekly, Mondays at 6:00 AM CT, first check Monday, Dec 7, 2026
  - The summary adds up weekly checks, the simulated weekly cost (checks x 2 pages x rate per page) and the next run's new total, and lists what is still missing before Save client turns on
  - After Save client: back on Clients with a confirmation, and the new firm's card shows "First check Dec 7" with its keywords "Waiting for first check". It joins the All Firms dropdown, Weekly review says it has no checks yet, and Run history's next run counts its checks ("includes 1 new client")
- Run history: checks, pages, retries, simulated estimate (before the run) vs. simulated actual (after, retries and deeper checks included), the next run's estimate, editable rate per page of 10 results. The Weekly review cost tile shows this run's actual with the estimate under it. Retry check and Check deeper add their pages to this week's actual
- Client reports: the exact text a client reads, with Copy
- Six fictional PI firms in Chicago suburbs. Wording states observations only; the analyst writes the "why" in their own words.

## Three changes (built)

1. **Action matches the result state**
   - Timeout: **Retry check**
   - Completed search, no match: **Check deeper**
   - Match found: **Add to client report**
2. **Show how far the check got.** Example: "Requested 20, provider returned 10, no match." Show it in the evidence panel and the queue.
3. **Cost shows estimated vs. actual.** Estimated spend before a run, actual charge after, retries included. Pricing varies by depth and processing mode (DataForSEO lets one task request multiple pages), so keep a rate input and label all numbers as simulated.

## Working rules

- Confirm the exact change with Adam before building anything, then ask to continue.
- Keep updates to Adam short and in plain language: what changed and why, not how it was built.
- Be surgical: do not delete or override code unless certain it must go. Leave no dead code; when removing a feature, remove all of it.
- No em dashes anywhere.
- Commit to GitHub with descriptive messages; no manual uploads.
- Keep this repo separate from other Matador repos (AI Visibility, matador-callrail-worker).
