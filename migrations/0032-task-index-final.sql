-- Final task-list index state, safe to run whatever the ledger says about 0030.
--
-- Why this exists: 0030 originally shipped (status, updated_at DESC, id DESC), which
-- cannot satisfy the API's `WHERE status=? ORDER BY id DESC` pagination. Editing the
-- SQL inside 0030 does not re-run it where a migration ledger already recorded that
-- file as applied, and the Worker's runtime initialization only creates what is
-- missing — it never drops the superseded index. So the final state is re-asserted
-- here as one idempotent migration:
--   * create (status, id DESC), the index the real pagination needs;
--   * drop the superseded (status, updated_at DESC, id DESC) if any database has it.
-- tasks_updated(updated_at DESC, id DESC) is untouched; it serves lists that are
-- really ordered by update time.
--
-- Order for this release: 0030 (task list indexes) → 0031 (revision triggers for
-- work_activity / task_recurrences / work_subtask_events) → 0032 (this file).
CREATE INDEX IF NOT EXISTS tasks_status_id ON tasks(status, id DESC);
DROP INDEX IF EXISTS tasks_status_updated;
