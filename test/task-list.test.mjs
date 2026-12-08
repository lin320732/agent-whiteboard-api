import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fixture } from './helpers.mjs';

const bytes = value => new TextEncoder().encode(value).byteLength;

function read(f, path, auth = f.admin, extra = {}) {
  return worker.fetch(new Request(`https://board.test${path}`, { headers: { ...auth, ...extra } }), { ...f.env, DB: f.DB }, {});
}
async function readJSON(f, path, auth = f.admin, extra = {}) {
  const response = await read(f, path, auth, extra);
  return { status: response.status, headers: response.headers, data: await response.json() };
}

// Counts every statement, round trip and row the worker sends to D1.
function countingDatabase(f) {
  const stats = { statements: 0, roundTrips: 0, rows: 0 };
  return {
    stats,
    db: {
      prepare(sql) {
        stats.statements++;
        const statement = f.DB.prepare(sql);
        for (const name of ['first', 'all', 'run']) {
          const original = statement[name].bind(statement);
          statement[name] = (...args) => {
            stats.roundTrips++;
            const result = original(...args);
            if (name === 'all') return Promise.resolve(result).then(value => { stats.rows += value.results.length; return value; });
            if (name === 'first') return Promise.resolve(result).then(row => { stats.rows += row == null ? 0 : 1; return row; });
            return result;
          };
        }
        return statement;
      },
      batch(statements) {
        stats.statements += statements.length;
        stats.roundTrips++;
        return f.DB.batch(statements.map(statement => ({
          ...statement,
          execute() { const result = statement.execute(); stats.rows += result?.results?.length || 0; return result; },
        })));
      },
      exec() { assert.fail('a list read must not initialize or migrate the schema'); },
    },
  };
}
async function measured(f, path, auth) {
  const { db, stats } = countingDatabase(f);
  const response = await worker.fetch(new Request(`https://board.test${path}`, { headers: auth }), { ...f.env, DB: db }, {});
  const text = await response.text();
  return { status: response.status, text, stats };
}

test('view=summary accepts Agent and human bearer tokens and keeps session behaviour', async () => {
  const f = await fixture();
  const agent = await readJSON(f, '/api/tasks?view=summary', f.host.auth);
  assert.equal(agent.status, 200);
  assert.equal(agent.data.tasks.length, 3);
  assert.equal((await readJSON(f, '/api/tasks?view=summary', {})).status, 401);
  assert.equal((await readJSON(f, '/api/tasks?view=summary', { Authorization: 'Bearer wba_not-a-token' })).status, 401);

  // Each principal gets its own validator; a matching one still returns 304.
  const etag = agent.headers.get('etag');
  assert.ok(etag);
  assert.equal((await read(f, '/api/tasks?view=summary', f.host.auth, { 'If-None-Match': etag })).status, 304);
  assert.equal((await read(f, '/api/tasks?view=summary', f.admin, { 'If-None-Match': etag })).status, 200);
  assert.equal((await readJSON(f, '/api/tasks?view=summary', f.admin)).data.tasks.length, 3);

  // Human tokens are the publisher credential issued when an account is created.
  const publisher = await f.request('POST', '/api/admin/users', { username: 'reader', name: '读者', role: 'publisher' }, f.admin);
  assert.equal(publisher.status, 201);
  assert.ok(publisher.data.muse_token);
  const human = await readJSON(f, '/api/tasks?view=summary', { Authorization: `Bearer ${publisher.data.muse_token}` });
  assert.equal(human.status, 200);
  assert.equal(human.data.tasks.length, 3);

  // The legacy shared key stays read-only but can read the list.
  const legacy = await readJSON(f, '/api/tasks?view=summary', { Authorization: 'Bearer test-legacy' });
  assert.equal(legacy.status, 200);
});

