import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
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
  assert.match(etag, /^"inbox-v1-/, 'the validator names the reader');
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
  assert.match(etag, /^"tasks-v1-/);
  assert.equal((await first.json()).tasks.length, 3);
  const trace = traced(f);
  const unchanged = await send(f, '/api/tasks', { etag });
  trace.restore();
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.equal(trace.statements.some(sql => /SELECT \* FROM tasks WHERE 1=1/.test(sql)), false, 'no list rebuild');
  assert.equal(trace.statements.some(sql => /^\s*CREATE/i.test(sql)), false, 'no schema DDL on a warm database');
  assert.equal(trace.statements.filter(sql => /FROM board_task_revision/.test(sql)).length, 1);
  assert.equal((await send(f, '/api/tasks', { etag: `"tasks-v1-elsewhere-${etag.slice(1)}` })).status, 200, 'the prefix must match');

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
