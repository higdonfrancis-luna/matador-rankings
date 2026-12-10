// Settles due checks. Cron calls processDue every minute; it then works for most of
// that minute: a small pool of workers each claims one due job, runs one fresh check,
// saves it, and takes the next. Nothing here runs inside a page request, because a
// request's background work is cut off about 30 seconds after the response.
//
// Every claim bumps the job's generation, and a worker only writes back if its
// generation is still current, so an abandoned worker can never vote twice.

import {checkKeyword} from '../../engine/src/engine.js';
import {decide} from '../../engine/src/confirm.js';
import {serpApiFetcher} from '../../engine/src/serpapi.js';
import {serperFetcher} from '../../engine/src/serper.js';

const POOL = 6;                   // one invocation may hold 6 outbound connections
const BUDGET_MS = 45000;          // stop taking new jobs after this; the next cron tick follows
const MAX_JOBS_PER_TICK = 60;     // keeps one invocation well inside its request limits
const MAX_RUNNING = 12;           // checks in flight at once, across overlapping ticks
const STALE_MINUTES = 16;         // a cron invocation cannot outlive 15 minutes, so its claims are dead by then
const MAX_CHECKS = 3;
const THROTTLE_WAIT_MS = 5 * 60000; // how long to leave the search provider alone after it refuses a search

// Which provider runs the searches: SEARCH_PROVIDER "serper" (wrangler.toml) uses Serper; anything else uses SerpApi.
const useSerper = env => env.SEARCH_PROVIDER === 'serper';
export const providerName = env => useSerper(env) ? 'Serper' : 'SerpApi';

// Roughly how many keywords settle per minute; the screens use it for time estimates.
export const PACE_PER_MINUTE = 30;

const sqlTime = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PENDING = `('queued', 'running', 'recheck')`;

async function sweep(db) {
  await db.batch([
    // A worker can be cut off mid-check; put those jobs back in line (or end them if their run was stopped).
    db.prepare(`UPDATE jobs SET status = CASE WHEN (SELECT stopped_at FROM runs WHERE runs.id = jobs.run_id) IS NULL
        THEN 'queued' ELSE 'stopped' END, updated_at = datetime('now')
      WHERE status = 'running' AND updated_at < datetime('now', ?)`).bind(`-${STALE_MINUTES} minutes`),
    // Keep each run's finished time in step with its jobs.
    db.prepare(`UPDATE runs SET finished_at = NULL WHERE finished_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM jobs WHERE jobs.run_id = runs.id AND jobs.status IN ${PENDING})`),
    db.prepare(`UPDATE runs SET finished_at = datetime('now') WHERE finished_at IS NULL
      AND EXISTS (SELECT 1 FROM jobs WHERE jobs.run_id = runs.id)
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.run_id = runs.id AND jobs.status IN ${PENDING})`),
  ]);
}

const DUE = `j.status IN ('queued', 'recheck') AND j.due_at <= datetime('now') AND r.stopped_at IS NULL`;

async function anythingDue(db) {
  return Boolean(await db.prepare(`SELECT 1 AS due FROM jobs j JOIN runs r ON r.id = j.run_id WHERE ${DUE}
    AND (SELECT COUNT(*) FROM jobs WHERE status = 'running') < ? LIMIT 1`).bind(MAX_RUNNING).first());
}

// One statement picks the oldest due job and claims it, so two workers can never take the same one.
async function claimNext(db) {
  const job = await db.prepare(`UPDATE jobs SET status = 'running', generation = generation + 1, reason = NULL, updated_at = datetime('now')
    WHERE id = (SELECT j.id FROM jobs j JOIN runs r ON r.id = j.run_id WHERE ${DUE} ORDER BY j.due_at, j.id LIMIT 1)
      AND (SELECT COUNT(*) FROM jobs WHERE status = 'running') < ?
    RETURNING id, run_id, keyword_id, previous, generation, location`).bind(MAX_RUNNING).first();
  if (!job) return null;
  const more = await db.prepare(`SELECT k.keyword, c.domain, c.firm_name, r.recheck_minutes
    FROM keywords k JOIN clients c ON c.id = k.client_id JOIN runs r ON r.id = ? WHERE k.id = ?`).bind(job.run_id, job.keyword_id).first();
  return {...job, ...more};
}

