import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseCSV, writeCSV} from '../src/csv.js';
import {importSheet, exportSheet, parseMonthHeader, parseCell} from '../src/importer.js';
import {resolveGeo, splitGeo, mainState} from '../src/locations.js';

// Fictional firm; layout copies the quirks seen in real Matador sheets.
const SHEET = [
  `GEO,Pop,Primary Keywords,Dec '26,Nov '26,Feb. '26,Feb'26,Baseline,,MOZ,Feb. '26`,
  `"Springfield, IL",,"car accident lawyer Springfield, IL",3,New,,,,,,`,
  `"Springfield, IL",,"dog bite lawyer Springfield, IL  ",50,12,55,new,,,PA,11`,
  `"Springfield, IL",,"truck accident lawyer Springfield, IL",,7,8,9,50,,https://www.examplefirm.com,`,
  `"Springfield, IL",115K,,,,,,,,,`,
  `Shelbyville,,"slip and fall lawyer Shelbyville, IL",New,,,,,,,`,
].join('\r\n') + '\r\n';

test('month headers in every format the sheets use', () => {
  assert.equal(parseMonthHeader("Dec '26"), '2026-12');
  assert.equal(parseMonthHeader("Feb. '26"), '2026-02');
  assert.equal(parseMonthHeader("Feb'26"), '2026-02');
  assert.equal(parseMonthHeader("June '26"), '2026-06');
  assert.equal(parseMonthHeader("Sept '25"), '2025-09');
  assert.equal(parseMonthHeader("November '24"), '2024-11');
  assert.equal(parseMonthHeader('Baseline'), null);
});

test('cells: ranks, New in any case, over-50 capped, text kept', () => {
  assert.deepEqual(parseCell('7'), {kind: 'rank', rank: 7});
  assert.deepEqual(parseCell('new'), {kind: 'new'});
  assert.deepEqual(parseCell('55'), {kind: 'rank', rank: 50});
  assert.deepEqual(parseCell(''), {kind: 'blank'});
  assert.deepEqual(parseCell('#REF!'), {kind: 'text', text: '#REF!'});
});

test('import reads keywords, months, population rows and the site cell', () => {
  const s = importSheet(SHEET);
  assert.equal(s.keywords.length, 4);
  assert.equal(s.months.length, 4, 'stops at Baseline; the MOZ block is not a month column');
  assert.equal(s.keywords[1].keyword, 'dog bite lawyer Springfield, IL', 'trailing spaces trimmed');
  assert.deepEqual(s.keywords[1].history['2026-12'], {kind: 'rank', rank: 50});
  assert.equal(s.population['Springfield, IL'], '115K');
  assert.equal(s.domain, 'examplefirm.com');
});

test('CSV round trip is byte-identical', () => {
  assert.equal(writeCSV(parseCSV(SHEET)), SHEET);
});

test('export fills only the target month and leaves everything else alone', () => {
  const s = importSheet(SHEET);
  const out = parseCSV(exportSheet(s, '2026-12', new Map([[3, 4]])));
  const before = parseCSV(SHEET);
  assert.equal(out[3][3], '4');
  out[3][3] = before[3][3];
  assert.deepEqual(out, before);
});

test('export inserts a new month column after Primary Keywords', () => {
  const s = importSheet(SHEET);
  const out = parseCSV(exportSheet(s, '2027-01', new Map([[1, 2]])));
  assert.equal(out[0][3], "Jan '27");
  assert.equal(out[0][4], "Dec '26");
  assert.equal(out[1][3], '2');
  assert.equal(out[2][3], '');
});

const fakeLookup = async q => ({
  springfield: [{name: 'Springfield', canonical_name: 'Springfield,Illinois,United States', country_code: 'US', reach: 9},
                {name: 'Springfield', canonical_name: 'Springfield,Missouri,United States', country_code: 'US', reach: 8}],
  shelbyville: [{name: 'Shelbyville', canonical_name: 'Shelbyville,Illinois,United States', country_code: 'US'}],
  'saint paul': [{name: 'Saint Paul', canonical_name: 'Saint Paul,Minnesota,United States', country_code: 'US'}],
  fargo: [{name: 'Fargo', canonical_name: 'Fargo,North Dakota,United States', country_code: 'US'}],
  duluth: [{name: 'Duluth', canonical_name: 'Duluth,Minnesota,United States', country_code: 'US'}],
  'los angeles': [{name: 'Los Angeles', canonical_name: 'Los Angeles,California,United States', country_code: 'US'}],
  burnaby: [{name: 'Burnaby', canonical_name: 'Burnaby,British Columbia,Canada', country_code: 'CA'}],
  coquitlam: [{name: 'Coquitlam', canonical_name: 'Coquitlam,British Columbia,Canada', country_code: 'CA'}],
  london: [{name: 'London', canonical_name: 'London,Ontario,Canada', country_code: 'CA', reach: 5},
           {name: 'London', canonical_name: 'London,Kentucky,United States', country_code: 'US', reach: 4},
           {name: 'London', canonical_name: 'London,England,United Kingdom', country_code: 'GB', reach: 9}],
}[q.toLowerCase()] || []);

