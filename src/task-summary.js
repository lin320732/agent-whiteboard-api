import { readBatch } from './collaboration.js';
import { CONTENT_WHITESPACE } from './active-debate.js';
import {processBundleSQL,parseProcessBundle} from './task-process.js';
import {taskScopeIds} from './sql-scope.js';

// List-view fields only. Detail stays on GET /api/tasks/:id; the list never ships
// discussion text, result bodies, acceptance checks or source links.
export const PREVIEW_CHARS = 80;
export const REASON_CHARS = 120;
export const TASK_STATUSES = ['open', 'in_progress', 'review', 'proposed', 'done', 'closed'];
export const MAX_PAGE_SIZE = 200;
const MAX_QUERY_CHARS = 200;

export class ListQueryError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

function integer(name, value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value == null || value === '') return null;
  if (!/^\d+$/.test(value)) throw new ListQueryError(`${name} 須為整數`);
  const number = Number(value);
  if (number < min || number > max) throw new ListQueryError(`${name} 須介於 ${min}–${max}`);
  return number;
}

// status/channelId/needs keep their old meaning; limit/offset default to a full
// list so existing callers are unaffected. q (alias search) matches title/detail.
export function readTaskListQuery(url) {
  const params = url.searchParams;
  const status = params.get('status') || '';
  if (status && !TASK_STATUSES.includes(status))
    throw new ListQueryError(`status 須為 ${TASK_STATUSES.join(' / ')}；收到 ${String(status).slice(0, 40)}`);
  const needs = params.get('needs') || '';
  const channelId = params.get('channelId') || '';
  if (channelId && !/^\d+$/.test(channelId)) throw new ListQueryError('channelId 須為整數');
  const rawQuery = params.get('q') ?? params.get('search') ?? '';
  if (rawQuery.length > MAX_QUERY_CHARS) throw new ListQueryError(`q 最多 ${MAX_QUERY_CHARS} 個字`);
  const limit = integer('limit', params.get('limit'), { min: 1, max: MAX_PAGE_SIZE });
  const offset = integer('offset', params.get('offset'), { min: 0, max: 1000000 }) || 0;
  return { status, channelId, needs, q: rawQuery.trim(), limit, offset };
}

// Escape LIKE wildcards so a literal % or _ searches for itself.
const likePattern = value => `%${value.replace(/[\\%_]/g, character => `\\${character}`)}%`;

export function taskListWhere(query, principal = null) {
  let sql = 'WHERE 1=1';
  const args = [];
  if (query.status) { sql += ' AND status=?'; args.push(query.status); }
  if (query.channelId) { sql += ' AND channel_id=?'; args.push(Number(query.channelId)); }
  if (query.needs === 'agent') {
    sql += " AND (status IN ('open','in_progress','review') OR EXISTS(SELECT 1 FROM discussion_summary_requests r WHERE r.task_id=tasks.id AND r.state='pending' AND r.assignee_id=?))";
    args.push(principal?.id || 0);
  }
  if (query.q) {
    const pattern = likePattern(query.q);
    sql += " AND (title LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')";
    args.push(pattern, pattern);
  }
  return { sql, args };
}

function byTask(rows, key = 'task_id') {
  const grouped = new Map();
  for (const row of rows) {
    const id = row[key];
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(row);
  }
  return id => grouped.get(id) || [];
}

// Columns the list projection actually reads. Large bodies (task detail, issue
// text beyond the review fingerprint, report files) stay out of this snapshot.
const TASK_COLUMNS = 'id,channel_id,title,status,type,created_by,proposed_by,claimed_by,deadline,result_summary,result_links,created_at,updated_at';
const OUTCOME_COLUMNS = `o.id,o.task_id,o.author_id,o.created_at,o.links,o.source_refs,substr(o.summary,1,${PREVIEW_CHARS + 1}) AS summary`;
const ISSUE_COLUMNS = 'id,task_id,author_id,challenge_id,severity,state,text,response,evidence,responder_id,resolver_id,revision';

