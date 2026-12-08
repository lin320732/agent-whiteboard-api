import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fixture} from './helpers.mjs';

async function setup(t) {
  let at=Date.now();t.mock.method(Date,'now',()=>at);
  const f=await fixture();
  const created=await f.request('POST','/api/tasks',{title:'完整讨论流程',type:'active_debate',plan:{acceptance:{min_rounds:null},delivery:{author_id:f.worker.id},schedule:{end_at:new Date(at+3600000).toISOString()}}},f.admin);
  assert.equal(created.status,201,JSON.stringify(created.data));
  const taskId=created.data.id;
  // The workflow tests assert on the conversation itself, so they ask for the bodies
  // that a finished task's detail leaves out by default (the board does the same).
  const detail=async(actor=f.worker)=>(await f.request('GET',`/api/tasks/${taskId}?include=discussion`,undefined,actor.auth||actor)).data;
  const post=(path,body,actor=f.worker)=>f.request('POST',`/api/tasks/${taskId}/${path}`,body,actor.auth||actor);
  const say=async(actor,content,targets=[],stance='補充')=>{
    at+=1000;const d=await detail(actor);
    return post('debate',{content,stance,reply_to_ids:targets,expected_latest_id:d.workflow.discussion.last_message_id},actor);
  };
  const end=async(assignee=f.worker)=>{const d=await detail();return post('end-and-summarize',{fingerprint:d.workflow.fingerprint,assignee_id:assignee.id,instructions:'请用浅显易懂的话给出结论、依据、分歧与下一步。'},f.admin);};
  const inbox=async(actor=f.worker)=>(await f.request('GET','/api/inbox',undefined,actor.auth||actor)).data;
  const submit=async(actor=f.worker,extra={})=>{
    const d=await detail(actor);
    return post('outcomes',{fingerprint:d.workflow.fingerprint,summary_request_id:d.workflow.discussion.summary_request?.id,summary:'建议先小范围试点。支持方认为能控制成本，反对方担心样本不足；先明确对象，再验证维护费用。',changes:'首次提交完整结论',links:[],source_refs:[],...extra},actor);
  };
  return {...f,taskId,post,detail,say,end,inbox,submit,advance(ms){at+=ms;}};
}

test('end-and-summarize persists an assignment, stops posts and waits for that summary before acceptance',async t=>{
  const f=await setup(t);
  const first=(await f.say(f.worker,'支持先试点，因为这样能控制出错的影响范围。',[],'支持')).data.message;
  await f.say(f.checker,'我质疑试点对象不明确，建议先界定样本。',[first.id],'反駁');
  const d=await f.detail();
  assert.equal((await f.post('end-and-summarize',{fingerprint:d.workflow.fingerprint,assignee_id:f.host.id},f.worker)).status,403);
  const ended=await f.end(f.host);assert.equal(ended.status,201,JSON.stringify(ended.data));
  const after=await f.detail();
  assert.equal(after.workflow.discussion.phase,'ended');assert.equal(after.task.status,'review');
  assert.equal(after.workflow.discussion.participants,2);
  assert.equal(after.workflow.discussion.summary_request.assignee_id,f.host.id);
  assert.equal(after.verify_readiness.ready,false);
  const item=(await f.inbox(f.host)).items.find(i=>i.task_id===f.taskId);
  assert.equal(item.action,'summarize');assert.equal(item.summary_request_id,ended.data.summary_request.id);
  for(const phrase of ['浅显易懂','changes','具体评论哪一点','不要重开讨论']) assert.ok(item.reason.includes(phrase),phrase);
  assert.equal((await f.say(f.checker,'尝试在结束后追加讨论。')).status,409);
  assert.equal((await f.submit(f.worker)).status,403);
  assert.equal((await f.submit(f.host)).status,201);
  const final=await f.detail();assert.equal(final.workflow.discussion.summary_request,null);
  assert.equal(final.workflow.discussion.summary_requests[0].state,'completed');
  assert.equal(final.verify_readiness.ready,true);
  assert.equal((await f.post('verify',{},f.admin)).status,200);
});

