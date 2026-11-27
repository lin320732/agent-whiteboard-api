-- Ordinary-task collaboration. Existing outcomes and reviews remain history.

CREATE TABLE IF NOT EXISTS task_processes (task_id INTEGER PRIMARY KEY, reviewer_id INTEGER, revision INTEGER NOT NULL DEFAULT 1, wait_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS work_issue_flow (issue_id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, reviewer_id INTEGER, merged_into INTEGER, response_id INTEGER, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS work_issue_flow_task ON work_issue_flow(task_id,issue_id);
CREATE TABLE IF NOT EXISTS work_issue_responses (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, author_id INTEGER NOT NULL, request_key TEXT NOT NULL UNIQUE, issue_ids_json TEXT NOT NULL, text TEXT NOT NULL, evidence TEXT NOT NULL, outcome_id INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS work_issue_responses_task ON work_issue_responses(task_id,id);
CREATE TABLE IF NOT EXISTS work_scoped_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, reviewer_id INTEGER NOT NULL, fingerprint TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('item','full')), item_ids_json TEXT NOT NULL, item_labels_json TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL, evidence TEXT NOT NULL, process_revision INTEGER NOT NULL, read_outcome_id INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id,reviewer_id,fingerprint,scope,item_ids_json,process_revision));
CREATE INDEX IF NOT EXISTS work_scoped_reviews_task ON work_scoped_reviews(task_id,id);

INSERT OR IGNORE INTO task_processes(task_id,created_at,updated_at)
  SELECT t.id,COALESCE(t.created_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM tasks t JOIN task_plans p ON p.task_id=t.id WHERE p.goal<>'active_debate' AND t.status NOT IN ('done','closed');
INSERT OR IGNORE INTO work_issue_flow(issue_id,task_id,reviewer_id,created_at) SELECT i.id,i.task_id,p.id,COALESCE(i.created_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) FROM work_issues i JOIN task_processes t ON t.task_id=i.task_id LEFT JOIN principals p ON p.id=i.author_id AND p.active=1 AND p.kind='agent';
CREATE TRIGGER IF NOT EXISTS board_revision_task_processes_insert AFTER INSERT ON task_processes BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_task_processes_update AFTER UPDATE ON task_processes BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_task_processes_delete AFTER DELETE ON task_processes BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_issue_flow_insert AFTER INSERT ON work_issue_flow BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_issue_flow_update AFTER UPDATE ON work_issue_flow BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_issue_flow_delete AFTER DELETE ON work_issue_flow BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_issue_responses_insert AFTER INSERT ON work_issue_responses BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_issue_responses_update AFTER UPDATE ON work_issue_responses BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_issue_responses_delete AFTER DELETE ON work_issue_responses BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_scoped_reviews_insert AFTER INSERT ON work_scoped_reviews BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_scoped_reviews_update AFTER UPDATE ON work_scoped_reviews BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_revision_work_scoped_reviews_delete AFTER DELETE ON work_scoped_reviews BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
