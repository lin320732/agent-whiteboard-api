import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { BOARD_REVISION_TABLES, BOARD_REVISION_TRIGGERS } from '../src/task-board-revision.js';
import { fixture } from './helpers.mjs';

// Conditional requests carry a header, so these tests call the Worker directly
// instead of the JSON helper in helpers.mjs.
function send(f, path, { etag, auth = f.host.auth } = {}) {
  const headers = new Headers(auth);
  if (etag) headers.set('If-None-Match', etag);
  return worker.fetch(new Request(`https://board.test${path}`, { headers }), f.env, {});
}
function traced(f) {
  const statements = [];
  const prepare = f.DB.prepare;
  f.DB.prepare = sql => { statements.push(sql); return prepare(sql); };
  return { statements, restore: () => { f.DB.prepare = prepare; } };
}
const INBOX_SCAN = /SELECT \* FROM tasks WHERE status NOT IN/;
const listAgents = async f => (await f.request('GET', '/api/admin/agents', undefined, f.admin)).data.accounts;
const lastInboxAt = async (f, id) => (await listAgents(f)).find(a => a.id === id).last_inbox_at;

test('an unchanged inbox answers 304 without rebuilding the mailbox, and records the fetch', async () => {
  const f = await fixture();
  const first = await send(f, '/api/inbox');
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.match(etag, /^"inbox-v2-/, 'the validator names its algorithm version and reader');
  assert.deepEqual((await first.json()).items, [], 'an empty mailbox is the baseline');
  f.DB.sqlite.prepare('DELETE FROM agent_inbox_state WHERE agent_id=?').run(f.host.id);

  // The validator costs one revision row and this Agent's pending directives — no
  // task context, no item building.
  const trace = traced(f);
  const unchanged = await send(f, '/api/inbox', { etag });
  trace.restore();
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal(trace.statements.some(sql => INBOX_SCAN.test(sql)), false, 'no mailbox rebuild');
  assert.equal(trace.statements.some(sql => /^\s*CREATE/i.test(sql)), false, 'no schema DDL on a warm database');
  assert.equal(trace.statements.filter(sql => /FROM board_task_revision/.test(sql)).length, 1);
  // A 304 is still a successful fetch: the Agent holds every todo it returns.
  assert.ok(await lastInboxAt(f, f.host.id));

  // A board write changes the revision, so the next poll gets the new body.
  const created = await f.request('POST', '/api/tasks', { title: '新的待办来源' }, f.admin);
  assert.equal(created.status, 201);
  const changed = await send(f, '/api/inbox', { etag });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), etag);
  assert.equal((await changed.json()).ok, true);
});

test('one Agent’s inbox validator never answers for another identity', async () => {
  const f = await fixture();
  const host = await send(f, '/api/inbox');
  const worker = await send(f, '/api/inbox', { auth: f.worker.auth });
  assert.equal(host.status, 200);
  assert.equal(worker.status, 200);
  const hostEtag = host.headers.get('etag'), workerEtag = worker.headers.get('etag');
  assert.notEqual(hostEtag, workerEtag, 'validators are scoped to the principal');
  assert.equal((await send(f, '/api/inbox', { auth: f.worker.auth, etag: workerEtag })).status, 304);
  assert.equal((await send(f, '/api/inbox', { etag: workerEtag })).status, 200, 'another Agent’s key is not a hit');
  // Admin and session readers see a different mailbox too.
  const admin = await send(f, '/api/inbox', { auth: f.admin });
  assert.equal(admin.status, 200);
  assert.notEqual(admin.headers.get('etag'), hostEtag);
  assert.equal((await send(f, '/api/inbox', { etag: admin.headers.get('etag') })).status, 200);
});

