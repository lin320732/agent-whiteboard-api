import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fixture, fullReviewContext } from './helpers.mjs';

function readBoard(f, { db = f.DB, etag, filters = '' } = {}) {
  return worker.fetch(new Request('https://board.test/api/tasks?view=summary' + filters, {
    headers: { ...f.admin, ...(etag ? { 'If-None-Match': etag } : {}) },
  }), { ...f.env, DB: db }, {});
}

function readOnlyDatabase(f) {
  const stats = { queries: 0, roundTrips: 0, batches: 0 };
  return {
    stats,
    db: {
      prepare(sql) {
        assert.match(sql, /^\s*(?:SELECT|WITH|PRAGMA)\b/i, 'summaries must only read');
        stats.queries++;
        const statement = f.DB.prepare(sql);
        for (const name of ['first', 'all']) {
          const original = statement[name].bind(statement);
          statement[name] = (...args) => { stats.roundTrips++; return original(...args); };
        }
        return statement;
      },
      batch(statements) { stats.batches++; stats.roundTrips++; return f.DB.batch(statements); },
      exec() { assert.fail('a summary must not initialize or migrate the schema'); },
    },
  };
}

test('summary database round trips stay bounded as the task count grows', async () => {
  const f = await fixture();
  await readBoard(f); // Install the revision tracking for this fresh fixture.
  const small = readOnlyDatabase(f);
  assert.equal((await readBoard(f, { db: small.db })).status, 200);
  const insert = f.DB.sqlite.prepare("INSERT INTO tasks(title,status,type) VALUES (?,'open','research')");
  for (let i = 0; i < 120; i++) insert.run(`任务 ${i}`);
  const large = readOnlyDatabase(f);
  const response = await readBoard(f, { db: large.db });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).tasks.length, 123);
  assert.equal(large.stats.queries, small.stats.queries, 'no queries per task');
  assert.equal(large.stats.roundTrips, small.stats.roundTrips, 'no network rounds per task');
  assert.ok(large.stats.queries <= 24);
  assert.ok(large.stats.roundTrips <= 4);
  // The page ids are read first, then every dependency is one batch keyed by those ids.
  assert.equal(large.stats.batches, 2);
  const filtered = await readBoard(f, { filters: '&channelId=9999&status=review' });
  assert.deepEqual((await filtered.json()).tasks, []);
});

test('summary acceptance follows current report revisions and independent reviews', async () => {
  const f = await fixture(), source = 'https://example.com/source', reportURL = 'https://example.com/report';
  const created = await f.request('POST', '/api/tasks', {
    title: '批量摘要的报告核查',
    plan: { goal: 'analysis', acceptance: { min_sources: 1, independent_review: true }, delivery: { format: 'web_report', author_id: f.worker.id } },
  }, f.admin);
  assert.equal(created.status, 201);
  const id = created.data.id;
  const detail = async () => (await f.request('GET', `/api/tasks/${id}`, undefined, f.admin)).data;
  const publish = async revision => {
    const data = await detail();
    const response = await f.request('POST', `/api/tasks/${id}/outcomes`, {
      summary: `报告 ${revision} 的完整结论`, changes: `发布 ${revision}`, links: [source],
      fingerprint: data.workflow.fingerprint, report: { url: reportURL, revision, title: '报告' },
    }, f.admin);
    assert.equal(response.status, 201, JSON.stringify(response.data));
  };
  await publish('v1');
  let data = await detail();
  const reviewed = await f.request('POST', `/api/tasks/${id}/reviews`, {
    ...await fullReviewContext(f,id), note: '核对网页与官方来源', evidence: [source, reportURL], report_revision: 'v1',
  }, f.checker.auth);
  assert.equal(reviewed.status, 201, JSON.stringify(reviewed.data));
  await f.request('POST', '/api/admin/users/1/name', { name: '改名后的管理员' }, f.admin);
  data = await detail();
  let summary = (await (await readBoard(f)).json()).tasks.find(task => task.id === id);
  assert.equal(summary.verify_readiness.ready, true);
  assert.deepEqual(summary.verify_readiness, { ready: data.verify_readiness.ready }, 'the list carries the verdict, not the checks');
  assert.equal(summary.result.report.revision, 'v1');
  assert.equal(summary.result.author, '改名后的管理员');
  assert.equal(summary.created_by, '改名后的管理员');

  await publish('v2');
  data = await detail();
  summary = (await (await readBoard(f)).json()).tasks.find(task => task.id === id);
  assert.equal(summary.result.report.revision, 'v2');
  assert.equal(summary.verify_readiness.ready, false, 'old reviews cannot approve a new report');
  assert.equal(summary.verify_readiness.ready, data.verify_readiness.ready);
});

