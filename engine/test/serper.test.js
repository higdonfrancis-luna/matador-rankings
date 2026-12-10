import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkKeyword} from '../src/engine.js';
import {serperFetcher} from '../src/serper.js';

// A stand-in for Serper: 10 results a page for `pages` pages, then an empty page. Fictional sites only.
function serper({pages = 5, clientAt = null, places = [], sent = []} = {}) {
  return async (url, init) => {
    const req = JSON.parse(init.body);
    sent.push({url, key: init.headers['X-API-KEY'], ...req});
    const organic = req.page > pages ? [] : Array.from({length: 10}, (_, i) => {
      const pos = (req.page - 1) * 10 + i + 1;
      return {position: i + 1, title: `Result ${pos}`,
        link: `https://www.${pos === clientAt ? 'clientfirm.example' : `competitor${pos}.example`}/p${pos}/`};
    });
    return Response.json({organic, ...(req.page === 1 && places.length ? {places} : {})});
  };
}
const base = {keyword: 'family lawyer springfield il', location: 'Springfield,Illinois,United States', domain: 'clientfirm.example'};

test('Serper: found on page 2, asked page by page with the key, country and location', async () => {
  const sent = [];
  const check = await checkKeyword({...base, fresh: true, fetchPage: serperFetcher('k', {fetcher: serper({clientAt: 14, sent})})});
  assert.equal(check.state, 'found');
  assert.equal(check.rank, 14);
  assert.deepEqual(sent.map(s => s.page), [1, 2]);
  assert.equal(sent[0].url, 'https://google.serper.dev/search');
  assert.equal(sent[0].key, 'k');
  assert.equal(sent[0].gl, 'us');
  assert.equal(sent[0].location, 'Springfield, Illinois, United States');
});

test('Serper: Canada is searched with gl=ca', async () => {
  const sent = [];
  await checkKeyword({...base, location: 'Burnaby,British Columbia,Canada', fetchPage: serperFetcher('k', {fetcher: serper({clientAt: 3, sent})})});
  assert.equal(sent[0].gl, 'ca');
});

test('Serper: an empty page ends the list as absent; an empty first page is incomplete', async () => {
  const short = await checkKeyword({...base, fetchPage: serperFetcher('k', {fetcher: serper({pages: 2})})});
  assert.equal(short.state, 'absent');
  assert.equal(short.resultsSeen, 20);
  const none = await checkKeyword({...base, fetchPage: serperFetcher('k', {fetcher: serper({pages: 0})})});
  assert.equal(none.state, 'incomplete');
});

test('Serper: map pack matches by firm name when no website is given', async () => {
  const places = [{title: 'Other Law Group', cid: '1'}, {title: 'Client Firm Law', cid: '2'}];
  const check = await checkKeyword({...base, firmName: 'Client Firm', fetchPage: serperFetcher('k', {fetcher: serper({clientAt: 3, places})})});
  assert.equal(check.mapPack.rank, 2);
  assert.equal(check.mapPack.matchedBy, 'name');
});

test('Serper: rate limits and spent credits pause the check; a bad key does not', async () => {
  const reply = (status, body) => serperFetcher('k', {fetcher: async () => Response.json(body, {status})});
  for (const fetchPage of [reply(429, {message: 'Too many requests'}), reply(400, {message: 'Not enough credits'})]) {
    const check = await checkKeyword({...base, fetchPage});
    assert.equal(check.state, 'incomplete');
    assert.equal(check.throttled, true);
  }
  const bad = await checkKeyword({...base, fetchPage: reply(403, {message: 'Unauthorized.'})});
  assert.equal(bad.throttled, false);
  assert.match(bad.reason, /invalid Serper key/);
});
