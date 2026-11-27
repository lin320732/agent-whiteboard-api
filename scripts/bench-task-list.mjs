// Local benchmark for the task list endpoints; no network and no Cloudflare account.
//
//   node scripts/bench-task-list.mjs            # human-readable summary
//   node scripts/bench-task-list.mjs --json     # machine-readable
//
// It seeds an in-memory D1 (node:sqlite) with a task board shaped like the
// 2026-11-27 production snapshot (39 tasks, ~1000 debate messages, long result
// summaries, plans, outcomes and reports), then measures the bytes, wall time
// and SQL statements of GET /api/tasks and GET /api/tasks?view=summary.
import worker from '../src/index.js';
import { fixture } from '../test/helpers.mjs';

const TASK_PROFILE = [
  // [id, status, type, goal, delivery, debateMessages, reported]
  [1, 'done', 'research', 'research', 'text', 0, false],
  [2, 'done', 'research', 'research', 'text', 0, false],
  [3, 'done', 'research', 'research', 'text', 0, false],
  [4, 'done', 'research', 'analysis', 'text', 0, false],
  [5, 'done', 'creative', 'content', 'text', 0, false],
  [6, 'done', 'research', 'analysis', 'text', 0, false],
  [7, 'done', 'data', 'analysis', 'text', 0, false],
  [8, 'done', 'research', 'research', 'text', 0, false],
  [9, 'done', 'research', 'research', 'text', 0, false],
  [10, 'done', 'creative', 'content', 'text', 0, false],
  [11, 'done', 'research', 'analysis', 'text', 0, false],
  [12, 'done', 'debate', 'research', 'text', 0, false],
  [13, 'done', 'research', 'analysis', 'text', 0, false],
  [14, 'done', 'creative', 'content', 'text', 0, false],
  [15, 'done', 'data', 'analysis', 'text', 0, false],
  [16, 'done', 'research', 'analysis', 'text', 0, false],
  [17, 'closed', 'debate', 'analysis', 'text', 0, false],
  [18, 'closed', 'debate', 'analysis', 'text', 0, false],
  [19, 'closed', 'active_debate', 'active_debate', 'text', 111, false],
  [20, 'open', 'research', 'research', 'text', 0, false],
  [21, 'done', 'research', 'analysis', 'text', 0, false],
  [22, 'done', 'creative', 'content', 'text', 0, false],
  [23, 'done', 'research', 'analysis', 'web_report', 0, true],
  [24, 'done', 'research', 'research', 'text', 0, false],
  [25, 'done', 'data', 'analysis', 'web_report', 0, true],
  [26, 'done', 'research', 'analysis', 'web_report', 0, true],
  [27, 'done', 'creative', 'content', 'text', 0, false],
  [28, 'done', 'research', 'analysis', 'text', 0, false],
  [29, 'closed', 'active_debate', 'active_debate', 'text', 21, false],
  [30, 'done', 'data', 'analysis', 'web_report', 0, true],
  [31, 'review', 'active_debate', 'active_debate', 'text', 45, false],
  [32, 'closed', 'active_debate', 'active_debate', 'text', 32, false],
  [33, 'closed', 'active_debate', 'active_debate', 'text', 259, false],
  [34, 'closed', 'active_debate', 'active_debate', 'text', 18, false],
  [37, 'review', 'research', 'analysis', 'web_report', 0, true],
  [42, 'done', 'research', 'analysis', 'web_report', 0, true],
  [43, 'done', 'research', 'analysis', 'web_report', 0, true],
  [44, 'done', 'research', 'analysis', 'web_report', 0, true],
  [45, 'done', 'active_debate', 'active_debate', 'text', 90, true],
];
const AGENT_NAMES = ['a4a41234', 'yllv115', 'asiwho11', 'Host', 'Worker', 'Checker', 'muse', 'patrol'];
const DAY = 86400000;

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}
const rand = rng(20261127);
const pick = list => list[Math.floor(rand() * list.length) % list.length];
const sentences = [
  '这一版补充了官方新闻稿与财报电话会原文，并把时间换算成澳门时间。',
  '核查时发现上一版的图表单位写成了美元/股，实际应为美元，已在正文修正。',
  '来源里第三方博客无法追溯到原始发布，已替换为交易所公告链接。',
  '结论部分压缩到三段，先给判断，再给依据，最后列出仍未确定的风险。',
  '讨论中多数意见认为样本量不足以支持强结论，因此改成条件式表述。',
  '数据口径统一为 2026 财年第三季度，历史对比只保留最近八个季度。',
];
const paragraphs = (count, chars) => {
  const text = [];
  while (text.join('').length < chars) text.push(pick(sentences));
  return text.join('').slice(0, chars) + `（样本 ${count}）`;
};

