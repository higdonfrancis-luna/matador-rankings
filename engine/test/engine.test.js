import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkKeyword, resultHost, matchesDomain} from '../src/engine.js';
import {needsRecheck, decide} from '../src/confirm.js';
import {serpApiFetcher} from '../src/serpapi.js';

// Fake SerpApi pages shaped like real responses. Fictional sites only.
function serp({perPage = [10, 10, 10, 10, 10, 10], clientAt = null, gotoAt = [], places = [], errorAt = null, failAt = null}) {
  let offset = 0;
  const starts = perPage.map(n => { const s = offset; offset += n; return s; });
  return async params => {
    const p = params.start / 10;
    if (failAt === p) throw new Error('timeout');
    if (errorAt === p) return {error: "Google hasn't returned any results for this query."};
    const n = perPage[p] ?? 0;
    const organic = Array.from({length: n}, (_, i) => {
      const pos = starts[p] + i + 1;
      const host = pos === clientAt ? 'clientfirm.example' : `competitor${pos}.example`;
      return {position: i + 1, title: `Result ${pos}`,
        link: gotoAt.includes(pos) ? 'https://google.com/goto?url=CAESopaque' : `https://www.${host}/p${pos}/`,
        displayed_link: `https://www.${host} › page`};
    });
    return {search_metadata: {id: 's' + p}, organic_results: organic,
      ...(p === 0 && places.length ? {local_results: {places}} : {}),
      ...(p < perPage.length - 1 ? {serpapi_pagination: {next: `https://serpapi.com/search.json?q=x&start=${(p + 1) * 10}`}} : {})};
  };
}
const base = {keyword: 'car accident lawyer Springfield, IL', location: 'Springfield,Illinois,United States', domain: 'clientfirm.example'};

test('found on page 2 stops paging there', async () => {
  const r = await checkKeyword({...base, fetchPage: serp({clientAt: 14})});
  assert.equal(r.state, 'found');
  assert.equal(r.rank, 14);
  assert.equal(r.searches, 2);
});

test('short pages are counted by results seen, not page x 10', async () => {
  const r = await checkKeyword({...base, fetchPage: serp({perPage: [8, 9, 10, 10, 10, 10], clientAt: 12})});
  assert.equal(r.rank, 12);
});

test('Google hidden goto link still matches through the displayed link', async () => {
  const r = await checkKeyword({...base, fetchPage: serp({clientAt: 3, gotoAt: [3]})});
  assert.equal(r.state, 'found');
  assert.equal(r.rank, 3);
  assert.equal(r.matchedBy, 'displayed_link');
});

test('Google running out of results is a verified absence (50)', async () => {
  const r = await checkKeyword({...base, fetchPage: serp({perPage: [9, 10, 10, 10, 6]})});
  assert.equal(r.state, 'absent');
  assert.equal(r.rank, 50);
  assert.equal(r.resultsSeen, 45);
});

test('a failed search is incomplete, never 50', async () => {
  const r = await checkKeyword({...base, fetchPage: serp({failAt: 1})});
  assert.equal(r.state, 'incomplete');
  assert.equal(r.rank, null);
});

test('an empty first page is incomplete; an empty later page ends the results', async () => {
  assert.equal((await checkKeyword({...base, fetchPage: serp({errorAt: 0})})).state, 'incomplete');
  const r = await checkKeyword({...base, fetchPage: serp({errorAt: 2})});
  assert.equal(r.state, 'absent');
});

test('map pack matched by website, reported separately from organic', async () => {
  const places = [{title: 'Other Firm', links: {website: 'https://other.example'}},
                  {title: 'Client Firm LLC', place_id: '123', links: {website: 'https://clientfirm.example/?utm_source=gbp'}}];
  const r = await checkKeyword({...base, fetchPage: serp({clientAt: 7, places})});
  assert.equal(r.rank, 7);
  assert.deepEqual(r.mapPack, {rank: 2, title: 'Client Firm LLC', placeId: '123', matchedBy: 'website'});
});

test('subdomains match, look-alike domains do not', () => {
  assert.ok(matchesDomain('blog.clientfirm.example', 'clientfirm.example'));
  assert.ok(!matchesDomain('notclientfirm.example', 'clientfirm.example'));
  assert.equal(resultHost({link: 'https://google.com/goto?url=x', displayed_link: 'https://www.a.example › b'}).host, 'a.example');
});

const ok = rank => ({state: rank === 50 ? 'absent' : 'found', rank, resultsSeen: rank === 50 ? 50 : rank});
const fail = {state: 'incomplete', rank: null};

test('recheck triggers: big drops, leaving top 3 / top 10, disappearing', () => {
  assert.equal(needsRecheck(3, ok(5)), true, 'left top 3');
  assert.equal(needsRecheck(8, ok(13)), true, 'fell off page one');
  assert.equal(needsRecheck(15, ok(30)), true, 'dropped more than 10');
  assert.equal(needsRecheck(30, ok(50)), true, 'disappeared');
  assert.equal(needsRecheck(15, ok(18)), false, 'small move');
  assert.equal(needsRecheck(20, ok(4)), false, 'gains are reported as they are');
  assert.equal(needsRecheck(50, ok(50)), false, 'still absent');
  assert.equal(needsRecheck(5, fail), false);
});

test('a drop is only confirmed when two checks agree', () => {
  assert.deepEqual(decide(3, [ok(21)]).status, 'recheck');
  assert.deepEqual(decide(3, [ok(21), ok(4)]).status, 'recheck', 'disagreement needs a tiebreak');
  assert.deepEqual(decide(3, [ok(21), ok(4), ok(3)]), {status: 'confirmed', rank: 4, checks: 3}, 'the swing was noise');
  assert.deepEqual(decide(3, [ok(21), ok(23)]), {status: 'confirmed', rank: 22, checks: 2}, 'real drop');
  assert.equal(decide(3, [ok(21), ok(4), ok(39)]).status, 'unresolved', 'no agreement keeps the old rank');
});

