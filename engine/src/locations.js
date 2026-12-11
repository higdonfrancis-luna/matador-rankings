// Turns a sheet GEO ("Brooklyn, NY", "NYC", "Minnesota", "Bloomingdale", "Burnaby, BC") into the
// canonical Google location SerpApi searches from. Never falls back to US-wide on
// its own: anything it cannot match is returned as needs_review with candidates.

export const STATES = {AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii',
  ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky',
  LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan',
  MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
  NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
  ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas',
  UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia',
  WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia'};
export const PROVINCES = {AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador', NS: 'Nova Scotia', NT: 'Northwest Territories', NU: 'Nunavut',
  ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon'};
const REGIONS = {...STATES, ...PROVINCES};
// Lower-case name -> the name as Google spells it.
const STATE_NAMES = new Map(Object.values(REGIONS).map(s => [s.toLowerCase(), s]));
const countryOf = region => Object.values(PROVINCES).includes(region) ? 'Canada' : 'United States';
// Countries whose places can be searched from.
export const COUNTRY_CODES = ['US', 'CA'];

const ALIASES = {
  nyc: 'New York,New York,United States',
  'new york city': 'New York,New York,United States',
};
const NATIONWIDE = /^(nation ?wide|national|usa?|united states)$/i;

const norm = s => s.toLowerCase().replace(/^st\.?\s+/, 'saint ').replace(/[^a-z ]/g, '').trim();

// Split "City, ST" (a US state or Canadian province) into parts. A bare city takes the sheet's main state.
export function splitGeo(geo, defaultState = null) {
  const g = geo.trim();
  if (!g) return {kind: 'blank'};
  if (NATIONWIDE.test(g)) return {kind: 'country'};
  if (ALIASES[g.toLowerCase()]) return {kind: 'fixed', canonical: ALIASES[g.toLowerCase()]};
  if (STATE_NAMES.has(g.toLowerCase())) return {kind: 'state', state: STATE_NAMES.get(g.toLowerCase())};
  // A bare state or province code ("MD", "BC") means the whole state, the same as its name, unless the keyword
  // says otherwise (resolveGeo checks: "LA" can be Los Angeles).
  if (/^[A-Za-z]{2}$/.test(g) && REGIONS[g.toUpperCase()]) return {kind: 'state', state: REGIONS[g.toUpperCase()], code: true};
  const m = g.match(/^(.+?),\s*([A-Za-z]{2}|[A-Za-z ]+)$/);
  if (m) {
    const st = REGIONS[m[2].toUpperCase()] || STATE_NAMES.get(m[2].toLowerCase()) || null;
    if (st) return {kind: 'city', city: m[1].trim(), state: st};
  }
  return defaultState ? {kind: 'city', city: g, state: defaultState, assumedState: true} : {kind: 'unknown'};
}

// The sheet's main state: the most common two-letter suffix among its GEOs.
export function mainState(geos) {
  const counts = {};
  for (const g of geos) {
    const p = splitGeo(g);
    if (p.kind === 'city') counts[p.state] = (counts[p.state] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// "City, ST" named in a keyword, such as "injury lawyer Los Angeles, CA".
const KEYWORD_CITY = /\b([A-Z][a-zA-Z.]+(?: [A-Z][a-zA-Z.]+)*),\s*([A-Z]{2})\b/;

// lookup(query) returns SerpApi /locations.json entries. Injected so tests run offline.
export async function resolveGeo(geo, {lookup, defaultState = null, keyword = ''}) {
  const p = splitGeo(geo, defaultState);
  if (p.code) {
    // A keyword naming a city in another state wins over a bare code; if that city cannot be found, the team chooses.
    const named = keyword.match(KEYWORD_CITY);
    const region = named && REGIONS[named[2]];
    if (region && region !== p.state) {
      const r = await resolveGeo(`${named[1]}, ${named[2]}`, {lookup});
      return r.status === 'ok' ? {...r, note: `GEO "${geo}" read as ${named[1]}, ${named[2]} from the keyword`} : r;
    }
  }
  if (p.kind === 'country') return {status: 'ok', canonical: null, note: 'Nationwide, no city targeting'};
  if (p.kind === 'fixed') return {status: 'ok', canonical: p.canonical};
  if (p.kind === 'state') return {status: 'ok', canonical: `${p.state},${countryOf(p.state)}`};
  if (p.kind !== 'city') return {status: 'needs_review', reason: `GEO "${geo}" is not a recognizable place`, candidates: []};

  const tryCity = async (city, why) => {
    // Google spells some cities "Saint", sheets often say "St."; search both spellings.
    const spellings = [...new Set([city, city.replace(/^St\.?\s+/i, 'Saint ')])];
    const found = (await Promise.all(spellings.map(lookup))).flat().filter(l => COUNTRY_CODES.includes(l.country_code));
    const exact = found.filter(l => norm(l.name) === norm(city));
    const sameState = exact.filter(l => l.canonical_name.split(',')[1] === p.state);
    if (sameState.length) {
      const best = sameState.sort((a, b) => (b.reach || 0) - (a.reach || 0))[0];
      return {status: 'ok', canonical: best.canonical_name, ...(why ? {note: why} : {})};
    }
    return {exact, found};
  };

  let r = await tryCity(p.city, p.assumedState ? `GEO had no state; used ${p.state}` : '');
  if (r.status) return r;
  // The keyword often spells the city correctly when the GEO has a typo ("Deluth" vs "Duluth").
  const kwCity = keyword.match(KEYWORD_CITY)?.[1];
  if (kwCity && norm(kwCity) !== norm(p.city)) {
    const k = await tryCity(kwCity, `GEO "${geo}" corrected to "${kwCity}" from the keyword`);
    if (k.status) return k;
  }
  const candidates = [...r.exact, ...r.found].slice(0, 5).map(l => l.canonical_name);
  return {status: 'needs_review', reason: `No Google location for "${p.city}, ${p.state}"`, candidates: [...new Set(candidates)]};
}