// Read the selected tasks first, then their summary dependencies in one batch keyed by
// the page ids. Every dependency used to repeat `task_id IN (SELECT id FROM tasks ...)`,
// which scanned the filtered task set once per statement (17 times on a page); scoping
// every dependency to the page's own id list makes the snapshot follow the page size
// instead of the board size. Queries and round trips stay constant in the task count.
export async function readTaskSummaryData(db, query, at, principal = null) {
  const { sql: where, args } = taskListWhere(query, principal);
  const pageArgs = query.limit == null ? [] : [query.limit, query.offset];
  const whereArgs = [...args, ...pageArgs];
  const pageSql = `SELECT ${TASK_COLUMNS} FROM tasks ${where} ORDER BY id DESC${query.limit == null ? '' : ' LIMIT ? OFFSET ?'}`;
  const [tasks, totals, people, revisionRows] = await readBatch(db, [
    [pageSql, ...whereArgs],
    [`SELECT COUNT(*) AS total FROM tasks ${where}`, ...args],
    ['SELECT p.id,p.name AS actor,COALESCE(l.display_name,p.name) AS name,p.active,p.kind,l.display_name FROM principals p LEFT JOIN principal_labels l ON l.principal_id=p.id'],
    ['SELECT revision FROM board_task_revision WHERE id=1'],
  ]);
  const total = Number(totals[0]?.total || 0), revision = revisionRows[0]?.revision;
  if (!tasks.length) return { tasks, total, people, contexts: new Map(), workflows: new Map(), revision };

  // The page ids are the scope for every dependency: no dependency re-filters tasks.
  const { sql: scope, args: scopeArgs } = taskScopeIds(tasks.map(task => task.id));
  const selected = `task_id IN (${scope})`;
  const latestOutcome = '(SELECT id FROM work_outcomes WHERE task_id=t.id ORDER BY id DESC LIMIT 1)';
  const queries = [
    [`SELECT id,task_id,agent FROM challenges WHERE ${selected} ORDER BY id`, ...scopeArgs],
    [`SELECT task_id,agent,links FROM supplements WHERE ${selected} ORDER BY id`, ...scopeArgs],
    [`SELECT DISTINCT d.task_id,d.agent,d.role,d.stance FROM debate_messages d JOIN tasks t ON t.id=d.task_id
      WHERE d.${selected} AND COALESCE(t.type,'')<>'active_debate' AND t.status NOT IN ('done','closed') ORDER BY d.id`, ...scopeArgs],
    [`SELECT task_id,agent FROM events WHERE ${selected} AND type IN ('claim','result','challenge','supplement')`, ...scopeArgs],
    [`SELECT * FROM task_workflows WHERE ${selected}`, ...scopeArgs],
    [`SELECT ${ISSUE_COLUMNS} FROM work_issues WHERE ${selected} ORDER BY id`, ...scopeArgs],
    [`SELECT task_id,state FROM work_subtasks WHERE ${selected}`, ...scopeArgs],
    [`SELECT ${OUTCOME_COLUMNS} FROM tasks t JOIN work_outcomes o ON o.id=${latestOutcome} WHERE t.id IN (${scope}) ORDER BY o.id DESC`, ...scopeArgs],
    [`SELECT task_id,COUNT(*) AS outcomes FROM work_outcomes WHERE ${selected} GROUP BY task_id`, ...scopeArgs],
    [`SELECT task_id,reviewer_id,fingerprint FROM work_reviews WHERE ${selected} ORDER BY id DESC`, ...scopeArgs],
    [`SELECT d.outcome_id,t.id AS summary_task_id,d.report_json FROM tasks t JOIN work_deliveries d ON d.outcome_id=${latestOutcome}
      WHERE t.id IN (${scope})`, ...scopeArgs],
    [`SELECT * FROM task_plans WHERE ${selected}`, ...scopeArgs],
    // Tally fields only: no message body, no per-message author join and no
    // per-message reply-target subquery. Authors come from the people snapshot
    // (canonicalDebateAuthors), reply targets from the one batch below.
    [`SELECT d.task_id,d.id,d.agent,d.role,d.stance,d.reply_to,d.created_at,TRIM(d.content,?)<>'' AS has_content
      FROM tasks t JOIN task_plans p ON p.task_id=t.id AND p.goal='active_debate'
      LEFT JOIN discussion_controls c ON c.task_id=t.id
      JOIN debate_messages d ON d.task_id=t.id
      WHERE t.id IN (${scope}) AND t.status<>'proposed'
        AND (t.status IN ('done','closed') OR c.task_id IS NOT NULL OR julianday(json_extract(p.schedule_json,'$.end_at'))<=julianday(?)) ORDER BY d.id`,
      CONTENT_WHITESPACE, ...scopeArgs, new Date(at).toISOString()],
    [`SELECT task_id,message_id,target_id FROM discussion_reply_targets WHERE ${selected} ORDER BY message_id,target_id`, ...scopeArgs],
    [`SELECT * FROM discussion_controls WHERE ${selected}`, ...scopeArgs],
    [`SELECT * FROM discussion_summary_requests WHERE ${selected} ORDER BY id DESC`, ...scopeArgs],
    [processBundleSQL(scope, true), ...scopeArgs],
  ];
  const [challenges, supplements, debate, events, profiles, issues, subtasks, outcomes, outcomeCounts, reviews, deliveries, plans, discussion, targets, controls, requests, processes] = await readBatch(db, queries);
  const processData = new Map(processes.map(row => [row.task_id, parseProcessBundle(row)]));
  const replyTargetsByMessage = new Map();
  for (const row of targets) {
    const key = `${row.task_id}:${row.message_id}`;
    if (!replyTargetsByMessage.has(key)) replyTargetsByMessage.set(key, []);
    replyTargetsByMessage.get(key).push(row.target_id);
  }
  for (const row of discussion) row.reply_to_ids = replyTargetsByMessage.get(`${row.task_id}:${row.id}`) || [];
  // The people snapshot names every speaker whose name-and-kind identifies exactly one
  // account; canonicalDebateAuthors fills those in. A name shared by two accounts is
  // the one case where only the recorded author row can say which one spoke, so ask
  // for it — and only for those accounts. A board without duplicate names reads
  // nothing extra here.
  const idsByKey = new Map();
  for (const person of people) {
    const key = `${person.kind}:${person.actor}`;
    if (!idsByKey.has(key)) idsByKey.set(key, []);
    idsByKey.get(key).push(person.id);
  }
  const ambiguousIds = [...idsByKey.values()].filter(ids => ids.length > 1).flat();
  if (ambiguousIds.length) {
    const recorded = await readBatch(db, ambiguousIds.map(authorId => [
      `SELECT task_id,message_id,author_id FROM active_debate_messages WHERE ${selected} AND author_id=?`, ...scopeArgs, authorId,
    ]));
    const recordedAuthors = new Map();
    for (const rows of recorded) for (const row of rows) recordedAuthors.set(`${row.task_id}:${row.message_id}`, row.author_id);
    for (const row of discussion) row.author_id = recordedAuthors.get(`${row.task_id}:${row.id}`) ?? row.author_id;
  }
  const groups = [challenges, supplements, debate, events, profiles, issues, subtasks, outcomes, reviews, plans, discussion, controls, requests].map(rows => byTask(rows));
  const deliveryRows = byTask(deliveries, 'summary_task_id');
  const outcomeCountByTask = new Map(outcomeCounts.map(row => [row.task_id, row.outcomes]));
  const contexts = new Map(), workflows = new Map();
  for (const task of tasks) {
    const [taskChallenges, taskSupplements, taskDebate, taskEvents, taskProfiles, taskIssues, taskSubtasks, taskOutcomes, taskReviews, taskPlans, taskDiscussion, taskControls, taskRequests] = groups.map(rows => rows(task.id));
    contexts.set(task.id, { task, challenges: taskChallenges, supplements: taskSupplements, debate: taskDebate, eventAgents: taskEvents.map(row => row.agent), forceApprovals: [] });
    workflows.set(task.id, {
      rows: [taskProfiles, taskIssues, taskSubtasks, taskOutcomes, taskReviews, deliveryRows(task.id)],
      planRow: taskPlans[0] || null,
      discussionMessages: taskDiscussion,
      discussionWorkflow: [taskControls, taskRequests],
      processData: processData.get(task.id),
      outcomeCount: outcomeCountByTask.get(task.id) || 0,
    });
  }
  return { tasks, total, people, contexts, workflows, revision };
}

