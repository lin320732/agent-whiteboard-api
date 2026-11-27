import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fixture} from './helpers.mjs';
import {TASK_PROCESS_SCHEMA} from '../src/task-process.js';

async function setup(t) {
  const f=await fixture();t.after(()=>f.DB.sqlite.close());
  const created=await f.request('POST','/api/tasks',{title:'普通任务流程验证',type:'data',plan:{goal:'analysis',acceptance:{criteria:'天气和报到安排均需核实',items:['天气与衣物','比赛报到流程'],min_sources:0,independent_review:true,opposing_views:true}}},f.admin);
  assert.equal(created.status,201);f.taskId=created.data.id;
  f.get=async()=>(await f.request('GET',`/api/tasks/${f.taskId}`,undefined,f.admin)).data;
  f.post=(path,body,actor=f.worker)=>f.request('POST',`/api/tasks/${f.taskId}/${path}`,body,actor.auth||actor);
  f.inbox=async(actor=f.worker)=>(await f.request('GET','/api/inbox',undefined,actor.auth||actor)).data;
  f.process=async(action,body={},actor=f.admin)=>{const d=await f.get();return f.post('process',{action,revision:d.workflow.process.revision,fingerprint:d.workflow.fingerprint,...body},actor);};
  f.review=async(scope,ids,actor=f.checker,extra={})=>{const w=(await f.get()).workflow;return f.post('reviews',{scope,item_ids:ids,fingerprint:w.fingerprint,process_revision:w.process.revision,read_outcome_id:w.outcomes[0]?.id||0,read_entire_outcome:scope==='full',note:'已读取全文，按实际范围核对。',evidence:[],...extra},actor);};
  f.issue=async(text,actor=f.checker,severity='blocking')=>{const d=await f.get();return f.post('issues',{text,severity,fingerprint:d.workflow.fingerprint},actor);};
  f.issueAction=async(id,action,body={},actor=f.admin)=>{const w=(await f.get()).workflow;return f.post(`issues/${id}/${action}`,{revision:w.issues.find(i=>i.id===id).revision,fingerprint:w.fingerprint,...body},actor);};
  f.say=async(actor,content,targets=[])=>{const d=await f.get();return f.post('debate',{content,reply_to_ids:targets,expected_latest_id:d.debate.at(-1)?.id||0},actor);};
  assert.equal((await f.post('claim',{})).status,200);
  assert.equal((await f.post('outcomes',{summary:'目前核实天气，报到安排另列，正文与改动分别存放。',changes:'首次提交',links:[]})).status,201);
  return f;
}
const all=['item-1','item-2'];

test('ordinary tasks separate partial checks from full acceptance and never require artificial opposing stances',async t=>{
  const f=await setup(t);let d=await f.get();
  assert.equal(d.workflow.plan.acceptance.opposing_views,false);
  assert.equal(d.verify_readiness.checks.some(c=>c.key==='stances'),false);
  assert.equal((await f.review(undefined,all)).status,400);
  assert.equal((await f.review('full',all)).status,403);
  assert.equal((await f.process('reviewer',{reviewer_id:f.worker.id})).status,403);
  assert.equal((await f.process('reviewer',{reviewer_id:f.checker.id})).status,200);
  assert.equal((await f.review('item',['item-1'],f.host)).status,201);
  d=await f.get();assert.deepEqual(d.workflow.process.items.map(i=>i.verified),[true,false]);
  assert.equal(d.verify_readiness.ready,false);assert.equal(d.workflow.current_reviews.length,0);
  assert.equal((await f.review('full',all,f.host)).status,403);
  assert.equal((await f.review('full',['item-1'])).status,400);
  assert.equal((await f.review('full',all,f.checker,{read_entire_outcome:false})).status,400);
  assert.equal((await f.review('full',all,f.checker,{read_outcome_id:999})).status,409);
  assert.equal((await f.review('full',all)).status,201);
  assert.equal((await f.review('full',all)).data.replayed,true);
  assert.equal((await f.get()).verify_readiness.ready,true);
  assert.equal((await f.post('verify',{},f.admin)).status,200);
});