test('this Agent’s own directive changes its inbox validator, not another’s', async () => {
  const f = await fixture();
  const workerEtag = (await send(f, '/api/inbox', { auth: f.worker.auth })).headers.get('etag');
  const baseline = await send(f, '/api/inbox');
  const etag = baseline.headers.get('etag');
  const directive = await f.request('POST', `/api/admin/agents/${f.host.id}/directives`, { content: '请优先处理这条留言' }, f.admin);
  assert.equal(directive.status, 201);
  const after = await send(f, '/api/inbox', { etag });
  assert.equal(after.status, 200);
  assert.notEqual(after.headers.get('etag'), etag);
  const item = (await after.json()).items[0];
  assert.equal(item.kind, 'directive');
  assert.equal(item.directive_id, directive.data.directive.id);
  // Fetching is not completing, and the other Agent’s mailbox is untouched.
  const agents = await listAgents(f);
  assert.equal(agents.find(a => a.id === f.host.id).pending_directives, 1);
  assert.equal((await send(f, '/api/inbox', { auth: f.worker.auth, etag: workerEtag })).status, 304);
});

test('the full task list revalidates on the board revision and expires at a scheduled start', async t => {
  const f = await fixture();
  const first = await send(f, '/api/tasks');
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.match(etag, /^"tasks-v2-/);
  assert.equal((await first.json()).tasks.length, 3);
  const trace = traced(f);
  const unchanged = await send(f, '/api/tasks', { etag });
  trace.restore();
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.equal(trace.statements.some(sql => /SELECT \* FROM tasks WHERE 1=1/.test(sql)), false, 'no list rebuild');
  assert.equal(trace.statements.some(sql => /^\s*CREATE/i.test(sql)), false, 'no schema DDL on a warm database');
  assert.equal(trace.statements.filter(sql => /FROM board_task_revision/.test(sql)).length, 1);
  assert.equal((await send(f, '/api/tasks', { etag: `"tasks-v2-elsewhere-${etag.slice(1)}` })).status, 200, 'the prefix must match');

  // A new task changes the revision.
  await f.request('POST', '/api/tasks', { title: '列表里的新任务' }, f.admin);
  const grown = await send(f, '/api/tasks', { etag });
  assert.equal(grown.status, 200);
  assert.notEqual(grown.headers.get('etag'), etag);

  // A scheduled start changes the list without a write, so the validator expires.
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  const planned = start + 60_000;
  const created = await f.request('POST', '/api/tasks', { title: '定时开始的任务', plan: { schedule: { start_at: new Date(planned).toISOString() } } }, f.admin);
  assert.equal(created.status, 201);
  const live = await send(f, '/api/tasks');
  assert.equal(live.status, 200);
  const liveEtag = live.headers.get('etag');
  assert.match(liveEtag, new RegExp(`-${planned}"$`), 'the validator carries the boundary');
  assert.equal((await send(f, '/api/tasks', { etag: liveEtag })).status, 304);
  Date.now.mock.mockImplementation(() => planned + 1);
  const expired = await send(f, '/api/tasks', { etag: liveEtag });
  assert.equal(expired.status, 200, 'a cached 304 cannot hide the scheduled start');
  assert.notEqual(expired.headers.get('etag'), liveEtag);
});

test('an inbox waiting todo expires at its resume time instead of waiting for a write', async t => {
  const f = await fixture();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  const planned = start + 60_000;
  const created = await f.request('POST', '/api/tasks', { title: '等待开始的任务', plan: { schedule: { start_at: new Date(planned).toISOString() } } }, f.admin);
  assert.equal(created.status, 201);
  const live = await send(f, '/api/inbox');
  assert.equal(live.status, 200);
  const waiting = (await live.json()).waiting;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].kind, 'schedule');
  assert.equal(waiting[0].resume_at, new Date(planned).toISOString());
  const etag = live.headers.get('etag');
  assert.match(etag, new RegExp(`-${planned}"$`));
  assert.equal((await send(f, '/api/inbox', { etag })).status, 304);
  Date.now.mock.mockImplementation(() => planned + 1);
  const resumed = await send(f, '/api/inbox', { etag });
  assert.equal(resumed.status, 200, 'the todo moves without a write');
  assert.notEqual(resumed.headers.get('etag'), etag);
  assert.equal((await resumed.json()).waiting.length, 0);
});

// A debate turns a silent Agent's todo from `wait` into `icebreak` 30 minutes after
// the last message. Nothing is written at that point, so only the validator expiry
// can protect the caller from a stale 304.
async function debateTask(f, title, at, { endMinutes = 120 } = {}) {
  const created = await f.request('POST', '/api/tasks', {
    title, type: 'active_debate',
    plan: { goal: 'active_debate', schedule: { end_at: new Date(at + endMinutes * 60_000).toISOString() } },
  }, f.admin);
  assert.equal(created.status, 201);
  return created.data.id;
}
const postDebate = async (f, taskId, auth, text = '我的独立判断与理由') => {
  const posted = await f.request('POST', `/api/tasks/${taskId}/debate`, { stance: '支持', content: text, expected_latest_id: 0 }, auth);
  assert.equal(posted.status, 201, JSON.stringify(posted.data));
  return posted.data.message;
};