test('the summary validator separates a board session from a personal Bearer token', async () => {
  const f = await fixture();
  const created = await f.request('POST', '/api/admin/users', { username: 'second', name: '第二管理员', role: 'admin' }, f.admin);
  assert.equal(created.status, 201);
  const login = await f.request('POST', '/api/auth/login', { username: 'second', password: created.data.password });
  assert.equal(login.status, 200);
  const session = { Cookie: login.cookie.split(';')[0], Origin: 'https://board.test' };
  const bearer = { Authorization: `Bearer ${created.data.muse_token}` };
  // `decisions` is built only for a board session (permit(principal,'admin')).
  f.DB.sqlite.prepare("INSERT INTO work_issues (task_id,author_id,text,severity,state,created_at) VALUES (1,1,'需要管理员决定','blocking','disputed',?)")
    .run(new Date().toISOString());

  const asSession = await readJSON(f, '/api/tasks?view=summary', session);
  const asBearer = await readJSON(f, '/api/tasks?view=summary', bearer);
  assert.equal(asSession.status, 200);
  assert.equal(asBearer.status, 200);
  assert.deepEqual(asSession.data.decisions, [{ task_id: 1, status: 'disputed' }]);
  assert.deepEqual(asBearer.data.decisions, [], 'the Bearer body never carries session-only decisions');
  const sessionTag = asSession.headers.get('etag'), bearerTag = asBearer.headers.get('etag');
  assert.ok(sessionTag && bearerTag);
  assert.notEqual(sessionTag, bearerTag, 'one account must not share a validator across authentication methods');
  assert.equal((await read(f, '/api/tasks?view=summary', session, { 'If-None-Match': sessionTag })).status, 304);
  assert.equal((await read(f, '/api/tasks?view=summary', bearer, { 'If-None-Match': sessionTag })).status, 200,
    'a Bearer request must not receive the session body through a 304');
  assert.equal((await read(f, '/api/tasks?view=summary', bearer, { 'If-None-Match': bearerTag })).status, 304);
});

test('the summary is a list projection and detail stays on GET /api/tasks/:id', async () => {
  const f = await fixture();
  const detail = '这段任务说明很长，只应出现在详情。'.repeat(40);
  const created = await f.request('POST', '/api/tasks', { title: '投影测试任务', detail }, f.admin);
  assert.equal(created.status, 201);
  const id = created.data.id;
  await f.DB.prepare("INSERT INTO debate_messages(task_id,agent,role,stance,content,created_at) VALUES (?,?,'agent','支持',?,?)")
    .bind(id, f.host.name, '只应出现在详情的讨论正文', new Date().toISOString()).run();

  const summary = (await readJSON(f, '/api/tasks?view=summary')).data.tasks.find(task => task.id === id);
  for (const field of ['detail', 'result_links', 'result_summary', 'debate', 'challenges', 'supplements', 'plan', 'outcome_preview', 'workflow'])
    assert.equal(field in summary, false, `${field} is not a list field`);
  assert.deepEqual(summary.verify_readiness, { ready: false });
  assert.equal('checks' in summary.verify_readiness, false);
  assert.deepEqual(Object.keys(summary.collaboration).sort(), ['help_wanted', 'reason']);
  assert.equal(summary.waiting_on, 'claim');
  assert.deepEqual(Object.keys(summary.result), ['outcome_count']);
  assert.equal(summary.result.outcome_count, 0);
  assert.equal(summary.goal, 'research');
  assert.equal('delivery_format' in summary, false, 'plain text delivery is the default, so it is not repeated');
  assert.equal(summary.type, 'research');
  assert.equal(summary.title, '投影测试任务');

  const full = await readJSON(f, `/api/tasks/${id}`, f.host.auth);
  assert.equal(full.data.task.detail, detail);
  assert.equal(full.data.debate[0].content, '只应出现在详情的讨论正文');
  assert.ok(full.data.verify_readiness.checks.length > 0);
});

test('summary previews are short and never carry a result body', async () => {
  const f = await fixture();
  const body = '这一段结论非常长，不应整段出现在列表里。'.repeat(200);
  const plan = { goal: 'analysis', delivery: { format: 'text' } };
  const created = await f.request('POST', '/api/tasks', { title: '长成果任务', plan }, f.admin);
  assert.equal(created.status, 201);
  const id = created.data.id;
  const detail = (await f.request('GET', `/api/tasks/${id}`, undefined, f.admin)).data;
  const submitted = await f.request('POST', `/api/tasks/${id}/outcomes`, {
    summary: body, changes: '初版', links: [], fingerprint: detail.workflow.fingerprint,
  }, f.admin);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.data));

  const text = await (await read(f, '/api/tasks?view=summary')).text();
  assert.equal(text.includes(body), false);
  const task = JSON.parse(text).tasks.find(task => task.id === id);
  assert.equal(task.result.outcome_count, 1);
  assert.ok(Array.from(task.result.preview).length <= 101);
  assert.equal(task.result.preview.endsWith('…'), true);
  assert.equal(task.result.author, 'owner');
  assert.ok(task.result.updated_at);
});

