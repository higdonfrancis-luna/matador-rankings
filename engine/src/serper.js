// Serper.dev client used by the engine in place of SerpApi when SEARCH_PROVIDER is "serper".
// It takes the same search params the engine builds for SerpApi and hands back Serper's answer
// in SerpApi's shape, so the engine's ranking rules stay the same for both providers.
// The key comes from the environment (a Cloudflare secret in production), never from code.

import {SearchError} from './serpapi.js';

export const SERPER = 'https://google.serper.dev';

// Serper has no google_domain, device or no_cache settings: gl picks the country, and searches are desktop.
export function serperFetcher(apiKey, {timeoutMs = 105000, fetcher = fetch} = {}) {
  if (!apiKey) throw new Error('Serper key is missing');
  return async function fetchPage(params) {
    const start = Number(params.start) || 0;
    const request = {q: params.q, gl: params.gl, hl: params.hl, num: 10, page: Math.floor(start / 10) + 1};
    // Google's place names are "City,Region,Country"; Serper writes them with a space after each comma.
    if (params.location) request.location = params.location.split(',').join(', ');
    const init = {method: 'POST', headers: {'X-API-KEY': apiKey, 'Content-Type': 'application/json'}, body: JSON.stringify(request)};
    for (let attempt = 1; ; attempt++) {
      let res;
      try { res = await fetcher(`${SERPER}/search`, {...init, signal: AbortSignal.timeout(timeoutMs)}); }
      catch (e) {
        // A search that timed out may still have run, and been billed, at Serper, so it is not sent again.
        if (e.name === 'TimeoutError') throw new SearchError('the search timed out');
        if (attempt < 2) continue;
        throw new SearchError(`network error (${e.name})`);
      }
      if (res.status === 429) throw new SearchError('rate limited', {retryAfterMs: 60000});
      if (res.status >= 500 && attempt < 2) continue;
      const body = await res.json().catch(() => null);
      if (!body) throw new SearchError(`HTTP ${res.status} with unreadable body`);
      if (res.status === 401 || res.status === 403) throw new SearchError('invalid Serper key');
      // Out of credits: pause like SerpApi's "no searches left", so no check is used up.
      if (!res.ok && /credit/i.test(body.message || '')) throw new SearchError('no Serper credits left', {retryAfterMs: 60000});
      if (!res.ok) throw new SearchError(`HTTP ${res.status}${body.message ? `: ${body.message}` : ''}`);
      return toSerpApiShape(body, start);
    }
  };
}

// Serper gives no next-page link, so a page with results points on to the next 10; an empty page ends the list.
export function toSerpApiShape(body, start) {
  const organic = Array.isArray(body.organic) ? body.organic : [];
  const places = Array.isArray(body.places) ? body.places : [];
  return {
    organic_results: organic.map(o => ({link: o.link, title: o.title || ''})),
    local_results: {places: places.map(p => ({title: p.title, website: p.website, place_id: p.cid || p.placeId || null}))},
    ...(organic.length ? {serpapi_pagination: {next: `${SERPER}/search?start=${start + 10}`}}
      : {search_information: {organic_results_state: 'Fully empty'}}),
  };
}