test('a debate cold point expires both validators without any write', async t => {
  const f = await fixture();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  const cold = start + 30 * 60_000; // DEBATE_IDLE_SECONDS
  const taskId = await debateTask(f, '冷场后破冰', start);
  await postDebate(f, taskId, f.host.auth);

  const inbox = await send(f, '/api/inbox');
  assert.equal(inbox.status, 200);
  const inboxEtag = inbox.headers.get('etag');
  const firstBody = await inbox.json();
  assert.equal(firstBody.waiting.length, 1);
  assert.equal(firstBody.waiting[0].kind, 'active_debate');
  assert.equal(firstBody.waiting[0].action, 'wait');
  assert.equal(firstBody.waiting[0].resume_at, new Date(cold).toISOString());
  assert.match(inboxEtag, new RegExp(`-${cold}"$`), 'the cold point is the expiry, not just the deadline');
  assert.equal((await send(f, '/api/inbox', { etag: inboxEtag })).status, 304);

  const list = await send(f, '/api/tasks');
  const listEtag = list.headers.get('etag');
  const listBody = await list.json();
  const listed = listBody.tasks.find(task => task.id === taskId);
  assert.equal(listed.discussion.next_action.kind, 'wait');
  assert.equal((await send(f, '/api/tasks', { etag: listEtag })).status, 304);

  // Only the clock moves: 31 minutes later the cold point has passed.
  Date.now.mock.mockImplementation(() => start + 31 * 60_000);
  const staleInbox = await send(f, '/api/inbox', { etag: inboxEtag });
  assert.equal(staleInbox.status, 200, 'a cached 304 would hide the icebreak todo');
  assert.notEqual(staleInbox.headers.get('etag'), inboxEtag);
  const resumed = await staleInbox.json();
  assert.equal(resumed.waiting.length, 0);
  assert.equal(resumed.items[0].kind, 'active_debate');
  assert.equal(resumed.items[0].action, 'icebreak');

  const staleList = await send(f, '/api/tasks', { etag: listEtag });
  assert.equal(staleList.status, 200, 'the list body changes at the cold point too');
  assert.notEqual(staleList.headers.get('etag'), listEtag);
  const after = (await staleList.json()).tasks.find(task => task.id === taskId);
  assert.equal(after.discussion.next_action.kind, 'icebreak');
  // The fresh response and the revalidated one agree on the new validator.
  const fresh = await send(f, '/api/tasks');
  assert.equal(fresh.headers.get('etag'), staleList.headers.get('etag'));
  assert.equal((await send(f, '/api/tasks', { etag: fresh.headers.get('etag') })).status, 304);
});

