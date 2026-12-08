import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fixture} from './helpers.mjs';
import {debateMessages, DEBATE_MESSAGES_SQL} from '../src/active-debate.js';
import {replyTargets} from '../src/discussion-workflow.js';
import {BOARD_REVISION_TRIGGERS} from '../src/task-board-revision.js';

const indexes = [
  'challenges_task', 'supplements_task', 'events_task_type_agent',
  'debate_messages_task', 'messages_channel', 'work_subtasks_task',
  'work_subtask_events_task', 'work_activity_task',
];

test('read index migration replaces task scans and preserves stored records', async () => {
  const f = await fixture();
  const db = f.DB.sqlite;
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const principals = db.prepare('SELECT * FROM principals ORDER BY id').all();
  for (const name of indexes) db.exec(`DROP INDEX ${name}`);
  const plan = (sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join(' ');
  assert.match(plan('SELECT agent FROM events WHERE task_id=? AND type IN (?,?)', 1, 'claim', 'result'), /SCAN events/);
  assert.match(plan('SELECT * FROM debate_messages WHERE task_id=? ORDER BY id', 1), /SCAN debate_messages/);

  const migration = readFileSync(new URL('../migrations/0011-d1-read-indexes.sql', import.meta.url), 'utf8');
  db.exec(migration);
  db.exec(migration);
  for (const [table, sql, args] of [
    ['events', 'SELECT agent FROM events WHERE task_id=? AND type IN (?,?)', [1, 'claim', 'result']],
    ['debate_messages', 'SELECT * FROM debate_messages WHERE task_id=? ORDER BY id', [1]],
    ['challenges', 'SELECT * FROM challenges WHERE task_id=? ORDER BY id', [1]],
    ['supplements', 'SELECT * FROM supplements WHERE task_id=? ORDER BY id', [1]],
    ['work_subtasks', 'SELECT * FROM work_subtasks WHERE task_id=? ORDER BY id', [1]],
    ['work_subtask_events', 'SELECT * FROM work_subtask_events WHERE task_id=? ORDER BY id', [1]],
    ['messages', 'SELECT * FROM messages WHERE channel_id=? ORDER BY id', [1]],
  ]) assert.match(plan(sql, ...args), new RegExp(`SEARCH ${table} USING`), table);
  assert.deepEqual(db.prepare('SELECT * FROM tasks ORDER BY id').all(), tasks);
  assert.deepEqual(db.prepare('SELECT * FROM principals ORDER BY id').all(), principals);
});

test('canonical author lookup uses an index after the repeatable migration', async () => {
  const f = await fixture();
  const db = f.DB.sqlite;
  const principals = db.prepare('SELECT * FROM principals ORDER BY id').all();
  const plan = () => db.prepare('EXPLAIN QUERY PLAN SELECT id FROM principals WHERE name=? AND kind=?')
    .all(f.host.name, 'agent').map(row => row.detail).join(' ');
  db.exec('DROP INDEX principals_name_kind');
  assert.match(plan(), /SCAN principals/);
  const migration = readFileSync(new URL('../migrations/0012-principal-name-index.sql', import.meta.url), 'utf8');
  db.exec(migration);
  db.exec(migration);
  assert.match(plan(), /SEARCH principals USING COVERING INDEX principals_name_kind/);
  assert.deepEqual(db.prepare('SELECT * FROM principals ORDER BY id').all(), principals);
});

test('task indexes match the API pagination, not just an ideal update-time sort', async () => {
  const f = await fixture();
  const db = f.DB.sqlite;
  const seededFirst = db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  // 10,000 tasks, half of them open: the scale the review measured.
  const insert = db.prepare('INSERT INTO tasks (title,status,updated_at,created_at) VALUES (?,?,?,?)');
  const stamp = i => new Date(Date.UTC(2026,0,1) + i * 1000).toISOString();
  const total = 10_000;
  for (let i = 0; i < total; i++) insert.run(`索引任务 ${i}`, i % 2 ? 'open' : 'done', stamp(total - i), stamp(total - i));
  const rows = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const seeded = rows();
  // Count the rows a statement really handles, the way D1 reports meta.rows_read:
  // the probe runs once per row that survives the cheap filter and is about to enter
  // the sorter or the output, so the LIMIT stops it early only when an index supplies
  // the order instead of a temp B-tree built from every remaining row. These are local
  // SQLite counts with an inserted function, not D1 billing.
  let visited = 0;
  db.function('probe', { varargs: true }, () => { visited++; return 1; });
  const measure = sql => { visited = 0; db.prepare(sql).all(); return visited; };
  const plan = sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join(' ');
  // The SQL the API really issues for GET /api/tasks?status=open&limit=20, plus the
  // summary scope, which pages the same way, and the update-time ordering.
  const apiPage = "SELECT * FROM tasks WHERE probe(id) AND status='open' ORDER BY id DESC LIMIT 20";
  const apiOffset = "SELECT * FROM tasks WHERE probe(id) AND status='open' ORDER BY id DESC LIMIT 20 OFFSET 20";
  const summaryScope = "SELECT id FROM tasks WHERE probe(id) AND status='open' ORDER BY id DESC LIMIT 20";
  const byUpdate = 'SELECT * FROM tasks WHERE probe(id) ORDER BY updated_at DESC, id DESC LIMIT 20';
  const openByUpdate = "SELECT * FROM tasks WHERE status='open' AND probe(id) ORDER BY updated_at DESC, id DESC LIMIT 20";
  for (const name of ['tasks_updated', 'tasks_status_id', 'tasks_status_updated']) db.exec(`DROP INDEX IF EXISTS ${name}`);
  assert.match(plan(apiPage), /SCAN tasks/);
  assert.equal(measure(apiPage), 39, 'without an index the page walks 39 rows to find 20 open ones');
  assert.equal(measure(apiOffset), 79);
  const openRows = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status='open'").get().n;
  assert.equal(measure(byUpdate), seeded.length, 'an ordered list handles every row');
  assert.equal(measure(openByUpdate), openRows, 'a status filter still sorts every open row');

  const migration = readFileSync(new URL('../migrations/0030-task-indexes.sql', import.meta.url), 'utf8');
  db.exec(migration);
  db.exec(migration); // repeatable
  // The real pagination path uses (status, id DESC) and never builds a temp B-tree.
  assert.match(plan(apiPage), /SEARCH tasks USING INDEX tasks_status_id \(status=\?\)/);
  assert.equal(plan(apiPage).includes('USE TEMP B-TREE'), false, 'the index supplies the page order');
  assert.match(plan(summaryScope), /SEARCH tasks USING COVERING INDEX tasks_status_id \(status=\?\)/);
  assert.equal(measure(apiPage), 20, 'a 20-row page handles 20 rows');
  assert.equal(measure(apiOffset), 40, 'offset 20 handles 40 rows, not every open task');
  assert.equal(measure(summaryScope), 20);
  // The update-time ordering keeps its own index, unfiltered.
  assert.match(plan(byUpdate), /SCAN tasks USING INDEX tasks_updated/);
  assert.equal(measure(byUpdate), 20);
  // A status-filtered list ordered by update time is not an API shape. It still uses
  // the status index for the filter and then sorts; re-adding
  // (status, updated_at DESC, id DESC) is the one-line fix if such a list ever ships.
  assert.match(plan(openByUpdate), /tasks_status_id \(status=\?\)/);
  assert.match(plan(openByUpdate), /USE TEMP B-TREE FOR ORDER BY/);
  assert.equal(measure(openByUpdate), openRows);
  // The earlier revision of 0030 shipped (status, updated_at DESC, id DESC), which
  // cannot satisfy ORDER BY id DESC; the migration removes it instead of leaving a
  // second, expensive plan available.
  db.exec('CREATE INDEX tasks_status_updated ON tasks(status, updated_at DESC, id DESC)');
  assert.match(plan(apiPage), /tasks_status_id/);
  db.exec(migration);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='tasks_status_updated'").get().n, 0);
  assert.match(plan(apiPage), /tasks_status_id/);
  // The unfiltered id-ordered page stays on the rowid primary key.
  assert.match(plan('SELECT * FROM tasks WHERE 1=1 ORDER BY id DESC LIMIT 20'), /SCAN tasks/);
  assert.deepEqual(rows(), seeded);

  // New databases get the same two indexes from schema.sql, and the Worker's
  // CORE_SCHEMA (which created the fixture board) carries them as well.
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  for (const name of ['tasks_updated', 'tasks_status_id'])
    assert.match(schema, new RegExp(`CREATE INDEX IF NOT EXISTS ${name} ON tasks\\(`));
  assert.equal(schema.includes('tasks_status_updated'), false);
  const present = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='tasks' ORDER BY name").all().map(row => row.name);
  assert.deepEqual(present.filter(name => /^tasks_/.test(name)), ['tasks_status_id', 'tasks_updated']);
  assert.equal(seededFirst, 3);
});

test('list and inbox reuse people, and Agent list skips completed task contexts', async () => {
  const f = await fixture();
  f.DB.sqlite.exec("UPDATE tasks SET status='done' WHERE id=1");
  const prepare = f.DB.prepare.bind(f.DB);
  let statements = [];
  f.DB.prepare = sql => { statements.push(sql); return prepare(sql); };
  const peopleReads = () => statements.filter(sql => /SELECT p\.id,p\.name AS actor.*FROM principals p LEFT JOIN principal_labels/.test(sql)).length;
  const planReads = () => statements.filter(sql => /FROM task_plans WHERE task_id IN \(/.test(sql)).length;
  const contributorReads = () => statements.filter(sql => /SELECT DISTINCT (?:p\.id|agent) FROM supplements/.test(sql)).length;
  const issueSyncs = () => statements.filter(sql => /INSERT OR IGNORE INTO work_issues/.test(sql)).length;
  const labelReads = () => statements.filter(sql => /SELECT p\.name AS actor, l\.display_name/.test(sql));

  const list = await f.request('GET', '/api/tasks?needs=agent', undefined, f.host.auth);
  assert.equal(list.status, 200);
  assert.equal(list.data.tasks.some(task => task.id === 1), false);
  assert.equal(peopleReads(), 1);
  assert.equal(planReads(), 1, 'one page-wide plan read');
  assert.equal(contributorReads(), 0);
  assert.equal(issueSyncs(), 1, 'one page-wide legacy issue import');
  assert.match(statements.find(sql => /INSERT OR IGNORE INTO work_issues/.test(sql)), /t\.status NOT IN \('done','closed'\)/);
  assert.equal(labelReads().length, 1);
  assert.equal(labelReads()[0].includes('COUNT(*)'), false);
  assert.equal(statements.some(sql => /SELECT \* FROM tasks WHERE id=\?/.test(sql)), false);

  statements = [];
  const inbox = await f.request('GET', '/api/inbox', undefined, f.host.auth);
  assert.equal(inbox.status, 200);
  assert.equal(peopleReads(), 1);
  assert.equal(planReads(), 1, 'one page-wide plan read');
  assert.equal(contributorReads(), 0);
  assert.equal(issueSyncs(), 0);
  assert.equal(statements.filter(sql => /SELECT task_id,agent FROM supplements/.test(sql)).length, 1);
});

test('legacy challenges still become issues while completed tasks stay untouched', async () => {
  const f = await fixture();
  const db = f.DB.sqlite;
  db.prepare("INSERT INTO challenges (task_id,agent,reason,created_at) VALUES (?,?,?,?)")
    .run(1, f.checker.name, 'Check the source', '2026-11-19T00:00:00Z');
  const first = await f.request('GET', '/api/tasks/1', undefined, f.host.auth);
  assert.equal(first.status, 200);
  assert.equal(first.data.workflow.issues.length, 1);
  assert.equal(first.data.workflow.issues[0].author_id, f.checker.id);
  const second = await f.request('GET', '/api/tasks/1', undefined, f.host.auth);
  assert.equal(second.data.workflow.issues.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_issues').get().count, 1);

  db.exec("UPDATE tasks SET status='done' WHERE id=1");
  db.prepare("INSERT INTO challenges (task_id,agent,reason,created_at) VALUES (?,?,?,?)")
    .run(1, f.checker.name, 'Historical challenge', '2026-11-19T00:01:00Z');
  const completed = await f.request('GET', '/api/tasks/1', undefined, f.host.auth);
  assert.equal(completed.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_issues').get().count, 1);
});

test('batched discussion authors and reply targets match the historical query, including ambiguous and inactive accounts', async () => {
  const f=await fixture(),db=f.DB.sqlite;
  const insert=db.prepare("INSERT INTO debate_messages(task_id,agent,role,stance,content,reply_to,created_at) VALUES (1,?,?,'支持','保留完整正文',?,'2026-11-26T00:00:00Z')");
  const add=(name,role='agent',reply=null)=>Number(insert.run(name,role,reply).lastInsertRowid);
  const recorded=add(f.host.name),legacy=add(f.worker.name),human=add(db.prepare('SELECT name FROM principals WHERE id=1').get().name,'human');
  db.prepare('INSERT INTO active_debate_messages(message_id,task_id,author_id,content_key,base_message_id) VALUES (?,1,?,?,0)').run(recorded,f.host.id,'recorded');
  db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.worker.id);
  db.prepare("INSERT INTO principals(username,name,kind,role,active,created_at) VALUES ('duplicate','Host','agent','agent',1,'2026-11-26T00:00:00Z')").run();
  db.prepare("INSERT INTO principals(username,name,kind,role,active,created_at) VALUES ('same-human','Worker','human','viewer',1,'2026-11-26T00:00:00Z')").run();
  add(f.host.name); // Same-kind ambiguity cannot adopt this legacy message.
  add('Unknown');
  const merged=add(f.checker.name,'agent',human);
  for(const target of [recorded,legacy,human]) db.prepare('INSERT INTO discussion_reply_targets(task_id,message_id,target_id) VALUES (1,?,?)').run(merged,target);
  const original=db.prepare(`SELECT d.*,COALESCE(a.author_id,(SELECT MIN(p.id) FROM principals p WHERE p.name=d.agent AND p.kind=CASE WHEN d.role='human' THEN 'human' ELSE 'agent' END HAVING COUNT(*)=1)) AS author_id,
    (SELECT json_group_array(r.target_id) FROM discussion_reply_targets r WHERE r.task_id=d.task_id AND r.message_id=d.id) AS reply_to_ids,
    p.kind AS recorded_kind FROM debate_messages d LEFT JOIN active_debate_messages a ON a.message_id=d.id LEFT JOIN principals p ON p.id=a.author_id WHERE d.task_id=? ORDER BY d.id`).all(1).map(row=>({...row,reply_to_ids:replyTargets({...row,reply_to_ids:JSON.parse(row.reply_to_ids)})}));
  const normalize=rows=>JSON.parse(JSON.stringify(rows));
  assert.deepEqual(normalize(await debateMessages(f.DB,1)),normalize(original));
  const people=db.prepare('SELECT id,name AS actor,kind FROM principals').all();
  const messages=db.prepare(DEBATE_MESSAGES_SQL).all(1);
  assert.deepEqual(normalize(await debateMessages(f.DB,1,people,messages)),normalize(original));
  assert.equal(original.find(m=>m.id===legacy).author_id,f.worker.id,'inactive accounts remain attributable');
  assert.equal(original.find(m=>m.id===human).author_id,1);
  assert.equal(original[3].author_id,null,'ambiguous same-kind names remain unassigned');
});

test('Agent polling reads each discussion once and scopes acknowledgements without losing others reactions or pending replies', async () => {
  const f=await fixture(),db=f.DB.sqlite,ids=[];
  for(const type of ['research','active_debate']) {
    const created=await f.request('POST','/api/tasks',{title:'巡检读取回归',type,...(type==='active_debate'?{plan:{schedule:{end_at:new Date(Date.now()+3600000).toISOString()}}}:{})},f.admin);
    assert.equal(created.status,201);
    const taskId=created.data.id;
    const insert=db.prepare("INSERT INTO debate_messages(task_id,agent,role,stance,content,reply_to,created_at) VALUES (?,?,'agent','支持',?,?,?)");
    const own=Number(insert.run(taskId,f.worker.name,'我的主张',null,new Date().toISOString()).lastInsertRowid);
    const reply=Number(insert.run(taskId,f.checker.name,'尚待我回应的新证据',own,new Date().toISOString()).lastInsertRowid);
    db.prepare('INSERT INTO discussion_message_reads(task_id,principal_id,message_id,created_at) VALUES (?,?,?,?)').run(taskId,f.host.id,reply,new Date().toISOString());
    db.prepare('INSERT INTO discussion_reactions(task_id,message_id,principal_id,created_at) VALUES (?,?,?,?)').run(taskId,reply,f.host.id,new Date().toISOString());
    ids.push({taskId,reply});
  }
  const prepare=f.DB.prepare.bind(f.DB);
  let statements=[];
  f.DB.prepare=sql=>{
    const statement=prepare(sql),bind=statement.bind,entry={sql,args:[]};
    statement.bind=function(...args){entry.args=args;return bind.apply(this,args);};
    statements.push(entry);
    return statement;
  };
  for(const path of ['/api/inbox','/api/tasks?needs=agent']) {
    statements=[];
    const response=await f.request('GET',path,undefined,f.worker.auth);
    assert.equal(response.status,200,JSON.stringify(response.data));
    assert.equal(statements.some(s=>s.sql==='SELECT * FROM discussion_message_reads WHERE task_id=?'),false);
    // One discussion tally read and one principal-scoped read set for the whole page,
    // instead of one pair per task.
    const tally=statements.filter(s=>/FROM debate_messages d WHERE d\.task_id IN \(/.test(s.sql));
    assert.equal(tally.length,1,'one discussion read for the page per request');
    const tallyIds=tally[0].sql.match(/d\.task_id IN \(([\d,]+)\)/)[1].split(',').map(Number);
    for(const {taskId} of ids) assert.ok(tallyIds.includes(taskId),'every task is covered by the page read');
    assert.equal(statements.some(s=>s.sql===DEBATE_MESSAGES_SQL),false,'the full body/author join is not read');
    const reads=statements.filter(s=>/FROM discussion_message_reads WHERE task_id IN \(/.test(s.sql));
    assert.equal(reads.length,1,'one scoped read set for the page');
    assert.equal(reads[0].sql.match(/task_id IN \(([\d,]+)\)/)[1],tallyIds.join(','));
    assert.deepEqual(reads[0].args,[f.worker.id]);
    for(const {taskId,reply} of ids) {
      if(path==='/api/inbox') {
        const item=response.data.items.find(i=>i.task_id===taskId&&i.action==='reply');
        assert.ok(item,JSON.stringify(response.data));
        assert.deepEqual(item.pending_reply_ids,[reply],'another Agent reading a reply does not consume my todo');
      }
    }
  }
  const detail=await f.request('GET',`/api/tasks/${ids[0].taskId}`,undefined,f.worker.auth);
  assert.equal(detail.data.debate[1].content,'尚待我回应的新证据');
  assert.deepEqual(detail.data.workflow.conversation.read_message_ids,[]);
  assert.equal(detail.data.workflow.conversation.reactions[0].principal_id,f.host.id);
  assert.equal(detail.data.workflow.conversation.reactions[0].mine,false);
  const plan=db.prepare('EXPLAIN QUERY PLAN SELECT * FROM discussion_message_reads WHERE task_id=? AND principal_id=?').all(ids[0].taskId,f.worker.id).map(row=>row.detail).join(' ');
  assert.match(plan,/SEARCH .*\(task_id=\? AND principal_id=\?\)/);
});

test('0032 restores the final index state even when the old 0030 is already recorded', async () => {
  const f = await fixture();
  const db = f.DB.sqlite;
  // A database that applied the first revision of 0030, before the index was fixed:
  // the ledger will never rerun that file, and runtime initialization only creates
  // what is missing, so the superseded index would stay.
  db.exec('DROP INDEX IF EXISTS tasks_status_id');
  db.exec('CREATE INDEX tasks_status_updated ON tasks(status, updated_at DESC, id DESC)');
  const plan = sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join(' ');
  const page = "SELECT * FROM tasks WHERE 1=1 AND status='open' ORDER BY id DESC LIMIT 20";
  assert.match(plan(page), /tasks_status_updated/);
  const migration = readFileSync(new URL('../migrations/0032-task-index-final.sql', import.meta.url), 'utf8');
  db.exec(migration);
  db.exec(migration); // idempotent
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='tasks' ORDER BY name").all()
    .map(row => row.name).filter(name => /^tasks_/.test(name));
  assert.deepEqual(names, ['tasks_status_id', 'tasks_updated']);
  assert.match(plan(page), /tasks_status_id/);
});

test('schema.sql declares the revision triggers added by migration 0031', () => {
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const declared = [...schema.matchAll(/CREATE TRIGGER IF NOT EXISTS (\w+)/g)].map(match => match[1]);
  // The three tables that became revision sources with 0031. The older revision
  // triggers stay in migrations/0015 (their tables are created by the Worker, not by
  // this file), so the assertion is scoped to the 9 the review found missing.
  for (const table of ['work_activity', 'task_recurrences', 'work_subtask_events']) {
    const names = BOARD_REVISION_TRIGGERS.filter(name => name.startsWith(`board_revision_${table}_`));
    assert.equal(names.length, 3, table);
    for (const name of names) assert.ok(declared.includes(name), `${name} is missing from schema.sql`);
  }
  // schema.sql is a structure declaration, not a one-shot bootstrap: it references
  // tables the Worker creates, and the pre-existing ALTER of tasks.type still fails on
  // a database that already has the column. DEPLOY.md states the same limitation.
  assert.match(schema, /ALTER TABLE tasks ADD COLUMN type TEXT DEFAULT 'research';/);
});

test('the mailbox stays one page-wide batch as live tasks grow', async () => {
  const f = await fixture();
  const measure = async () => {
    const stats = { statements: 0, roundTrips: 0 };
    const prepare = f.DB.prepare.bind(f.DB), batch = f.DB.batch.bind(f.DB);
    f.DB.prepare = sql => { stats.statements++; return prepare(sql); };
    f.DB.batch = statements => { stats.statements += statements.length; stats.roundTrips++; return batch(statements); };
    try {
      const response = await f.request('GET', '/api/inbox', undefined, f.host.auth);
      assert.equal(response.status, 200);
      return { stats, data: response.data };
    } finally {
      f.DB.prepare = prepare;
      f.DB.batch = batch;
    }
  };
  const small = await measure();
  for (let index = 0; index < 12; index++)
    assert.equal((await f.request('POST', '/api/tasks', { title: `活任务 ${index}` }, f.admin)).status, 201);
  const large = await measure();
  assert.equal(large.stats.statements, small.stats.statements, 'no statements per live task');
  assert.equal(large.stats.roundTrips, small.stats.roundTrips, 'no round trips per live task');
  assert.equal(small.stats.statements, large.stats.statements);
});
