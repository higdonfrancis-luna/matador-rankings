-- One client per name, so adding the same client twice (a double click, or a retry after a lost reply)
-- can never create a second copy.
CREATE UNIQUE INDEX IF NOT EXISTS clients_name ON clients(lower(name));