test('each Agent keeps its own body and validator across another Agent’s cold point', async t => {
  const f = await fixture();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  const hostTask = await debateTask(f, 'Host 的激辩', start);
  await postDebate(f, hostTask, f.host.auth);
  // The Worker's own debate goes quiet four minutes later, so its cold point is later.
  Date.now.mock.mockImplementation(() => start + 4 * 60_000);
  const workerTask = await debateTask(f, 'Worker 的激辩', start + 4 * 60_000);
  await postDebate(f, workerTask, f.worker.auth);
  const hostCold = start + 30 * 60_000, workerCold = start + 34 * 60_000;

  const hostBefore = await send(f, '/api/inbox');
  const workerBefore = await send(f, '/api/inbox', { auth: f.worker.auth });
  const hostEtag = hostBefore.headers.get('etag'), workerEtag = workerBefore.headers.get('etag');
  const hostBody = await hostBefore.json(), workerBody = await workerBefore.json();
  // Each Agent sees every live debate, but only its own participation becomes a todo:
  // the other debate is an `enter` offer, never the other Agent's waiter.
  const actions = body => body.items.map(item => [item.task_id, item.action]).sort((a, b) => a[0] - b[0]);
  assert.notEqual(hostEtag, workerEtag);
  assert.deepEqual(actions(hostBody), [[workerTask, 'enter']]);
  assert.deepEqual(actions(workerBody), [[hostTask, 'enter']]);
  assert.deepEqual(hostBody.waiting.map(item => [item.task_id, item.action]), [[hostTask, 'wait']]);
  assert.deepEqual(workerBody.waiting.map(item => [item.task_id, item.action]), [[workerTask, 'wait']]);
  assert.equal((await send(f, '/api/inbox', { etag: workerEtag })).status, 200, 'another Agent’s key is not a hit');
  // Expiry is the earliest boundary of the whole mailbox, which is the Host’s cold point.
  assert.match(hostEtag, new RegExp(`-${hostCold}"$`));
  assert.match(workerEtag, new RegExp(`-${hostCold}"$`));

  // Past the Host's cold point only the Host's todos change. The validator is per
  // mailbox, so it expires conservatively for both; no todo crosses over.
  Date.now.mock.mockImplementation(() => hostCold + 60_000);
  const hostAfter = await send(f, '/api/inbox', { etag: hostEtag });
  const workerAfter = await send(f, '/api/inbox', { auth: f.worker.auth, etag: workerEtag });
  assert.equal(hostAfter.status, 200);
  assert.equal(workerAfter.status, 200);
  const hostNow = await hostAfter.json(), workerNow = await workerAfter.json();
  assert.deepEqual(actions(hostNow), [[hostTask, 'icebreak'], [workerTask, 'enter']]);
  assert.deepEqual(hostNow.waiting, []);
  assert.deepEqual(workerNow.items, workerBody.items, 'the Worker still has no Host todo');
  assert.deepEqual(workerNow.waiting, workerBody.waiting, 'the Worker keeps waiting on its own debate');
  assert.equal(workerNow.waiting[0].resume_at, new Date(workerCold).toISOString());

  // Past the Worker's own cold point its body moves, with no writes in between.
  Date.now.mock.mockImplementation(() => workerCold + 60_000);
  const workerResumed = await send(f, '/api/inbox', { auth: f.worker.auth, etag: workerAfter.headers.get('etag') });
  assert.equal(workerResumed.status, 200);
  const workerFinally = await workerResumed.json();
  assert.deepEqual(actions(workerFinally), [[hostTask, 'enter'], [workerTask, 'icebreak']]);
  assert.equal(workerFinally.waiting.length, 0);
});

// The invariant behind every conditional request: a 304 promises the caller already
// holds the current representation, so a fresh unconditional 200 must be byte for byte
// the same body. Returns the three responses so a test can also assert that a change
// was actually noticed.
async function revalidate(f, path, auth = f.host.auth) {
  const first = await send(f, path, { auth });
  assert.equal(first.status, 200);
  const cached = await first.text();
  const etag = first.headers.get('etag');
  const again = await send(f, path, { auth, etag });
  const fresh = await send(f, path, { auth });
  assert.equal(fresh.status, 200);
  const current = await fresh.text();
  if (again.status === 304) {
    assert.equal(current, cached, `${path}: a 304 must match a fresh 200`);
    assert.equal(again.headers.get('etag'), etag);
  }
  return { cached: JSON.parse(cached), current: JSON.parse(current), etag, freshEtag: fresh.headers.get('etag'), status: again.status };
}

