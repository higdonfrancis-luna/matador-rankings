-- Automatic checks, chosen per client by the team: off (run by hand), weekly or monthly.
ALTER TABLE clients ADD COLUMN schedule TEXT NOT NULL DEFAULT 'off';   -- off | weekly | monthly
ALTER TABLE clients ADD COLUMN schedule_day INTEGER;                   -- weekly: 0 Sunday to 6 Saturday; monthly: 1 to 28
ALTER TABLE clients ADD COLUMN last_scheduled TEXT;                    -- Central date the schedule last acted, e.g. 2026-12-14