export async function processDue(env, {budgetMs = Number(env.TICK_BUDGET_MS) || BUDGET_MS} = {}) {
  const db = env.DB;
  await sweep(db);
  const deadline = Date.now() + budgetMs;
  const idleWait = Math.min(5000, Math.max(250, budgetMs / 8));
  const fetchPage = useSerper(env) ? serperFetcher(env.SERPER_API_KEY) : serpApiFetcher(env.SERPAPI_KEY);
  const provider = providerName(env);
  let processed = 0;
  let throttled = false;   // the provider refused a search; take no more jobs this minute
  const open = () => !throttled && Date.now() < deadline && processed < MAX_JOBS_PER_TICK;

  const worker = async () => {
    while (open()) {
      const job = await claimNext(db);
      if (!job) return;
      processed++;
      if (await settle(db, job, fetchPage, provider) === 'throttled') throttled = true;
    }
  };
  // Work while there is work; when the line is empty, look again every few seconds so a run
  // someone has just started does not wait for the next minute.
  while (open()) {
    if (await anythingDue(db)) await Promise.all(Array.from({length: POOL}, worker));
    else if (Date.now() + idleWait >= deadline) break;
    else await sleep(idleWait);
  }
  await sweep(db);
  return {processed, throttled};
}

async function settle(db, job, fetchPage, provider) {
  try {
    const saved = (await db.prepare(`SELECT state, rank, results_seen, map_rank, checked_at FROM checks WHERE job_id = ? ORDER BY id`)
      .bind(job.id).all()).results;

    let check;
    try {
      check = await checkKeyword({keyword: job.keyword, location: job.location, domain: job.domain,
        firmName: job.firm_name, fetchPage, fresh: true});
    } catch (e) {
      check = {state: 'incomplete', rank: null, checkedAt: new Date().toISOString(), resultsSeen: 0, searches: 0,
        mapPack: {rank: null, shown: false}, topResults: [], pages: [], reason: e.message};
    }

    const mine = `WHERE id = ? AND generation = ? AND status = 'running'`;
    const stopped = `(SELECT stopped_at FROM runs WHERE runs.id = jobs.run_id) IS NOT NULL`;

    if (check.throttled) {
      // Not a result and not a failed attempt: the job goes back in line and waits for the provider to allow more.
      await db.prepare(`UPDATE jobs SET due_at = ?, updated_at = datetime('now'),
          status = CASE WHEN ${stopped} THEN 'stopped' ELSE 'queued' END,
          reason = CASE WHEN ${stopped} THEN 'Stopped by the team' ELSE ? END
        ${mine}`).bind(sqlTime(Date.now() + THROTTLE_WAIT_MS), `Paused: ${provider} is limiting searches`, job.id, job.generation).run();
      return 'throttled';
    }

    const rows = [...saved, {state: check.state, rank: check.rank, results_seen: check.resultsSeen,
      map_rank: check.mapPack.rank ?? null, checked_at: check.checkedAt}];
    const outcome = decide(job.previous, rows.map(r => ({state: r.state, rank: r.rank, resultsSeen: r.results_seen})), {maxChecks: MAX_CHECKS});
    const lastValid = rows.filter(r => r.state !== 'incomplete').at(-1);
    const mapRank = lastValid?.map_rank ?? null;

    let jobUpdate;
    if (outcome.status === 'recheck') {
      // A suspicious result is confirmed only after the full wait since the last real result, even if a
      // check in between failed; a check that never got a real result is simply retried a few minutes later.
      const retrySoon = Date.now() + Math.min(5, job.recheck_minutes) * 60000;
      const due = lastValid ? Math.max(retrySoon, Date.parse(lastValid.checked_at) + job.recheck_minutes * 60000) : retrySoon;
      // A run stopped while this check was in flight schedules no recheck.
      jobUpdate = db.prepare(`UPDATE jobs SET due_at = ?, map_rank = ?, updated_at = datetime('now'),
          status = CASE WHEN ${stopped} THEN 'stopped' ELSE 'recheck' END,
          reason = CASE WHEN ${stopped} THEN 'Stopped by the team' ELSE ? END
        ${mine}`).bind(sqlTime(due), mapRank, outcome.reason, job.id, job.generation);
    } else {
      jobUpdate = db.prepare(`UPDATE jobs SET status = ?, rank = ?, reason = ?, map_rank = ?, updated_at = datetime('now') ${mine}`)
        .bind(outcome.status, outcome.rank ?? null, outcome.reason || null, mapRank, job.id, job.generation);
    }

    // The check and the job's new state are written together, and only if this claim is still current.
    await db.batch([
      db.prepare(`INSERT INTO checks (job_id, checked_at, state, rank, results_seen, searches, matched_url, matched_by,
          map_rank, map_shown, top_results, pages, reason)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM jobs ${mine})`)
        .bind(job.id, check.checkedAt, check.state, check.rank, check.resultsSeen, check.searches, check.matchedUrl || null,
          check.matchedBy || null, check.mapPack.rank ?? null, check.mapPack.shown ? 1 : 0, JSON.stringify(check.topResults),
          JSON.stringify(check.pages.map(p => ({page: p.page, searchId: p.searchId, organic: p.organicCount}))), check.reason || null,
          job.id, job.generation),
      jobUpdate,
    ]);
  } catch (e) {
    // The database refused or dropped the write. The job stays claimed and the sweep puts it back in line.
    console.error('settle failed', job.id, e?.stack || e);
  }
}