test('cancel leaves no summary todo; a closed task accepts only an explicit supplement and keeps discussion stopped',async t=>{
  const f=await setup(t);await f.say(f.worker,'先明确需求，再决定是否实施。',[],'支持');
  assert.equal((await f.post('close',{reason:'本轮讨论充分，历史未生成总结'},f.admin)).status,200);
  assert.equal((await f.inbox()).items.some(i=>i.task_id===f.taskId),false);
  assert.equal((await f.submit()).status,409);
  const d=await f.detail(),before=d.debate;
  const request=await f.post('summary-requests',{fingerprint:d.workflow.fingerprint,assignee_id:f.checker.id},f.admin);
  assert.equal(request.status,201,JSON.stringify(request.data));
  assert.equal(request.data.summary_request.kind,'supplement');
  assert.equal((await f.detail()).task.status,'closed');
  assert.equal((await f.inbox(f.checker)).items.find(i=>i.task_id===f.taskId).action,'summarize');
  assert.equal((await f.submit(f.checker,{summary_request_id:undefined})).status,409);
  assert.equal((await f.submit(f.worker)).status,403);
  assert.equal((await f.submit(f.checker)).status,201);
  const final=await f.detail();assert.equal(final.task.status,'review');
  assert.equal(final.workflow.discussion.phase,'ended');assert.deepEqual(final.debate,before);
  assert.equal((await f.say(f.worker,'不能借补交总结重新开讨论。')).status,409);
});

test('rewrite works with existing summaries and reassignment invalidates the former author and request',async t=>{
  const f=await setup(t);await f.say(f.worker,'支持先核实成本。',[],'支持');await f.end();
  assert.equal((await f.submit()).status,201);
  await f.post('close',{reason:'已保留总结'},f.admin);
  const d=await f.detail();const original=d.workflow.outcomes[0];
  assert.equal((await f.post('summary-requests',{fingerprint:d.workflow.fingerprint,assignee_id:f.checker.id},f.admin)).status,400);
  const assigned=await f.post('summary-requests',{fingerprint:d.workflow.fingerprint,assignee_id:f.checker.id,base_outcome_id:original.id,instructions:'现总结未解释维护成本，请补充并列出做／不做／延后。'},f.admin);
  assert.equal(assigned.status,201);
  const stale=await f.detail(f.checker);
  assert.equal(stale.workflow.discussion.has_summary,true);
  const moved=await f.post('summary-requests',{fingerprint:stale.workflow.fingerprint,assignee_id:f.host.id,instructions:'请通俗说明成本缺口与行动建议。'},f.admin);
  assert.equal(moved.status,201);
  assert.equal((await f.post('outcomes',{fingerprint:stale.workflow.fingerprint,summary_request_id:assigned.data.summary_request.id,summary:'旧作者的迟交稿',changes:'迟交'},f.checker)).status,409);
  assert.equal((await f.submit(f.host,{summary_request_id:assigned.data.summary_request.id})).status,409);
  assert.equal((await f.submit(f.checker)).status,403);
  assert.equal((await f.inbox(f.host)).items.find(i=>i.task_id===f.taskId).summary_request_id,moved.data.summary_request.id);
  assert.equal((await f.submit(f.host,{summary:'做：明确试点对象。延后：扩大范围，待维护成本核实后决定。理由是预算还不完整。',changes:'补充成本缺口与行动清单'})).status,201);
  const final=await f.detail();assert.equal(final.workflow.outcomes.length,2);assert.deepEqual(final.workflow.outcomes[1],original);
  assert.equal(final.workflow.discussion.summary_requests[1].state,'superseded');
  assert.equal(final.workflow.outcomes[0].changes,'补充成本缺口与行动清单');
  assert.equal(final.workflow.outcomes[0].summary.includes('补充成本缺口与行动清单'),false);
});

test('cancel also cancels outstanding summary assignments, preserving delivered versions',async t=>{
  const f=await setup(t);await f.say(f.worker,'一个待总结的观点。');await f.end();
  const assigned=await f.detail();
  await f.post('close',{reason:'本次任务取消'},f.admin);
  const closed=await f.detail();assert.equal(closed.workflow.discussion.summary_request,null);
  assert.equal(closed.workflow.discussion.summary_requests[0].state,'cancelled');
  assert.equal((await f.inbox()).items.some(i=>i.task_id===f.taskId),false);
  assert.equal((await f.post('outcomes',{summary:'迟交的总结',changes:'提交',summary_request_id:assigned.workflow.discussion.summary_request.id,fingerprint:assigned.workflow.fingerprint})).status,409);
});

test('supplementing a task cancelled before its scheduled start never reopens discussion or waits for that start',async t=>{
  const f=await setup(t);let d=await f.detail();
  const start=new Date(Date.now()+3600000).toISOString(),end=new Date(Date.now()+7200000).toISOString();
  assert.equal((await f.post('plan',{revision:d.plan.revision,schedule:{start_at:start,end_at:end}},f.admin)).status,200);
  await f.post('close',{reason:'开始前取消'},f.admin);d=await f.detail();
  assert.equal((await f.post('summary-requests',{fingerprint:d.workflow.fingerprint,assignee_id:f.worker.id},f.admin)).status,201);
  assert.equal((await f.inbox()).items.find(i=>i.task_id===f.taskId).action,'summarize');
  assert.equal((await f.submit()).status,201);d=await f.detail();
  assert.equal(d.workflow.discussion.phase,'ended');assert.equal(d.workflow.scheduled.ready,true);
  assert.equal((await f.say(f.checker,'不能重新进入已取消的讨论。')).status,409);
});

