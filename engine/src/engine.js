// One ranking check: search a keyword from a city, page by page, until the
// client's site is found, Google runs out of results, or 50 results are seen.
// Every check ends in one of three states:
//   found       rank 1-50, with the matching URL
//   absent      verified not in the results Google served (recorded as 50)
//   incomplete  the check could not finish; never recorded, never alerts

export const MAX_RANK = 50;
export const PAGE_SIZE = 10;
export const MAX_PAGES = 6; // Google often serves 8-9 organics per page, so 6 pages can be needed to reach 50.

const GOOGLE = /(^|\.)google\.[a-z.]+$/;

export function hostOf(value) {
  try {
    const raw = String(value || '').trim().split(/\s/)[0];
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : 'https://' + raw);
    return u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch { return ''; }
}

export const matchesDomain = (host, domain) => {
  const d = hostOf(domain);
  return !!host && !!d && (host === d || host.endsWith('.' + d));
};

// The site a result really points to. When Google hides the link behind
// google.com/goto, the displayed link (the green URL line) still names the site.
export function resultHost(r) {
  const h = hostOf(r.link);
  if (h && !GOOGLE.test(h)) return {host: h, source: 'link'};
  const shown = hostOf(r.displayed_link);
  if (shown && !GOOGLE.test(shown)) return {host: shown, source: 'displayed_link'};
  return {host: '', source: 'unresolved'};
}

const normalizeUrl = u => { try { const x = new URL(u); x.hash = ''; return x.href; } catch { return String(u); } };

function matchMapPack(places, domain, firmName) {
  const name = (firmName || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  for (const [i, p] of (places || []).entries()) {
    const site = hostOf(p.links?.website || p.website || '');
    const title = (p.title || '').toLowerCase().replace(/[^a-z0-9 ]/g, '');
    if (matchesDomain(site, domain) || (name.length > 3 && title.includes(name))) {
      return {rank: i + 1, title: p.title, placeId: p.place_id || null, matchedBy: matchesDomain(site, domain) ? 'website' : 'name'};
    }
  }
  return null;
}

// fetchPage(params) -> SerpApi JSON. Injected so tests run on recorded responses.
export async function checkKeyword({keyword, location, domain, firmName = '', fetchPage, fresh = false, maxPages = MAX_PAGES}) {
  const seen = new Map(); // normalized URL -> our absolute position
  const ordered = [];
  const pages = [];
  let mapPack = null, mapPackShown = false, unresolved = 0;

  const finish = (state, extra = {}) => ({
    state,
    rank: state === 'found' ? extra.rank : state === 'absent' ? MAX_RANK : null,
    checkedAt: new Date().toISOString(),
    keyword, location, domain,
    resultsSeen: ordered.length,
    unresolvedResults: unresolved,
    searches: pages.length,
    mapPack: mapPack ? {...mapPack} : mapPackShown ? {rank: null, shown: true} : {rank: null, shown: false},
    topResults: ordered.slice(0, 10).map(o => o.host),
    pages,
    ...extra,
  });

  // A Canadian location is searched on Google Canada, as someone there would see it; everything else on google.com.
  const canada = /(^|,)Canada$/.test(location || '');   // a place in Canada, or all of Canada
  let start = 0;
  const endOfResults = () => unresolved
    ? finish('incomplete', {reason: `${unresolved} unidentified result(s) before Google ran out of results`})
    : finish('absent', {reason: `Not in the ${ordered.length} results Google served`});

  for (let p = 0; p < maxPages; p++) {
    const params = {engine: 'google', q: keyword, google_domain: canada ? 'google.ca' : 'google.com', gl: canada ? 'ca' : 'us',
      hl: 'en', device: 'desktop', start};
    if (location) params.location = location;
    if (fresh) params.no_cache = 'true';

    let data;
    try { data = await fetchPage(params); }
    catch (e) {
      // throttled: the provider refused for now (hourly limit, or no searches left); nothing was learned.
      return finish('incomplete', {reason: `Search failed on page ${p + 1}: ${e.message}`, throttled: e.retryAfterMs > 0});
    }

    const organic = Array.isArray(data.organic_results) ? data.organic_results : [];
    pages.push({page: p + 1, start: params.start, searchId: data.search_metadata?.id || null,
      jsonUrl: data.search_metadata?.json_endpoint || null, organicCount: organic.length});

    if (data.error) {
      // SerpApi reports a legitimately empty page this way; anything else is a failed check.
      if (/hasn't returned any results/i.test(data.error) && p > 0) return endOfResults();
      return finish('incomplete', {reason: `Provider error on page ${p + 1}: ${data.error}`});
    }
    if (data.search_information?.organic_results_state === 'Fully empty' && p === 0) {
      return finish('incomplete', {reason: 'Google returned no organic results on page 1'});
    }
    if (p === 0) {
      const places = data.local_results?.places || (Array.isArray(data.local_results) ? data.local_results : []);
      mapPackShown = places.length > 0;
      mapPack = matchMapPack(places, domain, firmName);
    }

    for (const r of organic) {
      const key = normalizeUrl(r.link);
      if (seen.has(key)) continue; // Google sometimes repeats a URL across pages
      const position = ordered.length + 1;
      if (position > MAX_RANK) break;
      const {host, source} = resultHost(r);
      if (!host) unresolved++;
      seen.set(key, position);
      ordered.push({position, host, source, link: r.link, title: r.title || ''});
      if (host && matchesDomain(host, domain)) {
        // A result we could not identify sits above the match: it might be the client too.
        if (unresolved) return finish('incomplete', {reason: `${unresolved} unidentified result(s) above the first match at #${position}`});
        return finish('found', {rank: position, matchedUrl: r.link, matchedBy: source});
      }
    }

    if (ordered.length >= MAX_RANK) {
      return unresolved ? finish('incomplete', {reason: `${unresolved} unidentified result(s) in the top 50`}) : finish('absent', {reason: 'Not in the top 50'});
    }
    if (!data.serpapi_pagination?.next) return endOfResults();
    // Follow the offset SerpApi gives for the next page rather than assuming 10 per page.
    const next = Number(new URL(data.serpapi_pagination.next).searchParams.get('start'));
    start = Number.isInteger(next) && next > start ? next : start + PAGE_SIZE;
  }
  return finish('incomplete', {reason: `Stopped after ${maxPages} pages with only ${ordered.length} results seen`});
}