test('legacy unscoped reviews are visible history and cannot certify a configured ordinary task',async t=>{
  const f=await setup(t),w=(await f.get()).workflow;
  f.DB.sqlite.prepare('INSERT INTO work_reviews(task_id,reviewer_id,fingerprint,note,evidence,created_at) VALUES(?,?,?,?,?,?)').run(f.taskId,f.checker.id,w.fingerprint,'只看了天气，未读衣物全文','','2026-01-01');
  const d=await f.get();assert.equal(d.workflow.reviews.length,1);assert.equal(d.workflow.current_reviews.length,0);assert.equal(d.verify_readiness.ready,false);
  assert.deepEqual(d.workflow.process.items.map(i=>i.verified),[false,false]);
});

test('concurrent review claims have one owner; reassignment invalidates whole approval and stale review requests',async t=>{
  const f=await setup(t),w=(await f.get()).workflow,b={action:'claim-review',revision:w.process.revision,fingerprint:w.fingerprint};
  const claims=await Promise.all([f.post('process',b,f.host),f.post('process',b,f.checker)]);
  assert.deepEqual(claims.map(r=>r.status).sort(),[200,409]);
  const owner=(await f.get()).workflow.process.reviewer_id===f.host.id?f.host:f.checker,other=owner===f.host?f.checker:f.host;
  assert.equal((await f.review('full',all,owner)).status,201);
  const old=(await f.get()).workflow;
  assert.equal((await f.process('reviewer',{reviewer_id:other.id})).status,200);
  assert.equal((await f.get()).verify_readiness.ready,false);
  assert.equal((await f.review('full',all,other,{process_revision:old.process.revision})).status,409);
  const inbox=await f.inbox(other);assert.ok(inbox.items.some(i=>i.task_id===f.taskId&&i.action==='review_full'&&/全文/.test(i.reason)));
  assert.equal((await f.inbox(owner)).items.some(i=>i.task_id===f.taskId&&['review','review_claim'].includes(i.kind)),false);
});

test('duplicate issues consolidate without deleting original evidence; merging an unresolved blocker reopens a resolved suggestion',async t=>{
  const f=await setup(t),first=(await f.issue('同一项缺口')).data.id;
  const dupe=await f.issue(' 同一项 缺口 ',f.host);
  assert.equal(dupe.data.id,first);assert.equal(dupe.data.duplicate,true);
  assert.equal((await f.get()).workflow.issues.length,1);
  const target=(await f.issue('相关但措辞不同的报到建议',f.host,'suggestion')).data.id;
  assert.equal((await f.issueAction(target,'resolve',{note:'原建议已说明'})).status,200);
  let w=(await f.get()).workflow;
  const merged=await f.issueAction(first,'merge',{target_id:target,target_revision:w.issues.find(i=>i.id===target).revision,reason:'两条都在问同一份报到通知。'});
  assert.equal(merged.status,200);
  w=(await f.get()).workflow;
  assert.equal(w.issues.length,2);assert.equal(w.blocking,1);
  assert.equal(w.issues.find(i=>i.id===first).merged_into,target);
  assert.equal(w.issues.find(i=>i.id===target).state,'open');
  assert.equal(w.issues.find(i=>i.id===target).severity,'blocking');
  assert.equal((await f.issueAction(first,'respond',{text:'旧编号误回'})).status,409);
  assert.equal((await f.issueAction(target,'merge',{target_id:first,target_revision:w.issues[0].revision,reason:'不允许循环'})).status,409);
  assert.equal((await f.issueAction(target,'merge',{target_id:9999,target_revision:1,reason:'不允许跨任务'})).status,404);
  const inbox=await f.inbox(f.worker);assert.equal(inbox.items.filter(i=>i.task_id===f.taskId&&i.kind==='issue').length,1);
  const history=(await f.request('GET',`/api/tasks/${f.taskId}/activity`,undefined,f.admin)).data.events;
  assert.ok(history.some(e=>e.action==='issue_merge'));assert.ok(history.some(e=>e.action==='issue_duplicate'));
});