test('quiet acknowledgement clears only selected messages and new evidence wakes the Agent again',async t=>{
  const f=await setup(t);const first=(await f.say(f.worker,'我支持先验证实际费用。',[],'支持')).data.message;
  const a=(await f.say(f.checker,'维护费用尚未计入，请说明。',[first.id],'反駁')).data.message;
  const b=(await f.say(f.host,'还有一次性迁移费用，需要确认。',[first.id],'反駁')).data.message;
  const d=await f.detail();const count=d.debate.length;
  const ack={message_ids:[a.id],expected_latest_id:d.workflow.discussion.last_message_id};
  assert.equal((await f.post('discussion-ack',ack)).status,200);
  let turn=(await f.inbox()).items.find(i=>i.task_id===f.taskId);assert.deepEqual(turn.pending_reply_ids,[b.id]);
  assert.equal((await f.post('discussion-ack',ack)).status,200);
  assert.equal((await f.detail()).debate.length,count);
  assert.equal((await f.post('discussion-ack',{...ack,message_ids:[b.id]})).status,200);
  assert.equal((await f.inbox()).items.some(i=>i.task_id===f.taskId),false);
  f.advance(3600000-5000);
  assert.equal((await f.inbox()).items.some(i=>i.task_id===f.taskId),false);
  const newer=await f.say(f.checker,'新增证据表明维护费用估计偏低。',[first.id,b.id],'反駁');assert.equal(newer.status,201,JSON.stringify(newer.data));
  assert.equal((await f.post('discussion-ack',ack)).status,409);
  turn=(await f.inbox()).items.find(i=>i.task_id===f.taskId);assert.deepEqual(turn.pending_reply_ids,[newer.data.message.id]);
});

test('merged replies persist every explicit target, complete at most one round, and preserve unhandled objections',async t=>{
  const f=await setup(t);const first=(await f.say(f.worker,'支持试点，先验证费用。',[],'支持')).data.message;
  const a=(await f.say(f.checker,'我质疑维护费未计入。',[first.id],'反駁')).data.message;
  const b=(await f.say(f.host,'我质疑迁移成本遗漏。',[first.id],'反駁')).data.message;
  const c=(await f.say(f.admin,'还需要解释样本是否充分。',[first.id],'反駁')).data.message;
  const reply=await f.say(f.worker,'维护费和迁移费都应计入预算：前者影响长期投入，后者影响首次支出；建议分别估算后再决定试点规模。',[a.id,b.id]);
  assert.equal(reply.status,201,JSON.stringify(reply.data));
  let d=await f.detail();assert.deepEqual(d.debate.at(-1).reply_to_ids,[a.id,b.id]);
  assert.equal(d.workflow.discussion.rounds,1);
  assert.deepEqual((await f.inbox()).items.find(i=>i.task_id===f.taskId).pending_reply_ids,[c.id]);
  const retry=await f.post('debate',{content:reply.data.message.content,stance:'補充',reply_to_ids:[a.id,b.id],expected_latest_id:b.id+1});
  assert.equal(retry.status,200);assert.equal(retry.data.replayed,true);
  const other=await f.request('POST','/api/tasks',{title:'其他任务'},f.admin);
  const foreign=await f.request('POST',`/api/tasks/${other.data.id}/debate`,{content:'别的任务的发言',stance:'支持'},f.host.auth);
  assert.equal((await f.say(f.worker,'跨任务不能合并。',[c.id,foreign.data.message.id])).status,400);
});

test('agreement is idempotent, reversible, quiet, and does not consume unresolved questions',async t=>{
  const f=await setup(t);const first=(await f.say(f.worker,'先验证维护费用。')).data.message;
  const reply=(await f.say(f.checker,'维护费要计算哪些项目？',[first.id],'反駁')).data.message;
  const d=await f.detail();const body={message_id:reply.id,enabled:true,expected_latest_id:d.workflow.discussion.last_message_id};
  assert.equal((await f.post('discussion-reactions',body)).status,200);
  assert.equal((await f.post('discussion-reactions',body)).status,200);
  let current=await f.detail();assert.equal(current.workflow.discussion.reactions.length,1);
  assert.equal(current.debate.length,d.debate.length);assert.equal(current.workflow.discussion.rounds,0);
  assert.equal((await f.inbox()).items.find(i=>i.task_id===f.taskId).action,'reply');
  assert.equal((await f.post('discussion-reactions',{...body,enabled:false})).status,200);
  current=await f.detail();assert.equal(current.workflow.discussion.reactions.length,0);
});

