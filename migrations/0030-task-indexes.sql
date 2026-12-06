-- Speed up the task lists the API actually serves.
--
-- The real pagination is `WHERE status=? ORDER BY id DESC LIMIT ? OFFSET ?`
-- (task-summary.js taskListWhere + the list window in index.js), so the matching
-- index is (status, id DESC). Without it SQLite reads the whole status set into a
-- temp B-tree before it can page: at 10,000 tasks / 5,000 open that is 5,000 rows
-- handled for a 20-row page, where the plain reverse scan handled 39.
--
-- tasks_updated stays for lists really ordered by update time. Nothing in the API
-- orders by updated_at yet, so it is not a substitute for the pagination index.
--
-- The earlier revision of this file created tasks_status_updated(status, updated_at
-- DESC, id DESC). It cannot satisfy `ORDER BY id DESC` — the planner used it for the
-- filter and then sorted every match — so it is dropped here. Every statement is
-- idempotent: rerunning this file only repairs a database that still carries it.
CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS tasks_status_id ON tasks(status, id DESC);
DROP INDEX IF EXISTS tasks_status_updated;