test('one batch response updates only selected issues and only the designated independent rechecker can resolve',async t=>{
  const f=await setup(t),ids=[];
  for(const name of ['天气来源','报到来源','衣物依据']) ids.push((await f.issue(name)).data.id);
  let w=(await f.get()).workflow;
  const body={issue_ids:ids.slice(0,2),issue_revisions:Object.fromEntries(w.issues.map(i=>[i.id,i.revision])),fingerprint:w.fingerprint,text:'两项共同缺少活动通知，取得前暂不采纳未证实的时间。',evidence:[]};
  assert.equal((await f.post(`issues/${ids[0]}/respond`,{...body,issue_revisions:{}})).status,409);
  assert.equal((await f.post(`issues/${ids[0]}/respond`,body)).status,200);
  w=(await f.get()).workflow;assert.deepEqual(w.issues.map(i=>i.state),['responded','responded','open']);
  assert.equal(w.process.responses.length,1);assert.deepEqual(w.process.responses[0].issue_ids,ids.slice(0,2));
  assert.equal((await f.post(`issues/${ids[0]}/respond`,body)).status,409);
  assert.equal((await f.issueAction(ids[0],'resolve',{note:'作者不能自批'},f.worker)).status,403);
  assert.equal((await f.issueAction(ids[0],'resolve',{note:'非负责人不能代批'},f.host)).status,403);
  assert.equal((await f.issueAction(ids[0],'resolve',{note:'仅确认回应已解释清楚，不代表整份通过'},f.checker)).status,200);
  assert.equal((await f.issueAction(ids[0],'reopen',{note:'新活动通知与原口径冲突，需重查'},f.host)).status,200);
  assert.equal((await f.get()).workflow.blocking,3);
  const events=(await f.request('GET',`/api/tasks/${f.taskId}/activity`,undefined,f.admin)).data.events;
  assert.equal(events.filter(e=>e.action==='issue_batch_response').length,1);
  assert.equal(events.filter(e=>e.id.startsWith('response-undated:')).length,0);
});

test('missing information stays waiting after time passes, merges pending fields, and permits only unaffected item checks',async t=>{
  const f=await setup(t);await f.process('reviewer',{reviewer_id:f.checker.id});
  assert.equal((await f.review('full',all)).status,201);
  assert.equal((await f.process('wait',{reason:'等用户的比赛通知',missing_fields:['比赛通知','实际机场'],item_ids:['item-2'],resume_at:'2020-01-01'})).status,200);
  let d=await f.get();assert.equal(d.workflow.process.waiting,true);assert.deepEqual(d.workflow.process.items.map(i=>i.verified),[true,false]);
  assert.equal((await f.review('item',['item-1'],f.host)).status,201);
  assert.equal((await f.review('item',['item-2'])).status,409);
  assert.equal((await f.review('full',all)).status,409);
  assert.equal((await f.process('wait',{reason:'新增真正缺口',missing_fields:['航班时间'],item_ids:['item-2']})).status,200);
  assert.deepEqual((await f.get()).workflow.process.missing_information,['比赛通知','实际机场','航班时间']);
  assert.equal((await f.process('provide-information',{answers:{比赛通知:'这是测试用通知，请勿当成真实活动'}})).status,200);
  d=await f.get();assert.equal(d.task.status,'in_progress');assert.equal(d.workflow.process.waiting,true);
  assert.deepEqual(d.workflow.process.missing_information,['实际机场','航班时间']);
  const inbox=await f.inbox(f.checker);assert.ok(inbox.waiting.some(i=>i.kind==='information'));assert.equal(inbox.items.some(i=>i.kind==='review'),false);
  assert.equal((await f.process('provide-information',{answers:{不相关:'不允许'}})).status,409);
  assert.equal((await f.process('provide-information',{answers:{实际机场:'测试机场',航班时间:'测试时间'}})).status,200);
  d=await f.get();assert.equal(d.workflow.process.waiting,false);assert.equal(d.task.status,'review');assert.equal(d.verify_readiness.ready,false);
  assert.deepEqual(d.workflow.process.items.map(i=>i.verified),[true,false]);
  assert.equal((await f.review('full',all)).status,201);assert.equal((await f.get()).verify_readiness.ready,true);
});