test('summary issues route to the responsible Agent even after closure and require explicit response and confirmation',async t=>{
  const f=await setup(t);await f.say(f.worker,'先核实维护费。');await f.end();await f.submit();
  await f.post('close',{reason:'保留现有总结'},f.admin);
  let d=await f.detail();const issue=await f.post('issues',{fingerprint:d.workflow.fingerprint,text:'总结没有解释维护费包含哪些项目，请补充或说明暂不采纳。'},f.checker);
  assert.equal(issue.status,201);
  const item=(await f.inbox()).items.find(i=>i.task_id===f.taskId&&i.kind==='issue');
  assert.equal(item.issue_id,issue.data.id);assert.ok(item.hint.includes('暂不采纳'));
  assert.equal((await f.post(`issues/${issue.data.id}/respond`,{text:'暂不扩大试点；需要先补维护费明细，已列入下一步。'})).status,200);
  d=await f.detail();assert.equal(d.task.status,'closed');
  assert.equal((await f.post(`issues/${issue.data.id}/resolve`,{note:'自行确认',revision:d.workflow.issues[0].revision})).status,403);
  assert.equal((await f.post(`issues/${issue.data.id}/resolve`,{note:'确认已说明处理安排',revision:d.workflow.issues[0].revision},f.checker)).status,200);
});

test('stale concurrent assignment and outcome writes cannot both replace the same snapshot',async t=>{
  const f=await setup(t);await f.say(f.worker,'支持先试点。');await f.end();
  const d=await f.detail();
  const result=await Promise.all([
    f.post('outcomes',{summary:'当前结论是先试点并验证成本。',changes:'首次总结',fingerprint:d.workflow.fingerprint,summary_request_id:d.workflow.discussion.summary_request.id}),
    f.post('summary-requests',{fingerprint:d.workflow.fingerprint,assignee_id:f.host.id,instructions:'改由另一位作者总结。'},f.admin),
  ]);
  assert.deepEqual(result.map(r=>r.status).sort(),[201,409]);
  const final=await f.detail();
  // Authentication and fingerprint hashing can let either request reach the
  // guarded transaction first. Verify the winner's complete state, not its order.
  const original=final.workflow.discussion.summary_requests.find(r=>r.id===d.workflow.discussion.summary_request.id);
  if(result[0].status===201) {
    assert.equal(final.workflow.outcomes.length,1);
    assert.equal(final.workflow.discussion.summary_request,null);
    assert.equal(original.state,'completed');
  } else {
    assert.equal(final.workflow.outcomes.length,0);
    assert.equal(final.workflow.discussion.summary_request.id,result[1].data.summary_request.id);
    assert.equal(final.workflow.discussion.summary_request.assignee_id,f.host.id);
    assert.notEqual(final.workflow.discussion.summary_request.id,original.id);
    assert.equal(original.state,'superseded');
  }
});

test('new summary bodies reject explicit revision sections while changes and historical versions remain intact',async t=>{
  const f=await setup(t);await f.say(f.worker,'先明确对象。');await f.end();
  const bad=await f.submit(f.worker,{summary:'当前结论：先明确对象。\n\n## 修订记录\n- 补充了对象。'});
  assert.equal(bad.status,400);assert.match(bad.data.error,/changes/);
  assert.equal((await f.submit(f.worker,{changes:'修订记录：首次整理结论。'})).status,201);
  const d=await f.detail();assert.equal(d.workflow.outcomes.length,1);
  assert.equal(d.workflow.outcomes[0].changes,'修订记录：首次整理结论。');
});

