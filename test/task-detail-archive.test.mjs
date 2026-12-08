import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';
const TALLY_SQL = "TRIM(d.content,?)<>'' AS has_content";

// A finished task's detail is the patrol's most expensive read: it used to ship every
// discussion body (415 KB – 1.6 MB) even though the caller only needed the tally. The
// default now reads the tally fields only; ?include=discussion and GET /debate keep the
// full text, and the board UI asks for it explicitly.

async function debateTask(f) {
  const created = await f.request('POST', '/api/tasks', {
    title: '归档讨论详情',
    type: 'active_debate',
    plan: { schedule: { end_at: new Date(Date.now() + 3600000).toISOString() }, acceptance: { min_rounds: 1 } },
  }, f.admin);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.id;
  const post = (auth, body) => f.request('POST', `/api/tasks/${id}/debate`, body, auth);
  const first = await post(f.host.auth, { stance: '支持', content: '支持一：完整正文与理由都在这里。', expected_latest_id: 0 });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const second = await post(f.worker.auth, { stance: '反駁', content: '反驳二：针对第一条的完整回应。', reply_to: first.data.message.id, expected_latest_id: first.data.message.id });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  const third = await post(f.host.auth, { stance: '支持', content: '回应三：合并回应第二条。', reply_to_ids: [second.data.message.id], expected_latest_id: second.data.message.id });
  assert.equal(third.status, 201, JSON.stringify(third.data));
  f.DB.sqlite.prepare("UPDATE tasks SET status='done' WHERE id=?").run(id);
  return { id, ids: [first.data.message.id, second.data.message.id, third.data.message.id] };
}

test('a finished task ships the discussion tally without bodies, and the full text stays available', async () => {
  const f = await fixture();
  const { id, ids } = await debateTask(f);

  const archived = await f.request('GET', `/api/tasks/${id}`, undefined, f.host.auth);
  assert.equal(archived.status, 200, JSON.stringify(archived.data));
  assert.equal(archived.data.discussion_archived, true);
  assert.equal(archived.data.debate_total, ids.length);
  assert.equal(archived.data.discussion_url, `/api/tasks/${id}/debate`);
  assert.deepEqual(archived.data.debate.map(message => message.id), ids);
  for (const message of archived.data.debate) {
    assert.equal(Object.hasOwn(message, 'content'), false, 'no discussion body is read or returned');
    assert.equal(Object.hasOwn(message, 'links'), false);
    assert.equal(message.has_content, 1);
    assert.ok(Number.isSafeInteger(message.author_id), 'speaker attribution survives the tally');
  }
  // The tally keeps the same numbers the full conversation produces.
  const full = await f.request('GET', `/api/tasks/${id}?include=discussion`, undefined, f.host.auth);
  const archivedStats = archived.data.workflow.discussion;
  const fullStats = full.data.workflow.discussion;
  assert.deepEqual(
    { phase: archivedStats.phase, rounds: archivedStats.rounds, exchanges: archivedStats.exchanges, participants: archivedStats.participants, opposing_views: archivedStats.opposing_views, last_message_id: archivedStats.last_message_id, participation_sufficient: archivedStats.participation_sufficient },
    { phase: fullStats.phase, rounds: fullStats.rounds, exchanges: fullStats.exchanges, participants: fullStats.participants, opposing_views: fullStats.opposing_views, last_message_id: fullStats.last_message_id, participation_sufficient: fullStats.participation_sufficient },
  );
  assert.equal(fullStats.rounds, 1, 'a merged reply still forms the round');
  assert.equal(fullStats.participants, 2);

  assert.equal(full.data.discussion_archived, undefined);
  assert.deepEqual(full.data.debate.map(message => message.content), ['支持一：完整正文与理由都在这里。', '反驳二：针对第一条的完整回应。', '回应三：合并回应第二条。']);
  const debateRoute = await f.request('GET', `/api/tasks/${id}/debate`, undefined, f.host.auth);
  assert.equal(debateRoute.status, 200);
  assert.deepEqual(debateRoute.data.debate.map(message => message.content), full.data.debate.map(message => message.content));
});

test('a live task and a board request keep their full conversation', async () => {
  const f = await fixture();
  const live = await f.request('POST', '/api/tasks/1/debate', { stance: '補充', content: '进行中的讨论正文。' }, f.host.auth);
  assert.equal(live.status, 201, JSON.stringify(live.data));
  const open = await f.request('GET', '/api/tasks/1', undefined, f.host.auth);
  assert.equal(open.status, 200);
  assert.equal(open.data.discussion_archived, undefined);
  assert.equal(open.data.debate[0].content, '进行中的讨论正文。');

  const { id } = await debateTask(f);
  const board = await f.request('GET', `/api/tasks/${id}?include=discussion`, undefined, f.admin);
  assert.equal(board.status, 200);
  assert.equal(board.data.discussion_archived, undefined);
  assert.ok(board.data.debate.every(message => Object.hasOwn(message, 'content')));
});

test('a finished task that still owes a summary keeps its discussion text', async () => {
  const f = await fixture();
  const { id } = await debateTask(f);
  f.DB.sqlite.prepare("INSERT INTO discussion_summary_requests (task_id,assignee_id,kind,base_outcome_id,instructions,state,created_by,created_at) VALUES (?,?,'initial',0,'请补交总结','pending',1,?)")
    .run(id, f.host.id, new Date().toISOString());
  const detail = await f.request('GET', `/api/tasks/${id}`, undefined, f.host.auth);
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.discussion_archived, undefined);
  assert.ok(detail.data.debate.every(message => Object.hasOwn(message, 'content')));
});

test('the archived detail reads the tally statement instead of the full-conversation statement', async () => {
  const f = await fixture();
  const { id } = await debateTask(f);
  const prepared = [];
  const prepare = f.DB.prepare.bind(f.DB);
  f.DB.prepare = sql => { prepared.push(sql); return prepare(sql); };
  const archived = await f.request('GET', `/api/tasks/${id}`, undefined, f.host.auth);
  assert.equal(archived.status, 200);
  assert.equal(prepared.some(sql => /^SELECT d\.\*,a\.author_id FROM debate_messages/.test(sql.trim())), false, 'the body/author join is not read');
  assert.equal(prepared.some(sql => sql.includes(TALLY_SQL)), true);
  assert.equal(prepared.some(sql => /SELECT d\.\*,a\.author_id FROM debate_messages/.test(sql)), false);

  prepared.length = 0;
  const full = await f.request('GET', `/api/tasks/${id}?include=discussion`, undefined, f.host.auth);
  assert.equal(full.status, 200);
  assert.equal(prepared.some(sql => /^SELECT d\.\*,a\.author_id FROM debate_messages/.test(sql.trim())), true);
});
