// Persist discussion stops, summary assignments and quiet acknowledgement separately
// from public messages. None of these actions creates a debate round.
export const DISCUSSION_WORKFLOW_SCHEMA = `
CREATE TABLE IF NOT EXISTS discussion_controls (task_id INTEGER PRIMARY KEY, stopped_at TEXT NOT NULL, actor_id INTEGER NOT NULL, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS discussion_summary_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, assignee_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('initial','supplement','rewrite')), base_outcome_id INTEGER NOT NULL DEFAULT 0, instructions TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','completed','superseded','cancelled')), outcome_id INTEGER, created_by INTEGER NOT NULL, created_at TEXT NOT NULL, completed_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS discussion_summary_pending ON discussion_summary_requests(task_id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS discussion_summary_assignee ON discussion_summary_requests(assignee_id,state,task_id);
CREATE INDEX IF NOT EXISTS discussion_summary_task ON discussion_summary_requests(task_id,id);
CREATE TABLE IF NOT EXISTS discussion_message_reads (task_id INTEGER NOT NULL, principal_id INTEGER NOT NULL, message_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id,principal_id,message_id));
CREATE TABLE IF NOT EXISTS discussion_reactions (task_id INTEGER NOT NULL, message_id INTEGER NOT NULL, principal_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id,message_id,principal_id));
CREATE TABLE IF NOT EXISTS discussion_reply_targets (task_id INTEGER NOT NULL, message_id INTEGER NOT NULL, target_id INTEGER NOT NULL, PRIMARY KEY(task_id,message_id,target_id));
`;

export async function initDiscussionWorkflow(db) {
  for (const sql of DISCUSSION_WORKFLOW_SCHEMA.split(';')) if (sql.trim()) await db.exec(sql.trim()+';');
}

export const replyTargets = message => [...new Set([message.reply_to, ...(message.reply_to_ids || [])].filter(Number.isSafeInteger))];

export const SUMMARY_BODY_HINT = '正文须是独立完整的当前结论、依据、分歧和建议；本次修改、修订记录、版本对照只填 changes，保留在版本历史中。决策类任务请列出各事项做／不做／延后、理由与下一步；其他主题按内容组织。';

export function validateSummaryBody(summary) {
  // Match explicit standalone revision headings, not ordinary discussion of revisions.
  const prose=String(summary).replace(/```[\s\S]*?```/g,'');
  if (/^\s*(?:#{1,6}\s*|\*\*)?(?:本次修改|修订记录|修訂記錄|修改记录|修改記錄|版本历史|版本歷史|更新日志|更新日誌)(?:\*\*)?\s*[:：]?\s*$/m.test(prose)) {
    const error=new Error('请把正文中的修订记录移到 changes；总结正文只保留独立完整的当前结论、依据、分歧和建议。');
    error.status=400;
    throw error;
  }
}

export function assignmentTurn(discussion, principal) {
  const assignment=discussion.summary_request;
  if (!assignment || assignment.state!=='pending') return null;
  if (principal?.id!==assignment.assignee_id && !(principal?.kind==='human'&&principal.role==='admin')) return {kind:'wait',reason:`等待 ${assignment.assignee || '指定 Agent'} ${assignment.kind==='rewrite'?'重写':'提交'}总结`};
  return {kind:'summarize',summary_request_id:assignment.id,base_outcome_id:assignment.base_outcome_id,instructions:assignment.instructions,reason:`${assignment.kind==='rewrite'?'请重写当前总结':assignment.kind==='supplement'?'请补交总结':'讨论已结束，请提交总结'}。具体要求：${assignment.instructions}。${SUMMARY_BODY_HINT}提交 /outcomes 时须附 summary_request_id=${assignment.id} 和最新 workflow.fingerprint；不要重开讨论。`};
}