test('a stage-summary request invalidates both validators even though it only writes work_activity', async t => {
  const f = await fixture();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  const created = await f.request('POST', '/api/tasks', {
    title: '阶段总结请求', type: 'active_debate',
    plan: { goal: 'active_debate', schedule: { end_at: new Date(start + 120 * 60_000).toISOString() }, delivery: { format: 'text', author_id: f.host.id } },
  }, f.admin);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const taskId = created.data.id;
  await postDebate(f, taskId, f.host.auth);
  await f.request('POST', `/api/tasks/${taskId}/debate`, { stance: '反駁', content: '反例与理由', links: ['https://example.com/a'], expected_latest_id: 1 }, f.worker.auth);

  const inboxBefore = await send(f, '/api/inbox');
  const listBefore = await send(f, '/api/tasks');
  const inboxEtag = inboxBefore.headers.get('etag'), listEtag = listBefore.headers.get('etag');
  const inboxBody = await inboxBefore.json(), listBody = await listBefore.json();
  assert.equal(inboxBody.items[0].action, 'reply', 'the rebuttal is waiting for the Host');
  assert.notEqual(listBody.tasks.find(task => task.id === taskId).discussion.recap_requested_at, undefined);

  const recap = await f.request('POST', `/api/tasks/${taskId}/recap-request`, {}, f.admin);
  assert.equal(recap.status, 201, JSON.stringify(recap.data));

  // work_activity is now a revision source: the recap request changes the todo even
  // though no other table was written.
  const inboxAfter = await send(f, '/api/inbox', { etag: inboxEtag });
  assert.equal(inboxAfter.status, 200, 'a recap request must not leave a 304 behind');
  assert.notEqual(inboxAfter.headers.get('etag'), inboxEtag);
  assert.equal((await inboxAfter.json()).items[0].action, 'recap');
  const listAfter = await send(f, '/api/tasks', { etag: listEtag });
  assert.equal(listAfter.status, 200);
  assert.notEqual(listAfter.headers.get('etag'), listEtag);
  const task = (await listAfter.json()).tasks.find(row => row.id === taskId);
  assert.equal(task.discussion.next_action.kind, 'recap');
  assert.ok(task.discussion.recap_requested_at);

  // And the fresh representations agree with what a revalidation would promise.
  for (const [path, auth] of [['/api/inbox', f.host.auth], ['/api/tasks', f.host.auth]]) {
    const settled = await revalidate(f, path, auth);
    assert.equal(settled.status, 304, `${path} settles once the recap is visible`);
  }
});

test('a receipt written after the response never turns into a stale 304', async () => {
  const f = await fixture();
  const directive = await f.request('POST', `/api/admin/agents/${f.host.id}/directives`, { content: '请处理这条留言' }, f.admin);
  assert.equal(directive.status, 201);
  const first = await send(f, '/api/inbox');
  assert.equal(first.status, 200);
  const cachedBody = await first.json();
  const etag = first.headers.get('etag');
  assert.equal(cachedBody.directives[0].fetched_at, null, 'the receipt is written after this response');

  // The receipt now exists, so the cached body is no longer what a fresh 200 returns.
  const again = await send(f, '/api/inbox', { etag });
  const fresh = await send(f, '/api/inbox');
  const currentBody = await fresh.json();
  assert.ok(currentBody.directives[0].fetched_at, 'a fresh poll reports the recorded receipt');
  assert.notEqual(again.status, 304, 'the old validator must not hide the new fetched_at');
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), currentBody, 'the revalidation returns exactly the fresh body');

  // With the receipt recorded the validator is stable again.
  const settled = await revalidate(f, '/api/inbox');
  assert.equal(settled.status, 304);
  assert.equal(settled.current.directives[0].fetched_at, currentBody.directives[0].fetched_at);
});

test('a database created before a revision source was added installs the missing trigger', async () => {
  const f = await fixture();
  const trigger = 'board_revision_work_activity_insert';
  const hasTrigger = () => !!f.DB.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name=?").get(trigger);
  assert.equal(hasTrigger(), true);
  f.DB.sqlite.exec(`DROP TRIGGER ${trigger}`);
  assert.equal(hasTrigger(), false);
  // A fresh binding object is a cold database for the schema probe, like a new isolate.
  const coldDb = { ...f.DB };
  const response = await worker.fetch(new Request('https://board.test/api/inbox', { headers: new Headers(f.host.auth) }), { ...f.env, DB: coldDb }, {});
  assert.equal(response.status, 200);
  assert.equal(hasTrigger(), true, 'the cold-start probe reinstalls revision triggers');
  // The optional migration installs exactly the same triggers and is repeatable.
  const migration = readFileSync(new URL('../migrations/0031-board-revision-work-activity.sql', import.meta.url), 'utf8');
  const migrated = [...migration.matchAll(/CREATE TRIGGER IF NOT EXISTS (\w+)/g)].map(match => match[1]).sort();
  const expected = BOARD_REVISION_TRIGGERS.filter(name => /work_activity|task_recurrences|work_subtask_events/.test(name)).sort();
  assert.deepEqual(migrated, expected);
  f.DB.sqlite.exec(migration);
  f.DB.sqlite.exec(migration);

  // The reinstalled trigger really covers the recap request on that database.
  const start = Date.now();
  const created = await f.request('POST', '/api/tasks', {
    title: '旧库上的阶段总结', type: 'active_debate',
    plan: { goal: 'active_debate', schedule: { end_at: new Date(start + 120 * 60_000).toISOString() } },
  }, f.admin);
  const taskId = created.data.id;
  await postDebate(f, taskId, f.host.auth);
  await f.request('POST', `/api/tasks/${taskId}/debate`, { stance: '反駁', content: '反例', links: ['https://example.com/b'], expected_latest_id: 1 }, f.worker.auth);
  const before = await worker.fetch(new Request('https://board.test/api/tasks', { headers: new Headers(f.host.auth) }), { ...f.env, DB: coldDb }, {});
  const etag = before.headers.get('etag');
  assert.equal((await f.request('POST', `/api/tasks/${taskId}/recap-request`, {}, f.admin)).status, 201);
  const after = await worker.fetch(new Request('https://board.test/api/tasks', { headers: new Headers({ ...f.host.auth, 'If-None-Match': etag }) }), { ...f.env, DB: coldDb }, {});
  assert.equal(after.status, 200);
});

