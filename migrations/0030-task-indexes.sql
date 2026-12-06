-- Speed up task lists ordered by update time, with or without a status filter.
-- tasks had no index at all, so `ORDER BY updated_at DESC LIMIT n` read every row
-- and sorted them in a temp B-tree; with these two indexes the same query reads
-- only the page it returns.
-- Safe to run more than once; existing rows, identities and behaviour are unchanged.
-- New databases get the same indexes from schema.sql / the Worker's CORE_SCHEMA.
CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS tasks_status_updated ON tasks(status, updated_at DESC, id DESC);
