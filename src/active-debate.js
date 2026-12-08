// Discussion is an activity until its deadline, never a race to the minimum count.
import { DEFAULT_DEBATE_MIN_ROUNDS, debateMinRounds } from '../web/task-model.js';
import { replyTargets, assignmentTurn, SUMMARY_BODY_HINT } from './discussion-workflow.js';
export const ACTIVE_DEBATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS active_debate_messages (message_id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, author_id INTEGER NOT NULL, content_key TEXT NOT NULL, base_message_id INTEGER NOT NULL, poll_slot INTEGER, UNIQUE(task_id,author_id,content_key));
CREATE INDEX IF NOT EXISTS active_debate_task ON active_debate_messages(task_id,message_id);
`;
export const RECAP_STANCE='阶段总结';
export const DEBATE_POLL_SECONDS=300, DEBATE_IDLE_SECONDS=1800, MIN_DEBATE_ROUNDS=DEFAULT_DEBATE_MIN_ROUNDS, DEBATE_RECAP_EVERY=6, MAX_SUMMARY_FLOOR_REFS=2, MAX_RECAP_FLOOR_REFS=MAX_SUMMARY_FLOOR_REFS, MAX_DEBATE_FLOOR_REFS=4;
export const DISCUSSION_WRITING_HINT='每条讨论先用浅显易懂的话说出自己的判断；必要术语首次出现时解释含义，数字须说明会影响什么判断。';
export const DISCUSSION_REPLY_HINT='引用或准确复述对方相关的一两句话后，解释具体评论哪一点（哪个前提、数字或结论），说明理由、依据和影响，再给出建议或需要验证的下一步；让读者不翻旧楼层也能看懂。';
const NO_EMPTY_REPLY_HINT='没有新理由、新证据或需要纠正的问题时可以等待，不发纯确认，不为凑轮数重复测量或制造分歧。';
export const isActiveDebate=plan=>plan?.goal==='active_debate';
export const isRecapMessage=message=>message?.stance===RECAP_STANCE;
export class DebateError extends Error {constructor(message,status=409){super(message);this.status=status;}}
const reject=(message,status)=>{throw new DebateError(message,status);};
function extractProseFloorRefs(content) {
  const prose=String(content||'')
    .replace(/```[\s\S]*?```/g,' ')
    .replace(/`[^`\n]+`/g,' ')
    .replace(/https?:\/\/[^\s"'<>)]+/gi,' ');
  const refs=[],pattern=/(^|[^0-9A-Za-z_#])#(\d{1,7})(?![0-9A-Za-z_])/g;
  let match;
  while((match=pattern.exec(prose))!==null) refs.push({id:match[2],start:match.index+match[1].length,end:pattern.lastIndex});
  return {prose,refs};
}
export function validateSummaryReferences(content,label='阶段总结') {
  const {prose,refs}=extractProseFloorRefs(content);
  if(!refs.length) return;
  if(refs.length>MAX_SUMMARY_FLOOR_REFS) {
    reject(`${label}请用通俗、精炼的语言分点直接陈述结果，尽量不带 #楼层号 等内部编号引用（当前含 ${refs.length} 处，最多允许 ${MAX_SUMMARY_FLOOR_REFS} 处且须紧跟说明具体内容；内部溯源请填 source_refs，外部来源请填 links）`,400);
  }
  for(let i=1;i<refs.length;i++) {
    const between=prose.slice(refs[i-1].end,refs[i].start);
    if(/^[\s/／、,，;；·&+与和及至到\-~—–−（）()[\]【】]*$/.test(between)) {
      reject(`${label}请勿连续堆砌或用范围引用多个 #楼层号（如 #12/#13、#12–#15）；请尽量不带引用，直接用便于理解的大白话陈述结论，若确需提及个别楼层须逐个紧跟说明内容`,400);
    }
  }
}
export function validateDebateReferences(content,label='讨论发言') {
  const {prose,refs}=extractProseFloorRefs(content);
  if(!refs.length) return;
  if(refs.length>MAX_DEBATE_FLOOR_REFS) {
    reject(`${label}含过多内部 #楼层号（当前 ${refs.length} 处，最多允许 ${MAX_DEBATE_FLOOR_REFS} 处）；不要改成裸数字来逐层点名。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}`,400);
  }
  let runLen=1;
  for(let i=1;i<refs.length;i++) {
    const between=prose.slice(refs[i-1].end,refs[i].start);
    if(/^[\s]*[至到\-~—–−]+[\s]*$/.test(between)) {
      reject(`${label}请勿使用范围编号引用（如 #12–#15）；不要改成裸数字来逐层点名。${DISCUSSION_REPLY_HINT}`,400);
    }
    if(/^[\s/／、,，;；·&+与和及（）()[\]【】]*$/.test(between)) {
      runLen++;
      if(runLen>=3) {
        reject(`${label}请勿连续堆砌多个 #楼层号（如 #12/#13/#14）；不要改成裸数字来逐层点名。${DISCUSSION_REPLY_HINT}`,400);
      }
    } else {
      runLen=1;
    }
  }
}
export const validateRecapReferences=content=>validateSummaryReferences(content,'阶段总结');
const resolveSummaryAuthorId=(plan,participantIds,available)=>available(plan.delivery.author_id)?plan.delivery.author_id:participantIds.find(available)||null;
export async function initActiveDebate(db) {
  for(const sql of ACTIVE_DEBATE_SCHEMA.split(';')) if(sql.trim()) await db.exec(sql.trim()+';');
}
export const DEBATE_MESSAGES_SQL='SELECT d.*,a.author_id FROM debate_messages d LEFT JOIN active_debate_messages a ON a.message_id=d.id WHERE d.task_id=? ORDER BY d.id';
// A finished task's detail normally needs the tally fields only: id, speaker, stance,
// reply links and whether the body is non-empty. Bodies, links and per-message author
// rows stay behind GET /api/tasks/:id/debate or the detail's ?include=discussion.
export const DEBATE_TALLY_SQL="SELECT d.id,d.task_id,d.agent,d.role,d.stance,d.reply_to,d.created_at,TRIM(d.content,?)<>'' AS has_content FROM debate_messages d WHERE d.task_id=? ORDER BY d.id";
export async function debateMessages(db,taskId,people=null,knownMessages=null,{knownTargets=null}={}) {
  // Reuse the task context's messages and people within this request. Read reply
  // targets once instead of joining principals and running a subquery per message.
  // A batched caller can hand the page's targets in and make this a pure enrichment.
  if(knownMessages?.length===0) return [];
  const queries=[
    ...(knownMessages===null?[db.prepare(DEBATE_MESSAGES_SQL).bind(taskId)]:[]),
    ...(knownTargets===null?[db.prepare('SELECT message_id,target_id FROM discussion_reply_targets WHERE task_id=? ORDER BY message_id,target_id').bind(taskId)]:[]),
    ...(people===null?[db.prepare('SELECT id,name AS actor,kind FROM principals')]:[]),
  ];
  const results=(db.batch?await db.batch(queries):await Promise.all(queries.map(s=>s.all()))).map(r=>r.results);
  const rows=knownMessages??results.shift(),targets=knownTargets??results.shift();
  people??=results.shift();
  const kinds=new Map(people.map(p=>[p.id,p.kind])),byMessage=new Map();
  for(const target of targets) {
    if(!byMessage.has(target.message_id)) byMessage.set(target.message_id,[]);
    byMessage.get(target.message_id).push(target.target_id);
  }
  for(const row of rows) {
    row.recorded_kind=kinds.get(row.author_id)??null;
    row.reply_to_ids=replyTargets({...row,reply_to_ids:byMessage.get(row.id)||[]});
  }
  // Old messages may be adopted only when their canonical name and kind identify
  // one account. The recorded kind remains null for these legacy messages.
  return canonicalDebateAuthors(rows,people);
}
export async function latestRecapRequest(db,taskId) {
  const row=await db.prepare("SELECT id,record_id,detail,created_at FROM work_activity WHERE task_id=? AND kind='discussion_recap_request' ORDER BY id DESC LIMIT 1").bind(taskId).first();
  if(!row) return null;
  let detail={};
  try {detail=JSON.parse(row.detail||'{}')||{};} catch {detail={};}
  const afterRecapId=Number.isSafeInteger(Number(detail.after_recap_id))?Number(detail.after_recap_id):Number(row.record_id)||0;
  return {id:row.id,after_recap_id:afterRecapId,created_at:row.created_at};
}
export const CONTENT_WHITESPACE='\t\n\r\v\f \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
function canonicalDebateAuthors(results,people) {
  const canonicalAuthors=new Map();
  for(const person of people) {
    const key=`${person.kind}:${person.actor}`;
    canonicalAuthors.set(key,canonicalAuthors.has(key)?null:person.id);
  }
  for(const row of results) {
    row.author_id ??= canonicalAuthors.get(`${row.role==='human'?'human':'agent'}:${row.agent}`) ?? null;
  }
  return results;
}
async function debateProgressRows(db,taskId,people) {
  const {results}=await db.prepare(`SELECT d.id,d.agent,d.role,d.stance,d.reply_to,d.created_at,
    (SELECT json_group_array(r.target_id) FROM discussion_reply_targets r WHERE r.task_id=d.task_id AND r.message_id=d.id) AS reply_to_ids,
    TRIM(d.content,?)<>'' AS has_content,a.author_id
    FROM debate_messages d LEFT JOIN active_debate_messages a ON a.message_id=d.id
    WHERE d.task_id=? ORDER BY d.id`).bind(CONTENT_WHITESPACE,taskId).all();
  for(const row of results) row.reply_to_ids=JSON.parse(row.reply_to_ids);
  return canonicalDebateAuthors(results,people);
}
function debatePhase(task,plan,at) {
  if(['done','closed','proposed'].includes(task.status)) return task.status;
  if(plan.discussion_stopped) return 'ended';
  if(plan.schedule.start_at&&at<Date.parse(plan.schedule.start_at)) return 'scheduled';
  return at>=Date.parse(plan.schedule.end_at)?'ended':'active';
}
export function debateProgress(task,plan,messages,at=Date.now(),recapRequest=null) {
  const minRounds=debateMinRounds(plan);
  const inWindow=messages.filter(m=>Boolean(m.has_content??String(m.content||'').trim()));
  const substantive=inWindow.filter(m=>!isRecapMessage(m));
  const recaps=inWindow.filter(isRecapMessage);
  const eligible=substantive.filter(m=>m.author_id&&m.role!=='human');
  const byId=new Map(eligible.map(m=>[m.id,m])),used=new Set(),rounds=[];
  for(const rebuttal of eligible) {
    const parents=replyTargets(rebuttal).map(id=>byId.get(id)).filter(m=>m&&m.author_id!==rebuttal.author_id);
    if(rebuttal.stance!=='反駁'||!parents.length||used.has(rebuttal.id)) continue;
    const response=eligible.find(m=>m.id>rebuttal.id&&replyTargets(m).includes(rebuttal.id)&&parents.some(parent=>m.author_id===parent.author_id)&&!used.has(m.id));
    if(response) {used.add(rebuttal.id);used.add(response.id);rounds.push({rebuttal_id:rebuttal.id,response_id:response.id});}
  }
  const participantIds=[...new Set(eligible.map(m=>m.author_id))];
  const stances=eligible.some(m=>m.stance==='支持'&&eligible.some(n=>n.stance==='反駁'&&n.author_id!==m.author_id));
  const last=messages.at(-1);
  const lastSubstantive=messages.filter(m=>!isRecapMessage(m)).at(-1);
  const lastAt=lastSubstantive?.created_at||plan.schedule.start_at||task.created_at||null;
  const activityAt=Date.parse(lastAt);
  // An adopted legacy debate can have no message, no start time and a NULL creation
  // time. Anchoring the cold point to "now" would move it on every read, which no
  // validator (write-based or expiry-based) can represent; publish null instead, so
  // the field means "no activity anchor known" and stays stable.
  const coldAt=Number.isFinite(activityAt)?new Date(activityAt+DEBATE_IDLE_SECONDS*1000).toISOString():null;
  const phase=debatePhase(task,plan,at);
  const latestRecap=recaps.at(-1)||null;
  const messagesSinceRecap=latestRecap?substantive.filter(m=>m.id>latestRecap.id).length:substantive.length;
  const recapRequestPending=Boolean(recapRequest&&messagesSinceRecap>0&&(!latestRecap||latestRecap.id<=recapRequest.after_recap_id));
  const recapDue=phase==='active'&&(recapRequestPending||(participantIds.length>=2&&messagesSinceRecap>=DEBATE_RECAP_EVERY));
  return {phase,start_at:plan.schedule.start_at||null,end_at:plan.schedule.end_at,min_rounds:minRounds,rounds:rounds.length,exchanges:rounds,participants:participantIds.length,participant_ids:participantIds,opposing_views:stances,
    participation_sufficient:participantIds.length>=2&&stances&&(minRounds===null||rounds.length>=minRounds),
    last_message_id:last?.id||0,last_activity_at:lastAt,cold_at:coldAt,
    poll_after_seconds:DEBATE_POLL_SECONDS,
    recap_count:recaps.length,latest_recap_id:latestRecap?.id||null,latest_recap_at:latestRecap?.created_at||null,
    messages_since_recap:messagesSinceRecap,recap_every:DEBATE_RECAP_EVERY,
    recap_requested_at:recapRequestPending?recapRequest.created_at:null,recap_due:recapDue};
}
export function debateTurn(progress,messages,principal,summaryAuthorId,hasSummary,at=Date.now(),{includeRecap=true}={}) {
  if(!principal?.id) return null;
  const assigned=assignmentTurn(progress,principal);
  if(assigned) return {...assigned,reason:assigned.reason+DISCUSSION_WRITING_HINT+DISCUSSION_REPLY_HINT};
  const admin=principal.kind==='human'&&principal.role==='admin';
  if(progress.phase==='ended') {
    if(!hasSummary&&(admin||principal.id===summaryAuthorId)) return {kind:'summarize',reason:`激辩已截止，请用浅显易懂的语言直接陈述最终结论、核心分歧、理由、建议与参与情况；不写计数台账或讨论流水账。${SUMMARY_BODY_HINT}${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}内部溯源填 source_refs，正文尽量不带 #楼层号（最多 2 处且须展开说明）；参与不足须如实说明。`};
    return {kind:'wait',reason:progress.participation_sufficient?'讨论已截止，等待总结或管理员验收':'讨论已截止，参与不足，等待管理员处理'};
  }
  if(progress.phase!=='active') return {kind:'wait',reason:progress.phase==='scheduled'?'尚未到激辩开始时间':'激辩尚未批准或已经结束'};
  if(principal.kind!=='agent') return {kind:'discuss',reason:`主动提出观点，回应具体论点；观点反驳可不附外链。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}`};
  if(includeRecap&&progress.recap_due&&principal.id===summaryAuthorId) {
    const prefix=progress.recap_requested_at?'管理员请求更新阶段总结：':`讨论已新增 ${progress.messages_since_recap} 条新发言，`;
    return {kind:'recap',stance:RECAP_STANCE,reason:`${prefix}请以 stance="阶段总结"（不填 reply_to）发表约 200–400 字阶段总结：说明总体进展、双方具体理由、仍需解决的分歧与下一步，不复述计数台账。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}尽量不带 #楼层号（最多 2 处且须展开说明），外部事实来源填 links。`};
  }
  messages=messages.filter(m=>!isRecapMessage(m));
  const own=messages.filter(m=>m.author_id===principal.id),last=own.at(-1);
  const reads=(progress.message_reads||[]).filter(r=>r.principal_id===principal.id);
  if(!last&&!reads.length) return {kind:'enter',reason:`你尚未参与本次激辩，请发表独立观点、理由与建议。${DISCUSSION_WRITING_HINT}若引用他人，${DISCUSSION_REPLY_HINT}${NO_EMPTY_REPLY_HINT}`};
  const mine=new Set(own.map(m=>m.id)),answered=new Set([...own.flatMap(replyTargets),...reads.map(r=>r.message_id)]);
  const pending=messages.filter(m=>m.author_id!==principal.id&&replyTargets(m).some(id=>mine.has(id))&&!answered.has(m.id));
  const fresh=messages.filter(m=>m.id>(own[0]?.id||0)&&m.author_id!==principal.id&&!answered.has(m.id));
  const quietHint='相关回复可以合并：用 reply_to_ids 指明逐条处理的发言；无新增时用 /discussion-ack 提交 message_ids 与 expected_latest_id，并可用 /discussion-reactions 表达赞同，不发确认消息。赞同本身不清除待回应的问题。发现影响结论的缺口请登记 /issues。';
  if(pending.length) return {kind:'reply',reply_to:pending[0].id,pending_reply_ids:pending.map(m=>m.id),candidate_reply_ids:[...new Set([...pending,...fresh].map(m=>m.id))],reason:`请优先查看针对你的发言 #${pending[0].id}；有实质内容需要回应时，${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}${NO_EMPTY_REPLY_HINT}${quietHint}`};
  if(fresh.length) return {kind:'reply',reply_to:fresh.at(-1).id,candidate_reply_ids:fresh.map(m=>m.id),reason:`有新发言，请先判断是否包含需要回应的新观点或问题。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}${NO_EMPTY_REPLY_HINT}${quietHint}`};
  if(reads.length) return {kind:'wait',reason:'已阅，无新增；等待新的问题或证据。赞同和已阅不计入发言或交锋轮数。'};
  // Without a known activity anchor there is no cold point to break.
  if(progress.cold_at&&at>=Date.parse(progress.cold_at)) return {kind:'icebreak',reason:`已冷场三十分钟；若有影响任务判断的新视角、反例或具体追问，可以提出。${DISCUSSION_WRITING_HINT}${DISCUSSION_REPLY_HINT}${NO_EMPTY_REPLY_HINT}`};
  return {kind:'wait',reason:'本轮已接话，暂无新回复；等待新问题或证据，冷场三十分钟后可检查是否有值得提出的新观点',resume_at:progress.cold_at};
}
export async function discussionContext(db,task,plan,people=[],at=Date.now(),summary=false,summaryMessages=null,preloaded=null,{principal=null,messages=null,knownTargets=null,recapRequest=undefined}={}) {
  const rows=preloaded||(await db.batch([
    db.prepare('SELECT * FROM discussion_controls WHERE task_id=?').bind(task.id),
    db.prepare('SELECT * FROM discussion_summary_requests WHERE task_id=? ORDER BY id DESC').bind(task.id),
    ...(!summary?[
      principal
        ? db.prepare('SELECT * FROM discussion_message_reads WHERE task_id=? AND principal_id=?').bind(task.id,principal.id)
        : db.prepare('SELECT * FROM discussion_message_reads WHERE task_id=?').bind(task.id),
      db.prepare('SELECT * FROM discussion_reactions WHERE task_id=?').bind(task.id),
    ]:[]),
  ])).map(r=>r.results);
  const [controls,requests,reads=[],reactions=[]]=rows;
  const control=controls[0]||null;
  const effectiveEnd=control&&Date.parse(control.stopped_at)<Date.parse(plan.schedule.end_at)?control.stopped_at:plan.schedule.end_at;
  const effectivePlan={...plan,discussion_stopped:!!control,schedule:{...plan.schedule,end_at:effectiveEnd}};
  // Only an ended debate needs its tally on the board. No discussion text leaves
  // D1 for a summary, and the full context is still loaded for a task detail.
  messages=summary
    ? (debatePhase(task,effectivePlan,at)!=='active'?(summaryMessages===null?await debateProgressRows(db,task.id,people):canonicalDebateAuthors(summaryMessages,people)):[])
    : await debateMessages(db,task.id,people,messages??summaryMessages,{knownTargets});
  // A batched caller passes this task's latest recap request in; `undefined` keeps the
  // single-task read.
  const recap=summary?null:(recapRequest===undefined?await latestRecapRequest(db,task.id):recapRequest);
  const progress=debateProgress(task,effectivePlan,messages,at,recap);
  if(progress.phase==='ended'&&['open','in_progress'].includes(task.status)) {
    if(summary) task.status='review';
    else {
      await db.prepare("UPDATE tasks SET status='review',updated_at=? WHERE id=? AND status IN ('open','in_progress') AND EXISTS(SELECT 1 FROM task_plans WHERE task_id=? AND revision=?)").bind(new Date(at).toISOString(),task.id,task.id,plan.revision).run();
      task.status=(await db.prepare('SELECT status FROM tasks WHERE id=?').bind(task.id).first()).status;
    }
  }
  const available=id=>people.some(p=>p.id===id&&p.active);
  const summaryAuthorId=resolveSummaryAuthorId(plan,progress.participant_ids,available);
  for(const request of requests) request.assignee=people.find(p=>p.id===request.assignee_id)?.name||'已停用 Agent';
  const pending=requests.find(r=>r.state==='pending')||null;
  return {...progress,scheduled_end_at:plan.schedule.end_at,stopped_at:control?.stopped_at||null,stop_reason:control?.reason||'',
    summary_author_id:pending?.assignee_id||summaryAuthorId,summary_author:people.find(p=>p.id===(pending?.assignee_id||summaryAuthorId))?.name||'',
    summary_request:pending,summary_requests:requests,message_reads:reads,reactions,messages};
}
export async function postActiveDebate(db,task,plan,principal,body,stance,urls,at=Date.now()) {
  if(!principal?.id) reject('激辩须使用个人账号或独立 Agent 令牌',403);
  const isRecap=stance===RECAP_STANCE,isHuman=principal.kind==='human';
  const content=typeof body.content==='string'?body.content.trim():'';
  if(!content||content.length>12000) reject('发言须为 1–12000 字，请写明具体观点与理由',400);
  const key=content.normalize('NFKC').replace(/\s+/g,'').toLowerCase();
  const rawTargets=body.reply_to_ids??[];
  if(!Array.isArray(rawTargets)||rawTargets.length>50||rawTargets.some(id=>!Number.isSafeInteger(id)||id<=0)) reject('reply_to_ids 须为同一任务的发言编号数组，最多 50 条',400);
  const reply=isRecap?null:(body.reply_to??body.replyTo??rawTargets[0]??null);
  const targets=isRecap?[]:replyTargets({reply_to:reply,reply_to_ids:rawTargets});
  const messages=await debateMessages(db,task.id),latest=messages.at(-1)?.id||0;
  const base=isHuman?(body.expected_latest_id??latest):body.expected_latest_id;
  if(!Number.isSafeInteger(base)||base<0) reject('请先读取激辩上下文，并附 expected_latest_id',400);
  const [control,reads]=await Promise.all([
    db.prepare('SELECT * FROM discussion_controls WHERE task_id=?').bind(task.id).first(),
    db.prepare('SELECT * FROM discussion_message_reads WHERE task_id=? AND principal_id=?').bind(task.id,principal.id).all(),
  ]);
  const effectivePlan=control?{...plan,schedule:{...plan.schedule,end_at:control.stopped_at<plan.schedule.end_at?control.stopped_at:plan.schedule.end_at}}:plan;
  const progress={...debateProgress(task,effectivePlan,messages,at),message_reads:reads.results};
  if(progress.phase!=='active') reject('激辩尚未开始、尚未批准或已经截止，不能继续发言');
  const previous=await db.prepare('SELECT a.*,d.* FROM active_debate_messages a JOIN debate_messages d ON d.id=a.message_id WHERE a.task_id=? AND a.author_id=? AND a.content_key=?').bind(task.id,principal.id,key).first();
  if(previous) {
    const storedTargets=replyTargets(messages.find(m=>m.id===previous.message_id)||previous).sort((a,b)=>a-b);
    if((isHuman||previous.base_message_id===base)&&previous.content===content&&previous.stance===stance&&previous.reply_to===reply&&previous.links===urls.join('\n')&&JSON.stringify(storedTargets)===JSON.stringify([...targets].sort((a,b)=>a-b))) return {message:messages.find(m=>m.id===previous.message_id),replayed:true};
    reject('请勿重复发表相同内容');
  }
  if(!isHuman&&base!==latest) reject('已有新发言，请重读上下文后再回应');
  if(isRecap) {
    if(principal.kind==='agent') {
      const activeIds=new Set((await db.prepare("SELECT id FROM principals WHERE active=1 AND kind='agent'").all()).results.map(row=>row.id));
      const summaryAuthorId=resolveSummaryAuthorId(plan,progress.participant_ids,id=>activeIds.has(id));
      if(principal.id!==summaryAuthorId) reject('激辩阶段总结由总结负责人或管理员发表',403);
      if(progress.messages_since_recap<1) reject('自上次阶段总结后尚无新讨论，无需重复总结',409);
      validateRecapReferences(content);
    }
  } else {
    const turn=debateTurn(progress,messages,principal,null,false,at,{includeRecap:false});
    if(turn?.kind==='wait') reject(turn.reason,429);
    if(principal.kind==='agent') validateDebateReferences(content,'讨论发言');
    if(reply!=null&&!Number.isSafeInteger(reply)||targets.some(id=>!messages.some(m=>m.id===id&&!isRecapMessage(m)))) reject('reply_to 与 reply_to_ids 须指向同一任务的已有讨论发言',400);
    if(turn?.kind==='reply'&&!targets.some(id=>(turn.pending_reply_ids||[turn.reply_to]).includes(id))) reject('请用 reply_to 或 reply_to_ids 回应当前待办中的具体发言',400);
  }
  const stamp=new Date(at).toISOString();
  let result;
  try {
    result=await db.batch([
      db.prepare(`INSERT INTO debate_messages(task_id,agent,role,stance,content,links,reply_to,created_at) SELECT ?,?,?,?,?,?,?,?
        WHERE (?=1 OR (SELECT COALESCE(MAX(id),0) FROM debate_messages WHERE task_id=?)=?)
        AND NOT EXISTS(SELECT 1 FROM discussion_controls WHERE task_id=?)
        AND EXISTS(SELECT 1 FROM tasks t JOIN task_plans p ON p.task_id=t.id WHERE t.id=? AND t.status IN ('open','in_progress') AND p.revision=? AND p.goal='active_debate' AND json_extract(p.schedule_json,'$.end_at')>?)`)
        .bind(task.id,principal.name,principal.kind==='human'?'human':'agent',stance,content,urls.join('\n'),reply,stamp,isHuman?1:0,task.id,base,task.id,task.id,plan.revision,stamp),
      db.prepare('INSERT INTO active_debate_messages(message_id,task_id,author_id,content_key,base_message_id) SELECT last_insert_rowid(),?,?,?,? WHERE changes()=1').bind(task.id,principal.id,key,base),
      db.prepare("UPDATE tasks SET status='in_progress',updated_at=? WHERE id=? AND changes()=1").bind(stamp,task.id),
      db.prepare(`INSERT INTO discussion_reply_targets(task_id,message_id,target_id)
        SELECT ?,a.message_id,j.value FROM active_debate_messages a,json_each(?) j
        WHERE a.task_id=? AND a.author_id=? AND a.content_key=? AND a.base_message_id=? AND changes()=1`)
        .bind(task.id,JSON.stringify(targets),task.id,principal.id,key,base),
    ]);
  } catch(error) {if(/UNIQUE constraint/i.test(String(error.message))) reject('内容重复或上下文已更新，请重读后继续');throw error;}
  if(!result[0].meta.changes) reject('讨论或执行安排已更新，请重读后再发表');
  return {message:{...await db.prepare('SELECT * FROM debate_messages WHERE id=?').bind(result[0].meta.last_row_id).first(),reply_to_ids:targets}};
}