test('summary challenges block acceptance without importing issues or returning their text', async () => {
  const f = await fixture();
  const reason = '只应在详情显示的质疑正文'.repeat(300);
  f.DB.sqlite.prepare('INSERT INTO challenges(task_id,agent,reason,created_at) VALUES (?,?,?,?)')
    .run(1, f.checker.name, reason, new Date().toISOString());
  await readBoard(f);
  const db = readOnlyDatabase(f);
  const before = f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM work_issues').get().n;
  const response = await readBoard(f, { db: db.db });
  const text = await response.text(), task = JSON.parse(text).tasks.find(task => task.id === 1);
  assert.equal(task.verify_readiness.ready, false);
  assert.match(task.collaboration.reason, /质疑/);
  assert.equal(text.includes(reason), false);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) AS n FROM work_issues').get().n, before);
});

test('summary ETags describe the revision of the same snapshot as their tasks', async () => {
  const f = await fixture();
  await readBoard(f);
  let changed = false;
  const concurrentDB = { ...f.DB, batch(statements) {
    if (!changed) {
      f.DB.sqlite.prepare('UPDATE tasks SET title=? WHERE id=1').run('查询期间更新的任务');
      changed = true;
    }
    return f.DB.batch(statements);
  } };
  const response = await readBoard(f, { db: concurrentDB });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).tasks.find(task => task.id === 1).title, '查询期间更新的任务');
  assert.equal((await readBoard(f, { etag: response.headers.get('etag') })).status, 304);
});

test('compressed weak ETags and validator lists avoid rebuilding unchanged summaries', async () => {
  const f = await fixture();
  const etag = (await readBoard(f)).headers.get('etag');
  for (const value of [etag, `W/${etag}`, `"other", W/${etag}`, ` W/${etag} , "other"`]) {
    const db = readOnlyDatabase(f);
    const response = await readBoard(f, { etag: value, db: db.db });
    assert.equal(response.status, 304, value);
    assert.equal(await response.text(), '');
    assert.equal(db.stats.queries, 2, 'only the revision and current session are read');
    assert.equal(db.stats.batches, 0);
  }
  assert.equal((await readBoard(f, { etag: `W/${etag}`, filters: '&status=done' })).status, 200);
  f.DB.sqlite.prepare('UPDATE tasks SET title=? WHERE id=1').run('任务已修改');
  assert.equal((await readBoard(f, { etag: `W/${etag}` })).status, 200);
});

