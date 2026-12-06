// The revision changes in the same SQLite transaction as the task data it describes.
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
];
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
