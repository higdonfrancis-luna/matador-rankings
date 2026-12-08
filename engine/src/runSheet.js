// Runs one sheet end to end: resolve locations, check every keyword, recheck
// suspicious results, and produce the filled month plus a per-keyword report.
// In production the rechecks are scheduled hours apart; recheckDelayMs lets a
// test run them sooner.

import {checkKeyword} from './engine.js';
import {decide} from './confirm.js';
import {resolveGeo, mainState} from './locations.js';

const previousConfirmed = (kw, monthKey) => {
  const earlier = Object.keys(kw.history).filter(k => k < monthKey).sort().reverse();
  for (const k of earlier) {
    const c = kw.history[k];
    if (c.kind === 'rank') return c.rank;
    if (c.kind === 'new') return null;
  }
  return null;
};

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({length: size}, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export async function runSheet(sheet, {monthKey, domain, firmName, fetchPage, lookup, only = null,
  concurrency = 4, recheckDelayMs = 0, onProgress = () => {}}) {
  const geos = [...new Set(sheet.keywords.map(k => k.geo))];
  const state = mainState(geos);
  const locations = {};
  for (const g of geos) {
    const kw = sheet.keywords.find(k => k.geo === g).keyword;
    locations[g] = await resolveGeo(g, {lookup, defaultState: state, keyword: kw});
  }

  const jobs = sheet.keywords.filter(k => !only || only(k));
  const results = await pool(jobs, concurrency, async kw => {
    const loc = locations[kw.geo];
    const previous = previousConfirmed(kw, monthKey);
    if (loc.status !== 'ok') {
      return {row: kw.row, keyword: kw.keyword, geo: kw.geo, previous, outcome: {status: 'needs_location', reason: loc.reason, candidates: loc.candidates}};
    }
    const checks = [];
    let outcome;
    for (;;) {
      // Always fresh: a cached copy can replay a bad result (seen live on Dec 8, 2026).
      checks.push(await checkKeyword({keyword: kw.keyword, location: loc.canonical, domain, firmName,
        fetchPage, fresh: true}));
      outcome = decide(previous, checks);
      if (outcome.status !== 'recheck') break;
      if (recheckDelayMs) await new Promise(r => setTimeout(r, recheckDelayMs));
    }
    onProgress(kw, outcome);
    return {row: kw.row, keyword: kw.keyword, geo: kw.geo, location: loc.canonical, locationNote: loc.note || null,
      previous, outcome, checks};
  });

  const values = new Map(results.filter(r => r.outcome.status === 'confirmed').map(r => [r.row, r.outcome.rank]));
  const searches = results.reduce((n, r) => n + (r.checks || []).reduce((m, c) => m + c.searches, 0), 0);
  return {monthKey, domain, locations, results, values, searches};
}