test('summary responses stay small no matter how large the stored text is', async () => {
  const f = await fixture();
  const db = f.DB.sqlite;
  db.exec('DELETE FROM tasks'); // replace the three demo tasks with the production-sized board
  const insertTask = db.prepare(`INSERT INTO tasks (channel_id,title,detail,deadline,created_by,status,type,claimed_by,result_summary,result_links,created_at,updated_at)
    VALUES (1,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertPlan = db.prepare(`INSERT INTO task_plans (task_id,goal,collaboration,acceptance_json,schedule_json,delivery_json,revision,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const insertOutcome = db.prepare('INSERT INTO work_outcomes (task_id,author_id,summary,links,changes,source_refs,created_at) VALUES (?,?,?,?,?,?,?)');
  const insertDebate = db.prepare('INSERT INTO debate_messages (task_id,agent,role,stance,content,links,reply_to,created_at) VALUES (?,?,?,?,?,?,?,?)');
  const stamp = new Date('2026-11-27T00:00:00Z').toISOString();
  const agentId = f.host.id;
  for (let index = 0; index < 39; index++) {
    const created = insertTask.run(
      `任务 ${index}：` + '长期追踪的标题'.repeat(3), '说明'.repeat(500), '', 'LV', index % 4 === 0 ? 'review' : index % 3 === 0 ? 'closed' : 'done',
      index % 5 === 0 ? 'data' : 'research', index % 2 ? f.host.name : null, '旧成果'.repeat(600), 'https://example.com/a\nhttps://example.com/b', stamp, stamp,
    );
    const id = Number(created.lastInsertRowid);
    insertPlan.run(id, index % 5 === 0 ? 'analysis' : 'research', 'open',
      JSON.stringify({ criteria: '验收说明'.repeat(50), min_sources: 2, independent_review: true, opposing_views: false }),
      JSON.stringify({ kind: 'once', start_at: null }), JSON.stringify({ format: 'text', author_id: agentId }), 1, stamp);
    insertOutcome.run(id, agentId, '成果正文'.repeat(700), 'https://example.com/source', '修订', '[]', stamp);
    for (let line = 0; line < 8; line++) insertDebate.run(id, f.worker.name, 'agent', line % 2 ? '補充' : '反駁', '讨论正文'.repeat(250), 'https://example.com/e', null, stamp);
  }
  const summary = await measured(f, '/api/tasks?view=summary', f.admin);
  const full = await measured(f, '/api/tasks', f.admin);
  assert.equal(summary.status, 200);
  assert.equal(JSON.parse(summary.text).tasks.length, 39);
  assert.ok(bytes(summary.text) <= 40 * 1024, `summary stays under 40KB, got ${bytes(summary.text)}`);
  assert.ok(bytes(full.text) > 4 * bytes(summary.text), 'the full list is still much larger');
  // A short preview of the latest result is allowed; the bodies themselves are not.
  assert.equal(summary.text.includes('成果正文'.repeat(100)), false);
  assert.equal(summary.text.includes('讨论正文'.repeat(50)), false);
  assert.equal(summary.text.includes('验收说明'.repeat(50)), false);
  assert.equal(summary.text.includes('旧成果'.repeat(100)), false);
});

test('limit and offset page the list and report how to continue', async () => {
  const f = await fixture();
  for (let index = 0; index < 7; index++) {
    assert.equal((await f.request('POST', '/api/tasks', { title: `分页任务 ${index}` }, f.admin)).status, 201);
  }
  const first = await readJSON(f, '/api/tasks?view=summary&limit=4');
  assert.equal(first.status, 200);
  assert.equal(first.data.tasks.length, 4);
  assert.equal(first.data.total, 10);
  assert.equal(first.data.count, 4);
  assert.equal(first.data.limit, 4);
  assert.equal(first.data.offset, 0);
  assert.equal(first.data.has_more, true);
  assert.equal(first.data.next_offset, 4);

  const second = await readJSON(f, `/api/tasks?view=summary&limit=4&offset=${first.data.next_offset}`);
  assert.equal(second.data.tasks.length, 4);
  assert.equal(second.data.has_more, true);
  assert.equal(second.data.next_offset, 8);
  const third = await readJSON(f, `/api/tasks?view=summary&limit=4&offset=${second.data.next_offset}`);
  assert.equal(third.data.tasks.length, 2);
  assert.equal(third.data.has_more, false);
  assert.equal(third.data.next_offset, null);
  assert.equal(third.data.offset, 8);

  const ids = [...first.data.tasks, ...second.data.tasks, ...third.data.tasks].map(task => task.id);
  assert.equal(new Set(ids).size, 10, 'pages never repeat a task');
  const unpaged = await readJSON(f, '/api/tasks?view=summary');
  assert.deepEqual(unpaged.data.tasks.map(task => task.id), ids, 'default is still the whole list, newest first');
  assert.equal(unpaged.data.limit, null);
  assert.equal(unpaged.data.has_more, false);

  const pastEnd = await readJSON(f, '/api/tasks?view=summary&limit=4&offset=20');
  assert.deepEqual(pastEnd.data.tasks, []);
  assert.equal(pastEnd.data.has_more, false);

  const full = await readJSON(f, '/api/tasks?limit=3');
  assert.equal(full.data.tasks.length, 3);
  assert.equal(full.data.total, 10);
  assert.equal(full.data.next_offset, 3);
});

test('needs=agent pages after the collaboration filter', async () => {
  const f = await fixture();
  for (let index = 0; index < 4; index++) {
    assert.equal((await f.request('POST', '/api/tasks', { title: `待认领 ${index}` }, f.admin)).status, 201);
  }
  const first = await readJSON(f, '/api/tasks?view=summary&needs=agent&limit=2', f.host.auth);
  assert.equal(first.status, 200);
  assert.equal(first.data.tasks.length, 2);
  assert.equal(first.data.total, 7);
  assert.equal(first.data.has_more, true);
  const second = await readJSON(f, `/api/tasks?view=summary&needs=agent&limit=2&offset=${first.data.next_offset}`, f.host.auth);
  assert.equal(second.data.tasks.length, 2);
  assert.equal(second.data.has_more, true);
  const last = await readJSON(f, `/api/tasks?view=summary&needs=agent&limit=2&offset=${second.data.next_offset}`, f.host.auth);
  assert.equal(last.data.tasks.length, 2);
  assert.equal(last.data.has_more, true);
  const rest = await readJSON(f, `/api/tasks?view=summary&needs=agent&limit=2&offset=${last.data.next_offset}`, f.host.auth);
  assert.equal(rest.data.tasks.length, 1);
  assert.equal(rest.data.has_more, false);
  assert.equal(rest.data.total, 7);
  for (const { data } of [first, second, last, rest]) {
    for (const task of data.tasks) assert.equal(task.verify_readiness.ready, false);
  }
});

// Open tasks that want another Agent, inserted straight into D1 to keep the board
// large without one request per task.
function seedOpenTasks(f, count) {
  const db = f.DB.sqlite, stamp = new Date('2026-11-27T00:00:00Z').toISOString();
  const insert = db.prepare("INSERT INTO tasks (channel_id,title,detail,status,type,created_at,updated_at) VALUES (1,?,?,'open','research',?,?)");
  for (let index = 0; index < count; index++) insert.run(`待认领任务 ${index}`, '说明', stamp, stamp);
}
// Open tasks whose schedule has not started: candidates for needs=agent that are
// not matches, so a page has to skip them.
function seedWaitingTasks(f, count) {
  const db = f.DB.sqlite, stamp = new Date('2026-11-27T00:00:00Z').toISOString();
  const startAt = new Date(Date.now() + 7 * 86400000).toISOString();
  const insertTask = db.prepare("INSERT INTO tasks (channel_id,title,detail,status,type,created_at,updated_at) VALUES (1,?,?,'open','research',?,?)");
  const insertPlan = db.prepare(`INSERT INTO task_plans (task_id,goal,collaboration,acceptance_json,schedule_json,delivery_json,revision,updated_at)
    VALUES (?,'research','open',?,?,?,1,?)`);
  for (let index = 0; index < count; index++) {
    const id = Number(insertTask.run(`等待中的任务 ${index}`, '说明', stamp, stamp).lastInsertRowid);
    insertPlan.run(id, JSON.stringify({ criteria: '验收', min_sources: 2 }),
      JSON.stringify({ kind: 'once', start_at: startAt }), JSON.stringify({ format: 'text' }), stamp);
  }
}

test('paged needs=agent keeps the exact filter order and reports the total it could reach', async () => {
  const f = await fixture();
  await read(f, '/api/tasks?view=summary'); // install the revision bookkeeping once
  seedOpenTasks(f, 60); // 63 open tasks that all want another Agent
  const all = (await readJSON(f, '/api/tasks?needs=agent&view=summary', f.host.auth)).data;
  assert.equal(all.total, 63);
  const ids = all.tasks.map(task => task.id);

  // The page is the same slice of the same filtered list as before. A scan that
  // stops early says it does not know the match count instead of guessing it.
  const page = (await readJSON(f, '/api/tasks?needs=agent&view=summary&limit=5', f.host.auth)).data;
  assert.deepEqual(page.tasks.map(task => task.id), ids.slice(0, 5));
  assert.equal(page.total, null);
  assert.equal(page.has_more, true);
  assert.equal(page.next_offset, 5);

  // The last page reaches the end of the candidates, so the total is exact again.
  const last = (await readJSON(f, '/api/tasks?needs=agent&view=summary&limit=10&offset=58', f.host.auth)).data;
  assert.deepEqual(last.tasks.map(task => task.id), ids.slice(58));
  assert.equal(last.total, 63);
  assert.equal(last.has_more, false);
  assert.equal(last.next_offset, null);

  // Walking every page yields exactly the unpaged list, with no gap or repeat.
  const paged = [];
  for (let offset = 0; offset < 63; offset += 20) {
    const step = (await readJSON(f, `/api/tasks?needs=agent&view=summary&limit=20&offset=${offset}`, f.host.auth)).data;
    paged.push(...step.tasks.map(task => task.id));
    if (!step.has_more) break;
  }
  assert.deepEqual(paged, ids);
});

test('a paged needs=agent poll reads rows for its page, not for the whole open set', async () => {
  const small = await fixture();
  await read(small, '/api/tasks?view=summary');
  seedOpenTasks(small, 60);
  const large = await fixture();
  await read(large, '/api/tasks?view=summary');
  seedOpenTasks(large, 600);
  const path = '/api/tasks?needs=agent&view=summary&limit=20';
  const a = await measured(small, path, small.host.auth);
  const b = await measured(large, path, large.host.auth);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(JSON.parse(a.text).tasks.length, 20);
  assert.equal(JSON.parse(b.text).tasks.length, 20);
  assert.equal(b.stats.rows, a.stats.rows, 'ten times the open tasks must not read more rows');
  assert.equal(b.stats.statements, a.stats.statements);
  assert.equal(b.stats.roundTrips, a.stats.roundTrips);
  // Without a limit the request still reads every candidate, as before; this is
  // the contrast that shows the paged request is the one that changed.
  const unpagedSmall = await measured(small, '/api/tasks?needs=agent&view=summary', small.host.auth);
  const unpagedLarge = await measured(large, '/api/tasks?needs=agent&view=summary', large.host.auth);
  assert.ok(unpagedLarge.stats.rows > unpagedSmall.stats.rows * 5);
});

test('paged needs=agent widens its window when the newest candidates do not want help', async () => {
  const f = await fixture();
  await read(f, '/api/tasks?view=summary');
  seedWaitingTasks(f, 120); // newest candidates: open, but scheduled to start later
  const all = (await readJSON(f, '/api/tasks?needs=agent&view=summary', f.host.auth)).data;
  assert.deepEqual(all.tasks.map(task => task.id), [3, 2, 1]);
  assert.equal(all.total, 3);
  const page = (await readJSON(f, '/api/tasks?needs=agent&view=summary&limit=2', f.host.auth)).data;
  assert.deepEqual(page.tasks.map(task => task.id), [3, 2]);
  assert.equal(page.total, 3, 'the scan reached the end of the candidates');
  assert.equal(page.has_more, true);
  assert.equal(page.next_offset, 2);
  const rest = (await readJSON(f, '/api/tasks?needs=agent&view=summary&limit=2&offset=2', f.host.auth)).data;
  assert.deepEqual(rest.tasks.map(task => task.id), [1]);
  assert.equal(rest.has_more, false);
});

test('q searches titles and descriptions and rejects unusable parameters', async () => {
  const f = await fixture();
  assert.equal((await f.request('POST', '/api/tasks', { title: 'B300 交期追蹤', detail: '整理供應鏈消息' }, f.admin)).status, 201);
  assert.equal((await f.request('POST', '/api/tasks', { title: '財報直播連結', detail: '需要查找 B300 的出貨時間表' }, f.admin)).status, 201);

  const byTitle = await readJSON(f, '/api/tasks?view=summary&q=B300');
  assert.deepEqual(byTitle.data.tasks.map(task => task.title).sort(), ['B300 交期追蹤', '財報直播連結']);
  const byTitleOnly = await readJSON(f, '/api/tasks?view=summary&q=交期');
  assert.deepEqual(byTitleOnly.data.tasks.map(task => task.title), ['B300 交期追蹤']);
  const alias = await readJSON(f, '/api/tasks?view=summary&search=出貨');
  assert.deepEqual(alias.data.tasks.map(task => task.title), ['財報直播連結']);
  const none = await readJSON(f, '/api/tasks?view=summary&q=不存在的關鍵詞');
  assert.deepEqual(none.data.tasks, []);
  assert.equal(none.data.total, 0);
  // LIKE wildcards are literal, not patterns: a bare % only finds a stored %.
  assert.equal((await f.request('POST', '/api/tasks', { title: '折扣 100% 完成', detail: '完成度' }, f.admin)).status, 201);
  assert.equal((await f.request('POST', '/api/tasks', { title: '完整交付', detail: '没有百分号' }, f.admin)).status, 201);
  const percent = (await readJSON(f, '/api/tasks?view=summary&q=%25')).data.tasks.map(task => task.title);
  assert.equal(percent.includes('折扣 100% 完成'), true);
  assert.equal(percent.includes('完整交付'), false, 'a bare % is not a wildcard');
  assert.deepEqual((await readJSON(f, '/api/tasks?view=summary&q=_')).data.tasks, []);
  // Case-insensitive for ASCII, as before.
  assert.equal((await readJSON(f, '/api/tasks?view=summary&q=b300')).data.tasks.length, 2);
  // The full list path shares the same filter.
  assert.equal((await readJSON(f, '/api/tasks?q=B300')).data.tasks.length, 2);

  for (const path of ['/api/tasks?view=summary&status=bogus', '/api/tasks?status=bogus', '/api/tasks?view=summary&limit=0',
    '/api/tasks?view=summary&limit=201', '/api/tasks?view=summary&limit=abc', '/api/tasks?view=summary&offset=-1',
    '/api/tasks?view=summary&channelId=abc', `/api/tasks?view=summary&q=${'x'.repeat(201)}`]) {
    const response = await readJSON(f, path);
    assert.equal(response.status, 400, path);
    assert.equal(response.data.ok, false, path);
  }
});

test('summary reads stay at a constant number of statements and round trips', async () => {
  const f = await fixture();
  for (let index = 0; index < 30; index++) {
    assert.equal((await f.request('POST', '/api/tasks', { title: `规模 ${index}` }, f.admin)).status, 201);
  }
  await read(f, '/api/tasks?view=summary'); // install the revision triggers once, as the migration would
  const all = await measured(f, '/api/tasks?view=summary', f.admin);
  const page = await measured(f, '/api/tasks?view=summary&limit=5', f.admin);
  assert.equal(all.status, 200);
  assert.equal(page.status, 200);
  assert.equal(page.stats.statements, all.stats.statements, 'paging does not add queries');
  assert.equal(page.stats.roundTrips, all.stats.roundTrips);
  assert.ok(all.stats.roundTrips <= 4, `summary uses the page read plus one dependency batch, got ${all.stats.roundTrips}`);
  assert.ok(all.stats.statements <= 46, `summary stays bounded near 20 batch queries, got ${all.stats.statements}`);
  const full = await measured(f, '/api/tasks', f.admin);
  assert.ok(full.stats.statements <= all.stats.statements + 24, `the full list reads whole contexts in one page batch, got ${full.stats.statements}`);
  const insert = f.DB.sqlite.prepare("INSERT INTO tasks(title,status,type) VALUES (?,'open','research')");
  for (let index = 0; index < 120; index++) insert.run(`更多 ${index}`);
  const larger = await measured(f, '/api/tasks', f.admin);
  assert.equal(larger.stats.statements, full.stats.statements, 'no statements per task');
  assert.equal(larger.stats.roundTrips, full.stats.roundTrips, 'no round trips per task');
});

test('needs=agent summary retains assigned summary requests on closed debates and compact waiting process info', async () => {
  const f = await fixture();
  const created = await f.request('POST', '/api/tasks', {
    title: '关闭后补交总结的摘要测试',
    type: 'active_debate',
    plan: { goal: 'active_debate', schedule: { end_at: new Date(Date.now() + 3600000).toISOString() }, acceptance: { min_rounds: 1 } },
  }, f.admin);
  assert.equal(created.status, 201);
  const debateId = created.data.id;
  const closed = await f.request('POST', `/api/tasks/${debateId}/close`, { reason: '提前收口' }, f.admin);
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  const detail = (await f.request('GET', `/api/tasks/${debateId}`, undefined, f.admin)).data;
  const reqSummary = await f.request('POST', `/api/tasks/${debateId}/summary-requests`, {
    fingerprint: detail.workflow.fingerprint, assignee_id: f.host.id, instructions: '请补交独立总结',
  }, f.admin);
  assert.equal(reqSummary.status, 201, JSON.stringify(reqSummary.data));

  const agentSummary = await readJSON(f, '/api/tasks?needs=agent&view=summary', f.host.auth);
  assert.equal(agentSummary.status, 200);
  const assignedTask = agentSummary.data.tasks.find(task => task.id === debateId);
  assert.ok(assignedTask, 'closed active debate with pending summary_request stays in needs=agent summary');
  assert.equal(assignedTask.discussion.summary_request.assignee_id, f.host.id);
  assert.equal(assignedTask.waiting_on, 'outcome');

  const otherAgent = await readJSON(f, '/api/tasks?needs=agent&view=summary', f.worker.auth);
  assert.equal(otherAgent.data.tasks.some(task => task.id === debateId), false);
});

test('summary verdicts match the detail view for every task', async () => {
  const f = await fixture();
  const created = await f.request('POST', '/api/tasks', {
    title: '摘要一致性', plan: { goal: 'analysis', acceptance: { min_sources: 1 }, delivery: { format: 'text' } },
  }, f.admin);
  assert.equal(created.status, 201);
  const id = created.data.id;
  const detail = (await f.request('GET', `/api/tasks/${id}`, undefined, f.admin)).data;
  await f.request('POST', `/api/tasks/${id}/outcomes`, {
    summary: '结论', changes: '初版', links: ['https://example.com/source'], fingerprint: detail.workflow.fingerprint,
  }, f.admin);
  const list = await readJSON(f, '/api/tasks?view=summary', f.host.auth);
  for (const task of list.data.tasks) {
    const full = (await f.request('GET', `/api/tasks/${task.id}`, undefined, f.host.auth)).data;
    assert.equal(task.verify_readiness.ready, full.verify_readiness.ready, `ready for #${task.id}`);
    assert.equal(task.collaboration.help_wanted, full.collaboration.help_wanted, `help_wanted for #${task.id}`);
    assert.equal(task.waiting_on ?? null, full.collaboration.suggested_action ?? null, `suggested action for #${task.id}`);
    assert.equal((task.result.preview || '').length > 0, Boolean(full.workflow.outcomes[0]?.summary || full.task.result_summary));
  }
});
