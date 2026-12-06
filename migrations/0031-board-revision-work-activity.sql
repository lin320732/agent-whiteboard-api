-- Three tables the task list and mailbox responses read were missing from the board
-- revision source, so a write to them left an issued ETag looking current:
--   work_activity      — POST /api/tasks/:id/recap-request writes only here, and the
--                        latest recap request decides `next_action: recap` / an inbox
--                        `recap` todo.
--   task_recurrences   — read by the workflow context (previous/next occurrence).
--   work_subtask_events— read by the workflow context (subtask history).
-- Safe to run more than once. The Worker's cold-start schema probe installs the same
-- triggers from src/task-board-revision.js, so applying this file is optional; it keeps
-- the D1 ledger explicit for operators who apply migrations by hand.
CREATE TRIGGER IF NOT EXISTS board_revision_work_activity_insert AFTER INSERT ON work_activity BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_activity_update AFTER UPDATE ON work_activity BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_activity_delete AFTER DELETE ON work_activity BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_task_recurrences_insert AFTER INSERT ON task_recurrences BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_task_recurrences_update AFTER UPDATE ON task_recurrences BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_task_recurrences_delete AFTER DELETE ON task_recurrences BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_subtask_events_insert AFTER INSERT ON work_subtask_events BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_subtask_events_update AFTER UPDATE ON work_subtask_events BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_subtask_events_delete AFTER DELETE ON work_subtask_events BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
