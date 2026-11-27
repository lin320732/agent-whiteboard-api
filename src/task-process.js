import {debateMessages, validateDebateReferences, validateSummaryReferences, RECAP_STANCE} from './active-debate.js';
import {replyTargets} from './discussion-workflow.js';

export const TASK_PROCESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_processes (task_id INTEGER PRIMARY KEY, reviewer_id INTEGER, revision INTEGER NOT NULL DEFAULT 1, wait_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS work_issue_flow (issue_id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, reviewer_id INTEGER, merged_into INTEGER, response_id INTEGER, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS work_issue_flow_task ON work_issue_flow(task_id,issue_id);
CREATE TABLE IF NOT EXISTS work_issue_responses (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, author_id INTEGER NOT NULL, request_key TEXT NOT NULL UNIQUE, issue_ids_json TEXT NOT NULL, text TEXT NOT NULL, evidence TEXT NOT NULL, outcome_id INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS work_issue_responses_task ON work_issue_responses(task_id,id);
CREATE TABLE IF NOT EXISTS work_scoped_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, reviewer_id INTEGER NOT NULL, fingerprint TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('item','full')), item_ids_json TEXT NOT NULL, item_labels_json TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL, evidence TEXT NOT NULL, process_revision INTEGER NOT NULL, read_outcome_id INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id,reviewer_id,fingerprint,scope,item_ids_json,process_revision));
CREATE INDEX IF NOT EXISTS work_scoped_reviews_task ON work_scoped_reviews(task_id,id);
`;
export const PROCESS_BACKFILL = `INSERT OR IGNORE INTO task_processes(task_id,created_at,updated_at)
  SELECT t.id,COALESCE(t.created_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM tasks t JOIN task_plans p ON p.task_id=t.id WHERE p.goal<>'active_debate' AND t.status NOT IN ('done','closed')`;

export async function initTaskProcesses(db) {
  for(const sql of TASK_PROCESS_SCHEMA.split(';')) if(sql.trim()) await db.exec(sql.trim()+';');
  await db.prepare(PROCESS_BACKFILL).run();
}
export function processInsert(db,taskId=null) {
  return db.prepare(`INSERT OR IGNORE INTO task_processes(task_id,created_at,updated_at) SELECT ${taskId===null?'last_insert_rowid()':'?'},?,?`)
    .bind(...(taskId===null?[]:[taskId]),new Date().toISOString(),new Date().toISOString());
}
export class ProcessError extends Error {constructor(message,status=400){super(message);this.status=status;}}
const reject=(message,status=400)=>{throw new ProcessError(message,status);};
const one=async(db,sql,...args)=>db.prepare(sql).bind(...args).first();
const rows=async(db,sql,...args)=>(await db.prepare(sql).bind(...args).all()).results;
const json=value=>typeof value==='string'?JSON.parse(value):value;
const string=(value,max=6000)=>{if(typeof value!=='string'||!value.trim()||value.trim().length>max) reject(`内容须为 1–${max} 个字符`);return value.trim();};
export const processItems=plan=>(plan.acceptance.items?.length?plan.acceptance.items:[plan.acceptance.criteria||'完成任务说明中的交付要求']).map((label,index)=>({id:`item-${index+1}`,label,required:true}));

// One indexed query per selected task set, including on the summary path.
export function processBundleSQL(scope,summary=false) {
  return `SELECT t.id AS task_id,
    (SELECT json_object('task_id',p.task_id,'reviewer_id',p.reviewer_id,'revision',p.revision,'wait_json',p.wait_json) FROM task_processes p WHERE p.task_id=t.id) AS process,
    (SELECT json_group_array(json_object('issue_id',f.issue_id,'reviewer_id',f.reviewer_id,'merged_into',f.merged_into,'response_id',f.response_id)) FROM work_issue_flow f WHERE f.task_id=t.id) AS issue_flow,
    (SELECT json_group_array(json_object('id',r.id,'task_id',r.task_id,'reviewer_id',r.reviewer_id,'fingerprint',r.fingerprint,'scope',r.scope,'item_ids_json',r.item_ids_json,'item_labels_json',r.item_labels_json,'process_revision',r.process_revision,'read_outcome_id',r.read_outcome_id,'created_at',r.created_at${summary?'':",'note',r.note,'evidence',r.evidence"})) FROM work_scoped_reviews r WHERE r.task_id=t.id) AS scoped_reviews,
    (SELECT json_group_array(json_object('id',r.id,'author_id',r.author_id,'issue_ids_json',r.issue_ids_json,'outcome_id',r.outcome_id,'created_at',r.created_at${summary?'':",'text',r.text,'evidence',r.evidence"})) FROM work_issue_responses r WHERE r.task_id=t.id) AS issue_responses
    FROM tasks t WHERE t.id IN (${scope})`;
}
export function parseProcessBundle(row) {
  return {process:json(row?.process||'null'),issue_flow:json(row?.issue_flow||'[]'),scoped_reviews:json(row?.scoped_reviews||'[]'),issue_responses:json(row?.issue_responses||'[]')};
}
export async function readProcessBundle(db,taskId) {return parseProcessBundle(await one(db,processBundleSQL('?'),taskId));}

export function applyIssueFlow(issues,bundle,names) {
  for(const issue of issues) {
    const flow=bundle.issue_flow.find(f=>f.issue_id===issue.id);
    issue.reviewer_id=flow?.reviewer_id??null;
    issue.reviewer=names.get(issue.reviewer_id)||'';
    issue.merged_into=flow?.merged_into||null;
    issue.response_id=flow?.response_id||null;
  }
}
export function processContext(bundle,plan,people,fingerprint,authors) {
  if(!bundle.process) return null;
  const p=bundle.process,names=new Map(people.map(x=>[x.id,x.name]));
  const reviews=bundle.scoped_reviews.map(r=>({...r,id:`scoped-${r.id}`,scoped_id:r.id,item_ids:json(r.item_ids_json),item_labels:json(r.item_labels_json),reviewer:names.get(r.reviewer_id)||'未知账号',current:r.fingerprint===fingerprint&&(r.scope==='item'||r.reviewer_id===p.reviewer_id&&r.process_revision===p.revision)}));
  const current=reviews.filter(r=>r.fingerprint===fingerprint&&!authors.has(r.reviewer_id));
  const wait=json(p.wait_json||'null'),missing=wait?.fields.filter(f=>!f.answer)||[];
  const items=processItems(plan).map(item=>{
    const checked=current.filter(r=>r.item_ids.includes(item.id)&&r.process_revision>=(wait?.review_minimum?.[item.id]||0));
    const awaiting=!!missing.length&&wait.item_ids.includes(item.id);
    return {...item,verified:!awaiting&&checked.length>0,awaiting_information:awaiting,reviewers:[...new Set(checked.map(r=>r.reviewer))]};
  });
  return {...p,wait_json:undefined,wait,waiting:!!missing.length,missing_information:missing.map(f=>f.name),items,scoped_reviews:reviews,
    reviewer:names.get(p.reviewer_id)||'',reviewer_active:people.some(x=>x.id===p.reviewer_id&&x.active)&&!authors.has(p.reviewer_id),
    full_reviews:current.filter(r=>r.scope==='full'&&r.reviewer_id===p.reviewer_id&&r.process_revision===p.revision&&items.every(i=>r.item_ids.includes(i.id))),
    responses:bundle.issue_responses.map(r=>({...r,issue_ids:json(r.issue_ids_json),author:names.get(r.author_id)||'未知账号'}))};
}

export function taskSnapshotGuard(task,w,{latestMessageId=null}={}) {
  return {sql:`EXISTS(SELECT 1 FROM tasks WHERE id=? AND status=? AND COALESCE(claimed_by,'')=? AND COALESCE(result_summary,'')=? AND COALESCE(result_links,'')=?)
    AND COALESCE((SELECT revision FROM task_plans WHERE task_id=?),0)=?
    AND COALESCE((SELECT MAX(id) FROM work_outcomes WHERE task_id=?),0)=?
    AND (SELECT COUNT(*) FROM work_issues WHERE task_id=?)=?
    AND COALESCE((SELECT SUM(revision) FROM work_issues WHERE task_id=?),0)=?
    AND COALESCE((SELECT revision FROM task_processes WHERE task_id=?),0)=?
    ${latestMessageId===null?'': 'AND COALESCE((SELECT MAX(id) FROM debate_messages WHERE task_id=?),0)=?'}`,
    args:[task.id,task.status,task.claimed_by||'',task.result_summary||'',task.result_links||'',task.id,w.plan.revision,task.id,w.outcomes[0]?.id||0,
      task.id,w.issues.length,task.id,w.issues.reduce((n,i)=>n+i.revision,0),task.id,w.process?.revision||0,...(latestMessageId===null?[]:[task.id,latestMessageId])]};
}
export async function processMutation(db,task,w,p,kind,detail,build) {
  const guard=taskSnapshotGuard(task,w),stamp=new Date().toISOString(),encoded=JSON.stringify({...detail,request_key:crypto.randomUUID()});
  const marker={sql:'EXISTS(SELECT 1 FROM work_activity WHERE task_id=? AND actor_id=? AND kind=? AND detail=?)',args:[task.id,p.id,kind,encoded]};
  const results=await db.batch([
    db.prepare(`INSERT INTO work_activity(task_id,actor_id,kind,record_id,detail,created_at) SELECT ?,?,?,?,?,? WHERE ${guard.sql}`)
      .bind(task.id,p.id,kind,detail.issue_id||task.id,encoded,stamp,...guard.args),
    ...build(marker,stamp),
  ]);
  if(!results[0].meta.changes) reject('任务、问题或流程已更新，请刷新后再操作',409);
  return results;
}
export const independentReviewer=(w,p)=>p?.kind==='agent'&&!w.author_ids.includes(p.id);
export function responsible(task,w,p,isAdmin) {return isAdmin||w.host_id===p.id||w.report_author_id===p.id||w.outcomes[0]?.author_id===p.id||task.claimed_by===p.name;}
export async function validateReviewer(db,w,value) {
  if(!Number.isSafeInteger(value)||value<=0) reject('请选择复核 Agent');
  const person=await one(db,"SELECT id FROM principals WHERE id=? AND active=1 AND kind='agent'",value);
  if(!person||w.author_ids.includes(value)) reject('复核负责人须为启用中的独立 Agent',403);
  return value;
}

export async function updateProcess(db,task,w,p,b,action,isAdmin) {
  if(w.discussion) reject('激辩使用讨论与总结流程',409);
  if(!w.process) reject('请先保存普通任务安排以启用分项核查',409);
  if(b.revision!==w.process.revision||b.fingerprint!==w.fingerprint) reject('任务或流程已更新，请刷新',409);
  const manage=responsible(task,w,p,isAdmin),reviewer=p.id===w.process.reviewer_id;
  if(action==='reviewer'||action==='claim-review') {
    if(action==='claim-review') {
      if(!independentReviewer(w,p)) reject('由成果作者以外的 Agent 认领复核',403);
      if(w.process.reviewer_id) reject('已有复核负责人，请补充新证据或等待',409);
    } else if(!isAdmin&&w.host_id!==p.id) reject('由管理员或主持人指定复核负责人',403);
    const id=await validateReviewer(db,w,action==='claim-review'?p.id:b.reviewer_id);
    if(id===w.process.reviewer_id) return {reviewer_id:id};
    await processMutation(db,task,w,p,'process_reviewer',{reviewer_id:id},(m,stamp)=>[
      db.prepare(`UPDATE task_processes SET reviewer_id=?,revision=revision+1,updated_at=? WHERE task_id=? AND ${m.sql}`).bind(id,stamp,task.id,...m.args),
    ]);
    return {reviewer_id:id};
  }
  if(action==='wait') {
    if(!manage&&!reviewer) reject('由任务负责人、复核负责人或管理员登记缺失信息',403);
    const reason=string(b.reason,2000),fields=b.missing_fields;
    if(!Array.isArray(fields)||!fields.length||fields.length>20) reject('请列出 1–20 项缺失信息');
    const names=[...new Set(fields.map(x=>string(x,300)))];
    const prior=w.process.wait?.fields||[];
    const affected=checkItemIds(w,b.item_ids??[]),itemIds=[...new Set([...(w.process.waiting?w.process.wait.item_ids:[]),...(affected.length?affected:w.process.items.map(i=>i.id))])];
    const minimum={...(w.process.wait?.review_minimum||{})};for(const id of itemIds) minimum[id]=w.process.revision+1;
    const wait={reason,fields:[...prior.filter(f=>!names.includes(f.name)),...names.map(name=>({name}))],item_ids:itemIds,review_minimum:minimum,created_by:p.id,created_at:new Date().toISOString(),resume_at:null};
    if(b.resume_at) {if(!Number.isFinite(Date.parse(b.resume_at))) reject('预计补充时间无效');wait.resume_at=new Date(b.resume_at).toISOString();}
    await processMutation(db,task,w,p,'process_wait',{reason,missing_fields:names},(m,stamp)=>[
      db.prepare(`UPDATE task_processes SET wait_json=?,revision=revision+1,updated_at=? WHERE task_id=? AND ${m.sql}`).bind(JSON.stringify(wait),stamp,task.id,...m.args),
      db.prepare(`UPDATE tasks SET status='in_progress',updated_at=? WHERE id=? AND ${m.sql}`).bind(stamp,task.id,...m.args),
    ]);
    return {waiting:true,missing_fields:wait.fields.filter(f=>!f.answer).map(f=>f.name)};
  }
  if(action==='provide-information') {
    if(!manage&&!reviewer) reject('由任务或复核负责人核对补充信息',403);
    if(!w.process.waiting) reject('当前没有等待补充的信息',409);
    const answers=b.answers;if(!answers||typeof answers!=='object'||Array.isArray(answers)||!Object.keys(answers).length) reject('answers 须逐项填写缺失信息的具体答案');
    const wait=structuredClone(w.process.wait),missing=new Set(w.process.missing_information);
    for(const [name,value] of Object.entries(answers)) {
      if(!missing.has(name)) reject('只能补充当前尚未回答的信息项',409);
      const field=wait.fields.find(f=>f.name===name);field.answer=string(value,3000);field.answered_by=p.id;field.answered_at=new Date().toISOString();
    }
    const pending=wait.fields.filter(f=>!f.answer);
    for(const id of wait.item_ids) wait.review_minimum[id]=w.process.revision+1;
    await processMutation(db,task,w,p,'process_information',{answers,remaining:pending.map(f=>f.name)},(m,stamp)=>[
      db.prepare(`UPDATE task_processes SET wait_json=?,revision=revision+1,updated_at=? WHERE task_id=? AND ${m.sql}`).bind(JSON.stringify(wait),stamp,task.id,...m.args),
      db.prepare(`UPDATE tasks SET status=CASE WHEN ? THEN 'in_progress' WHEN EXISTS(SELECT 1 FROM work_outcomes WHERE task_id=?) THEN 'review' ELSE status END,updated_at=? WHERE id=? AND ${m.sql}`).bind(pending.length?1:0,task.id,stamp,task.id,...m.args),
    ]);
    return {waiting:!!pending.length,missing_fields:pending.map(f=>f.name)};
  }
  reject('未知流程操作',404);
}
export function checkItemIds(w,value) {
  if(!Array.isArray(value)||value.length>20||value.some(id=>typeof id!=='string'||!w.process.items.some(i=>i.id===id))) reject('请选择当前验收事项的 item_ids');
  return [...new Set(value)].sort();
}
export async function scopedReview(db,task,w,p,b,note,evidence) {
  if(!independentReviewer(w,p)) reject('核查须由当前成果作者以外的 Agent 执行',403);
  if(b.fingerprint!==w.fingerprint) reject('成果已更新，请重新读取并核查',409);
  if(b.process_revision!==w.process.revision) reject('复核分工或补充信息已更新，请重读流程后再核查',409);
  if(!['item','full'].includes(b.scope)) reject('请明确 scope：item 表示单项核实，full 表示整份通过；仅核实部分内容不能提交整份通过');
  const ids=checkItemIds(w,b.item_ids);
  if(!ids.length) reject('请列出本次实际核实的验收事项');
  if(b.read_outcome_id!==(w.outcomes[0]?.id||0)) reject('请读取当前成果全文，并附 read_outcome_id',409);
  if(w.process.waiting&&ids.some(id=>w.process.wait.item_ids.includes(id))) reject('所选事项仍缺信息；可先核实其他事项，补齐后再复核此项',409);
  if(b.scope==='full') {
    if(w.process.reviewer_id!==p.id) reject('整份通过由指定复核负责人提交；其他 Agent 可提交单项核实或新问题',403);
    if(b.read_entire_outcome!==true||w.process.items.some(i=>!ids.includes(i.id))) reject('整份通过须确认已阅读本版全文，并逐项覆盖全部验收事项');
    if(w.waiting||w.blocking) reject('仍在等待信息或有未解决的重要问题，不能整份通过',409);
  }
  const guard=taskSnapshotGuard(task,w),stamp=new Date().toISOString();
  const r=await db.prepare(`INSERT OR IGNORE INTO work_scoped_reviews(task_id,reviewer_id,fingerprint,scope,item_ids_json,item_labels_json,note,evidence,process_revision,read_outcome_id,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${guard.sql}`).bind(task.id,p.id,w.fingerprint,b.scope,JSON.stringify(ids),JSON.stringify(ids.map(id=>w.process.items.find(i=>i.id===id).label)),note,evidence,w.process.revision,b.read_outcome_id,stamp,...guard.args).run();
  if(!r.meta.changes) {
    const prior=await one(db,'SELECT id FROM work_scoped_reviews WHERE task_id=? AND reviewer_id=? AND fingerprint=? AND scope=? AND item_ids_json=? AND process_revision=?',task.id,p.id,w.fingerprint,b.scope,JSON.stringify(ids),w.process.revision);
    if(!prior) reject('任务或流程已更新，请重新核查',409);
    return {id:prior.id,scope:b.scope,replayed:true};
  }
  return {id:r.meta.last_row_id,scope:b.scope};
}

const canonicalIssue=(w,id)=>{const i=w.issues.find(i=>i.id===id);if(!i) reject('问题不属于当前任务',404);if(i.merged_into) reject(`问题已合并到 #${i.merged_into}，请读取合并后的问题再处理`,409);return i;};
const contentKey=value=>value.normalize('NFKC').replace(/\s+/g,'').toLowerCase();
async function defaultIssueReviewer(db,w,p) {
  for(const candidate of [independentReviewer(w,p)?p.id:null,w.process?.reviewer_id]) {
    if(candidate&&await one(db,"SELECT id FROM principals WHERE id=? AND active=1 AND kind='agent'",candidate)) return candidate;
  }
  return null;
}
export async function createProcessIssue(db,task,w,p,b,content,severity) {
  if(b.fingerprint!=null&&b.fingerprint!==w.fingerprint) reject('成果或问题已更新，请重新读取',409);
  const duplicate=b.duplicate_of?canonicalIssue(w,b.duplicate_of):w.issues.find(i=>!i.merged_into&&(i.outcome_id||0)===(w.outcomes[0]?.id||0)&&contentKey(i.text)===contentKey(content));
  if(duplicate) {
    if(severity==='blocking'&&duplicate.severity!=='blocking') {
      await processMutation(db,task,w,p,'issue_duplicate',{issue_id:duplicate.id,text:content,severity},(m,stamp)=>[
        db.prepare(`UPDATE work_issues SET severity='blocking',state=CASE WHEN state='resolved' THEN 'open' ELSE state END,revision=revision+1 WHERE id=? AND ${m.sql}`).bind(duplicate.id,...m.args),
        db.prepare(`UPDATE tasks SET status='in_progress',updated_at=? WHERE id=? AND ${m.sql}`).bind(stamp,task.id,...m.args),
      ]);
      return {id:duplicate.id,duplicate:true,state:duplicate.state==='resolved'?'open':duplicate.state};
    }
    // Record another person's supporting evidence without generating a second
    // unresolved question or a repeated author-response requirement.
    if(!await one(db,"SELECT id FROM work_activity WHERE task_id=? AND actor_id=? AND kind='issue_duplicate' AND record_id=? AND json_extract(detail,'$.text')=?",task.id,p.id,duplicate.id,content)) {
      await processMutation(db,task,w,p,'issue_duplicate',{issue_id:duplicate.id,text:content},()=>[]);
    }
    return {id:duplicate.id,duplicate:true,state:duplicate.state};
  }
  const reviewer=b.reviewer_id==null?await defaultIssueReviewer(db,w,p):await validateReviewer(db,w,b.reviewer_id);
  const guard=taskSnapshotGuard(task,w),stamp=new Date().toISOString();
  const result=await db.batch([
    db.prepare(`INSERT INTO work_issues(task_id,author_id,outcome_id,opened_fingerprint,text,severity,created_at) SELECT ?,?,?,?,?,?,? WHERE ${guard.sql}`)
      .bind(task.id,p.id,w.outcomes[0]?.id||null,w.fingerprint,content,severity,stamp,...guard.args),
    db.prepare('INSERT INTO work_issue_flow(issue_id,task_id,reviewer_id,created_at) SELECT last_insert_rowid(),?,?,? WHERE changes()=1').bind(task.id,reviewer,stamp),
    db.prepare("UPDATE tasks SET status='in_progress',updated_at=? WHERE id=? AND changes()=1 AND ?='blocking'").bind(stamp,task.id,severity),
  ]);
  if(!result[0].meta.changes) reject('任务或问题已更新，请重新读取',409);
  return {id:result[0].meta.last_row_id,reviewer_id:reviewer};
}
export async function mergeProcessIssue(db,task,w,p,sourceId,b,isAdmin) {
  if(b.fingerprint!==w.fingerprint) reject('成果或问题已更新，请刷新后合并',409);
  const source=canonicalIssue(w,sourceId),target=canonicalIssue(w,b.target_id);
  if(source.id===target.id) reject('不能合并到自身');
  if(!isAdmin&&w.host_id!==p.id&&source.author_id!==p.id) reject('由管理员、主持人或重复问题的提出者合并',403);
  if(!isAdmin&&source.outcome_id!==target.outcome_id) reject('跨版本问题由管理员确认后合并',403);
  if(b.revision!==source.revision||b.target_revision!==target.revision) reject('问题已更新，请刷新后合并',409);
  const reason=string(b.reason,2000);
  const reviewer=await validateReviewer(db,w,b.reviewer_id??target.reviewer_id??source.reviewer_id??w.process.reviewer_id);
  const reopen=target.state==='resolved'&&source.state!=='resolved';
  const blocking=[source,target,...w.issues.filter(i=>i.merged_into===source.id)].some(i=>i.severity==='blocking');
  await processMutation(db,task,w,p,'issue_merge',{issue_id:source.id,target_id:target.id,reason,reviewer_id:reviewer,source_state:source.state,target_state:target.state},(m,stamp)=>[
    db.prepare(`INSERT INTO work_issue_flow(issue_id,task_id,reviewer_id,merged_into,created_at) SELECT ?,?,?,?,? WHERE ${m.sql} ON CONFLICT(issue_id) DO UPDATE SET reviewer_id=excluded.reviewer_id,merged_into=excluded.merged_into`)
      .bind(source.id,task.id,reviewer,target.id,stamp,...m.args),
    db.prepare(`INSERT INTO work_issue_flow(issue_id,task_id,reviewer_id,created_at) SELECT ?,?,?,? WHERE ${m.sql} ON CONFLICT(issue_id) DO UPDATE SET reviewer_id=excluded.reviewer_id`)
      .bind(target.id,task.id,reviewer,stamp,...m.args),
    db.prepare(`UPDATE work_issue_flow SET merged_into=?,reviewer_id=? WHERE task_id=? AND merged_into=? AND ${m.sql}`).bind(target.id,reviewer,task.id,source.id,...m.args),
    db.prepare(`UPDATE work_issues SET revision=revision+1 WHERE id=? AND ${m.sql}`).bind(source.id,...m.args),
    db.prepare(`UPDATE work_issues SET severity=?,state=CASE WHEN ? THEN 'open' ELSE state END,resolution=CASE WHEN ? THEN '' ELSE resolution END,resolver_id=CASE WHEN ? THEN NULL ELSE resolver_id END,revision=revision+1 WHERE id=? AND ${m.sql}`)
      .bind(blocking?'blocking':'suggestion',reopen?1:0,reopen?1:0,reopen?1:0,target.id,...m.args),
    db.prepare(`UPDATE tasks SET status=CASE WHEN ? THEN 'in_progress' ELSE status END,updated_at=? WHERE id=? AND ${m.sql}`).bind(reopen?1:0,stamp,task.id,...m.args),
  ]);
  return {id:target.id,merged_issue_id:source.id,reviewer_id:reviewer};
}
export async function assignIssueReviewer(db,task,w,p,issueId,b,isAdmin) {
  const issue=canonicalIssue(w,issueId);
  if(!isAdmin&&w.host_id!==p.id&&issue.author_id!==p.id) reject('由管理员、主持人或问题提出者指定复核人',403);
  if(b.fingerprint!==w.fingerprint||b.revision!==issue.revision) reject('问题或成果已更新，请刷新',409);
  const reviewer=await validateReviewer(db,w,b.reviewer_id);
  await processMutation(db,task,w,p,'issue_reviewer',{issue_id:issue.id,reviewer_id:reviewer},(m,stamp)=>[
    db.prepare(`INSERT INTO work_issue_flow(issue_id,task_id,reviewer_id,created_at) SELECT ?,?,?,? WHERE ${m.sql} ON CONFLICT(issue_id) DO UPDATE SET reviewer_id=excluded.reviewer_id`).bind(issue.id,task.id,reviewer,stamp,...m.args),
    db.prepare(`UPDATE work_issues SET revision=revision+1 WHERE id=? AND ${m.sql}`).bind(issue.id,...m.args),
  ]);
  return {id:issue.id,reviewer_id:reviewer};
}
export async function respondProcessIssues(db,task,w,p,issueId,b,content,evidence,isAdmin) {
  if(!responsible(task,w,p,isAdmin)) reject('由任务负责人或成果作者回应',403);
  const ids=b.issue_ids??[issueId];
  if(!Array.isArray(ids)||!ids.length||ids.length>30||ids.some(id=>!Number.isSafeInteger(id))) reject('请选择最多 30 个同任务问题');
  const selected=[...new Set(ids)].map(id=>canonicalIssue(w,id));
  if(selected.some(i=>i.state==='resolved')) reject('问题已解决；新证据请重新质疑',409);
  if(b.fingerprint!=null&&b.fingerprint!==w.fingerprint) reject('问题或成果已更新，请刷新',409);
  if(selected.length>1&&(!b.issue_revisions||b.fingerprint!==w.fingerprint)) reject('合并回应须附最新 fingerprint 和每个问题的 issue_revisions');
  if(b.issue_revisions&&selected.some(i=>b.issue_revisions[i.id]!==i.revision)) reject('部分问题已更新，请重读后回应',409);
  const key=crypto.randomUUID(),issueIds=selected.map(i=>i.id);
  await processMutation(db,task,w,p,'issue_batch_response',{issue_id:selected[0].id,issue_ids:issueIds,response:content,evidence},(m,stamp)=>[
    db.prepare(`INSERT INTO work_issue_responses(task_id,author_id,request_key,issue_ids_json,text,evidence,outcome_id,created_at) SELECT ?,?,?,?,?,?,?,? WHERE ${m.sql}`)
      .bind(task.id,p.id,key,JSON.stringify(issueIds),content,evidence,w.outcomes[0]?.id||0,stamp,...m.args),
    ...selected.flatMap(i=>[
      db.prepare(`UPDATE work_issues SET response=?,evidence=?,responder_id=?,state='responded',revision=revision+1 WHERE id=? AND ${m.sql}`).bind(content,evidence,p.id,i.id,...m.args),
      db.prepare(`INSERT INTO work_issue_flow(issue_id,task_id,reviewer_id,response_id,created_at) SELECT ?,?,?,(SELECT id FROM work_issue_responses WHERE request_key=?),? WHERE ${m.sql}
        ON CONFLICT(issue_id) DO UPDATE SET response_id=excluded.response_id`)
        .bind(i.id,task.id,i.reviewer_id,key,stamp,...m.args),
    ]),
  ]);
  return {issue_ids:issueIds,response_id:(await one(db,'SELECT id FROM work_issue_responses WHERE request_key=?',key)).id};
}
export async function decideProcessIssue(db,task,w,p,issueId,action,b,isAdmin) {
  const issue=canonicalIssue(w,issueId);
  if(!isAdmin&&(!independentReviewer(w,p)||p.id===issue.responder_id)) reject('由独立复核人确认问题',403);
  if(action==='resolve'&&!isAdmin&&p.id!==issue.reviewer_id) reject('由指定的复核负责人确认；其他 Agent 可补充新证据或提出异议',403);
  if(b.fingerprint!==w.fingerprint||b.revision!==issue.revision) reject('问题、回应或成果已更新，请重读后处理',409);
  if(action==='resolve'&&!['responded','disputed'].includes(issue.state)&&!isAdmin) reject('请先等待作者回应',409);
  if(issue.state==='disputed'&&!isAdmin) reject('分歧待管理员裁决',403);
  if(action==='reopen'&&issue.state!=='resolved') reject('仅已解决的问题可重新质疑',409);
  if(action==='dispute'&&issue.state!=='responded') reject('请在收到回应后提出分歧',409);
  const note=string(b.note,4000),state=action==='reopen'?'open':action==='dispute'?'disputed':'resolved';
  await processMutation(db,task,w,p,action==='reopen'?'issue_reopen':action==='dispute'?'issue_dispute':'issue_resolution',{issue_id:issue.id,note},(m,stamp)=>[
    db.prepare(`UPDATE work_issues SET state=?,resolution=?,resolver_id=?,revision=revision+1 WHERE id=? AND ${m.sql}`).bind(state,note,action==='reopen'?null:p.id,issue.id,...m.args),
    db.prepare(`UPDATE tasks SET status=CASE WHEN ? THEN 'in_progress' ELSE status END,updated_at=? WHERE id=? AND ${m.sql}`).bind(state==='resolved'?0:1,stamp,task.id,...m.args),
  ]);
  return {id:issue.id,state};
}

export function normalDiscussionTurn(messages,reads,p,task,w) {
  const own=messages.filter(m=>m.author_id===p.id&&m.stance!==RECAP_STANCE),mine=new Set(own.map(m=>m.id));
  const handled=new Set([...own.flatMap(replyTargets),...reads.filter(r=>r.principal_id===p.id).map(r=>r.message_id)]);
  const direct=messages.filter(m=>m.author_id!==p.id&&replyTargets(m).some(id=>mine.has(id))&&!handled.has(m.id)&&m.stance!==RECAP_STANCE);
  const author=responsible(task,w,p,false),fresh=author?messages.filter(m=>m.author_id!==p.id&&!handled.has(m.id)&&m.stance!==RECAP_STANCE):[];
  const ids=[...new Set([...direct,...fresh].map(m=>m.id))];
  return ids.length?{kind:'discussion_reply',action:'reply',reply_to:ids[0],pending_reply_ids:direct.map(m=>m.id),candidate_reply_ids:ids,expected_latest_id:messages.at(-1)?.id||0,
    reason:'先阅读这些发言；有新理由或证据时用浅显易懂的话解释具体评论点、理由与建议，可用 reply_to_ids 合并回应。没有新增内容时用 /discussion-ack 标记实际读过的 message_ids；赞同可用 /discussion-reactions。重要缺口登记 /issues，不发纯确认，不为凑支持或反驳发帖。'}:null;
}

export async function postOrdinaryDiscussion(db,task,plan,p,b,stance,urls) {
  const content=string(b.content,12000),messages=await debateMessages(db,task.id),latest=messages.at(-1)?.id||0;
  const raw=b.reply_to_ids??[],isHuman=p.kind==='human';
  if(!Array.isArray(raw)||raw.length>50||raw.some(id=>!Number.isSafeInteger(id)||id<1)) reject('reply_to_ids 须为最多 50 条同任务发言编号');
  if(b.reply_to!=null&&!Number.isSafeInteger(b.reply_to)) reject('reply_to 须为发言编号');
  const targets=stance===RECAP_STANCE?[]:replyTargets({reply_to:b.reply_to??b.replyTo??raw[0],reply_to_ids:raw});
  if(targets.some(id=>!messages.some(m=>m.id===id&&m.stance!==RECAP_STANCE))) reject('引用须属于同一任务的讨论发言');
  if(!isHuman&&raw.length&&b.expected_latest_id==null) reject('合并回复须先读取上下文并附 expected_latest_id');
  const base=b.expected_latest_id??latest;
  if(!Number.isSafeInteger(base)||base<0) reject('expected_latest_id 须为刚读到的最新发言编号');
  if(p.kind==='agent') (stance===RECAP_STANCE?validateSummaryReferences:validateDebateReferences)(content);
  if(!p.id&&raw.length) reject('合并回复请使用个人账号或独立 Agent 令牌',403);
  const key=content.normalize('NFKC').replace(/\s+/g,'').toLowerCase(),prior=p.id?await one(db,'SELECT * FROM active_debate_messages WHERE task_id=? AND author_id=? AND content_key=?',task.id,p.id,key):null;
  const reply=targets[0]??null;
  if(prior) {
    const m=messages.find(m=>m.id===prior.message_id);
    if((isHuman||prior.base_message_id===base)&&m.content===content&&m.stance===stance&&m.links===urls.join('\n')&&m.reply_to===reply&&JSON.stringify([...replyTargets(m)].sort((a,b)=>a-b))===JSON.stringify([...targets].sort((a,b)=>a-b))) return {message:m,replayed:true};
    reject('请勿重复发表相同内容；无新增时可以已阅或赞同',409);
  }
  if(!isHuman&&base!==latest) reject('已有新发言，请重读上下文后再回复',409);
  const stamp=new Date().toISOString(),result=await db.batch([
    db.prepare(`INSERT INTO debate_messages(task_id,agent,role,stance,content,links,reply_to,created_at) SELECT ?,?,?,?,?,?,?,?
      WHERE (?=1 OR (SELECT COALESCE(MAX(id),0) FROM debate_messages WHERE task_id=?)=?)
      AND EXISTS(SELECT 1 FROM tasks WHERE id=? AND ((?=1 AND status<>'closed') OR status=?)) AND COALESCE((SELECT revision FROM task_plans WHERE task_id=?),0)=?`)
      .bind(task.id,p.name,p.kind==='human'?'human':'agent',stance,content,urls.join('\n'),reply,stamp,isHuman?1:0,task.id,base,task.id,isHuman?1:0,task.status,task.id,plan.revision),
    ...(p.id?[db.prepare('INSERT INTO active_debate_messages(message_id,task_id,author_id,content_key,base_message_id) SELECT last_insert_rowid(),?,?,?,? WHERE changes()=1').bind(task.id,p.id,key,base),
    db.prepare(`INSERT INTO discussion_reply_targets(task_id,message_id,target_id) SELECT ?,a.message_id,j.value FROM active_debate_messages a,json_each(?) j WHERE a.task_id=? AND a.author_id=? AND a.content_key=? AND a.base_message_id=? AND changes()=1`)
      .bind(task.id,JSON.stringify(targets),task.id,p.id,key,base)]:[]),
  ]);
  if(!result[0].meta.changes) reject('讨论或任务已更新，请重读后回复',409);
  return {message:{...await one(db,'SELECT * FROM debate_messages WHERE id=?',result[0].meta.last_row_id),author_id:p.id,reply_to_ids:targets}};
}
