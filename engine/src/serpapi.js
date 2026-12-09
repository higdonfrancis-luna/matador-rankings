// SerpApi client used by the engine. The key comes from the environment
// (a Cloudflare secret in production), never from code.

export class SearchError extends Error {
  constructor(message, {retryAfterMs = 0, billable = false} = {}) { super(message); this.retryAfterMs = retryAfterMs; this.billable = billable; }
}

export const SERPAPI = 'https://serpapi.com';

// The wait is long on purpose: giving up on a slow search throws away a result SerpApi still bills for.
// It allows a 90-second answer plus a margin for the connection itself.
export function serpApiFetcher(apiKey, {timeoutMs = 105000, fetcher = fetch} = {}) {
  if (!apiKey) throw new Error('SerpApi key is missing');
  return async function fetchPage(params) {
    const url = `${SERPAPI}/search.json?` + new URLSearchParams({...params, api_key: apiKey});
    for (let attempt = 1; ; attempt++) {
      let res;
      try { res = await fetcher(url, {signal: AbortSignal.timeout(timeoutMs)}); }
      catch (e) {
        // A search that timed out may still have run, and been billed, at SerpApi, so it is not sent again.
        if (e.name === 'TimeoutError') throw new SearchError('the search timed out');
        if (attempt < 2) continue;
        throw new SearchError(`network error (${e.name})`);
      }
      if (res.status === 429) throw new SearchError('rate limited', {retryAfterMs: 60000});
      if (res.status >= 500 && attempt < 2) continue;
      const body = await res.json().catch(() => null);
      if (!body) throw new SearchError(`HTTP ${res.status} with unreadable body`);
      if (res.status === 401) throw new SearchError('invalid SerpApi key');
      // SerpApi answers 200 with an error field for "no results"; the engine decides what that means.
      if (!res.ok && !body.error) throw new SearchError(`HTTP ${res.status}`);
      return body;
    }
  };
}
