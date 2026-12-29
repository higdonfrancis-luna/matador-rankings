# Rankings app (Cloudflare Worker)

The working version of Matador Rankings: the team signs in, adds a client with
its rank sheet, runs checks, reviews what moved with the proof behind it, and
exports the sheet in its usual format. A client's sheet can be replaced at any
time; the table and downloads follow the order of the newest one.

- `src/index.js`: API and page serving
- `src/processor.js`: every minute (Cron Trigger) settles due checks; drops
  are rechecked hours later and only recorded when two checks agree
- `src/auth.js`: team sign-in with one shared password and a signed cookie
- `public/`: the screens
- `migrations/`: database tables (Cloudflare D1, `matador-rankings-db`), applied in order on each deploy

Client sheets and results live in the database, never in this repo.

## Deploy

Pushing to `main` (changes under `worker/` or `engine/`) runs
`.github/workflows/deploy-rankings-worker.yml`: engine tests, database migrations,
then `wrangler deploy`. It needs one repository secret, `CLOUDFLARE_API_TOKEN`.

The worker's own secrets are set once in Cloudflare, not in GitHub:
`SERPAPI_KEY`, `TEAM_PASSWORD`, `SESSION_SECRET`.

## Run locally

```
cd worker
npm install
npx wrangler d1 migrations apply matador-rankings-db --local
# put SERPAPI_KEY, TEAM_PASSWORD and SESSION_SECRET in worker/.dev.vars (git ignores it)
npx wrangler dev
```