test('every table these two lists read is a revision source or documented bookkeeping', async t => {
  const f = await fixture();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  // A board that exercises every branch: debate with a rebuttal and a recap request,
  // an ordinary task, a subtask, an outcome review and a personal directive.
  const debate = await f.request('POST', '/api/tasks', {
    title: '全分支激辩', type: 'active_debate',
    plan: { goal: 'active_debate', schedule: { end_at: new Date(start + 120 * 60_000).toISOString() }, delivery: { format: 'text', author_id: f.host.id } },
  }, f.admin);
  const taskId = debate.data.id;
  await postDebate(f, taskId, f.host.auth);
  await f.request('POST', `/api/tasks/${taskId}/debate`, { stance: '反駁', content: '反例', links: ['https://example.com/c'], expected_latest_id: 1 }, f.worker.auth);
  await f.request('POST', `/api/tasks/${taskId}/recap-request`, {}, f.admin);
  await f.request('POST', `/api/tasks/${taskId}/subtasks`, { title: '子任务', assignee_id: f.host.id, reason: '分工', due_at: new Date(start + 86_400_000).toISOString() }, f.admin);
  await f.request('POST', `/api/admin/agents/${f.host.id}/directives`, { content: '请处理' }, f.admin);
  await f.request('POST', '/api/tasks/1/claim', { role: 'researcher' }, f.host.auth);

  const seen = new Set();
  const prepare = f.DB.prepare;
  f.DB.prepare = sql => {
    for (const match of sql.matchAll(/(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_][a-z0-9_]*)/gi)) seen.add(match[1].toLowerCase());
    return prepare(sql);
  };
  try {
    for (const [path, auth] of [['/api/inbox', f.host.auth], ['/api/inbox', f.host.auth], ['/api/tasks', f.host.auth],
      ['/api/tasks?view=summary', f.host.auth], ['/api/tasks?needs=agent&view=summary&limit=20', f.host.auth]]) {
      const response = await send(f, path, { auth });
      assert.equal(response.status, 200, path);
    }
  } finally {
    f.DB.prepare = prepare;
  }
  const revisionTables = new Set(BOARD_REVISION_TABLES);
  // Per-Agent tables whose rows appear in the mailbox: they are covered by the inbox
  // validator prefix, because a personal directive must not invalidate every board.
  const perAgent = new Set(['agent_directives', 'agent_directive_receipts']);
  // Auth, visit and fetch bookkeeping: never part of either body.
  const bookkeeping = new Set(['agent_inbox_state', 'agent_visits', 'api_credentials', 'sessions', 'board_task_revision']);
  const ignored = new Set(['json_each', 'set']); // table-valued helper and a CTE name
  const unclassified = [...seen].filter(table => !ignored.has(table) && !revisionTables.has(table)
    && !perAgent.has(table) && !bookkeeping.has(table)).sort();
  assert.deepEqual(unclassified, [], 'classify the new table as a revision source or as per-Agent/bookkeeping');
  // The tables that carry the bodies really are revision sources.
  for (const table of ['tasks', 'task_plans', 'task_workflows', 'work_activity', 'work_issues', 'work_subtasks',
    'work_outcomes', 'work_deliveries', 'work_reviews', 'debate_messages', 'discussion_controls',
    'discussion_summary_requests', 'discussion_message_reads', 'principals', 'principal_labels'])
    assert.ok(revisionTables.has(table), table);
});