// The summary snapshot only needs discussion tallies. It must stay equal to the full
// conversation, including merged replies (reply targets) and speakers whose name is
// shared by two accounts (recorded author rows), without paying a join per message.
async function endedDebate(f, { duplicateHost = false } = {}) {
  if (duplicateHost) f.DB.sqlite.prepare("INSERT INTO principals(username,name,kind,role,active,created_at) VALUES ('duplicate-host','Host','agent','agent',1,?)")
    .run(new Date().toISOString());
  const created = await f.request('POST', '/api/tasks', {
    title: '摘要讨论统计一致性',
    type: 'active_debate',
    plan: { schedule: { end_at: new Date(Date.now() + 3600000).toISOString() }, acceptance: { min_rounds: 1 } },
  }, f.admin);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.id;
  const post = (auth, body) => f.request('POST', `/api/tasks/${id}/debate`, body, auth);
  const first = await post(f.host.auth, { stance: '支持', content: '支持一：完整主张与理由。', expected_latest_id: 0 });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const second = await post(f.worker.auth, { stance: '反駁', content: '反驳二：针对第一条。', reply_to: first.data.message.id, expected_latest_id: first.data.message.id });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  const third = await post(f.host.auth, { stance: '支持', content: '回应三：合并回应第二条。', reply_to_ids: [second.data.message.id], expected_latest_id: second.data.message.id });
  assert.equal(third.status, 201, JSON.stringify(third.data));
  // The debate is over: a summary snapshot now includes it without a write.
  f.DB.sqlite.prepare("UPDATE task_plans SET schedule_json=json_set(schedule_json,'$.end_at',?),updated_at=? WHERE task_id=?")
    .run(new Date(Date.now() - 3600000).toISOString(), new Date().toISOString(), id);
  return { id, messages: [first.data.message.id, second.data.message.id, third.data.message.id] };
}

test('the summary tally matches the full conversation with merged replies and a shared speaker name', async () => {
  const f = await fixture();
  const { id } = await endedDebate(f, { duplicateHost: true });
  // Warm both paths once (the first read may settle the ended task into review).
  await f.request('GET', `/api/tasks/${id}?include=discussion`, undefined, f.host.auth);
  const detail = (await f.request('GET', `/api/tasks/${id}?include=discussion`, undefined, f.host.auth)).data;
  const list = (await f.request('GET', '/api/tasks?view=summary&limit=100', undefined, f.host.auth)).data;
  const summary = list.tasks.find(task => task.id === id);
  assert.ok(summary, 'the ended debate is in the summary');
  assert.equal(detail.workflow.discussion.rounds, 1);
  assert.equal(detail.workflow.discussion.participants, 2);
  assert.equal(detail.workflow.discussion.participation_sufficient, true);
  assert.equal(summary.discussion.phase, detail.workflow.discussion.phase);
  assert.equal(summary.discussion.participation_sufficient, detail.workflow.discussion.participation_sufficient);
  assert.equal(summary.verify_readiness.ready, detail.verify_readiness.ready);
  assert.equal(summary.collaboration.help_wanted, detail.collaboration.help_wanted);
});

test('summary reads discussion tallies without an author join or a reply-target subquery per message', async () => {
  const f = await fixture();
  await endedDebate(f);
  await f.request('GET', '/api/tasks?view=summary', undefined, f.admin); // install revision tracking
  const prepared = [];
  const prepare = f.DB.prepare.bind(f.DB);
  f.DB.prepare = sql => { prepared.push(sql); return prepare(sql); };
  const response = await worker.fetch(new Request('https://board.test/api/tasks?view=summary', { headers: f.admin }), f.env, {});
  assert.equal(response.status, 200);
  assert.equal(prepared.some(sql => /LEFT JOIN active_debate_messages/.test(sql)), false, 'no per-message author join');
  assert.equal(prepared.some(sql => /json_group_array\(r\.target_id\)/.test(sql)), false, 'no per-message reply-target subquery');
  assert.equal(prepared.some(sql => /FROM active_debate_messages\b/.test(sql)), false, 'unique speaker names need no author lookup');
  assert.equal(prepared.some(sql => /task_id IN \(SELECT id FROM tasks/.test(sql)), false, 'no dependency re-scans the task filter');
  assert.equal(prepared.filter(sql => /SELECT task_id,message_id,target_id FROM discussion_reply_targets/.test(sql)).length, 1, 'reply targets are read once for the page');
  const tally = prepared.find(sql => /TRIM\(d\.content,\?\)<> '' AS has_content/.test(sql) || /TRIM\(d\.content,\?\)<>\s*'' AS has_content/.test(sql));
  assert.ok(tally, 'the tally projection is used');
  assert.equal(tally.includes('d.*'), false);
});