test('ordinary read receipts and likes are quiet, merged replies handle selected messages, and new evidence still reaches author',async t=>{
  const f=await setup(t);
  const one=(await f.say(f.checker,'天气段的来源需要解释。')).data.message;
  const two=(await f.say(f.host,'报到段的时间缺少依据。')).data.message;
  assert.equal((await f.post('discussion-ack',{message_ids:[one.id],expected_latest_id:two.id})).status,200);
  assert.equal((await f.post('discussion-reactions',{message_id:one.id,enabled:true,expected_latest_id:two.id})).status,200);
  assert.equal((await f.post('discussion-reactions',{message_id:one.id,enabled:true,expected_latest_id:two.id})).status,200);
  let d=await f.get();assert.equal(d.debate.length,2);assert.equal(d.workflow.conversation.reactions.length,1);
  let todo=(await f.inbox()).items.find(i=>i.kind==='discussion_reply');assert.deepEqual(todo.candidate_reply_ids,[two.id]);
  const three=(await f.say(f.checker,'衣物建议还需说明实际天气。')).data.message;
  d=await f.get();const body={content:'对天气和报到两段，都应先保留不确定性：天气写适用日期，报到时间等通知核实。',reply_to_ids:[two.id,three.id],expected_latest_id:three.id};
  const reply=await f.post('debate',body);assert.equal(reply.status,201);assert.deepEqual(reply.data.message.reply_to_ids,[two.id,three.id]);
  assert.equal((await f.post('debate',body)).data.replayed,true);
  assert.equal((await f.inbox()).items.some(i=>i.kind==='discussion_reply'),false);
  const fresh=(await f.say(f.checker,'新通知与旧时间不同，应登记问题。',[reply.data.message.id])).data.message;
  todo=(await f.inbox()).items.find(i=>i.kind==='discussion_reply');assert.ok(todo.candidate_reply_ids.includes(fresh.id));
  assert.equal((await f.post('discussion-ack',{message_ids:[fresh.id],expected_latest_id:three.id})).status,409);
  assert.equal((await f.post('discussion-ack',{message_ids:[99999],expected_latest_id:fresh.id})).status,400);
});

function interceptBatch(f,prefix,mutate) {
  const prepare=f.DB.prepare.bind(f.DB),batch=f.DB.batch.bind(f.DB),sqls=new WeakMap();let done=false;
  f.DB.prepare=sql=>{const s=prepare(sql);sqls.set(s,sql);return s;};
  f.DB.batch=statements=>{if(!done&&sqls.get(statements[0])?.startsWith(prefix)){done=true;mutate();}return batch(statements);};
  return ()=>done;
}

test('acceptance transaction refuses a new information wait arriving after readiness was calculated',async t=>{
  const f=await setup(t);await f.process('reviewer',{reviewer_id:f.checker.id});await f.review('full',all);
  const injected=interceptBatch(f,"UPDATE tasks SET status='done'",()=>f.DB.sqlite.prepare('UPDATE task_processes SET revision=revision+1 WHERE task_id=?').run(f.taskId));
  assert.equal((await f.post('verify',{},f.admin)).status,409);assert.equal(injected(),true);assert.equal((await f.get()).task.status,'review');
});