test('a closed task that keeps a future start still expires both validators', async t => {
  const f = await fixture();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  const planned = start + 60 * 60_000;
  // The reviewer's sequence: an Agent proposal with a future start, rejected by an
  // admin. Rejection keeps the plan schedule, so the ended task is still time-driven.
  const proposed = await f.request('POST', '/api/tasks', {
    title: '未来开始的提议', plan: { schedule: { start_at: new Date(planned).toISOString() } },
  }, f.host.auth);
  assert.equal(proposed.status, 201);
  assert.equal(proposed.data.status, 'proposed');
  const taskId = proposed.data.id;
  const rejected = await f.request('POST', `/api/tasks/${taskId}/reject`, { reason: '不需要' }, f.admin);
  assert.equal(rejected.status, 200);
  const stored = f.DB.sqlite.prepare('SELECT status FROM tasks WHERE id=?').get(taskId);
  assert.equal(stored.status, 'closed');

  for (const path of ['/api/tasks?status=closed', '/api/tasks?status=closed&view=summary']) {
    Date.now.mock.mockImplementation(() => planned - 1000);
    const before = await send(f, path, { auth: f.admin });
    assert.equal(before.status, 200);
    const etag = before.headers.get('etag');
    const cached = await before.text();
    assert.match(etag, new RegExp(`-${planned}"$`), `${path} carries the retained start as its expiry`);
    assert.equal((await send(f, path, { auth: f.admin, etag })).status, 304);

    Date.now.mock.mockImplementation(() => planned + 1000);
    const stale = await send(f, path, { auth: f.admin, etag });
    assert.equal(stale.status, 200, `${path} must not answer a stale 304 after a closed task starts`);
    const fresh = await send(f, path, { auth: f.admin });
    assert.notEqual(fresh.headers.get('etag'), etag, 'the expiry moved past the start, so the validator changed');
    assert.notEqual(await fresh.text(), cached, 'the body really changed');
    // Both endpoints agree with the invariant: no 304 may disagree with a fresh 200.
    const settled = await revalidate(f, path, f.admin);
    assert.equal(settled.status, 304);
  }
});

test('a legacy debate with no activity anchor has a stable cold point', async () => {
  const f = await fixture();
  const start = Date.now();
  const made = await f.request('POST', '/api/tasks', {
    title: '旧数据激辩', type: 'active_debate',
    plan: { goal: 'active_debate', schedule: { end_at: new Date(start + 3 * 3600_000).toISOString() } },
  }, f.admin);
  assert.equal(made.status, 201);
  const taskId = made.data.id;
  // Adopted legacy row: no message, no start time and a NULL creation time.
  f.DB.sqlite.prepare('UPDATE tasks SET created_at=NULL WHERE id=?').run(taskId);

  const before = await send(f, '/api/tasks');
  const beforeBody = await before.json();
  const etag = before.headers.get('etag');
  assert.equal(beforeBody.tasks.find(task => task.id === taskId).discussion.cold_at, null, 'no anchor, no moving value');
  assert.equal(beforeBody.tasks.find(task => task.id === taskId).discussion.last_activity_at, null);

  // One second later the representation is identical, so a 304 is honest.
  const later = await new Promise(resolve => setTimeout(resolve, 5)).then(() => send(f, '/api/tasks', { etag }));
  assert.equal(later.status, 304);
  const fresh = await send(f, '/api/tasks');
  assert.equal(fresh.headers.get('etag'), etag);
  assert.equal(await fresh.text(), JSON.stringify(beforeBody, null, 2), 'the body does not drift with the clock');
});