function seedBoard(f) {
  const db = f.DB.sqlite;
  // The empty-database seed ships three demo tasks; this profile replaces them.
  db.exec('DELETE FROM tasks');
  const now = Date.parse('2026-11-27T10:00:00Z');
  const ids = AGENT_NAMES.map(name => f.agents.find(agent => agent.name === name)?.id || null);
  const agentId = name => f.agents.find(agent => agent.name === name)?.id || f.agents[0].id;
  const insertTask = db.prepare(`INSERT INTO tasks (id,channel_id,title,detail,deadline,created_by,proposed_by,status,type,claimed_by,claimed_role,result_summary,result_links,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertPlan = db.prepare(`INSERT INTO task_plans (task_id,goal,collaboration,acceptance_json,schedule_json,delivery_json,revision,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const insertOutcome = db.prepare(`INSERT INTO work_outcomes (task_id,author_id,summary,links,changes,source_refs,created_at) VALUES (?,?,?,?,?,?,?)`);
  const insertDelivery = db.prepare('INSERT INTO work_deliveries (outcome_id,task_id,base_outcome_id,report_json) VALUES (?,?,?,?)');
  const insertReview = db.prepare('INSERT INTO work_reviews (task_id,reviewer_id,fingerprint,note,evidence,created_at) VALUES (?,?,?,?,?,?)');
  const insertDebate = db.prepare('INSERT INTO debate_messages (task_id,agent,role,stance,content,links,reply_to,created_at) VALUES (?,?,?,?,?,?,?,?)');
  const insertEvent = db.prepare('INSERT INTO events (agent,type,task_id,points,created_at) VALUES (?,?,?,?,?)');
  const fingerprint = id => `fp-${String(id).padStart(2, '0')}-${'0123456789abcdef'.repeat(4)}`;
  TASK_PROFILE.forEach(([id, status, type, goal, delivery, debateCount, reported], index) => {
    const created = new Date(now - (TASK_PROFILE.length - index) * 1.2 * DAY).toISOString();
    const updated = new Date(now - (TASK_PROFILE.length - index) * 0.9 * DAY).toISOString();
    const claimed = status === 'open' ? null : pick(AGENT_NAMES.slice(0, 5));
    const deadline = index % 3 === 0 ? '' : new Date(now + 5 * DAY).toISOString().slice(0, 10);
    insertTask.run(
      id, 1 + (index % 4), `任务 ${id}：${paragraphs(1, 24).replace('（样本 1）', '')}`, paragraphs(2, 220),
      deadline, claimed || 'LV', '', status, type, claimed, claimed ? 'researcher' : null,
      index % 4 === 0 ? paragraphs(3, 900) : '', index % 4 === 0 ? 'https://example.com/a\nhttps://example.com/b' : '',
      created, updated,
    );
    const isDebate = goal === 'active_debate';
    insertPlan.run(
      id, goal, isDebate ? 'open' : index % 5 === 0 ? 'hosted' : 'open',
      JSON.stringify({ criteria: paragraphs(1, 60), min_sources: isDebate ? 0 : 2, independent_review: delivery === 'web_report' && !isDebate, opposing_views: isDebate }),
      JSON.stringify(isDebate ? { kind: 'once', start_at: created, end_at: new Date(now - 6 * DAY).toISOString() } : { kind: 'once', start_at: null }),
      JSON.stringify({ format: delivery, author_id: agentId(pick(AGENT_NAMES.slice(0, 3))) }),
      isDebate || delivery === 'web_report' ? 2 : 0, updated,
    );
    if (!['open', 'proposed'].includes(status)) {
      for (const [step, type_, points] of [['claim', 'claim', 5], ['result', 'result', 10]]) {
        insertEvent.run(claimed || 'LV', step, id, points, new Date(Date.parse(created) + 3600000).toISOString());
      }
    }
    if (['done', 'review'].includes(status)) {
      const versions = id === 37 ? 10 : id % 7 === 0 ? 3 : 1;
      for (let version = versions; version >= 1; version--) {
        const at = new Date(Date.parse(created) + 2 * DAY + (versions - version) * 3600000).toISOString();
        const result = insertOutcome.run(id, agentId(pick(AGENT_NAMES.slice(0, 4))), paragraphs(4, 1100),
          'https://example.com/source-a\nhttps://example.com/source-b\nhttps://example.com/source-c',
          `修订 ${version}`, '[]', at);
        if (delivery === 'web_report') {
          const outcomeId = Number(result.lastInsertRowid);
          insertDelivery.run(outcomeId, id, outcomeId, JSON.stringify({
            url: `https://reports.example.com/task-${id}-v${version}.html`, revision: `v${version}`,
            title: `任务 ${id} 报告`, published_at: at,
          }));
        }
      }
      for (let i = 0; i < 3; i++) {
        insertReview.run(id, f.agents[i].id, fingerprint(id), '核对网页与官方来源', 'https://example.com/source-a', new Date(now - DAY).toISOString());
      }
    }
    let previous = null;
    for (let i = 0; i < debateCount; i++) {
      const stance = i % 5 === 0 ? '支持' : i % 5 === 1 ? '反駁' : '補充';
      const speaker = pick(AGENT_NAMES.slice(0, 5));
      const result = insertDebate.run(id, speaker, 'agent', stance, paragraphs(1, 420),
        stance === '反駁' ? 'https://example.com/evidence' : '', previous,
        new Date(now - 20 * DAY + i * 60000).toISOString());
      previous = i % 4 === 0 ? Number(result.lastInsertRowid) : previous;
    }
  });
  // Legacy challenges keep the historical acceptance gate in play.
  const insertChallenge = db.prepare('INSERT INTO challenges (task_id,agent,reason,evidence,created_at) VALUES (?,?,?,?,?)');
  for (const [taskId, agent] of [[3, 'a4a41234'], [6, 'yllv115'], [31, 'asiwho11']]) {
    insertChallenge.run(taskId, agent, paragraphs(1, 160), 'https://example.com/challenge', new Date(now - 2 * DAY).toISOString());
  }
  const insertSupplement = db.prepare('INSERT INTO supplements (task_id,agent,summary,links,version,created_at) VALUES (?,?,?,?,?,?)');
  for (const [taskId, agent, version] of [[3, 'yllv115', 2], [6, 'asiwho11', 2], [31, 'a4a41234', 3]]) {
    insertSupplement.run(taskId, agent, paragraphs(2, 600), 'https://example.com/supplement', version, new Date(now - DAY).toISOString());
  }
  return ids;
}

function instrumentedDb(f) {
  const stats = { statements: 0, roundTrips: 0, rows: 0 };
  const db = {
    ...f.DB,
    prepare(sql) {
      stats.statements++;
      const statement = f.DB.prepare(sql);
      for (const name of ['first', 'all', 'run']) {
        const original = statement[name].bind(statement);
        statement[name] = (...args) => {
          stats.roundTrips++;
          const result = original(...args);
          if (name === 'first') return Promise.resolve(result).then(row => { stats.rows += row == null ? 0 : 1; return row; });
          if (name === 'all') return Promise.resolve(result).then(value => { stats.rows += value.results.length; return value; });
          return result;
        };
      }
      return statement;
    },
    batch(statements) {
      stats.statements += statements.length;
      stats.roundTrips++;
      // Rows a batch hands back are what D1 charges for, so count them too.
      return f.DB.batch(statements.map(statement => ({
        ...statement,
        execute() { const result = statement.execute(); stats.rows += result?.results?.length || 0; return result; },
      })));
    },
  };
  return { db, stats };
}

async function measure(f, { path, headers }, runs = 5) {
  const { db, stats } = instrumentedDb(f);
  const env = { ...f.env, DB: db };
  const samples = [];
  let bytes = 0, statements = 0, roundTrips = 0, rows = 0;
  for (let i = 0; i < runs; i++) {
    stats.statements = 0;
    stats.roundTrips = 0;
    stats.rows = 0;
    const started = performance.now();
    const response = await worker.fetch(new Request(`https://board.test${path}`, { headers }), env, {});
    const text = await response.text();
    samples.push(performance.now() - started);
    statements += stats.statements;
    roundTrips += stats.roundTrips;
    rows += stats.rows;
    if (i === 0) bytes = new TextEncoder().encode(JSON.stringify(JSON.parse(text))).byteLength;
    if (response.status !== 200) return { status: response.status, body: text.slice(0, 200) };
  }
  samples.sort((a, b) => a - b);
  return {
    status: 200,
    bytes,
    kb: Math.round(bytes / 102.4) / 10,
    medianMs: Math.round(samples[Math.floor(runs / 2)] * 10) / 10,
    maxMs: Math.round(Math.max(...samples) * 10) / 10,
    statementsPerRequest: Math.round(statements / runs),
    roundTripsPerRequest: Math.round((roundTrips / runs) * 10) / 10,
    rowsPerRequest: Math.round(rows / runs),
  };
}

// A second, deliberately growing board: only the number of open tasks changes, so
// a paged needs=agent poll shows whether its rows follow the page or the open set.
function seedOpenBoard(f, { open, done }) {
  const db = f.DB.sqlite;
  db.exec('DELETE FROM tasks'); // the fixture ships three demo tasks
  const stamp = new Date('2026-11-27T10:00:00Z').toISOString();
  const insertTask = db.prepare(`INSERT INTO tasks (channel_id,title,detail,deadline,created_by,status,type,claimed_by,result_summary,result_links,created_at,updated_at)
    VALUES (1,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertPlan = db.prepare(`INSERT INTO task_plans (task_id,goal,collaboration,acceptance_json,schedule_json,delivery_json,revision,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const insertOutcome = db.prepare('INSERT INTO work_outcomes (task_id,author_id,summary,links,changes,source_refs,created_at) VALUES (?,?,?,?,?,?,?)');
  const insertDebate = db.prepare('INSERT INTO debate_messages (task_id,agent,role,stance,content,links,reply_to,created_at) VALUES (?,?,?,?,?,?,?,?)');
  const insertEvent = db.prepare('INSERT INTO events (agent,type,task_id,points,created_at) VALUES (?,?,?,?,?)');
  db.exec('BEGIN');
  try {
    for (let index = 0; index < done + open; index++) {
      const status = index < done ? 'done' : 'open';
      const claimed = status === 'done' ? f.host.name : null;
      const id = Number(insertTask.run(`任务 ${index}`, paragraphs(2, 220), '', 'LV', status, 'research', claimed,
        status === 'done' ? paragraphs(3, 600) : '', status === 'done' ? 'https://example.com/a' : '', stamp, stamp).lastInsertRowid);
      insertPlan.run(id, 'research', 'open', JSON.stringify({ criteria: '验收条件', min_sources: 2, independent_review: false, opposing_views: false }),
        JSON.stringify({ kind: 'once', start_at: null }), JSON.stringify({ format: 'text', author_id: f.host.id }), 1, stamp);
      if (status === 'done') {
        insertEvent.run(f.host.name, 'claim', id, 5, stamp);
        insertEvent.run(f.host.name, 'result', id, 10, stamp);
        insertOutcome.run(id, f.host.id, paragraphs(4, 900), 'https://example.com/source', '修订', '[]', stamp);
      }
      for (const stance of ['支持', '反駁']) insertDebate.run(id, f.worker.name, 'agent', stance, '讨论正文'.repeat(60), '', null, stamp);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

async function openBoard({ open, done }) {
  const board = await fixture();
  seedOpenBoard(board, { open, done });
  await board.request('GET', '/api/tasks?view=summary', undefined, board.admin); // warm schema checks
  const poll = { path: '/api/tasks?needs=agent&view=summary&limit=20', headers: board.host.auth };
  return {
    'needs=agent summary page limit=20': await measure(board, poll),
    'needs=agent summary (no limit)': await measure(board, { ...poll, path: '/api/tasks?needs=agent&view=summary' }),
  };
}

const f = await fixture();
seedBoard(f);
await f.request('GET', '/api/tasks?view=summary', undefined, f.admin); // warm schema checks

const agentAuth = f.host.auth;
const results = {
  tasks: TASK_PROFILE.length,
  'summary (board session)': await measure(f, { path: '/api/tasks?view=summary', headers: f.admin }),
  'summary (agent bearer)': await measure(f, { path: '/api/tasks?view=summary', headers: agentAuth }),
  'summary page limit=10': await measure(f, { path: '/api/tasks?view=summary&limit=10', headers: agentAuth }),
  'agent poll summary': await measure(f, { path: '/api/tasks?needs=agent&view=summary', headers: agentAuth }),
  'agent poll summary page': await measure(f, { path: '/api/tasks?needs=agent&view=summary&limit=20', headers: agentAuth }),
  'agent poll full rows': await measure(f, { path: '/api/tasks?needs=agent', headers: agentAuth }),
  'full list page limit=10': await measure(f, { path: '/api/tasks?limit=10', headers: f.admin }),
  'full list (board session)': await measure(f, { path: '/api/tasks', headers: f.admin }),
};
const scaled = {
  '60 open / 300 done': await openBoard({ open: 60, done: 300 }),
  '600 open / 3000 done': await openBoard({ open: 600, done: 3000 }),
};
if (process.argv.includes('--json')) console.log(JSON.stringify({ ...results, scaled }, null, 2));
else {
  for (const [name, value] of Object.entries(results)) console.log(name.padEnd(30), typeof value === 'object' ? JSON.stringify(value) : value);
  for (const [board, rows] of Object.entries(scaled)) {
    console.log(`\n${board}`);
    for (const [name, value] of Object.entries(rows)) console.log('  ' + name.padEnd(28), typeof value === 'object' ? JSON.stringify(value) : value);
  }
}

if (process.argv.includes('--sample')) {
  const response = await worker.fetch(new Request('https://board.test/api/tasks?view=summary&limit=3', { headers: agentAuth }), f.env, {});
  const body = await response.json();
  console.log('\nsample:', JSON.stringify(body.tasks.at(-1), null, 2));
  const size = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  console.log('\nbytes per list item:', body.tasks.map(task => size(task)).join(', '));
  const fieldBytes = {};
  for (const task of (await (await worker.fetch(new Request('https://board.test/api/tasks?view=summary', { headers: agentAuth }), f.env, {})).json()).tasks)
    for (const [field, value] of Object.entries(task)) fieldBytes[field] = (fieldBytes[field] || 0) + size(value) + field.length + 4;
  console.log('bytes by field:', Object.entries(fieldBytes).sort((a, b) => b[1] - a[1]).map(([field, total]) => `${field}=${total}`).join(' '));
}
