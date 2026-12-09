// Google results shift from minute to minute, so one check is never enough to
// report a drop. A suspicious result is rechecked; a change is only confirmed
// when two valid checks agree. Incomplete checks never count.

export const AGREE_WITHIN = 3;      // two ranks this close describe the same position
export const BIG_DROP = 10;          // places lost before a recheck is needed

// An absence only proves something about positions the check actually saw:
// a check that saw 43 results cannot show that a page at #48 is gone.
const valid = (c, previous = null) => !!c && (c.state === 'found' ||
  (c.state === 'absent' && (previous == null || c.resultsSeen >= Math.min(previous, 50))));
const rankOf = c => (c.state === 'found' ? c.rank : 50);

// Does this check need a recheck before it can be reported?
// previous: last confirmed rank (number 1-50) or null when there is no history.
export function needsRecheck(previous, check) {
  if (!valid(check, previous)) return false;               // incomplete: retry the check itself, not a recheck
  if (previous == null) return check.state === 'absent'; // first check that finds nothing: make sure
  const now = rankOf(check);
  if (now <= previous) return false;             // gains and holds are reported as they are
  if (now - previous > BIG_DROP) return true;
  if (previous <= 3 && now > 3) return true;     // fell out of the top 3
  if (previous <= 10 && now > 10) return true;   // fell off page one
  if (previous < 50 && now === 50) return true;  // disappeared
  return false;
}

// Two absences agree with each other; an absence never agrees with a found rank, even #50.
const agree = (x, y) => (x.state === 'absent' || y.state === 'absent')
  ? x.state === y.state
  : Math.abs(x.rank - y.rank) <= AGREE_WITHIN;

// Given every check made for one keyword this cycle (in order), decide.
// Returns {status: 'confirmed', rank} | {status: 'recheck', reason} | {status: 'unresolved', reason}
export function decide(previous, checks, {maxChecks = 3} = {}) {
  const good = checks.filter(c => valid(c, previous));
  if (!good.length) {
    return checks.length >= maxChecks
      ? {status: 'unresolved', reason: 'No check finished; nothing recorded'}
      : {status: 'recheck', reason: 'The check did not finish'};
  }
  const first = good[0];
  if (good.length === 1 && !needsRecheck(previous, first)) return {status: 'confirmed', rank: rankOf(first), checks: 1};

  // Find two valid checks that agree and report their rounded average.
  for (let i = 0; i < good.length; i++) {
    for (let j = i + 1; j < good.length; j++) {
      if (agree(good[i], good[j])) {
        const rank = Math.round((rankOf(good[i]) + rankOf(good[j])) / 2);
        return {status: 'confirmed', rank, checks: good.length};
      }
    }
  }
  // Only real results count toward the limit; failed checks get a couple of extra tries.
  if (good.length >= maxChecks || checks.length >= maxChecks + 2) {
    return {status: 'unresolved', reason: `Checks disagree (${good.map(rankOf).join(', ')}); last confirmed rank kept`};
  }
  return {status: 'recheck', reason: good.length === 1
    ? `Possible change from ${previous ?? 'none'} to ${rankOf(first)}; confirming`
    : `Checks disagree (${good.map(rankOf).join(', ')}); breaking the tie`};
}