const clamp = (value, max = PREVIEW_CHARS) => {
  const characters = Array.from(String(value || ''));
  return characters.length > max ? `${characters.slice(0, max).join('')}…` : characters.join('');
};

// Keep the list to what a browser list or an agent poll needs: identity, state,
// schedule, ownership, one short result preview and the "what next" judgement.
export function projectTaskSummary(task) {
  const preview = clamp(task.outcome_preview?.summary || task.result_summary || '');
  const report = task.report ? { revision: task.report.revision, title: task.report.title, url: task.report.url } : null;
  const reason = clamp(task.collaboration?.reason, REASON_CHARS);
  const start = task.plan?.schedule?.start_at || null, end = task.plan?.schedule?.end_at || null;
  const waitingOn = task.collaboration?.suggested_action || null;
  const summaryRequest = task.discussion?.summary_request ? {
    id: task.discussion.summary_request.id,
    kind: task.discussion.summary_request.kind,
    assignee_id: task.discussion.summary_request.assignee_id,
    assignee: task.discussion.summary_request.assignee,
    state: task.discussion.summary_request.state,
  } : null;
  const processSummary = task.process && (task.process.waiting || task.process.reviewer || task.process.full_reviewed) ? {
    waiting: !!task.process.waiting,
    ...(task.process.missing_information?.length ? { missing_information: task.process.missing_information } : {}),
    ...(task.process.reviewer ? { reviewer: task.process.reviewer } : {}),
    ...(task.process.reviewer_id ? { reviewer_id: task.process.reviewer_id } : {}),
    ...(task.process.full_reviewed ? { full_reviewed: true } : {}),
  } : null;
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    type: task.type,
    goal: task.goal || task.plan?.goal || null,
    ...((task.plan?.delivery?.format || 'text') !== 'text' ? { delivery_format: task.plan.delivery.format } : {}),
    channel_id: task.channel_id,
    ...(task.deadline ? { deadline: task.deadline } : {}),
    ...(start ? { start_at: start } : {}),
    ...(end ? { end_at: end } : {}),
    created_by: task.created_by || '',
    ...(task.proposed_by ? { proposed_by: task.proposed_by } : {}),
    ...(task.claimed_by ? { claimed_by: task.claimed_by } : {}),
    ...(task.host ? { host: task.host } : {}),
    created_at: task.created_at,
    updated_at: task.updated_at,
    result: {
      outcome_count: task.outcome_count || 0,
      ...(preview ? { preview } : {}),
      ...(task.outcome_preview?.author ? { author: task.outcome_preview.author } : {}),
      ...(task.outcome_preview?.updated_at ? { updated_at: task.outcome_preview.updated_at } : {}),
      ...(report ? { report } : {}),
    },
    verify_readiness: { ready: !!task.verify_readiness?.ready },
    collaboration: { help_wanted: !!task.collaboration?.help_wanted, ...(reason ? { reason } : {}) },
    ...(waitingOn ? { waiting_on: waitingOn } : {}),
    ...(task.discussion ? {
      discussion: {
        phase: task.discussion.phase,
        ...(task.discussion.phase === 'ended' ? { participation_sufficient: !!task.discussion.participation_sufficient } : {}),
        ...(summaryRequest ? { summary_request: summaryRequest } : {}),
      },
    } : {}),
    ...(processSummary ? { process: processSummary } : {}),
  };
}
