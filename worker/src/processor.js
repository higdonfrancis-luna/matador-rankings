// Settles due jobs: one fresh check each, then the double-check rule decides
// whether the result is confirmed, needs a recheck later, or stays unresolved.
// Every claim bumps the job's generation; a worker only writes back if its
// generation is still current, so a slow or abandoned worker can never vote twice.

import {checkKeyword} from '../../engine/src/engine.js';
import {decide} from '../../engine/src/confirm.js';
import {serpApiFetcher} from '../../engine/src/serpapi.js';

const STALE_MINUTES = 20;
const MAX_CHECKS = 3;
const MAX_RUNNING = 16; // checks in flight at once, across every caller (cron and open pages)

const sqlTime = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

// A run is finished once none of its jobs is waiting for a check. A run younger than two minutes may
// still be receiving its jobs, so it is left open until then.
const closeFinishedRuns = db => db.prepare(`UPDATE runs SET finished_at = datetime('now') WHERE finished_at IS NULL
  AND created_at < datetime('now', '-2 minutes')
  AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.run_id = runs.id AND jobs.status IN ('queued', 'running', 'recheck'))`).run();

export async function processDue(env, {limit = Number(env.BATCH_SIZE || 8)} = {}) {
  const db = env.DB;
  // A worker can be stopped mid-check; put those jobs back in line. Their old claim is void.
  await db.prepare(`UPDATE jobs SET status = CASE WHEN (SELECT stopped_at FROM runs WHERE runs.id = jobs.run_id) IS NULL
      THEN 'queued' ELSE 'stopped' END WHERE status = 'running' AND updated_at < datetime('now', ?)`)
    .bind(`-${STALE_MINUTES} minutes`).run();
  await closeFinishedRuns(db);

  const inFlight = (await db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'`).first()).n;
  limit = Math.min(limit, MAX_RUNNING - inFlight);
  if (limit <= 0) return {processed: 0, busy: true};

  const due = (await db.prepare(`
    SELECT j.id, j.previous, j.status, j.generation, j.location, k.keyword, c.domain, c.firm_name, r.recheck_minutes
    FROM jobs j JOIN keywords k ON k.id = j.keyword_id JOIN clients c ON c.id = k.client_id JOIN runs r ON r.id = j.run_id
    WHERE j.status IN ('queued', 'recheck') AND j.due_at <= datetime('now') AND r.stopped_at IS NULL
    ORDER BY j.due_at, j.id LIMIT ?`).bind(limit).all()).results;
  if (!due.length) return {processed: 0};

  // Claim only if nobody has touched the job since we read it and it is still due.
  const claimed = [];
  for (const job of due) {
    const row = await db.prepare(`UPDATE jobs SET status = 'running', generation = generation + 1, updated_at = datetime('now')
      WHERE id = ? AND status = ? AND generation = ? AND due_at <= datetime('now') RETURNING generation`)
      .bind(job.id, job.status, job.generation).first();
    if (row) claimed.push({...job, generation: row.generation});
  }

  const fetchPage = serpApiFetcher(env.SERPAPI_KEY);
  await Promise.all(claimed.map(job => settle(env, job, fetchPage)));
  await closeFinishedRuns(db);
  return {processed: claimed.length};
}

async function settle(env, job, fetchPage) {
  const db = env.DB;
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
        status = CASE WHEN (SELECT stopped_at FROM runs WHERE runs.id = jobs.run_id) IS NULL THEN 'recheck' ELSE 'stopped' END,
        reason = CASE WHEN (SELECT stopped_at FROM runs WHERE runs.id = jobs.run_id) IS NULL THEN ? ELSE 'Stopped by the team' END
      WHERE id = ? AND generation = ? AND status = 'running'`).bind(sqlTime(due), mapRank, outcome.reason, job.id, job.generation);
  } else {
    jobUpdate = db.prepare(`UPDATE jobs SET status = ?, rank = ?, reason = ?, map_rank = ?, updated_at = datetime('now')
      WHERE id = ? AND generation = ? AND status = 'running'`)
      .bind(outcome.status, outcome.rank ?? null, outcome.reason || null, mapRank, job.id, job.generation);
  }

  // The check and the job's new state are written together, and only if this claim is still current.
  await db.batch([
    db.prepare(`INSERT INTO checks (job_id, checked_at, state, rank, results_seen, searches, matched_url, matched_by,
        map_rank, map_shown, top_results, pages, reason)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND generation = ? AND status = 'running')`)
      .bind(job.id, check.checkedAt, check.state, check.rank, check.resultsSeen, check.searches, check.matchedUrl || null,
        check.matchedBy || null, check.mapPack.rank ?? null, check.mapPack.shown ? 1 : 0, JSON.stringify(check.topResults),
        JSON.stringify(check.pages.map(p => ({page: p.page, searchId: p.searchId, organic: p.organicCount}))), check.reason || null,
        job.id, job.generation),
    jobUpdate,
  ]);
}