test('GEO resolution: state picks the right city, typos fixed from keyword, unknowns flagged', async () => {
  assert.equal((await resolveGeo('Springfield, IL', {lookup: fakeLookup})).canonical, 'Springfield,Illinois,United States');
  assert.equal((await resolveGeo('Shelbyville', {lookup: fakeLookup, defaultState: 'Illinois'})).canonical, 'Shelbyville,Illinois,United States');
  assert.equal((await resolveGeo('St. Paul, MN', {lookup: fakeLookup})).canonical, 'Saint Paul,Minnesota,United States');
  const typo = await resolveGeo('Deluth, MN', {lookup: fakeLookup, keyword: 'dog bite lawyer Duluth, MN'});
  assert.equal(typo.canonical, 'Duluth,Minnesota,United States');
  const fargo = await resolveGeo('Fargo, MN', {lookup: fakeLookup});
  assert.equal(fargo.status, 'needs_review', 'never silently moved to another state or to US-wide');
  assert.deepEqual(fargo.candidates, ['Fargo,North Dakota,United States']);
  assert.equal((await resolveGeo('NYC', {lookup: fakeLookup})).canonical, 'New York,New York,United States');
  assert.equal((await resolveGeo('Minnesota', {lookup: fakeLookup})).canonical, 'Minnesota,United States');
  assert.equal((await resolveGeo('MD', {lookup: fakeLookup})).canonical, 'Maryland,United States', 'a bare state code is the whole state');
  assert.equal((await resolveGeo('bc', {lookup: fakeLookup})).canonical, 'British Columbia,Canada');
  assert.equal((await resolveGeo('MD', {lookup: fakeLookup, keyword: 'car accident lawyer Bethesda, MD'})).canonical, 'Maryland,United States',
    'a keyword in the same state keeps the whole state');
  assert.equal((await resolveGeo('LA', {lookup: fakeLookup, keyword: 'injury lawyer New Orleans'})).canonical, 'Louisiana,United States');
  const la = await resolveGeo('LA', {lookup: fakeLookup, keyword: 'injury lawyer Los Angeles, CA'});
  assert.equal(la.canonical, 'Los Angeles,California,United States', 'LA can be Los Angeles: the keyword says so');
  const unknown = await resolveGeo('LA', {lookup: fakeLookup, keyword: 'injury lawyer Nowhereville, CA'});
  assert.equal(unknown.status, 'needs_review', 'a conflict that cannot be settled goes to the team, never to Louisiana');
  assert.equal((await resolveGeo('Nation wide', {lookup: fakeLookup})).canonical, null);
});

test('Canadian GEOs resolve by province, and never to a US place or another country', async () => {
  assert.equal((await resolveGeo('Burnaby, BC', {lookup: fakeLookup})).canonical, 'Burnaby,British Columbia,Canada');
  assert.equal((await resolveGeo('Burnaby, British Columbia', {lookup: fakeLookup})).canonical, 'Burnaby,British Columbia,Canada');
  const sheet = ['Burnaby, BC', 'Port Moody, BC', 'Coquitlam'];
  assert.equal(mainState(sheet), 'British Columbia');
  assert.equal((await resolveGeo('Coquitlam', {lookup: fakeLookup, defaultState: mainState(sheet)})).canonical, 'Coquitlam,British Columbia,Canada');
  assert.equal((await resolveGeo('London, ON', {lookup: fakeLookup})).canonical, 'London,Ontario,Canada');
  assert.equal((await resolveGeo('London, KY', {lookup: fakeLookup})).canonical, 'London,Kentucky,United States');
  const mismatch = await resolveGeo('London, AB', {lookup: fakeLookup});
  assert.equal(mismatch.status, 'needs_review');
  assert.ok(!mismatch.candidates.some(c => c.endsWith('United Kingdom')), 'only US and Canadian places are offered');
  assert.equal((await resolveGeo('British Columbia', {lookup: fakeLookup})).canonical, 'British Columbia,Canada');
  assert.equal((await resolveGeo('district of columbia', {lookup: fakeLookup})).canonical, 'District of Columbia,United States');
});

test('main state comes from the most common GEO suffix', () => {
  assert.equal(mainState(['A, GA', 'B, GA', 'Bloomingdale', 'C, SC']), 'Georgia');
  assert.equal(splitGeo('Bloomingdale').kind, 'unknown');
});