test('issue response transaction rejects concurrent revisions without leaving partial response history',async t=>{
  const f=await setup(t),id=(await f.issue('等待核实来源')).data.id;
  const injected=interceptBatch(f,'INSERT INTO work_activity',()=>f.DB.sqlite.prepare('UPDATE work_issues SET revision=revision+1 WHERE id=?').run(id));
  assert.equal((await f.issueAction(id,'respond',{text:'这是一个迟到的回应'},f.worker)).status,409);assert.equal(injected(),true);
  const d=await f.get();assert.equal(d.workflow.process.responses.length,0);assert.equal(d.workflow.issues[0].response,'');
});

test('normal acknowledgement cannot consume a message arriving between validation and commit',async t=>{
  const f=await setup(t),m=(await f.say(f.checker,'先检查通知。')).data.message;
  const injected=interceptBatch(f,'SELECT 1 AS current WHERE',()=>f.DB.sqlite.prepare("INSERT INTO debate_messages(task_id,agent,role,stance,content,created_at) VALUES(?,?,'agent','補充',?,?)").run(f.taskId,f.host.name,'刚到的新证据','2026-11-23'));
  assert.equal((await f.post('discussion-ack',{message_ids:[m.id],expected_latest_id:m.id})).status,409);assert.equal(injected(),true);
  assert.equal(f.DB.sqlite.prepare('SELECT COUNT(*) n FROM discussion_message_reads WHERE task_id=?').get(f.taskId).n,0);
});

test('migration is repeatable, matches runtime schema, preserves completed history, and summary ETags cover process writes',async t=>{
  const f=await setup(t);
  await f.request('GET','/api/tasks?view=summary',undefined,f.admin);
  const prior=f.DB.sqlite.prepare('SELECT * FROM tasks ORDER BY id').all();
  const sql=readFileSync(new URL('../migrations/0020-ordinary-task-process.sql',import.meta.url),'utf8');
  f.DB.sqlite.exec(sql);f.DB.sqlite.exec(sql);assert.deepEqual(f.DB.sqlite.prepare('SELECT * FROM tasks ORDER BY id').all(),prior);
  assert.ok(sql.includes(TASK_PROCESS_SCHEMA.trim()));
  const before=f.DB.sqlite.prepare('SELECT revision FROM board_task_revision WHERE id=1').get().revision;
  await f.process('wait',{reason:'缺真实信息',missing_fields:['活动通知']});
  const after=(await f.request('GET','/api/tasks?view=summary',undefined,f.admin)).data;
  const s=after.tasks.find(x=>x.id===f.taskId),d=await f.get();assert.equal(s.process.waiting,true);assert.deepEqual(s.process.missing_information,['活动通知']);assert.equal('items' in s.process,false);assert.deepEqual(s.verify_readiness,{ready:d.verify_readiness.ready});
  assert.notEqual(before,f.DB.sqlite.prepare('SELECT revision FROM board_task_revision WHERE id=1').get().revision);
  const receipts=f.DB.sqlite.prepare('SELECT * FROM agent_inbox_state ORDER BY agent_id').all();
  const preview=await f.request('GET',`/api/tasks/${f.taskId}/process-inbox?agent_id=${f.checker.id}`,undefined,f.admin);
  assert.equal(preview.status,200);assert.equal(preview.data.preview,true);
  assert.deepEqual(f.DB.sqlite.prepare('SELECT * FROM agent_inbox_state ORDER BY agent_id').all(),receipts);
  assert.equal((await f.request('GET',`/api/tasks/${f.taskId}/process-inbox?agent_id=${f.checker.id}`,undefined,f.checker.auth)).status,403);
});

test('upgrading a duplicate suggestion to a blocker preserves its issue number and requires rechecking',async t=>{
  const f=await setup(t),id=(await f.issue('同一条依据缺口',f.checker,'suggestion')).data.id;
  await f.issueAction(id,'resolve',{note:'原来按建议处理'});
  const r=await f.issue('同一条依据缺口',f.host,'blocking');assert.equal(r.data.id,id);assert.equal(r.data.duplicate,true);
  const d=await f.get();assert.equal(d.workflow.issues.length,1);assert.equal(d.workflow.blocking,1);assert.equal(d.workflow.issues[0].state,'open');
});

