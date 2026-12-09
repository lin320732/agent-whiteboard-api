import { hashSecret, originAllowed, permit } from './auth.js';
import { GUIDE_DISCOVERY } from './agent-guide.js';
import { readPlan, planFromRow, normalizePlan, savePlan, scheduleState, normalizeReport, validatePlanAgents, workflowUpsert } from './task-plan.js';
import { readTaskActivity } from './task-activity.js';
import { isActiveDebate, discussionContext, debateTurn, debateMessages, DEBATE_POLL_SECONDS, CONTENT_WHITESPACE, DISCUSSION_WRITING_HINT, DISCUSSION_REPLY_HINT, validateSummaryReferences, validateDebateReferences } from './active-debate.js';
import { storeUploadedFile } from './files.js';
import { listPendingDirectivesForAgent } from './agent-directives.js';
import { recordInboxFetch } from './agent-inbox.js';
import { ensureBoardTaskRevision } from './task-board-revision.js';
import { SUMMARY_BODY_HINT, validateSummaryBody } from './discussion-workflow.js';
import { taskScopeIds } from './sql-scope.js';
import {readProcessBundle,processBundleSQL,parseProcessBundle,applyIssueFlow,processContext,processInsert,taskSnapshotGuard,ProcessError,updateProcess,scopedReview,createProcessIssue,mergeProcessIssue,assignIssueReviewer,respondProcessIssues,decideProcessIssue,normalDiscussionTurn} from './task-process.js';

