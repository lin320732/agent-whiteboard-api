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
