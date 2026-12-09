-- When the team stops a run: its waiting keywords are dropped and no further rechecks are scheduled.
ALTER TABLE runs ADD COLUMN stopped_at TEXT;