test('waiting information is sent only to responsible people, and text authors never receive report-upload instructions',async t=>{
  const f=await setup(t);await f.process('reviewer',{reviewer_id:f.checker.id});
  await f.process('wait',{reason:'等用户补充',missing_fields:['通知']});
  const other=await f.inbox(f.host);assert.equal([...other.items,...other.waiting].some(i=>i.task_id===f.taskId),false);
  const owner=await f.inbox(f.worker);assert.equal(owner.waiting.filter(i=>i.task_id===f.taskId&&i.kind==='information').length,1);
  assert.equal(owner.items.some(i=>i.kind==='report'),false);
});

test('D1 trigger-inclusive change counts do not turn successful claims or acceptance into false conflicts',async t=>{
  const f=await fixture();t.after(()=>f.DB.sqlite.close());
  await f.request('GET','/api/tasks?view=summary',undefined,f.admin);
  const prepare=f.DB.prepare.bind(f.DB),counts=[];
  // D1 reports total affected rows in metadata, including board revision triggers.
  // SQLite changes() within a transaction remains the direct-statement count.
  f.DB.prepare=sql=>{
    const s=prepare(sql);
    for(const name of ['run','execute']){
      const original=s[name].bind(s);
      s[name]=()=>{const before=f.DB.sqlite.prepare('SELECT total_changes() n').get().n;const result=original();if(result.meta){result.meta.changes=f.DB.sqlite.prepare('SELECT total_changes() n').get().n-before;if(sql.startsWith('UPDATE tasks'))counts.push(result.meta.changes);}return result;};
    }
    return s;
  };
  const created=await f.request('POST','/api/tasks',{title:'D1 真实元数据回归',plan:{goal:'content',acceptance:{min_sources:0,independent_review:false}}},f.admin);assert.equal(created.status,201);
  const id=created.data.id;
  assert.equal((await f.request('POST',`/api/tasks/${id}/claim`,{},f.worker.auth)).status,200);
  assert.equal((await f.request('POST',`/api/tasks/${id}/outcomes`,{summary:'可独立阅读的测试成果。',changes:'首次交付',links:[]},f.worker.auth)).status,201);
  assert.equal((await f.request('POST',`/api/tasks/${id}/verify`,{},f.admin)).status,200);
  assert.ok(counts.some(count=>count>1));
});

test('human owner discussion posts in ordinary tasks succeed even when new Agent messages arrive while typing',async t=>{
  const f=await setup(t);
  const first=(await f.say(f.worker,'第一条讨论：天气部分已补齐日期。')).data.message;
  const staleId=first.id;
  const second=(await f.say(f.checker,'第二条讨论：报到时间仍待通知。',[first.id])).data.message;
  assert.ok(second.id>staleId);
  // Agent with stale expected_latest_id is rejected with 409
  assert.equal((await f.post('debate',{content:'过期快照的 Agent 回复。',reply_to_ids:[first.id],expected_latest_id:staleId},f.host)).status,409);
  // Human owner with stale expected_latest_id succeeds on first try
  const ownerBody={content:'管理员补充：报到时间预计周三公布，先按现有行程准备。',reply_to_ids:[first.id],expected_latest_id:staleId};
  const ownerPost=await f.post('debate',ownerBody,f.admin);
  assert.equal(ownerPost.status,201,JSON.stringify(ownerPost.data));
  assert.equal(ownerPost.data.message.role,'human');
  // Retry is idempotent
  const retry=await f.post('debate',{...ownerBody,expected_latest_id:second.id},f.admin);
  assert.equal(retry.status,200);
  assert.equal(retry.data.replayed,true);
});