test('absence must be seen twice; incomplete checks never vote', () => {
  assert.equal(decide(6, [ok(50)]).status, 'recheck');
  assert.equal(decide(6, [ok(50), ok(40)]).status, 'recheck', '50 and 40 do not agree');
  assert.deepEqual(decide(6, [ok(50), fail, ok(50)]), {status: 'confirmed', rank: 50, checks: 2});
  assert.equal(decide(6, [fail, fail, fail]).status, 'unresolved');
  assert.deepEqual(decide(12, [ok(14)]), {status: 'confirmed', rank: 14, checks: 1}, 'ordinary week needs one search');
});

test('never counts past 50 results', async () => {
  const r = await checkKeyword({...base, fetchPage: serp({perPage: [10, 10, 10, 10, 10, 10]})});
  assert.equal(r.state, 'absent');
  assert.equal(r.resultsSeen, 50);
});

test('review fix: late empty page with an unidentified result above is incomplete, not 50', async () => {
  // The first result hides both its link and its displayed link, so nobody can say whose it is.
  const hidden = async params => {
    const d = await serp({errorAt: 2})(params);
    if (d.organic_results?.[0]) d.organic_results[0] = {link: 'https://google.com/goto?url=x', displayed_link: ''};
    return d;
  };
  assert.equal((await checkKeyword({...base, fetchPage: hidden})).state, 'incomplete');
});

test('review fix: follows the next-page offset SerpApi provides', async () => {
  const starts = [];
  const fetchPage = async params => {
    starts.push(params.start);
    const n = params.start === 0 ? 8 : 10;
    return {organic_results: Array.from({length: n}, (_, i) => ({link: `https://c${params.start + i}.example/`})),
      serpapi_pagination: params.start < 30 ? {next: `https://serpapi.com/search.json?start=${params.start === 0 ? 8 : params.start + 10}`} : undefined};
  };
  await checkKeyword({...base, fetchPage});
  assert.deepEqual(starts, [0, 8, 18, 28, 38]);
});

test('review fix: a found #50 and an absence never confirm each other', () => {
  const found50 = {state: 'found', rank: 50, resultsSeen: 50};
  assert.equal(decide(20, [ok(50), found50]).status, 'recheck');
  assert.deepEqual(decide(20, [found50, {state: 'found', rank: 48}]), {status: 'confirmed', rank: 49, checks: 2});
});

test('review fix: a shallow absence cannot prove a deep page disappeared', () => {
  const shallow = {state: 'absent', rank: 50, resultsSeen: 43};
  assert.equal(needsRecheck(48, shallow), false, 'not a valid vote about #48');
  assert.equal(decide(48, [shallow, shallow, shallow]).status, 'unresolved');
  assert.deepEqual(decide(30, [shallow, shallow]), {status: 'confirmed', rank: 50, checks: 2}, 'but it does cover #30');
});

test('a failed check does not use up one of the three votes', () => {
  assert.equal(decide(5, [ok(16), fail, ok(5)]).status, 'recheck', 'two real results that disagree get a third');
  assert.deepEqual(decide(5, [ok(16), fail, ok(5), ok(6)]), {status: 'confirmed', rank: 6, checks: 3});
  assert.equal(decide(5, [ok(16), fail, ok(5), fail, fail]).status, 'unresolved', 'but not forever');
});

test('a search that times out is not sent again; a dropped connection is retried once', async () => {
  let calls = 0;
  const slow = serpApiFetcher('key', {fetcher: async () => { calls++; throw new DOMException('too slow', 'TimeoutError'); }});
  await assert.rejects(slow({q: 'anything'}), /timed out/);
  assert.equal(calls, 1, 'the search may have run and been billed, so it is not repeated');
  calls = 0;
  const dropped = serpApiFetcher('key', {fetcher: async () => { calls++; throw new TypeError('connection reset'); }});
  await assert.rejects(dropped({q: 'anything'}), /network error/);
  assert.equal(calls, 2);
});

test('a search the provider refuses is reported as throttled, not as a result', async () => {
  const refused = serpApiFetcher('key', {fetcher: async () => new Response('{"error":"hourly limit"}', {status: 429})});
  const check = await checkKeyword({keyword: 'anything', location: null, domain: 'examplefirm.com', fetchPage: refused});
  assert.equal(check.state, 'incomplete');
  assert.equal(check.throttled, true);
  const failed = await checkKeyword({keyword: 'anything', location: null, domain: 'examplefirm.com',
    fetchPage: async () => { throw new Error('boom'); }});
  assert.equal(failed.throttled, false);
});

test('a Canadian location is searched on Google Canada; everything else stays on google.com', async () => {
  const seen = [];
  const recording = fetch => async params => { seen.push(params); return fetch(params); };
  await checkKeyword({...base, fetchPage: recording(serp({clientAt: 3}))});
  await checkKeyword({...base, location: null, fetchPage: recording(serp({clientAt: 3}))});
  await checkKeyword({...base, location: 'Burnaby,British Columbia,Canada', fetchPage: recording(serp({clientAt: 3}))});
  await checkKeyword({...base, location: 'Canada', fetchPage: recording(serp({clientAt: 3}))});
  assert.deepEqual(seen.map(p => [p.google_domain, p.gl]), [['google.com', 'us'], ['google.com', 'us'], ['google.ca', 'ca'], ['google.ca', 'ca']]);
});