test('If-None-Match wildcard is answered with 304 and no validator', async () => {
  const f = await fixture();
  for (const path of ['/api/inbox', '/api/tasks', '/api/tasks?view=summary']) {
    const wildcard = await send(f, path, { etag: '*' });
    assert.equal(wildcard.status, 304, path);
    assert.equal(wildcard.headers.get('etag'), null, 'no validator was named, so none is echoed');
    assert.equal(await wildcard.text(), '');
    // The real validator still works, and an unrelated one still gets the body.
    const first = await send(f, path);
    assert.equal(first.status, 200);
    assert.equal((await send(f, path, { etag: first.headers.get('etag') })).status, 304);
    assert.equal((await send(f, path, { etag: '"nope"' })).status, 200);
  }
});

// A validator signed by an older release must never be trusted as current after the
// representation's algorithm changes. `main@99f0` signed `board-tasks-v1-…-0`, where
// expiry 0 meant "no scheduled change", which is exactly the assumption F1 disproved.
function asVersion1(etag) {
  assert.match(etag, /-v2-/, 'the current validator is versioned');
  // v1 tags carried the same prefix shape with a bare expiry, and 0 meant "permanent".
  return etag.replace('-v2-', '-v1-').replace(/-(\d+)"$/, '-0"');
}

test('a validator signed before the algorithm version bump cannot answer 304', async t => {
  const f = await fixture();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  const planned = start + 60 * 60_000;
  const proposed = await f.request('POST', '/api/tasks', {
    title: '升级前的提议', plan: { schedule: { start_at: new Date(planned).toISOString() } },
  }, f.host.auth);
  assert.equal(proposed.status, 201);
  assert.equal((await f.request('POST', `/api/tasks/${proposed.data.id}/reject`, { reason: '不需要' }, f.admin)).status, 200);

  for (const path of ['/api/tasks?status=closed&view=summary', '/api/tasks?status=closed', '/api/inbox']) {
    // Warm the representation with the current algorithm, then forge the tag the
    // previous release would have issued for this same request.
    const current = await send(f, path);
    assert.equal(current.status, 200);
    const oldTag = asVersion1(current.headers.get('etag'));
    assert.equal((await send(f, path, { etag: oldTag })).status, 200, `${path}: an older algorithm's tag is not current`);
    // Past the retained start the v1 tag is still "unexpired" under its old rules.
    Date.now.mock.mockImplementation(() => planned + 1000);
    const stale = await send(f, path, { etag: oldTag });
    assert.equal(stale.status, 200, `${path}: v1 must not survive the upgrade`);
    const fresh = await send(f, path);
    assert.deepEqual(await stale.json(), await fresh.json(), 'the 200 returns exactly the fresh body');
    assert.equal(stale.headers.get('etag'), fresh.headers.get('etag'));
    Date.now.mock.mockImplementation(() => start);
  }
  // The current tag still revalidates normally.
  const settled = await send(f, '/api/tasks?status=closed&view=summary');
  assert.equal((await send(f, '/api/tasks?status=closed&view=summary', { etag: settled.headers.get('etag') })).status, 304);
});

test('task lists keep the cross-origin contract on 200, 304 and preflight', async () => {
  const f = await fixture();
  const exposed = headers => [...(headers.get('access-control-expose-headers') || '').toLowerCase().split(',').map(v => v.trim())];
  for (const path of ['/api/tasks', '/api/tasks?view=summary']) {
    for (const auth of [f.host.auth, f.admin]) {
      const first = await send(f, path, { auth });
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('access-control-allow-origin'), '*', `${path} 200 allows the origin`);
      assert.ok(exposed(first.headers).includes('etag'), `${path} 200 exposes the validator to scripts`);
      const etag = first.headers.get('etag');
      const again = await send(f, path, { auth, etag });
      assert.equal(again.status, 304);
      assert.equal(again.headers.get('access-control-allow-origin'), '*', `${path} 304 allows the origin`);
      assert.ok(exposed(again.headers).includes('etag'), `${path} 304 exposes the validator`);
      // A session reader keeps its cookie variation; the bearer reader must not add it.
      assert.equal(again.headers.get('vary')?.toLowerCase() || null, auth === f.admin ? 'cookie' : null);
    }
  }
  // The preflight answer is unchanged.
  const preflight = await worker.fetch(new Request('https://board.test/api/tasks?view=summary', { method: 'OPTIONS' }), f.env, {});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.match(preflight.headers.get('access-control-allow-headers'), /If-None-Match/);
});
