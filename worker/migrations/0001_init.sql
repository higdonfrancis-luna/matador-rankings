-- Matador Rankings database (Cloudflare D1)

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  domain TEXT NOT NULL,
  firm_name TEXT NOT NULL DEFAULT '',
  sheet_csv TEXT NOT NULL,            -- the sheet as uploaded, used to export in the same format
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Where each GEO in a client's sheet is searched from
CREATE TABLE IF NOT EXISTS geos (
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  geo TEXT NOT NULL,
  status TEXT NOT NULL,               -- ok | needs_review
  canonical TEXT,                     -- Google location; NULL with status ok means nationwide
  note TEXT,
  candidates TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (client_id, geo)
);

CREATE TABLE IF NOT EXISTS keywords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  sheet_row INTEGER NOT NULL,
  geo TEXT NOT NULL,
  keyword TEXT NOT NULL,
  history TEXT NOT NULL               -- JSON {"2026-12": {"kind":"rank","rank":3}, ...} from the sheet
);
CREATE INDEX IF NOT EXISTS keywords_client ON keywords(client_id);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  month TEXT NOT NULL,                -- reporting month, e.g. 2026-12
  recheck_minutes INTEGER NOT NULL,   -- wait before a recheck; hours in production
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_client ON runs(client_id);

-- One job per keyword per run; it may take several checks to settle
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  keyword_id INTEGER NOT NULL REFERENCES keywords(id) ON DELETE CASCADE,
  previous INTEGER,                   -- last confirmed rank before this run
  status TEXT NOT NULL,               -- queued | running | recheck | confirmed | unresolved | needs_location
  due_at TEXT NOT NULL DEFAULT (datetime('now')),
  rank INTEGER,
  reason TEXT,
  map_rank INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status, due_at);
CREATE INDEX IF NOT EXISTS jobs_run ON jobs(run_id);

-- Every individual check, kept as proof
CREATE TABLE IF NOT EXISTS checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  checked_at TEXT NOT NULL,
  state TEXT NOT NULL,                -- found | absent | incomplete
  rank INTEGER,
  results_seen INTEGER,
  searches INTEGER,
  matched_url TEXT,
  matched_by TEXT,
  map_rank INTEGER,
  map_shown INTEGER,
  top_results TEXT,                   -- JSON list of the top 10 sites
  pages TEXT,                         -- JSON list of SerpApi search ids per page
  reason TEXT
);
CREATE INDEX IF NOT EXISTS checks_job ON checks(job_id);
