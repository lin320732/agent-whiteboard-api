// Scope a batch of statements to one page of task ids.
// A bounded page becomes a literal IN list: SQLite probes the task index once per
// value, so D1 only bills the rows that match, while `IN (SELECT value FROM json_each(?))`
// also bills one row per id for every statement in the batch. A very large list (the
// unpaged whole-board list) falls back to json_each so the SQL text stays bounded.
const LITERAL_MAX = 500;

export function taskScopeIds(ids) {
  if (ids.length === 0) return { sql: 'NULL', args: [] };
  if (ids.length > LITERAL_MAX) return { sql: 'SELECT value FROM json_each(?)', args: [JSON.stringify(ids)] };
  return { sql: ids.join(','), args: [] };
}