export class WorkError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
export const fail = (message, status = 400) => { throw new WorkError(message, status); };
export const answer = (data, status = 200) => new Response(JSON.stringify({ok:true,...data}), {status,headers:{'Content-Type':'application/json','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}});
// The validator's representation/algorithm version. Bump it whenever the meaning of a
// validator changes: which fields it covers, how the expiry is derived, what the prefix
// encodes. Every list and mailbox validator embeds it, so a tag signed by an older
// algorithm stops matching after a deploy instead of being trusted as current — the
// price of a bump is one extra 200 per client that already held the old tag. Bumping
// this single constant is the whole upgrade path; nothing else needs to remember.
export const VALIDATOR_VERSION = 2;
// `<kind>-v<version>-<identity>-<filters>-<revision>-`; the caller appends the expiry.
export function validatorPrefix(kind, parts) {
  return `"${kind}-v${VALIDATOR_VERSION}-${parts.join('-')}-`;
}
// A list validator is `<prefix><expiry>"`; expiry is the earliest timestamp at which
// the body can change without a write ("0" = no scheduled change). GET validators are
// compared weakly, because compression at the edge can turn one into W/"...".
// `*` is the RFC 9110 "any current representation" form: it matches without a stored
// validator, so it answers 304 too. The reply then carries no ETag, because producing
// the current one would mean rebuilding the very body the caller just skipped.
export function conditionalMatch(request, prefix, at = Date.now()) {
  let wildcard = false;
  const matched = (request.headers.get('If-None-Match') || '').split(',').map(value => value.trim().replace(/^W\//, ''))
    .find(value => {
      if (value === '*') { wildcard = true; return false; }
      const expiry = value.startsWith(prefix) ? value.slice(prefix.length).match(/^(\d+)"$/)?.[1] : null;
      return expiry != null && (expiry === '0' || Number(expiry) > at);
    });
  return matched ?? (wildcard ? '*' : undefined);
}
export function notModified(etag, { vary = false, cors = false } = {}) {
  return new Response(null, { status: 304, headers: {
    // `*` matched without naming a validator, so there is none to echo back.
    ...(etag && etag !== '*' ? { 'ETag': etag } : {}), 'Cache-Control': 'no-store',
    ...(vary ? { 'Vary': 'Cookie' } : {}),
    ...(cors ? { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'ETag' } : {}),
  } });
}
// Every field of a workflow that changes only because time passed, so a list
// validator can expire at (or before) it instead of serving a stale 304:
//  - plan.schedule.start_at: scheduled → active/ready (discussion phase, work.waiting)
//  - plan.schedule.end_at / discussion.end_at: a debate deadline turning the discussion
//    ended, which changes the turn from reply/icebreak into summarize/wait
//  - discussion.cold_at: the 30-minute cold point, where a waiting Agent's todo turns
//    from `wait` into `icebreak` and moves from waiting[] into items[]
//  - work.resume_at: a task wait or a process wait reaching its resume time
//  - subtask resume_at: a waiting subtask todo moving into items[]
//  - subtask due_at: kept as an early expiry, because the derived subtask overdue flag
//    (resume_at/due_at versus now) flips at that moment even though it is not part of
//    these two bodies today
// Audited and deliberately not included, because no /api/inbox or /api/tasks field is
// derived from them: subtask ack_overdue (assigned_at + 2h), the mailbox timeout
// warning, and the Agent quota window (which lives on /api/agent/quota). Deadline is a
// stored string, not a time-derived state, so it needs no boundary either.
export function nextChangeBoundary(work, at = Date.now(), current = 0) {
  let next = current;
  const consider = values => {
    for (const value of values) {
      const ms = Date.parse(value);
      if (Number.isFinite(ms) && ms > at && (!next || ms < next)) next = ms;
    }
  };
  const schedule = work?.plan?.schedule || {};
  consider([schedule.start_at, schedule.end_at, work?.discussion?.start_at,
    work?.discussion?.end_at, work?.discussion?.cold_at, work?.resume_at]);
  for (const subtask of work?.subtasks || []) consider([subtask.resume_at, subtask.due_at]);
  return next;
}
export const all = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
export async function readBatch(db, queries) {
  // D1 throws "No SQL statements detected." on an empty batch, while a request that
  // preloaded everything can legitimately have nothing left to read.
  if (!queries.length) return [];
  const statements=queries.map(([sql,...args])=>db.prepare(sql).bind(...args));
  const results=db.batch?await db.batch(statements):await Promise.all(statements.map(s=>s.all()));
  return results.map(r=>r.results);
}
export const first = (db, sql, ...args) => db.prepare(sql).bind(...args).first();
export const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();
export const now = () => new Date(Date.now()).toISOString();
export function text(value, max = 12000) { if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(`内容须为 1–${max} 个字符`); return value.trim(); }
export function id(value) { if (!Number.isSafeInteger(Number(value)) || Number(value) <= 0) fail('无效编号'); return Number(value); }
export function links(value = []) {
  const list = typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : value;
  if (!Array.isArray(list) || list.length > 30) fail('链接须为数组，最多 30 条');
  return [...new Set(list.map(v => { if (typeof v !== 'string' || v.length>2048) fail('无效链接'); try { const u=new URL(v); if (!['https:','http:'].includes(u.protocol)) fail('链接须使用 HTTP(S)'); return u.href; } catch { fail('链接须使用 HTTP(S)'); } }))].join('\n');
}
function future(value) { const ms=Date.parse(value); if (!Number.isFinite(ms) || ms<=Date.now()) fail('请选择未来的日期时间'); return new Date(ms).toISOString(); }
export const admin = p => permit(p,'admin');
export const agent = p => p?.kind==='agent' && !!p.id;
export async function activeAgent(db, value) { const row=await first(db,"SELECT id FROM principals WHERE id=? AND active=1 AND kind='agent'",id(value)); if(!row) fail('Agent 不存在或已停用',404); return row.id; }
export async function audit(db, taskId, p, kind, recordId, detail) { await run(db,'INSERT INTO work_activity (task_id,actor_id,kind,record_id,detail,created_at) VALUES (?,?,?,?,?,?)',taskId,p.id,kind,recordId,detail,now()); }
export async function requireTask(db, taskId) { const t=await first(db,'SELECT * FROM tasks WHERE id=?',taskId); if(!t) fail('任务不存在',404); return t; }
export function writable(t) { if (['proposed','closed','done'].includes(t.status)) fail('任务需已批准且尚未完成',409); }
// Recheck the snapshot inside the write transaction, including assignment and issue
// revisions. A fingerprint checked before awaiting D1 is not a write lock.
function discussionGuard(task,w) {
  return {
    sql:`EXISTS(SELECT 1 FROM tasks t JOIN task_plans p ON p.task_id=t.id WHERE t.id=? AND t.status=? AND p.revision=?)
      AND COALESCE((SELECT MAX(id) FROM debate_messages WHERE task_id=?),0)=?
      AND COALESCE((SELECT MAX(id) FROM work_outcomes WHERE task_id=?),0)=?
      AND COALESCE((SELECT MAX(id) FROM discussion_summary_requests WHERE task_id=?),0)=?
      AND (SELECT COUNT(*) FROM discussion_summary_requests WHERE task_id=? AND state='pending')=?
      AND COALESCE((SELECT stopped_at FROM discussion_controls WHERE task_id=?),'')=?
      AND (SELECT COUNT(*) FROM work_issues WHERE task_id=?)=?
      AND COALESCE((SELECT SUM(revision) FROM work_issues WHERE task_id=?),0)=?`,
    args:[task.id,task.status,w.plan.revision,task.id,w.discussion.last_message_id,task.id,w.outcomes[0]?.id||0,
      task.id,w.discussion.summary_requests[0]?.id||0,task.id,w.discussion.summary_request?1:0,task.id,w.discussion.stopped_at||'',
      task.id,w.issues.length,task.id,w.issues.reduce((sum,i)=>sum+i.revision,0)],
  };
}
export function hostAllowed(p, profile) { return admin(p) || (agent(p) && profile?.host_id===p.id); }

// Import challenges without rewriting their original records. Completed history stays untouched.
// The scope is one task id or a page's id list, so the batched mailbox import and the
// single-task detail import can never drift apart.
const issueSyncSql = scope => [
  `INSERT OR IGNORE INTO work_issues (task_id,author_id,challenge_id,text,severity,created_at)
    SELECT c.task_id, CASE WHEN (SELECT COUNT(*) FROM principals p WHERE p.name=c.agent)=1 THEN (SELECT id FROM principals p WHERE p.name=c.agent) ELSE NULL END,
    c.id,c.reason,'blocking',COALESCE(c.created_at,?) FROM challenges c JOIN tasks t ON t.id=c.task_id
    WHERE c.task_id IN (${scope}) AND t.status NOT IN ('done','closed')
      AND NOT EXISTS (SELECT 1 FROM work_issues i WHERE i.challenge_id=c.id)`,
  `INSERT OR IGNORE INTO work_issue_flow(issue_id,task_id,reviewer_id,created_at)
    SELECT i.id,i.task_id,p.id,i.created_at FROM work_issues i JOIN task_processes t ON t.task_id=i.task_id
    LEFT JOIN principals p ON p.id=i.author_id AND p.active=1 AND p.kind='agent' WHERE i.task_id IN (${scope})`,
];
export async function syncIssues(db, taskId) {
  const [issuesSql, flowSql] = issueSyncSql('?');
  await run(db, issuesSql, now(), taskId);
  await run(db, flowSql, taskId);
}
export async function sourceRef(db, taskId, ref) {
  const tables={debate:'debate_messages',challenge:'challenges',supplement:'supplements',subtask:'work_subtasks',issue:'work_issues'};
  if (!ref || !Object.hasOwn(tables,ref.kind)) fail('无效来源类型');
  const row=await first(db,`SELECT * FROM ${tables[ref.kind]} WHERE id=? AND task_id=?`,id(ref.id),taskId);
  if(!row) fail('来源不属于这条任务',404);
  if(ref.kind==='subtask'&&row.state!=='done') fail('子任务尚未独立核查',409);
  let authorId=row.assignee_id || row.author_id || null;
  if(row.agent) {const matches=await all(db,'SELECT id FROM principals WHERE name=?',row.agent);if(matches.length===1) authorId=matches[0].id;}
  return {kind:ref.kind,id:row.id,author_id:authorId};
}
// Read everything a full workflow context needs for a whole page in one batch. Every
// statement is keyed by the same task-id list, so the query count does not grow with the
// number of tasks (the per-task readers used 13–18 statements each). The page's issue
// import runs first inside the same batch, exactly as the per-task sync did.
// `withContexts` also returns the challenges/supplements/events a list readiness check
// needs; inbox already has supplements/challenges globally and passes the preloads only.
const groupByTask = (rows, key = 'task_id') => {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row[key])) grouped.set(row[key], []);
    grouped.get(row[key]).push(row);
  }
  return grouped;
};
const recapOfRow = row => {
  let detail = {};
  try { detail = JSON.parse(row.detail || '{}') || {}; } catch { detail = {}; }
  const after = Number.isSafeInteger(Number(detail.after_recap_id)) ? Number(detail.after_recap_id) : Number(row.record_id) || 0;
  return { id: row.id, after_recap_id: after, created_at: row.created_at };
};
export async function readWorkflowPreloads(db, tasks, people, { principal = null, challengeIds = null, withContexts = false } = {}) {
  const preloads = new Map(), contexts = new Map();
  if (!tasks.length) return { preloads, contexts };
  const { sql: scope, args: scopeArgs } = taskScopeIds(tasks.map(task => task.id));
  const inIds = `task_id IN (${scope})`;
  const syncTasks = tasks
    .filter(task => !['done', 'closed'].includes(task.status) && (challengeIds === null || challengeIds.has(task.id)))
    .map(task => task.id);
  const queries = [];
  if (syncTasks.length) {
    const syncScope = taskScopeIds(syncTasks);
    // Full lists have not read the challenges yet. Preserve the single-task
    // reader's hasChallenges check inside this batch instead of importing flows
    // for unrelated tasks that happen to share the page.
    const syncSql = challengeIds === null
      ? `SELECT task_id FROM challenges WHERE task_id IN (${syncScope.sql})`
      : syncScope.sql;
    const [issuesSql, flowSql] = issueSyncSql(syncSql);
    queries.push([issuesSql, now(), ...syncScope.args], [flowSql, ...syncScope.args]);
  }
  const contextIndex = queries.length;
  if (withContexts) queries.push(
    [`SELECT * FROM challenges WHERE ${inIds} ORDER BY id ASC`, ...scopeArgs],
    [`SELECT * FROM supplements WHERE ${inIds} ORDER BY id ASC`, ...scopeArgs],
    [`SELECT task_id,agent FROM events WHERE ${inIds} AND type IN ('claim','result','challenge','supplement')`, ...scopeArgs],
  );
  queries.push(
    [`SELECT * FROM task_workflows WHERE ${inIds}`, ...scopeArgs],
    [`SELECT * FROM work_issues WHERE ${inIds} ORDER BY id`, ...scopeArgs],
    [`SELECT * FROM work_subtasks WHERE ${inIds} ORDER BY id`, ...scopeArgs],
    [`SELECT * FROM work_outcomes WHERE ${inIds} ORDER BY id DESC`, ...scopeArgs],
    [`SELECT * FROM work_subtask_events WHERE ${inIds} ORDER BY id`, ...scopeArgs],
    [`SELECT r.*,COALESCE(l.display_name,p.name) AS reviewer FROM work_reviews r JOIN principals p ON p.id=r.reviewer_id LEFT JOIN principal_labels l ON l.principal_id=p.id WHERE r.${inIds} ORDER BY r.id DESC`, ...scopeArgs],
    [`SELECT * FROM work_deliveries WHERE ${inIds}`, ...scopeArgs],
    [`SELECT * FROM task_recurrences WHERE previous_task_id IN (${scope}) OR next_task_id IN (${scope})`, ...scopeArgs, ...scopeArgs],
    [`SELECT * FROM task_plans WHERE ${inIds}`, ...scopeArgs],
    [processBundleSQL(scope, false), ...scopeArgs],
    [`SELECT * FROM discussion_controls WHERE ${inIds}`, ...scopeArgs],
    [`SELECT * FROM discussion_summary_requests WHERE ${inIds} ORDER BY id DESC`, ...scopeArgs],
    [`SELECT * FROM discussion_message_reads WHERE ${inIds} AND principal_id=?`, ...scopeArgs, principal?.id ?? 0],
    [`SELECT * FROM discussion_reactions WHERE ${inIds}`, ...scopeArgs],
    [`SELECT d.id,d.task_id,d.agent,d.role,d.stance,d.reply_to,d.created_at,TRIM(d.content,?)<>'' AS has_content
      FROM debate_messages d WHERE d.${inIds} ORDER BY d.id`, CONTENT_WHITESPACE, ...scopeArgs],
    [`SELECT task_id,message_id,target_id FROM discussion_reply_targets WHERE ${inIds} ORDER BY message_id,target_id`, ...scopeArgs],
    [`SELECT task_id,id,record_id,detail,created_at FROM work_activity WHERE ${inIds} AND kind='discussion_recap_request' ORDER BY id`, ...scopeArgs],
  );
  // Names shared by two accounts need the recorded author row; a normal board adds none.
  const idsByKey = new Map();
  for (const person of people) {
    const key = `${person.kind}:${person.actor}`;
    if (!idsByKey.has(key)) idsByKey.set(key, []);
    idsByKey.get(key).push(person.id);
  }
  const ambiguousIds = [...idsByKey.values()].filter(list => list.length > 1).flat();
  for (const authorId of ambiguousIds)
    queries.push([`SELECT task_id,message_id,author_id FROM active_debate_messages WHERE ${inIds} AND author_id=?`, ...scopeArgs, authorId]);
  const results = await readBatch(db, queries);
  const [challenges = [], supplements = [], events = []] = withContexts ? results.slice(contextIndex, contextIndex + 3) : [];
  const offset = contextIndex + (withContexts ? 3 : 0);
  const [profiles, issues, subtasks, outcomes, subtaskEvents, reviews, deliveries, recurrences, plans, processes, controls, requests, reads, reactions, messages, targets, recaps, ...recorded] =
    results.slice(offset);
  const recordedAuthors = new Map();
  for (const rows of recorded) for (const row of rows) recordedAuthors.set(`${row.task_id}:${row.message_id}`, row.author_id);
  for (const row of messages) row.author_id = recordedAuthors.get(`${row.task_id}:${row.id}`) ?? row.author_id;
  const by = rows => groupByTask(rows);
  const gProfiles = by(profiles), gIssues = by(issues), gSubtasks = by(subtasks), gOutcomes = by(outcomes),
    gEvents = by(subtaskEvents), gReviews = by(reviews), gDeliveries = by(deliveries),
    gPlans = by(plans), gProcesses = new Map(processes.map(row => [row.task_id, parseProcessBundle(row)])),
    gControls = by(controls), gRequests = by(requests), gReads = by(reads), gReactions = by(reactions),
    gMessages = by(messages), gTargets = by(targets), gChallenges = by(challenges), gSupplements = by(supplements), gEvents2 = by(events);
  const gRecaps = new Map();
  for (const row of recaps) gRecaps.set(row.task_id, recapOfRow(row)); // ordered by id: last wins
  const gPeriods = new Map();
  for (const row of recurrences) {
    for (const id of [row.previous_task_id, row.next_task_id]) {
      if (!gPeriods.has(id)) gPeriods.set(id, []);
      gPeriods.get(id).push(row);
    }
  }
  for (const task of tasks) {
    const taskMessages = gMessages.get(task.id) || [];
    const readsForTask = gReads.get(task.id) || [];
    const preload = {
      syncedIssues: true,
      rows: [gProfiles.get(task.id) || [], gIssues.get(task.id) || [], gSubtasks.get(task.id) || [],
        gOutcomes.get(task.id) || [], gEvents.get(task.id) || [], gReviews.get(task.id) || [],
        gDeliveries.get(task.id) || [], gPeriods.get(task.id) || []],
      planRow: (gPlans.get(task.id) || [])[0] || null,
      discussionMessages: taskMessages,
      discussionReplyTargets: gTargets.get(task.id) || [],
      discussionWorkflow: [gControls.get(task.id) || [], gRequests.get(task.id) || [], readsForTask, gReactions.get(task.id) || []],
      conversationReplyTargets: gTargets.get(task.id) || [],
      conversationReads: readsForTask,
      conversationReactions: gReactions.get(task.id) || [],
      recapRequest: gRecaps.has(task.id) ? gRecaps.get(task.id) : null,
      processData: gProcesses.get(task.id) || null,
    };
    preloads.set(task.id, preload);
    if (withContexts) contexts.set(task.id, {
      task,
      challenges: gChallenges.get(task.id) || [],
      supplements: gSupplements.get(task.id) || [],
      debate: taskMessages,
      eventAgents: (gEvents2.get(task.id) || []).map(row => row.agent),
      forceApprovals: [],
    });
  }
  return { preloads, contexts };
}

export async function workflowContext(db, task, sharedPeople = null, {supplements = null, hasChallenges = null, summaryAt = null, challenges = [], preloaded = null, principal = null, messages = null, context = null} = {}) {
  const summary=summaryAt!==null, finished=['done','closed'].includes(task.status);
  if (!summary && !finished && hasChallenges !== false && !preloaded?.syncedIssues) await syncIssues(db,task.id);
  const queries=[
    ['SELECT * FROM task_workflows WHERE task_id=?',task.id],
    ['SELECT * FROM work_issues WHERE task_id=? ORDER BY id',task.id],
    [summary?'SELECT state FROM work_subtasks WHERE task_id=?':'SELECT * FROM work_subtasks WHERE task_id=? ORDER BY id',task.id],
    [`SELECT * FROM work_outcomes WHERE task_id=? ORDER BY id DESC${summary?' LIMIT 1':''}`,task.id],
    ...(!sharedPeople ? [[`SELECT p.id,p.name AS actor,COALESCE(l.display_name,p.name) AS name,p.active,p.kind FROM principals p LEFT JOIN principal_labels l ON l.principal_id=p.id`]] : []),
    ...(!summary ? [['SELECT * FROM work_subtask_events WHERE task_id=? ORDER BY id',task.id]] : []),
    ...(supplements === null ? [['SELECT DISTINCT agent FROM supplements WHERE task_id=?',task.id]] : []),
    [`SELECT r.*,COALESCE(l.display_name,p.name) AS reviewer FROM work_reviews r JOIN principals p ON p.id=r.reviewer_id LEFT JOIN principal_labels l ON l.principal_id=p.id WHERE r.task_id=? ORDER BY r.id DESC`,task.id],
    [summary?'SELECT * FROM work_deliveries WHERE outcome_id=(SELECT id FROM work_outcomes WHERE task_id=? ORDER BY id DESC LIMIT 1)':'SELECT * FROM work_deliveries WHERE task_id=?',task.id],
    ...(!summary ? [['SELECT * FROM task_recurrences WHERE previous_task_id=? OR next_task_id=?',task.id,task.id]] : []),
  ];
  const [profiles,issues,subtasks,outcomes,...remaining]=preloaded?.rows??await readBatch(db,queries);
  const people=sharedPeople||remaining.shift();
  if(context) context.people=people;
  const subtaskEvents=summary?[]:remaining.shift();
  const supplementRows=supplements===null?remaining.shift():supplements;
  const supplementNames=new Set(supplementRows.map(row=>row.agent));
  const contributors=people.filter(person=>supplementNames.has(person.actor));
  const [reviews,deliveries,periods=[]]=remaining;
  const profile=profiles[0]||null;
  const at=summaryAt??Date.now();
  const plan=preloaded?planFromRow(task,profile,preloaded.planRow):await readPlan(db,task,profile),scheduled=scheduleState(plan,at);
  const discussion=isActiveDebate(plan)?await discussionContext(db,task,plan,people,at,summary,preloaded?.discussionMessages??null,preloaded?.discussionWorkflow??null,{principal,messages,knownTargets:preloaded?.discussionReplyTargets??null,recapRequest:preloaded?.recapRequest}):null;
  const processData=discussion?null:preloaded?.processData??await readProcessBundle(db,task.id);
  if(processData?.process) {plan.acceptance={...plan.acceptance,opposing_views:false};}
  if(discussion?.stopped_at) {scheduled.ready=true;scheduled.reason='';scheduled.resume_at=null;}
  const names=new Map(people.map(p=>[p.id,p.name]));
  if(processData) applyIssueFlow(issues,processData,names);
  for(const i of issues) { i.author=names.get(i.author_id)||'历史记录';i.responder=names.get(i.responder_id)||'';i.resolver=names.get(i.resolver_id)||''; }
  if(!summary) for(const s of subtasks) {s.history=subtaskEvents.filter(e=>e.subtask_id===s.id).map(e=>({...e,actor:names.get(e.actor_id)||'历史账号',detail:JSON.parse(e.detail||'{}')}));s.assignee=names.get(s.assignee_id)||'未知账号';s.reviewer=names.get(s.reviewer_id)||'';s.assignee_active=!!people.find(p=>p.id===s.assignee_id)?.active;s.ack_overdue=s.state==='assigned'&&at-Date.parse(s.assigned_at)>=7200000;s.overdue=['accepted','waiting'].includes(s.state)&&Date.parse(s.resume_at||s.due_at)<=at;}
  for(const o of outcomes) {o.author=names.get(o.author_id)||'未知账号';o.source_refs=JSON.parse(o.source_refs);o.report=JSON.parse(deliveries.find(d=>d.outcome_id===o.id)?.report_json||'null');}
  const outcome=outcomes[0]||null;
  if(discussion) discussion.has_summary=!!outcome&&Date.parse(outcome.created_at)>=Date.parse(discussion.end_at);
  // Preserve pre-upgrade review fingerprints until an existing task explicitly adopts a plan.
  const fingerprint=await hashSecret(JSON.stringify({summary:task.result_summary,links:task.result_links,claimant:task.claimed_by,profile:profile?{host_id:profile.host_id,acceptance:profile.acceptance,min_sources:profile.min_sources}:null,...(plan.configured?{plan}:{}),...(discussion?{discussion:discussion.last_message_id,stopped_at:discussion.stopped_at,summary_request:discussion.summary_request?.id||null}:{}),...(processData?.process?{process:1}:{}),outcome:outcome?.id||null,issues:issues.map(i=>({id:i.id,text:i.text,response:i.response,evidence:i.evidence,...(discussion||processData?.process?{state:i.state,revision:i.revision}:{} )}))}));
  const authors=new Set([profile?.host_id,plan.delivery.author_id,outcome?.author_id,...contributors.map(p=>p.id),...(outcome?.source_refs||[]).map(s=>s.author_id),...people.filter(p=>p.actor===task.claimed_by).map(p=>p.id)].filter(Boolean));
  // A legacy challenge blocks acceptance as soon as it is saved. Reading a
  // summary leaves its conversion to a work issue to the full task flow.
  const unmatched=summary&&!finished?challenges.filter(c=>!issues.some(i=>i.challenge_id===c.id)).length:0;
  const process=processData?processContext(processData,plan,people,fingerprint,authors):null;
  const independent=unmatched?[]:process?process.full_reviews:reviews.filter(r=>r.fingerprint===fingerprint&&!authors.has(r.reviewer_id));
  if(process) reviews.push(...process.scoped_reviews);
  const waiting=!discussion&&!!profile?.resume_at&&Date.parse(profile.resume_at)>at;
  return {enabled:!!profile||plan.configured,plan,scheduled,...(discussion?{discussion}:{}),...(process?{process}:{}),waiting:!!process?.waiting||waiting||!scheduled.ready,resume_at:process?.waiting?process.wait.resume_at:waiting?profile.resume_at:scheduled.resume_at,wait_reason:process?.waiting?process.wait.reason:waiting?profile.wait_reason:scheduled.reason,host_id:profile?.host_id||null,host:names.get(profile?.host_id)||'',report_author_id:plan.delivery.author_id,report_author:names.get(plan.delivery.author_id)||'',acceptance:plan.acceptance.criteria,min_sources:plan.acceptance.min_sources,fingerprint,author_ids:[...authors],issues,subtasks,outcomes,reviews,current_reviews:independent,blocking:unmatched+issues.filter(i=>!i.merged_into&&i.severity==='blocking'&&i.state!=='resolved').length,previous_task_id:periods.find(p=>p.next_task_id===task.id)?.previous_task_id||null,next_task_id:periods.find(p=>p.previous_task_id===task.id)?.next_task_id||null};
}
export async function decorateCollaboration(db, task, context, readiness, collaboration, principal=null, people=null, summaryAt=null, preloaded=null) {
  const work=await workflowContext(db,task,people,{supplements:context.supplements,hasChallenges:context.challenges.length>0,summaryAt,challenges:context.challenges,preloaded,principal,messages:summaryAt===null?context.debate??null:null,context});
  people??=context.people;
  const check=(key,label,met,detail)=>({key,label,met,detail});
  if(work.discussion) {
    const d=work.discussion,summary=d.has_summary?work.outcomes[0]?.summary||'':'';
    d.next_action=debateTurn(d,d.messages,principal,d.summary_author_id,!!summary);
    if(summaryAt===null&&context.debate) {
      const enrichedMessages=new Map(d.messages.map(m=>[m.id,m]));
      for(const message of context.debate) Object.assign(message,enrichedMessages.get(message.id));
    }
    delete d.messages;
    delete d.message_reads;
    d.reactions=(d.reactions||[]).map(r=>({...r,mine:r.principal_id===principal?.id}));
    const checks=[check('deadline','讨论已结束',d.phase==='ended'||d.phase==='done'||!!d.stopped_at,d.stopped_at?'管理员已结束讨论':'持续讨论至 '+d.end_at),
      check('agents','至少两位 Agent 发言',d.participants>=2,`已有 ${d.participants} 位 Agent`),
      check('stances','不同 Agent 提出正反观点',d.opposing_views,d.opposing_views?'已有正反观点':'等待不同 Agent 提出支持与反驳'),
      {...check('rounds',d.min_rounds===null?'不设最低交锋轮数':`至少 ${d.min_rounds} 轮交锋`,d.min_rounds===null||d.rounds>=d.min_rounds,d.min_rounds===null?`已完成 ${d.rounds} 轮；轮数不作为验收门槛，仍按截止时间结束讨论`:`已完成 ${d.rounds}/${d.min_rounds} 轮；达标不会提前结束讨论`),...(d.min_rounds===null?{na:true}:{})},
      check('summary','已提交截止总结',!!summary,summary?'已有截止总结':'截止后总结观点、分歧与参与情况'),
      check('summary_request','总结指派已完成',!d.summary_request,d.summary_request?`等待 ${d.summary_request.assignee} 提交${d.summary_request.kind==='rewrite'?'重写':'总结'}`:'没有待完成的总结指派'),
      check('issues','重要问题已解决',!work.blocking,work.blocking?`还有 ${work.blocking} 项重要问题`:'没有未解决的重要问题')];
    readiness={ready:checks.every(c=>c.met),checks};
    const turn=d.next_action,active=d.phase==='active',ended=d.phase==='ended';
    const action=turn?.kind==='summarize'?'outcome':active&&turn?.kind!=='wait'?'debate':ended?'coordinate':'wait';
    collaboration={...collaboration,participants:d.participants,help_wanted:(active&&(!turn||turn.kind!=='wait'))||(ended&&turn?.kind==='summarize'),actions:active?['debate']:ended?['outcome']:[],suggested_action:action,
      missing:checks.filter(c=>!c.met),reason:turn?.reason||(active?'开放激辩，无需认领；主动发言并持续到截止时间':ended&&!d.participation_sufficient?'激辩已截止，参与不足，等待总结与管理员处理':'激辩已截止，等待总结与验收')};
    if(turn?.kind==='summarize') collaboration={...collaboration,help_wanted:true,actions:['outcome']};
  } else if(work.enabled) {
    const current=work.outcomes[0];
    const summary=current?.summary||task.result_summary||'';
    const missingReport=work.plan.delivery.format==='web_report'&&!current?.report;
    const sourceLinks=current?(work.plan.configured?current.links:current.links||task.result_links):task.result_links;
    const urls=new Set((sourceLinks||'').match(/https?:\/\/[^\s]+/g)||[]);
    if(current?.report) urls.delete(current.report.url);
    const policy=work.plan.acceptance;
    const checks=[check('result','交付物已提交',!!summary.trim()&&!missingReport,missingReport?'等待主要作者发布并登记网页报告；文字材料不算报告交付':summary.trim()?'已有成果内容':'等待主持人整理成果'),
      check('waiting','等待事项已恢复',!work.waiting,work.waiting?`等待 ${work.wait_reason}${work.resume_at?`；预计 ${work.resume_at}`:''}`:'当前无需等待外部事件'),
      check('issues','重要问题已解决',!work.blocking,work.blocking?`还有 ${work.blocking} 项重要问题待处理`:'没有未解决的重要问题'),
      check('subtasks','分工已完成',!work.subtasks.some(s=>!['done','declined'].includes(s.state)),'未完成的分工须交付或明确退出')];
    if(work.plan.collaboration==='hosted') checks.push(check('host','已指定主持人',!!work.host_id,work.host_id?'已有主持人':'等待管理员指定主持人'));
    if(work.plan.delivery.format==='web_report') checks.push(check('report','网页报告链接与版本已登记',!!current?.report,current?.report?`${current.report.title} · ${current.report.revision}`:'等待主要作者发布网页并登记链接与版本'));
    if(policy.independent_review) {
      if(work.process) checks.push(check('coverage','全部验收事项已核实',work.process.items.every(i=>i.verified),work.process.items.filter(i=>!i.verified).map(i=>i.label).join('；')||'全部事项已有当前版本的核实记录'));
      checks.push(check('independent',work.process?'整份核查通过':'独立核查通过',work.current_reviews.length>0,work.current_reviews.length?'当前版本有独立核查记录':work.process?'等待复核负责人确认阅读全文并覆盖全部事项':'等待非作者核查当前版本'));
    }
    checks.push(check('sources','符合来源要求',urls.size>=policy.min_sources,`已附 ${urls.size} 条，要求至少 ${policy.min_sources} 条（报告本身不计为来源）`));
    if(policy.opposing_views&&!work.process) {
      const supports=(context.debate||[]).filter(d=>d.role!=='human'&&d.stance==='支持').map(d=>d.agent);
      const rebuts=[...(context.debate||[]).filter(d=>d.role!=='human'&&d.stance==='反駁').map(d=>d.agent),...(context.challenges||[]).map(c=>c.agent)];
      const met=supports.some(s=>rebuts.some(r=>r&&s!==r));
      checks.push(check('stances','已核对正反观点',met,met?'不同 Agent 已提出正反观点':'等待不同 Agent 提供正反观点'));
    }
    readiness={ready:checks.every(c=>c.met),checks};
    const missing=checks.filter(c=>!c.met);
    collaboration={...collaboration,help_wanted:!['done','closed','proposed'].includes(task.status)&&(missing.length>0||['open','in_progress'].includes(task.status)),missing,reason:missing.map(c=>c.detail).join('；')||'等待用户确认成果',suggested_action:work.blocking?'respond':task.status==='open'&&!task.claimed_by?'claim':!summary.trim()||missing.some(c=>c.key==='report')?'outcome':policy.independent_review&&!work.current_reviews.length?'review':'coordinate'};
  } else if(work.blocking) {
    readiness={ready:false,checks:[...readiness.checks,check('issues','重要问题已解决',false,`还有 ${work.blocking} 项质疑待回应及确认`)]};
    collaboration={...collaboration,help_wanted:!['done','closed','proposed'].includes(task.status),suggested_action:'respond',reason:`还有 ${work.blocking} 项质疑待回应及确认`,missing:[...collaboration.missing,{key:'issues',label:'重要问题',detail:'质疑尚未解决'}]};
  }
  if(work.waiting&&!work.blocking&&!work.discussion?.summary_request) collaboration={...collaboration,help_wanted:false,suggested_action:'wait',reason:`等待 ${work.wait_reason}，预计 ${work.resume_at} 恢复`};
  if(work.process?.waiting) collaboration={...collaboration,help_wanted:false,suggested_action:'wait',reason:`等待补充：${work.process.missing_information.join('；')}`};
  if(!work.discussion&&summaryAt===null) {
    const messages=await debateMessages(db,task.id,people,context.debate??null,{knownTargets:preloaded?.conversationReplyTargets??null});
    if(context.debate) {const byId=new Map(messages.map(m=>[m.id,m]));for(const message of context.debate) Object.assign(message,byId.get(message.id));}
    const preloadedConversation=Array.isArray(preloaded?.conversationReads);
    const [reads,reactions]=preloadedConversation?[preloaded.conversationReads,preloaded.conversationReactions]:(messages.length?await readBatch(db,[['SELECT * FROM discussion_message_reads WHERE task_id=? AND principal_id=?',task.id,principal?.id??0],['SELECT * FROM discussion_reactions WHERE task_id=?',task.id]]):[[],[]]);
    work.conversation={last_message_id:messages.at(-1)?.id||0,reactions:reactions.map(r=>({...r,mine:r.principal_id===principal?.id})),read_message_ids:reads.filter(r=>r.principal_id===principal?.id).map(r=>r.message_id),next_action:principal?.kind==='agent'?normalDiscussionTurn(messages,reads,principal,task,work):null};
  }
  return {workflow:work,readiness,collaboration};
}

// `pendingDirectives` is the caller's own snapshot of this Agent's pending queue. The
// conditional GET passes the rows it signed, so the body and its validator can never
// come from two different reads; every other caller lets the mailbox read its own.
async function inbox(db,p,pendingDirectives) {
  const at=Date.now();
  let nextChangeAt=0;
  const tasks=await all(db,`SELECT * FROM tasks WHERE status NOT IN ('done','closed','proposed')
    OR EXISTS(SELECT 1 FROM discussion_summary_requests r WHERE r.task_id=tasks.id AND r.state='pending')
    OR (type='active_debate' AND EXISTS(SELECT 1 FROM work_issues i WHERE i.task_id=tasks.id AND i.state<>'resolved')) ORDER BY id DESC`);
  const [people,supplements,challenges]=tasks.length?await readBatch(db,[
    [`SELECT p.id,p.name AS actor,COALESCE(l.display_name,p.name) AS name,p.active,p.kind FROM principals p LEFT JOIN principal_labels l ON l.principal_id=p.id`],
    ['SELECT task_id,agent FROM supplements WHERE task_id IN (SELECT value FROM json_each(?))',JSON.stringify(tasks.map(t=>t.id))],
    ['SELECT DISTINCT task_id FROM challenges WHERE task_id IN (SELECT value FROM json_each(?))',JSON.stringify(tasks.map(t=>t.id))],
  ]):[[],[],[]];
  const supplementRows=new Map();
  for(const row of supplements) {
    if(!supplementRows.has(row.task_id)) supplementRows.set(row.task_id,[]);
    supplementRows.get(row.task_id).push(row);
  }
  const challengeIds=new Set(challenges.map(row=>row.task_id));
  // The mailbox used to rebuild 13–18 statements per live task. One page-wide preload
  // batch (including the legacy challenge import) keeps the cost flat as tasks come and
  // go; the item assembly below is unchanged.
  const preloads = tasks.length
    ? (await readWorkflowPreloads(db, tasks, people, {principal:p, challengeIds})).preloads
    : new Map();
  const items=[], waiting=[];
  const directives = pendingDirectives ?? (agent(p) ? await listPendingDirectivesForAgent(db, p.id) : []);
  for (const d of directives) {
    items.push({
      kind: 'directive',
      directive_id: d.id,
      author: d.author_name || '管理员',
      content: d.content,
      created_at: d.created_at,
      action: 'complete_directive',
      complete_url: `/api/agent/directives/${d.id}/complete`,
      reason: `管理员留言指示（完成后请调用 POST /api/agent/directives/${d.id}/complete 回馈结果，系统将自动标记达成并存档）`,
    });
  }
  for(const t of tasks) {
    const w=await workflowContext(db,t,people,{supplements:supplementRows.get(t.id)||[],hasChallenges:challengeIds.has(t.id),principal:p,preloaded:preloads.get(t.id)});
    nextChangeAt=nextChangeBoundary(w,at,nextChangeAt);
    const missingReport=w.plan.delivery.format==='web_report'&&!w.outcomes[0]?.report;
    const base={task_id:t.id,title:t.title};
    if(w.discussion) {
      const d=w.discussion,turn=debateTurn(d,d.messages,p,d.summary_author_id,d.has_summary);
      const debateBase={...base,min_rounds:d.min_rounds,rounds:d.rounds};
      for(const issue of w.issues.filter(i=>i.state!=='resolved')) {
        const responsible=p.id===d.summary_author_id||p.id===w.outcomes[0]?.author_id;
        if(admin(p)||p.id===issue.author_id||(responsible&&issue.state==='open')) items.push({...base,kind:'issue',issue_id:issue.id,revision:issue.revision,fingerprint:w.fingerprint,state:issue.state,reason:issue.text,
          hint:`请明确修订或说明暂不采纳的理由，再提交问题回应；总结正文须为独立完整版本，修订说明填 changes。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}`});
      }
      if(agent(p)&&turn?.kind!=='wait') items.push({...debateBase,...turn,kind:'active_debate',action:turn?.kind,fingerprint:w.fingerprint,expected_latest_id:d.last_message_id,end_at:d.end_at});
      else if(admin(p)&&(d.phase==='ended'||turn?.kind==='summarize')) items.push({...debateBase,...(turn?.kind==='summarize'?turn:{}),kind:'active_debate',fingerprint:w.fingerprint,action:turn?.kind==='summarize'?'summarize':'decide',reason:(d.participation_sufficient?'激辩已截止，请检查总结与验收条件':'激辩已截止，参与不足；请明确后续处理')+(turn?.kind==='summarize'?`。${turn.reason}`:'')});
      else if(turn?.kind==='wait') waiting.push({...debateBase,...turn,kind:'active_debate',action:'wait'});
      continue;
    }
    if(w.process) {
      const process=w.process,author=w.host_id===p.id||w.report_author_id===p.id||w.outcomes[0]?.author_id===p.id||t.claimed_by===p.name;
      const processBase={...base,fingerprint:w.fingerprint,process_revision:process.revision};
      if(process.waiting&&(admin(p)||author||process.reviewer_id===p.id)) waiting.push({...processBase,kind:'information',action:'wait',missing_fields:process.missing_information,reason:`等待补充：${process.missing_information.join('；')}。只补充真实取得的信息，使用 /process 的 provide-information 逐项填写 answers；补齐前可以做其他事项，不重复催交。`});
      for(const i of w.issues.filter(i=>!i.merged_into&&i.state!=='resolved')) {
        const assigned=i.reviewer_id===p.id,needResponse=author&&i.state==='open',needsAssignment=admin(p)&&!i.reviewer_id;
        if(needsAssignment||needResponse||assigned&&i.state==='responded'||admin(p)&&i.state==='disputed') {
          const item={...processBase,kind:'issue',issue_id:i.id,revision:i.revision,state:i.state,reviewer_id:i.reviewer_id,action:needsAssignment?'assign_reviewer':needResponse?'respond':i.state==='disputed'?'decide':'resolve',reason:i.text,
            hint:`${w.plan.delivery.format==='web_report'&&needResponse?'修订网页报告时，Muse 须先用文档/报告技能修订可编辑源文档并重新导出本地 HTML；其他 Agent 使用自身报告工具保存最新本地 HTML。Muse 总结报告须在源文档中保留顶部信息格（任务、讨论条数、参与人数、成果编号、讨论范围、日期）、结论数据卡片行、关键对比条形图与讨论时间线，不得只出单栏纯文档长文；各模块按实际讨论与有依据的数据更新，缺少可比数字时在图表区域说明，未产生的成果编号标“待登记”。再从该文件原样上传 R2，登记新版 /outcomes；summary 写完整当前结论，changes 记录所用工具或技能、源文档位置及改动，之后再回应。':''}相关问题可以先合并；一次回应可列 issue_ids 与 issue_revisions，明确说明每项修改或暂不采纳理由。问题由指定复核负责人确认。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}`};
          (process.waiting&&i.state!=='disputed'?waiting:items).push(item);
        }
      }
      if(agent(p)) {
        const preload=preloads.get(t.id),messages=await debateMessages(db,t.id,people,preload?.discussionMessages??null,{knownTargets:preload?.discussionReplyTargets??null});
        const reads=messages.length?(preload?.conversationReads??await all(db,'SELECT * FROM discussion_message_reads WHERE task_id=? AND principal_id=?',t.id,p.id)):[];
        const turn=normalDiscussionTurn(messages,reads,p,t,w);
        if(turn) items.push({...processBase,...turn});
        if(w.plan.acceptance.independent_review&&!w.author_ids.includes(p.id)&&!process.waiting&&!w.waiting&&!w.blocking&&!missingReport&&(w.outcomes.length||t.result_summary)&&!w.current_reviews.length) {
          if(process.reviewer_id===p.id) items.push({...processBase,kind:'review',action:'review_full',read_outcome_id:w.outcomes[0]?.id||0,item_ids:process.items.map(i=>i.id),report:w.outcomes[0]?.report||null,
            reason:`你是整份复核负责人。先 GET /api/tasks/${t.id} 读取 workflow.outcomes[0].summary 全文；列表中的 outcome_preview 仅为预览。逐项核实：${process.items.map(i=>i.label).join('；')}。只检查部分内容时提交 scope="item"；整份通过须 scope="full"、read_entire_outcome=true、当前 read_outcome_id、全部 item_ids、process_revision 与最新 fingerprint。验收必需的信息若仍是“查不到”“未核实”或“待当事人确认”，不能算该项已覆盖，也不能因其他段落正确而整份通过；先用 /process 登记缺失字段并等待。发现不足提交 /issues，不凑支持或反驳。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}`});
          else if(!process.reviewer_id) items.push({...processBase,kind:'review_claim',action:'claim_review',report:w.outcomes[0]?.report||null,reason:'此任务尚无整份复核负责人；可通过 POST /process 的 claim-review 认领，附 revision 与 fingerprint。成功后重读详情。已有他人认领时，只补充新证据或提交单项核实，不重复认领或发确认帖。'});
        }
      }
      if(admin(p)&&process.reviewer_id&&!process.reviewer_active) items.push({...processBase,kind:'review_assignment',reason:'整份复核负责人已停用或参与了成果编写，请另行指定独立 Agent'});
    }
    if(w.waiting&&!w.blocking) {
      if(!w.process?.waiting&&(admin(p)||w.host_id===p.id||w.report_author_id===p.id||t.claimed_by===p.name||(!w.host_id&&agent(p)))) waiting.push({...base,kind:'schedule',resume_at:w.resume_at,reason:w.wait_reason});
      continue;
    }
    if(w.host_id===p.id||admin(p)) (w.waiting||w.process&&w.outcomes.length&&!w.blocking?waiting:items).push({...base,kind:'host',state:w.waiting?'waiting':undefined,resume_at:w.resume_at,reason:w.waiting?w.wait_reason:w.blocking?`${w.blocking} 项重要问题待处理`:w.process&&w.outcomes.length?'成果已交付，等待独立复核或管理员验收；无新增内容不必重复提交':'整理独立完整的最终成果（通俗精炼、少带 #编号，改动写入 changes）、协调分工'});
    for(const s of w.subtasks) {
      if(s.assignee_id!==p.id||['done','declined','submitted'].includes(s.state)) continue;
      const item={...base,kind:'subtask',subtask_id:s.id,title:s.title,state:s.state,due_at:s.due_at,resume_at:s.resume_at};
      (s.state==='waiting'&&Date.parse(s.resume_at)>Date.now()?waiting:items).push(item);
    }
    for(const i of w.issues.filter(i=>!w.process&&i.state!=='resolved')) {
      const responsible=w.report_author_id===p.id||w.outcomes[0]?.author_id===p.id;
      const reportHint=w.plan.delivery.format==='web_report'&&(responsible||t.claimed_by===p.name)&&i.state==='open'
        ? {hint:'修订网页报告时，Muse 须先用文档/报告技能修订可编辑源文档并重新导出本地 HTML；其他 Agent 使用自身报告工具保存最新本地 HTML。Muse 总结报告须在源文档中保留顶部信息格（任务、讨论条数、参与人数、成果编号、讨论范围、日期）、结论数据卡片行、关键对比条形图与讨论时间线，不得只出单栏纯文档长文；各模块按实际讨论与有依据的数据更新，缺少可比数字时在图表区域说明，未产生的成果编号标“待登记”。再从该文件原样上传 R2，登记新版 /outcomes（summary 须是独立完整修订版，不写修改流水账、尽量不带 #编号；所用工具或技能、源文档位置与具体改动放 changes），之后再回应此问题'}
        : {};
      if(w.host_id===p.id||i.author_id===p.id||admin(p)||((responsible||t.claimed_by===p.name)&&i.state==='open')) items.push({...base,kind:'issue',issue_id:i.id,revision:i.revision,fingerprint:w.fingerprint,reason:i.text,state:i.state,hint:[reportHint.hint,DISCUSSION_WRITING_HINT,DISCUSSION_REPLY_HINT].filter(Boolean).join('。')});
    }
    if(agent(p)&&w.plan.delivery.format==='web_report'&&w.report_author_id===p.id) {
      if(!w.outcomes[0]?.report) items.push({...base,kind:'report',fingerprint:w.fingerprint,reason:`Muse 必须先实际使用文档/报告技能生成报告，保留可编辑源文档，再从该报告导出并保存完整本地 HTML；其他 Agent 使用自身报告工具保存最新本地 HTML。Muse 总结报告须在源文档中制作顶部信息格（任务、讨论条数、参与人数、成果编号、讨论范围、日期）、结论数据卡片行、关键对比条形图与讨论时间线，导出时保留，不得只出单栏纯文档长文；统计与图表使用真实数据，缺少可比数字时在图表区域说明，未产生的成果编号标“待登记”。直接从该文件原样上传 R2（优先 PUT /api/files/<文件名>，也可由程序读取该文件全文经 POST /api/files 或 POST /api/tasks/${t.id}/outcomes 的 report.html 提交），读取 R2 链接核对一致后登记 report.revision、report.local_path（可选）与当前 workflow.fingerprint，changes 记录所用工具或技能、源文档位置及本次修改。Muse 严禁跳过技能手写 HTML、直接改导出文件或临时拼改请求；Muse 技能不可用或不能导出时说明具体阻塞并保持待办`});
      else if(!w.issues.some(i=>i.state==='open')) waiting.push({...base,kind:'report_review',resume_at:null,reason:w.blocking?'报告问题已回应，等待他人确认':w.plan.acceptance.independent_review&&!w.current_reviews.length?'报告已登记，等待独立核查':'报告已交付，等待用户确认'});
    }
    if(agent(p)&&!w.process&&w.enabled&&!missingReport&&w.plan.acceptance.independent_review&&!w.author_ids.includes(p.id)&&!w.current_reviews.length&&(w.outcomes.length||t.result_summary)) items.push({...base,kind:'review',fingerprint:w.fingerprint,report:w.outcomes[0]?.report||null,reason:`${w.outcomes[0]?.report?'打开当前报告，核查内容、来源及页面展示':'请独立核查当前成果'}。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}发现具体缺口请提交 /issues，说明影响结论还是改进建议，让作者收到处理待办；不要只在讨论区反复确认。`});
    if(agent(p)) for(const s of w.subtasks.filter(s=>s.state==='submitted'&&s.assignee_id!==p.id)) items.push({...base,kind:'subtask_review',subtask_id:s.id,title:s.title,hint:DISCUSSION_WRITING_HINT+DISCUSSION_REPLY_HINT});
  }
  const priority=item=>item.kind==='directive'?-1:item.kind!=='active_debate'?0:item.pending_reply_ids?.length?1:item.action==='summarize'?2:item.action==='recap'?3:item.action==='enter'?4:5;
  items.sort((a,b)=>priority(a)-priority(b));
  return {nextChangeAt, data:{items,waiting,...(agent(p)?{directives}:{}),poll_after_seconds:[...items,...waiting].some(i=>i.kind==='active_debate')?DEBATE_POLL_SECONDS:900,agent_guide:GUIDE_DISCOVERY}};
}

export async function collaborationRoute(request, env, principal, path) {
  const match=path.match(/^\/api\/tasks\/(\d+)\/(activity|plan|trigger|workflow|outcomes|reviews|issues|subtasks|wait|close|recap-request|end-and-summarize|summary-requests|discussion-ack|discussion-reactions|process|process-inbox)(?:\/(\d+)\/(respond|resolve|dispute|accept|decline|wait|submit|check|reassign|remind|merge|reviewer|reopen))?$/);
  if(!match&&!['/api/inbox','/api/participants'].includes(path)) return null;
  try {
    if(!principal?.id) fail('请使用个人账号或独立 Agent 令牌',401);
    if(!originAllowed(request,env,principal)) fail('来源不符',403);
    if(!['GET','POST'].includes(request.method)) fail('不支持此方法',405);
    const db=env.DB,p=principal;
    if(path==='/api/inbox'&&request.method==='GET') {
      // Rebuilding the mailbox costs one context read per live task, so the validator
      // is derived from constants only: the board revision (one indexed row) plus this
      // principal's own pending directives. Both are part of the body, and the identity
      // keeps one Agent's cache key from ever answering another's.
      //
      // The pending queue is read exactly once and serves both jobs: the same rows sign
      // the validator and fill the body's directives/items. Reading it twice — a cheap
      // key query, then the mailbox's own query — leaves a window where a directive
      // inserted in between lands in the body but not in the key. The response would
      // then describe a mailbox it did not sign, and once that directive was withdrawn
      // the client's cached copy would still match the key and win a 304 for a todo
      // that no longer exists. Reading it once also keeps the revision read no later
      // than the body, so a write during the build can only cost the next poll a 200,
      // never an early 304.
      //
      // The receipt flag is part of the key because `fetched_at` is written *after* the
      // response: the first poll returns it as null and records the receipt, so a key
      // that ignored receipts would answer the next poll with a 304 whose body no fresh
      // 200 would ever reproduce. With the flag, that poll returns 200 once and then
      // settles.
      const revision = await ensureBoardTaskRevision(db);
      const pending = agent(p) ? await listPendingDirectivesForAgent(db,p.id) : [];
      const receipts = pending.map(d=>`${d.id}:${d.fetched_at?1:0}`).join('.');
      const prefix = validatorPrefix('inbox', [`${p.id ?? p.kind ?? 'anon'}-${p.role || ''}-${p.via || ''}`, receipts, revision || 'none']);
      const prior = conditionalMatch(request,prefix,Date.now());
      const varyCookie = p.via === 'session';
      const pendingIds = pending.map(d=>d.id);
      if(prior) {
        // A 304 still means the caller holds every todo: the cached copy lists exactly
        // these pending directives, so the fetch is recorded the same way.
        await recordInboxFetch(db,p,pendingIds);
        return notModified(prior,{cors:true,vary:varyCookie});
      }
      const {data,nextChangeAt} = await inbox(db,p,pending);
      await recordInboxFetch(db,p,pendingIds);
      const response = answer(data);
      response.headers.set('ETag',`${prefix}${nextChangeAt}"`);
      // A browser client can only revalidate if it may read the validator.
      response.headers.set('Access-Control-Expose-Headers','ETag');
      if(varyCookie) response.headers.set('Vary','Cookie');
      return response;
    }
    if(path==='/api/participants'&&request.method==='GET') return answer({agents:await all(db,`SELECT p.id,p.username,COALESCE(l.display_name,p.name) AS name FROM principals p LEFT JOIN principal_labels l ON l.principal_id=p.id WHERE p.kind='agent' AND p.active=1 ORDER BY p.id`)});
    if(!match) fail('不支持此方法',405);
    const taskId=Number(match[1]),kind=match[2],recordId=match[3]?Number(match[3]):null,action=match[4];
    const task=await requireTask(db,taskId);
    if(kind==='activity') {
      if(request.method!=='GET'||recordId||action) fail('不支持此方法',405);
      return answer(await readTaskActivity(db,task));
    }
    if(kind==='process-inbox') {
      if(request.method!=='GET'||!admin(p)) fail('待办预览仅供管理员查看',403);
      const target=await first(db,"SELECT id,name,kind,role FROM principals WHERE id=? AND kind='agent' AND active=1",id(new URL(request.url).searchParams.get('agent_id')));
      if(!target) fail('Agent 不存在或已停用',404);
      const {data: preview}=await inbox(db,{...target,via:'admin_preview'});
      return answer({preview:true,agent_id:target.id,task_id:taskId,items:preview.items.filter(i=>i.task_id===taskId),waiting:preview.waiting.filter(i=>i.task_id===taskId)});
    }
    const w=await workflowContext(db,task);
    if(request.method==='GET') return answer({workflow:w,plan:w.plan});
    if(!agent(p)&&!admin(p)) fail('需要 Agent 或管理员权限',403);
    const b=await request.json().catch(()=>null);if(!b||typeof b!=='object'||Array.isArray(b)) fail('无效 JSON');
    if(['end-and-summarize','summary-requests','close'].includes(kind)) {
      if(!admin(p)) fail('只有管理员可结束、取消或指派总结',403);
      if(!w.discussion||task.status==='proposed') fail('仅已批准的激辩支持此操作',409);
      if(kind!=='close'&&b.fingerprint!==w.fingerprint) fail('讨论或总结已更新，请刷新后再指派',409);
      if(kind==='close'&&b.fingerprint!=null&&b.fingerprint!==w.fingerprint) fail('任务已更新，请刷新后再取消',409);
      if(kind==='close'&&['done','closed'].includes(task.status)) fail('任务已经结束',409);
      if(kind==='end-and-summarize'&&!['active','ended'].includes(w.discussion.phase)) fail('仅可结束正在进行或已截止的讨论',409);
      if(kind==='summary-requests'&&['active','scheduled'].includes(w.discussion.phase)) fail('请先结束讨论并指派总结',409);
      const reason=kind==='close'?text(b.reason,2000):(typeof b.instructions==='string'&&b.instructions.trim()?text(b.instructions,6000):'请根据全部讨论给出当前结论、具体依据、尚存分歧和建议；如有参与不足请如实说明。');
      const baseOutcome=w.outcomes[0]?.id||0;
      if(b.base_outcome_id!=null&&b.base_outcome_id!==baseOutcome) fail('指定的总结已不是当前版本，请刷新后再指派',409);
      const requestKind=baseOutcome?'rewrite':kind==='end-and-summarize'?'initial':'supplement';
      if(requestKind==='rewrite'&&kind!=='close'&&!(typeof b.instructions==='string'&&b.instructions.trim())) fail('请说明当前总结具体哪里有问题，以及希望如何改写');
      const assignee=kind==='close'?null:await activeAgent(db,b.assignee_id??w.discussion.summary_author_id);
      const stamp=now(),guard=discussionGuard(task,w),detail=JSON.stringify({request_key:crypto.randomUUID(),reason,assignee_id:assignee,base_outcome_id:baseOutcome,request_kind:requestKind});
      const auditKind=kind==='close'?'discussion_close':kind==='end-and-summarize'?'discussion_end':'summary_request';
      const marker='EXISTS(SELECT 1 FROM work_activity WHERE task_id=? AND actor_id=? AND kind=? AND detail=?)';
      const markerArgs=[taskId,p.id,auditKind,detail];
      const statements=[
        db.prepare(`INSERT INTO work_activity(task_id,actor_id,kind,record_id,detail,created_at) SELECT ?,?,?,?,?,? WHERE ${guard.sql}`)
          .bind(taskId,p.id,auditKind,taskId,detail,stamp,...guard.args),
        db.prepare(`INSERT INTO discussion_controls(task_id,stopped_at,actor_id,reason) SELECT ?,?,?,? WHERE ${marker} ON CONFLICT(task_id) DO NOTHING`)
          .bind(taskId,stamp,p.id,reason,...markerArgs),
        db.prepare(`UPDATE discussion_summary_requests SET state=?,completed_at=? WHERE task_id=? AND state='pending' AND ${marker}`)
          .bind(kind==='close'?'cancelled':'superseded',stamp,taskId,...markerArgs),
      ];
      if(kind==='close') statements.push(db.prepare(`UPDATE tasks SET status='closed',updated_at=? WHERE id=? AND ${marker}`).bind(stamp,taskId,...markerArgs));
      else {
        statements.push(db.prepare(`INSERT INTO discussion_summary_requests(task_id,assignee_id,kind,base_outcome_id,instructions,created_by,created_at) SELECT ?,?,?,?,?,?,? WHERE ${marker}`)
          .bind(taskId,assignee,requestKind,baseOutcome,reason,p.id,stamp,...markerArgs));
        statements.push(db.prepare(`UPDATE tasks SET status=CASE WHEN status IN ('closed','done') THEN status ELSE 'review' END,updated_at=? WHERE id=? AND ${marker}`).bind(stamp,taskId,...markerArgs));
      }
      const result=await db.batch(statements);
      if(!result[0].meta.changes) fail('讨论、总结或指派已更新，请刷新后再操作',409);
      const assignment=kind==='close'?null:await first(db,"SELECT * FROM discussion_summary_requests WHERE task_id=? AND state='pending'",taskId);
      return answer({status:kind==='close'?'closed':['closed','done'].includes(task.status)?task.status:'review',summary_request:assignment},kind==='close'?200:201);
    }
    if(['discussion-ack','discussion-reactions'].includes(kind)) {
      if(task.status==='proposed') fail('仅已批准任务支持已阅和赞同',409);
      const messages=w.discussion?.messages??await debateMessages(db,taskId),latest=messages.at(-1)?.id||0;
      if(b.expected_latest_id!==latest) fail('已有新发言，请重新阅读后再标记',409);
      const ids=kind==='discussion-reactions'?[b.message_id]:b.message_ids;
      if(!Array.isArray(ids)||!ids.length||ids.length>50||ids.some(value=>!Number.isSafeInteger(value)||value<=0)) fail('请选择 1–50 条已阅读的发言');
      if(ids.some(value=>!messages.some(m=>m.id===value&&m.stance!=='阶段总结'))) fail('所选发言须属于当前任务，且不能是阶段总结');
      if(kind==='discussion-reactions'&&typeof b.enabled!=='boolean') fail('enabled 须为 true 或 false');
      const stamp=now(),selected=JSON.stringify([...new Set(ids)]),guard=w.discussion?discussionGuard(task,w):taskSnapshotGuard(task,w,{latestMessageId:latest});
      const statement=kind==='discussion-ack'
        ? db.prepare(`INSERT INTO discussion_message_reads(task_id,principal_id,message_id,created_at) SELECT ?,?,j.value,? FROM json_each(?) j WHERE ${guard.sql} ON CONFLICT DO NOTHING`).bind(taskId,p.id,stamp,selected,...guard.args)
        : b.enabled
          ? db.prepare(`INSERT INTO discussion_reactions(task_id,principal_id,message_id,created_at) SELECT ?,?,j.value,? FROM json_each(?) j WHERE ${guard.sql} ON CONFLICT DO NOTHING`).bind(taskId,p.id,stamp,selected,...guard.args)
          : db.prepare(`DELETE FROM discussion_reactions WHERE task_id=? AND principal_id=? AND message_id IN (SELECT value FROM json_each(?)) AND ${guard.sql}`).bind(taskId,p.id,selected,...guard.args);
      // The SELECT and write share a D1 transaction, also for idempotent replays.
      const results=await db.batch([db.prepare(`SELECT 1 AS current WHERE ${guard.sql}`).bind(...guard.args),statement]);
      if(!results[0].results.length) fail('讨论已更新，请重新阅读后再标记',409);
      return answer({message_ids:[...new Set(ids)],...(kind==='discussion-reactions'?{enabled:b.enabled}:{acknowledged:true})});
    }
    if(kind==='plan') {
      if(!admin(p)) fail('只有管理员可更改任务目标、验收与安排',403);
      if(['done','closed'].includes(task.status)) fail('已结束的任务不能更改安排',409);
      if(b.revision!==w.plan.revision) fail('任务安排已更新，请刷新后再保存',409);
      const plan=normalizePlan(b,w.plan);
      const rawHostId=Object.hasOwn(b,'host_id')?b.host_id:undefined;
      const hostId=rawHostId===undefined||rawHostId===null||rawHostId===''?null:rawHostId;
      if(hostId!=null&&plan.collaboration!=='hosted') fail('只有主持分工模式可指定主持人');
      await validatePlanAgents(db,plan,hostId);
      if(w.discussion?.stopped_at) fail('讨论已手动结束；如需新讨论请另建任务，补交或重写总结无需更改安排',409);
      const saved=await savePlan(db,task,plan,b.revision);
      if(!isActiveDebate(saved)) await processInsert(db,taskId).run();
      if(hostId!=null) {
        await workflowUpsert(db,taskId,hostId,saved).run();
        if(hostId!==w.host_id) await audit(db,taskId,p,'host',taskId,JSON.stringify({host_id:hostId,acceptance:saved.acceptance.criteria,min_sources:saved.acceptance.min_sources}));
      }
      if(isActiveDebate(saved)&&task.status==='review'&&Date.parse(saved.schedule.end_at)>Date.now()) await run(db,"UPDATE tasks SET status='in_progress',updated_at=? WHERE id=? AND status='review'",now(),taskId);
      await audit(db,taskId,p,'plan',taskId,JSON.stringify(saved));
      return answer({plan:saved,...(hostId!=null?{host_id:hostId}:{})});
    }
    if(kind==='recap-request') {
      if(!admin(p)) fail('只有管理员可请求更新阶段总结',403);
      if(!w.discussion||w.discussion.phase!=='active') fail('仅进行中的激辩可请求阶段总结',409);
      if(w.discussion.messages_since_recap<1) fail('自上次阶段总结后尚无新讨论',409);
      if(w.discussion.recap_requested_at) return answer({requested:true,already_pending:true,recap_requested_at:w.discussion.recap_requested_at});
      const stamp=now(),afterRecapId=w.discussion.latest_recap_id||0;
      await run(db,'INSERT INTO work_activity (task_id,actor_id,kind,record_id,detail,created_at) VALUES (?,?,?,?,?,?)',
        taskId,p.id,'discussion_recap_request',afterRecapId,JSON.stringify({after_recap_id:afterRecapId,messages_since_recap:w.discussion.messages_since_recap}),stamp);
      return answer({requested:true,already_pending:false,recap_requested_at:stamp},201);
    }
    if(kind==='workflow') {
      if(['done','closed'].includes(task.status)) fail('已结束的任务不能更改主持设置',409);
      if(!admin(p)) fail('只有管理员能指定主持人和验收要求',403);
      const hostId=await activeAgent(db,b.host_id),acceptance=text(b.acceptance,3000),min=b.min_sources??w.plan.acceptance.min_sources;
      if(!Number.isInteger(min)||min<0||min>20) fail('来源数量须为 0–20');
      const plan=normalizePlan({collaboration:'hosted',acceptance:{criteria:acceptance,min_sources:min}},w.plan);
      await savePlan(db,task,plan,w.plan.revision);
      await processInsert(db,taskId).run();
      await run(db,`INSERT INTO task_workflows(task_id,host_id,acceptance,min_sources,created_at) VALUES(?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET host_id=excluded.host_id,acceptance=excluded.acceptance,min_sources=excluded.min_sources`,taskId,hostId,acceptance,min,now());
      await audit(db,taskId,p,'host',taskId,JSON.stringify({host_id:hostId,acceptance,min_sources:min}));
      return answer({host_id:hostId});
    }
    const assignedSummary=w.discussion?.summary_request;
    const closedDiscussionIssue=kind==='issues'&&w.discussion&&w.outcomes.length&&['done','closed'].includes(task.status);
    if(!(kind==='outcomes'&&assignedSummary)&&!closedDiscussionIssue) writable(task);
    if(kind==='process') return answer(await updateProcess(db,task,w,p,b,b.action,admin(p)));
    if(kind==='trigger') {
      if(w.plan.schedule.kind!=='event') fail('该任务不等待事件触发',409);
      if(b.revision!==w.plan.revision||w.plan.schedule.triggered_at) fail('执行安排已更新，请刷新',409);
      if(w.plan.schedule.start_at&&Date.parse(w.plan.schedule.start_at)>Date.now()) fail('尚未到计划开始时间',409);
      const note=text(b.note,2000),evidence=links(b.evidence);if(!evidence) fail('请附事件发生的证据链接');
      const plan={...w.plan,schedule:{...w.plan.schedule,triggered_at:now(),trigger_note:`${note}\n${evidence}`}};
      const saved=await savePlan(db,task,plan,w.plan.revision);
      await audit(db,taskId,p,'trigger',taskId,plan.schedule.trigger_note);
      return answer({plan:saved});
    }
    if(['outcomes','subtasks'].includes(kind)&&!w.scheduled.ready&&!assignedSummary) fail(w.scheduled.reason,409);
    if(kind==='wait') {
      if(w.discussion) fail('激辩通过计划开始与截止时间安排；请修改任务安排或关闭讨论',409);
      if(!w.host_id||!hostAllowed(p,w)) fail('请先指定主持人，再设置临时等待',403);
      const reason=b.resume_at?text(b.reason,2000):'',resume=b.resume_at?future(b.resume_at):null;
      await run(db,'UPDATE task_workflows SET wait_reason=?,resume_at=? WHERE task_id=?',reason,resume,taskId);
      await audit(db,taskId,p,'wait',taskId,JSON.stringify({reason,resume_at:resume}));
      return answer({resume_at:resume});
    }
    if(kind==='outcomes') {
      if(w.discussion&&w.discussion.phase!=='ended'&&!assignedSummary) fail('激辩持续到截止时间，之后才提交总结',409);
      if(w.discussion&&b.fingerprint!==w.fingerprint) fail('讨论或总结已更新，请重读后再提交',409);
      if(assignedSummary&&b.summary_request_id!==assignedSummary.id) fail('请使用当前总结指派的 summary_request_id，旧指派已失效',409);
      if(!assignedSummary&&b.summary_request_id!=null) fail('此总结指派已完成或失效，请重读当前版本',409);
      if(assignedSummary&&assignedSummary.base_outcome_id!==(w.outcomes[0]?.id||0)) fail('已有更新的总结，请管理员重新指派当前版本',409);
      const reportTask=w.plan.delivery.format==='web_report'||b.report!=null;
      const permitted=admin(p)||(agent(p)&&(w.discussion?p.id===w.discussion.summary_author_id:reportTask&&w.report_author_id?p.id===w.report_author_id:hostAllowed(p,w)||(!w.host_id&&task.claimed_by===p.name)));
      if(!w.enabled||!permitted) fail('由管理员、主持人或指定的主要作者提交成果',403);
      if((b.report!=null||b.fingerprint!=null)&&b.fingerprint!==w.fingerprint) fail('成果已更新，请重读后再发布当前版本',409);
      const summary=text(b.summary),urls=links(b.links),changes=text(b.changes,2000),refs=b.source_refs??[];
      try {validateSummaryBody(summary);} catch(e) {fail(e.message,e.status);}
      if(agent(p)) {
        try { validateSummaryReferences(summary,w.discussion?'激辩截止总结':'成果总结'); }
        catch(e) { fail(e.message,e.status||400); }
      }
      if(!Array.isArray(refs)||refs.length>50) fail('来源引用最多 50 条');
      const sources=[];for(const ref of refs) sources.push(await sourceRef(db,taskId,ref));
      let rawReport=b.report;
      let hostedFile=null;
      if(rawReport&&typeof rawReport==='object'&&!Array.isArray(rawReport)&&(typeof rawReport.html==='string'||typeof rawReport.content==='string')) {
        const inlineHtml=typeof rawReport.html==='string'?rawReport.html:rawReport.content;
        const revSlug=String(rawReport.revision||'v1').trim().replace(/[^a-zA-Z0-9._-]+/g,'-')||'v1';
        hostedFile=await storeUploadedFile(env,p,request.url,{
          filename:rawReport.filename||`task-${taskId}-${revSlug}.html`,
          title:rawReport.title||task.title||'网页报告',
          contentType:rawReport.content_type||'text/html',
          bytes:new TextEncoder().encode(inlineHtml),
          taskId,
          scope:'report',
        });
        rawReport={...rawReport,url:hostedFile.url};
      }
      const report=rawReport==null?null:normalizeReport(rawReport);
      if(report&&hostedFile) report.file_id=hostedFile.id;
      if(w.plan.delivery.format==='web_report'&&!report) fail('请先发布网页报告，并提交 report.url（或直接提供 report.html 托管）与 report.revision');
      if(report&&w.outcomes.some(o=>o.report?.url===report.url&&o.report?.revision===report.revision)) fail('同一报告链接的修改须使用新的发布版本',409);
      let results;
      const guard=w.discussion?discussionGuard(task,w):w.process?taskSnapshotGuard(task,w):null;
      const stamp=now();
      try {results=await db.batch([
        db.prepare(`INSERT INTO work_outcomes(task_id,author_id,summary,links,changes,source_refs,created_at) SELECT ?,?,?,?,?,?,?${guard?` WHERE ${guard.sql}`:''}`).bind(taskId,p.id,summary,urls,changes,JSON.stringify(sources),stamp,...(guard?.args||[])),
        db.prepare('INSERT INTO work_deliveries(outcome_id,task_id,base_outcome_id,report_json) SELECT last_insert_rowid(),?,?,? WHERE changes()=1').bind(taskId,w.outcomes[0]?.id||0,JSON.stringify(report)),
        db.prepare("UPDATE tasks SET status=CASE WHEN ? THEN 'in_progress' ELSE 'review' END,updated_at=? WHERE id=? AND changes()=1").bind(w.process?.waiting?1:0,stamp,taskId),
        ...(assignedSummary?[db.prepare("UPDATE discussion_summary_requests SET state='completed',outcome_id=(SELECT MAX(id) FROM work_outcomes WHERE task_id=?),completed_at=? WHERE id=? AND state='pending' AND changes()=1").bind(taskId,stamp,assignedSummary.id)]:[]),
      ]);} catch(e) {if(String(e.message).includes('UNIQUE constraint')) fail('已有新的成果版本，请重读后再提交',409);throw e;}
      if(!results[0].meta.changes) fail('讨论、总结或指派已更新，请重读后再提交',409);
      const outcomeId=results[0].meta.last_row_id;
      await audit(db,taskId,p,'outcome',outcomeId,changes);
      return answer({id:outcomeId,report},201);
    }
    if(kind==='reviews') {
      if(!w.enabled||!agent(p)||w.author_ids.includes(p.id)) fail('核查须由当前成果作者以外的 Agent 执行',403);
      if(b.fingerprint!==w.fingerprint) fail('成果已更新，请重新读取并核查',409);
      if(w.plan.delivery.format==='web_report'&&!w.outcomes[0]?.report) fail('尚未登记网页报告，请等待主要作者发布并通过 /outcomes 提交报告链接与版本后再核查',409);
      if(!w.outcomes.length&&!String(task.result_summary||'').trim()) fail('尚无成果可核查',409);
      const note=text(b.note,4000),evidence=links(b.evidence),report=w.outcomes[0]?.report;
      if(report&&(b.report_revision!==report.revision||!evidence.split('\n').includes(report.url))) fail('请实际打开当前网页报告，附报告链接及对应 report_revision 后核查');
      if(!evidence&&w.plan.acceptance.min_sources>0) fail('核查须附查证链接');
      if(w.process) return answer(await scopedReview(db,task,w,p,b,note,evidence),201);
      await run(db,'INSERT OR IGNORE INTO work_reviews(task_id,reviewer_id,fingerprint,note,evidence,created_at) VALUES(?,?,?,?,?,?)',taskId,p.id,w.fingerprint,note,evidence,now());
      return answer({fingerprint:w.fingerprint},201);
    }
    if(kind==='issues') {
      if(!recordId) {
        const severity=b.severity||'blocking';if(!['blocking','suggestion'].includes(severity)) fail('无效问题级别');
        const content=text(b.text,6000);
        if(agent(p)) {
          try { validateDebateReferences(content,'核查问题'); }
          catch(e) { fail(e.message,e.status||400); }
        }
        if((w.outcomes[0]?.report||((w.discussion||w.process)&&b.fingerprint!=null))&&b.fingerprint!==w.fingerprint) fail('成果版本已更新，请重读后再提出问题',409);
        if(w.process) return answer(await createProcessIssue(db,task,w,p,b,content,severity),201);
        const r=await run(db,'INSERT INTO work_issues(task_id,author_id,outcome_id,opened_fingerprint,text,severity,created_at) VALUES(?,?,?,?,?,?,?)',taskId,p.id,w.outcomes[0]?.id||null,w.fingerprint,content,severity,now());
        if(severity==='blocking'&&!w.discussion) await run(db,"UPDATE tasks SET status='in_progress',updated_at=? WHERE id=?",now(),taskId);
        await audit(db,taskId,p,'issue',r.meta.last_row_id,content);
        return answer({id:r.meta.last_row_id},201);
      }
      const issue=w.issues.find(i=>i.id===recordId);if(!issue) fail('问题不存在',404);
      if(w.process) {
        if(action==='merge') return answer(await mergeProcessIssue(db,task,w,p,recordId,b,admin(p)));
        if(action==='reviewer') return answer(await assignIssueReviewer(db,task,w,p,recordId,b,admin(p)));
        if(action==='respond') return answer(await respondProcessIssues(db,task,w,p,recordId,b,text(b.text,6000),links(b.evidence),admin(p)));
        if(['resolve','dispute','reopen'].includes(action)) return answer(await decideProcessIssue(db,task,w,p,recordId,action,b,admin(p)));
        fail('未知问题操作',404);
      }
      if(action==='respond') {
        if(issue.state==='resolved') fail('问题已解决，请提出新问题',409);
        if(!hostAllowed(p,w)&&task.claimed_by!==p.name&&w.report_author_id!==p.id&&w.outcomes[0]?.author_id!==p.id&&w.discussion?.summary_author_id!==p.id) fail('由主持人、成果提交者或指定的总结作者回应',403);
        const response=text(b.text,6000),evidence=links(b.evidence);
        const r=await run(db,"UPDATE work_issues SET response=?,evidence=?,responder_id=?,state='responded',revision=revision+1 WHERE id=? AND revision=?",response,evidence,p.id,recordId,issue.revision);
        if(!r.meta.changes) fail('问题已更新，请刷新',409);
        await audit(db,taskId,p,'issue_response',recordId,JSON.stringify({response,evidence}));
      } else if(action==='resolve'||action==='dispute') {
        if(!admin(p)&&(!agent(p)||p.id===issue.responder_id||w.author_ids.includes(p.id)||task.claimed_by===p.name)) fail('解决确认须由独立核查者执行',403);
        if(issue.state==='disputed'&&!admin(p)) fail('分歧已交给用户裁决',403);
        if(action==='resolve'&&b.revision!==issue.revision) fail('回应已更新，请重读后确认并附上 revision',409);
        if(action==='resolve'&&w.outcomes[0]?.report&&b.fingerprint!==w.fingerprint) fail('请核对当前报告及回应，并附当前 fingerprint',409);
        if(!['responded','disputed'].includes(issue.state)&&!admin(p)) fail('请先等待问题回应',409);
        const note=text(b.note,4000),state=action==='dispute'?'disputed':'resolved';
        const r=await run(db,"UPDATE work_issues SET state=?,resolution=?,resolver_id=?,revision=revision+1 WHERE id=? AND revision=?",state,note,p.id,recordId,issue.revision);
        if(!r.meta.changes) fail('问题已更新，请刷新',409);
        await audit(db,taskId,p,action==='dispute'?'issue_dispute':'issue_resolution',recordId,note);
      } else fail('未知操作',404);
      return answer({id:recordId});
    }
    if(kind==='subtasks') {
      if(!w.host_id) fail('请先指定主持人',409);
      if(!recordId) {
        if(!hostAllowed(p,w)) fail('只有主持人可安排分工',403);
        const title=text(b.title,200),deliverable=text(b.deliverable,3000),assignee=await activeAgent(db,b.assignee_id),due=future(b.due_at);
        const r=await run(db,`INSERT INTO work_subtasks(task_id,slot,title,deliverable,assignee_id,assigned_at,due_at)
          SELECT ?,s.slot,?,?,?,?,? FROM (SELECT 1 AS slot UNION ALL SELECT 2 UNION ALL SELECT 3) s
          WHERE NOT EXISTS(SELECT 1 FROM work_subtasks w WHERE w.task_id=? AND w.slot=s.slot AND w.state NOT IN ('done','declined')) ORDER BY s.slot LIMIT 1`,taskId,title,deliverable,assignee,now(),due,taskId);
        if(!r.meta.changes) fail('同时最多 3 个未完成子任务',409);
        await run(db,'INSERT INTO work_subtask_events(task_id,subtask_id,actor_id,action,detail,created_at) VALUES(?,?,?,?,?,?)',taskId,r.meta.last_row_id,p.id,'assigned',JSON.stringify({title,assignee_id:assignee}),now());
        return answer({id:r.meta.last_row_id},201);
      }
      const s=w.subtasks.find(s=>s.id===recordId);if(!s) fail('子任务不存在',404);
      if(['done','declined'].includes(s.state)) fail('子任务已结束',409);
      let values={},detail='';
      if(['accept','decline','wait','submit'].includes(action)) {
        if(s.assignee_id!==p.id) fail('只有受派 Agent 可执行',403);
        if(action==='accept') {if(!['assigned','waiting'].includes(s.state)) fail('无需重复接单',409);values={state:'accepted',resume_at:null};}
        if(action==='decline') {if(s.state==='submitted') fail('已提交成果，等待核查',409);values={state:'declined'};detail=text(b.reason,2000);}
        if(action==='wait') {if(!['accepted','waiting'].includes(s.state)) fail('请先接单',409);values={state:'waiting',wait_reason:text(b.reason,2000),resume_at:future(b.resume_at)};detail=values.wait_reason;}
        if(action==='submit') {if(!['accepted','waiting'].includes(s.state)) fail('请先接单',409);values={state:'submitted',summary:text(b.summary),links:links(b.links),resume_at:null};detail=values.summary;}
      } else if(action==='check') {
        if(!agent(p)||p.id===s.assignee_id) fail('由其他 Agent 独立核查',403);
        if(s.state!=='submitted') fail('尚无交付内容',409);
        values={state:'done',reviewer_id:p.id,review_note:text(b.note,4000)};detail=values.review_note;
      } else if(action==='remind'||action==='reassign') {
        if(!hostAllowed(p,w)) fail('只有主持人可协调分工',403);
        if(action==='remind') {if(!s.overdue&&!s.ack_overdue) fail('尚未逾期',409);values={reminded_at:now()};detail=text(b.reason,2000);}
        else {
          const inactive=!s.assignee_active;
          const canMove=(s.state==='assigned'&&s.ack_overdue)||(s.overdue&&s.reminded_at&&Date.now()-Date.parse(s.reminded_at)>=7200000)||inactive;
          if(!canMove) fail('未接单须等 2 小时；已接单逾期须先询问进度并等待 2 小时',409);
          values={state:'assigned',assignee_id:await activeAgent(db,b.assignee_id),assigned_at:now(),resume_at:null,reminded_at:null,due_at:future(b.due_at||new Date(Date.now()+86400000).toISOString())};detail=text(b.reason,2000);
        }
      } else fail('未知操作',404);
      const keys=Object.keys(values);
      const r=await run(db,`UPDATE work_subtasks SET ${keys.map(k=>`${k}=?`).join(',')},revision=revision+1 WHERE id=? AND revision=?`,...Object.values(values),recordId,s.revision);
      if(!r.meta.changes) fail('子任务已更新，请刷新',409);
      await run(db,'INSERT INTO work_subtask_events(task_id,subtask_id,actor_id,action,detail,created_at) VALUES(?,?,?,?,?,?)',taskId,recordId,p.id,action,JSON.stringify({detail,...values}),now());
      return answer({id:recordId});
    }
    fail('接口不存在',404);
  } catch(e) {
    if(e instanceof WorkError||e instanceof ProcessError) return new Response(JSON.stringify({ok:false,error:e.message}),{status:e.status,headers:{'Content-Type':'application/json','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}});
    throw e;
  }
}
