-- A client's sheet can be replaced. A keyword missing from the new sheet is retired, never deleted, so its
-- results and proof are still there if it comes back.
ALTER TABLE keywords ADD COLUMN retired_at TEXT;                       -- NULL while the keyword is in the current sheet
ALTER TABLE clients ADD COLUMN sheet_version INTEGER NOT NULL DEFAULT 0;   -- goes up with every new sheet
