-- Each claim of a job bumps its generation; only the current claim may write back.
ALTER TABLE jobs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;

-- The Google location a job searches from, fixed when the job is queued so every check
-- of one job (first check and rechecks) uses the same city.
ALTER TABLE jobs ADD COLUMN location TEXT;
UPDATE jobs SET location = (SELECT g.canonical FROM keywords k JOIN geos g ON g.client_id = k.client_id AND g.geo = k.geo
  WHERE k.id = jobs.keyword_id) WHERE status <> 'needs_location';

-- A keyword can only have one check in progress at a time, even if two people click Run at once.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_open ON jobs(keyword_id) WHERE status IN ('queued', 'running', 'recheck');