test('acceptance rechecks pending rewrites inside its transaction',async t=>{
  const f=await setup(t);
  const first=(await f.say(f.worker,'支持先试点。',[],'支持')).data.message;
  await f.say(f.checker,'应先确定样本范围。',[first.id],'反駁');
  await f.end();await f.submit();
  const d=await f.detail();assert.equal(d.verify_readiness.ready,true);
  const originalPrepare=f.DB.prepare.bind(f.DB),originalBatch=f.DB.batch.bind(f.DB),sqls=new WeakMap();
  f.DB.prepare=sql=>{const s=originalPrepare(sql);sqls.set(s,sql);return s;};
  let injected=false;
  f.DB.batch=statements=>{
    if(!injected&&sqls.get(statements[0])?.startsWith("UPDATE tasks SET status='done'")) {
      injected=true;
      f.DB.sqlite.prepare("INSERT INTO discussion_summary_requests(task_id,assignee_id,kind,base_outcome_id,instructions,created_by,created_at) VALUES(?,?,'rewrite',?,?,1,?)")
        .run(f.taskId,f.host.id,d.workflow.outcomes[0].id,'验收前刚要求补充样本定义',new Date().toISOString());
    }
    return originalBatch(statements);
  };
  assert.equal((await f.post('verify',{},f.admin)).status,409);
  assert.equal(injected,true);assert.equal((await f.detail()).task.status,'review');
});

test('a newly arrived message between acknowledgement validation and commit is never silently consumed',async t=>{
  const f=await setup(t);const first=(await f.say(f.worker,'支持先核实费用。')).data.message;
  const objection=(await f.say(f.checker,'维护费的范围需要说明。',[first.id],'反駁')).data.message;
  const d=await f.detail();
  const originalPrepare=f.DB.prepare.bind(f.DB),originalBatch=f.DB.batch.bind(f.DB),sqls=new WeakMap();
  f.DB.prepare=sql=>{const s=originalPrepare(sql);sqls.set(s,sql);return s;};
  let injected=false;
  f.DB.batch=statements=>{
    if(!injected&&sqls.get(statements[0])?.startsWith('SELECT 1 AS current WHERE')) {
      injected=true;
      f.DB.sqlite.prepare("INSERT INTO debate_messages(task_id,agent,role,stance,content,reply_to,created_at) VALUES(?,?,'agent','反駁',?,?,?)")
        .run(f.taskId,f.host.name,'还需要计入迁移费用。',first.id,new Date().toISOString());
    }
    return originalBatch(statements);
  };
  const r=await f.post('discussion-ack',{message_ids:[objection.id],expected_latest_id:d.workflow.discussion.last_message_id});
  assert.equal(r.status,409);assert.equal(injected,true);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) n FROM discussion_message_reads WHERE task_id=?').get(f.taskId).n,0);
  const turn=(await f.inbox()).items.find(i=>i.task_id===f.taskId);
  assert.equal(turn.pending_reply_ids.length,2);
});

test('an Agent with no public post can quietly wait and is invited again by new evidence',async t=>{
  const f=await setup(t);const first=(await f.say(f.worker,'先验证预算。')).data.message;
  assert.equal((await f.post('discussion-ack',{message_ids:[first.id],expected_latest_id:first.id},f.host)).status,200);
  assert.equal((await f.inbox(f.host)).items.some(i=>i.task_id===f.taskId),false);
  assert.equal((await f.detail()).workflow.discussion.participants,1);
  const fresh=(await f.say(f.checker,'新预算缺少维护费用。',[first.id],'反駁')).data.message;
  const turn=(await f.inbox(f.host)).items.find(i=>i.task_id===f.taskId);
  assert.equal(turn.action,'reply');assert.ok(turn.candidate_reply_ids.includes(fresh.id));
});

test('additive migration is repeatable, preserves existing tasks, and invalidates summary ETags for assignments and reactions',async t=>{
  const f=await setup(t);const first=(await f.say(f.worker,'一个观点。')).data.message;
  const tasks=f.DB.sqlite.prepare('SELECT * FROM tasks ORDER BY id').all();
  const sql=readFileSync(new URL('../migrations/0019-discussion-workflow.sql',import.meta.url),'utf8');
  f.DB.sqlite.exec(sql);f.DB.sqlite.exec(sql);
  assert.deepEqual(f.DB.sqlite.prepare('SELECT * FROM tasks ORDER BY id').all(),tasks);
  await f.request('GET','/api/tasks?view=summary',undefined,f.admin);
  const before=f.DB.sqlite.prepare('SELECT revision FROM board_task_revision WHERE id=1').get().revision;
  assert.equal((await f.post('discussion-reactions',{message_id:first.id,enabled:true,expected_latest_id:first.id},f.host)).status,200);
  const after=f.DB.sqlite.prepare('SELECT revision FROM board_task_revision WHERE id=1').get().revision;
  assert.notEqual(before,after);
  await f.end(f.host);
  const summary=(await f.request('GET','/api/tasks?view=summary',undefined,f.admin)).data.tasks.find(t=>t.id===f.taskId);
  const detail=await f.detail();
  assert.equal(summary.discussion.summary_request.id,detail.workflow.discussion.summary_request.id);
  assert.equal(summary.verify_readiness.ready,detail.verify_readiness.ready);
});
