// Settles due jobs: one fresh check each, then the double-check rule decides
// whether the result is confirmed, needs a recheck later, or stays unresolved.

import {checkKeyword} from '../../engine/src/engine.js';
import {decide} from '../../engine/src/confirm.js';
import {serpApiFetcher} from '../../engine/src/serpapi.js';

const STALE_MINUTES = 10;
const MAX_CHECKS = 3;

const sqlTime = d => d.toISOString().replace('T', ' ').slice(0, 19);

export async function processDue(env, {limit = Number(env.BATCH_SIZE || 8)} = {}) {
  const db = env.DB;
  // A worker can be stopped mid-check; put those jobs back in line.
  await db.prepare(`UPDATE jobs SET status = 'queued' WHERE status = 'running' AND updated_at < datetime('now', ?)`)
    .bind(`-${STALE_MINUTES} minutes`).run();

  const due = (await db.prepare(`
    SELECT j.id, j.run_id, j.previous, j.status, k.keyword, k.geo, c.domain, c.firm_name, g.canonical, r.recheck_minutes
    FROM jobs j JOIN keywords k ON k.id = j.keyword_id JOIN clients c ON c.id = k.client_id
    JOIN runs r ON r.id = j.run_id JOIN geos g ON g.client_id = c.id AND g.geo = k.geo
    WHERE j.status IN ('queued', 'recheck') AND j.due_at <= datetime('now')
    ORDER BY j.due_at, j.id LIMIT ?`).bind(limit).all()).results;
  if (!due.length) return {processed: 0};

  // Claim them so an overlapping run cannot check the same job twice.
  const claimed = [];
  for (const job of due) {
    const r = await db.prepare(`UPDATE jobs SET status = 'running', updated_at = datetime('now') WHERE id = ? AND status = ?`)
      .bind(job.id, job.status).run();
    if (r.meta.changes) claimed.push(job);
  }

  const fetchPage = serpApiFetcher(env.SERPAPI_KEY);
  await Promise.all(claimed.map(job => settle(env, job, fetchPage)));

  const runIds = [...new Set(claimed.map(j => j.run_id))];
  for (const id of runIds) {
    await db.prepare(`UPDATE runs SET finished_at = datetime('now') WHERE id = ? AND finished_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE run_id = ? AND status IN ('queued', 'running', 'recheck'))`).bind(id, id).run();
  }
  return {processed: claimed.length};
}

async function settle(env, job, fetchPage) {
  const db = env.DB;
  let check;
  try {
    check = await checkKeyword({keyword: job.keyword, location: job.canonical, domain: job.domain,
      firmName: job.firm_name, fetchPage, fresh: true});
  } catch (e) {
    check = {state: 'incomplete', rank: null, checkedAt: new Date().toISOString(), resultsSeen: 0, searches: 0,
      mapPack: {rank: null, shown: false}, topResults: [], pages: [], reason: e.message};
  }
  await db.prepare(`INSERT INTO checks (job_id, checked_at, state, rank, results_seen, searches, matched_url, matched_by,
      map_rank, map_shown, top_results, pages, reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(job.id, check.checkedAt, check.state, check.rank, check.resultsSeen, check.searches, check.matchedUrl || null,
      check.matchedBy || null, check.mapPack.rank ?? null, check.mapPack.shown ? 1 : 0,
      JSON.stringify(check.topResults), JSON.stringify(check.pages.map(p => ({page: p.page, searchId: p.searchId, organic: p.organicCount}))),
      check.reason || null).run();

  const rows = (await db.prepare(`SELECT state, rank, results_seen, map_rank FROM checks WHERE job_id = ? ORDER BY id`).bind(job.id).all()).results;
  const checks = rows.map(r => ({state: r.state, rank: r.rank, resultsSeen: r.results_seen}));
  const outcome = decide(job.previous, checks, {maxChecks: MAX_CHECKS});
  const mapRank = rows.find(r => r.map_rank != null)?.map_rank ?? null;

  if (outcome.status === 'recheck') {
    // A check that did not finish is retried soon; a suspicious result waits so Google can settle.
    const wait = check.state === 'incomplete' ? Math.min(5, job.recheck_minutes) : job.recheck_minutes;
    const due = new Date(Date.now() + wait * 60000);
    await db.prepare(`UPDATE jobs SET status = 'recheck', due_at = ?, reason = ?, map_rank = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(sqlTime(due), outcome.reason, mapRank, job.id).run();
  } else {
    await db.prepare(`UPDATE jobs SET status = ?, rank = ?, reason = ?, map_rank = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(outcome.status, outcome.rank ?? null, outcome.reason || null, mapRank, job.id).run();
  }
}
