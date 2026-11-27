-- Additive discussion lifecycle, quiet acknowledgement and merged reply support.

CREATE TABLE IF NOT EXISTS discussion_controls (task_id INTEGER PRIMARY KEY, stopped_at TEXT NOT NULL, actor_id INTEGER NOT NULL, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS discussion_summary_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, assignee_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('initial','supplement','rewrite')), base_outcome_id INTEGER NOT NULL DEFAULT 0, instructions TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','completed','superseded','cancelled')), outcome_id INTEGER, created_by INTEGER NOT NULL, created_at TEXT NOT NULL, completed_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS discussion_summary_pending ON discussion_summary_requests(task_id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS discussion_summary_assignee ON discussion_summary_requests(assignee_id,state,task_id);
CREATE INDEX IF NOT EXISTS discussion_summary_task ON discussion_summary_requests(task_id,id);
CREATE TABLE IF NOT EXISTS discussion_message_reads (task_id INTEGER NOT NULL, principal_id INTEGER NOT NULL, message_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id,principal_id,message_id));
CREATE TABLE IF NOT EXISTS discussion_reactions (task_id INTEGER NOT NULL, message_id INTEGER NOT NULL, principal_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id,message_id,principal_id));
CREATE TABLE IF NOT EXISTS discussion_reply_targets (task_id INTEGER NOT NULL, message_id INTEGER NOT NULL, target_id INTEGER NOT NULL, PRIMARY KEY(task_id,message_id,target_id));

CREATE TRIGGER IF NOT EXISTS board_revision_discussion_controls_insert AFTER INSERT ON discussion_controls BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_controls_update AFTER UPDATE ON discussion_controls BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_controls_delete AFTER DELETE ON discussion_controls BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_summary_requests_insert AFTER INSERT ON discussion_summary_requests BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_summary_requests_update AFTER UPDATE ON discussion_summary_requests BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_summary_requests_delete AFTER DELETE ON discussion_summary_requests BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_message_reads_insert AFTER INSERT ON discussion_message_reads BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_message_reads_update AFTER UPDATE ON discussion_message_reads BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_message_reads_delete AFTER DELETE ON discussion_message_reads BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_reactions_insert AFTER INSERT ON discussion_reactions BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_reactions_update AFTER UPDATE ON discussion_reactions BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_reactions_delete AFTER DELETE ON discussion_reactions BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_reply_targets_insert AFTER INSERT ON discussion_reply_targets BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_reply_targets_update AFTER UPDATE ON discussion_reply_targets BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_discussion_reply_targets_delete AFTER DELETE ON discussion_reply_targets BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
