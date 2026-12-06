// The revision changes in the same SQLite transaction as the task data it describes.
// Every table a task or mailbox response reads must be listed here, or a write to it
// would leave an already issued validator looking current. Adding a table is enough:
// the cold-start schema probe (index.js) notices the missing triggers and installs
// them on existing databases too.
const tableSql = "CREATE TABLE IF NOT EXISTS board_task_revision (id INTEGER PRIMARY KEY CHECK (id=1), revision TEXT NOT NULL)";
const seedSql = "INSERT OR IGNORE INTO board_task_revision (id,revision) VALUES (1,lower(hex(randomblob(16))))";
const taskTables = [
  'tasks', 'task_plans', 'task_workflows', 'challenges', 'supplements',
  'debate_messages', 'active_debate_messages', 'events', 'work_outcomes',
  'work_deliveries', 'work_issues', 'work_subtasks', 'work_reviews',
  'principals', 'principal_labels',
  'discussion_controls', 'discussion_summary_requests', 'discussion_message_reads',
  'discussion_reactions', 'discussion_reply_targets',
  'task_processes','work_issue_flow','work_issue_responses','work_scoped_reviews',
  // recap requests live only here, and /api/inbox and /api/tasks both read the latest
  // one to decide whether an Agent owes a stage summary (`next_action: recap`).
  'work_activity',
  // Read by the workflow context but not projected into a list today; listed so that
  // exposing them later cannot silently ship a stale validator.
  'task_recurrences', 'work_subtask_events',
];
export const BOARD_REVISION_TABLES = Object.freeze([...taskTables]);
export const BOARD_REVISION_TRIGGERS = Object.freeze(taskTables.flatMap(table =>
  ['INSERT', 'UPDATE', 'DELETE'].map(action => `board_revision_${table}_${action.toLowerCase()}`)));
const triggerSql = taskTables.flatMap(table => ['INSERT', 'UPDATE', 'DELETE'].map(action =>
  `CREATE TRIGGER IF NOT EXISTS board_revision_${table}_${action.toLowerCase()} AFTER ${action} ON ${table} BEGIN UPDATE board_task_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END`
));

export async function initBoardTaskRevision(db) {
  const statements = [tableSql, ...triggerSql, seedSql];
  if (db.batch) await db.batch(statements.map(sql => db.prepare(sql)));
  else for (const sql of statements) await db.exec(sql);
}

export async function readBoardTaskRevision(db) {
  try {
    const row = await db.prepare('SELECT revision FROM board_task_revision WHERE id=1').first();
    return row?.revision ?? null;
  } catch (error) {
    if (!/no such table:\s*(?:main\.)?board_task_revision\b/i.test(String(error?.message))) throw error;
    return null;
  }
}

// A database that never ran migration 0015 gets the table and its triggers once,
// rather than a validator that can never change. On a migrated database this is the
// single indexed row the revision probe always reads.
export async function ensureBoardTaskRevision(db) {
  const revision = await readBoardTaskRevision(db);
  if (revision) return revision;
  await initBoardTaskRevision(db);
  return readBoardTaskRevision(db);
}
