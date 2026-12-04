# Matador Rankings: handoff

Clickable prototype of a Rankings product for Matador Solutions (SEO for personal injury law firms). It replaces the 40 to 50 CSV rank sheets Matador's team runs every week with a review desk: checks run on a schedule, and the analyst only looks at what moved, with the evidence behind it.

## Background

- Matador's technical SEO lead, Eduardo, built a Chrome extension that reads CSV rank sheets, sends keywords to the Serper.dev API and compares them with last month. It reports good rankings as "50+".
- Likely causes: no location set on the API calls (PI firms rank locally), result depth (Google dropped `num=100` in 2025, so a call returns about 10 results), loose URL matching, and mixing map pack with organic.
- Approach: Google Search Console API as the free, first-party trend source, plus one SERP API (Serper or DataForSEO) with city, device and depth set on every call. No VPN or self-scraping.

## Files

- `index.html`: the whole prototype. One self-contained page, vanilla JS, simulated data, review progress in localStorage.
- `assets/matador-logo-white.png`: Matador's white logo (from https://leads.matadorsolutions.net/assets/matador-logo-white.png).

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

Next: stop adding features and show it to Eduardo. Ask him to bring three keywords his extension reported as "50+" and walk through what he would need to see before calling the client.

## Working rules

- Confirm the exact change with Adam before building anything, then ask to continue.
- Be surgical: do not delete or override code unless certain it must go. Leave no dead code; when removing a feature, remove all of it.
- No em dashes anywhere.
- Commit to GitHub with descriptive messages; no manual uploads.
- Keep this repo separate from other Matador repos (AI Visibility, matador-callrail-worker).
