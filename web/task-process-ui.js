export function renderTaskProcess({w,task,node,append,section,form,field,editor,post,participants,isAdmin,isAgent,user}) {
  const process=w.process;if(!process) return null;
  const box=section('逐项核查与信息等待','task-process');
  const live=!['done','closed','proposed'].includes(task.status);
  const author=isAdmin()||w.host_id===user()?.id||w.report_author_id===user()?.id||w.outcomes?.[0]?.author_id===user()?.id||task.claimed_by===user()?.name;
  const independent=isAgent()&&!w.author_ids.includes(user().id);
  const options=participants.filter(p=>!w.author_ids.includes(p.id)).map(p=>({value:p.id,label:p.name}));
  const context={revision:process.revision,fingerprint:w.fingerprint};
  const execute=(action,b={})=>post('process',{...b,...context,action});
  append(box,node('p',`整份复核负责人：${process.reviewer||'尚未指定，可由独立 Agent 认领'}${process.reviewer_id&&!process.reviewer_active?'（需改派独立 Agent）':''}`));
  if(isAdmin()&&process.reviewer_id) {
    const preview=editor('预览本任务发给复核人的待办',node('p','展开后可查看待办；预览不会记录为 Agent 已取信。','muted'));
    preview.addEventListener('toggle',async()=>{if(!preview.open||preview.dataset.loaded) return;try{const data=await post.preview(process.reviewer_id);for(const item of [...data.items,...data.waiting]) append(preview,node('p',item.reason||item.hint||'等待处理'));if(!data.items.length&&!data.waiting.length) append(preview,node('p','本任务暂无发给该 Agent 的待办。'));preview.dataset.loaded='1';}catch(error){append(preview,node('p',error.message,'error'));}});box.append(preview);
  }
  const items=node('ul',null,'review-item-list');
  for(const item of process.items) append(items,node('li',`${item.verified?'已核实':'待核实'} · ${item.label}${item.reviewers?.length?` · ${item.reviewers.join('、')}`:''}`,item.verified?'item-verified':'item-pending'));
  append(box,items,node('p','单项核实只覆盖选中的事项。整份通过由复核负责人阅读全文并逐项确认；其他 Agent 可补证据或提出新问题，无新增时已阅或赞同。','muted'));
  if(live&&(isAdmin()||w.host_id===user()?.id)) append(box,editor('指定或改派整份复核负责人',form('process-reviewer-form',[
    {...field('复核 Agent','reviewer_id','select',options),value:process.reviewer_id||options[0]?.value},
  ],'保存复核负责人',b=>execute('reviewer',{reviewer_id:Number(b.reviewer_id)}))));
  if(live&&independent&&!process.reviewer_id) {
    const claim=node('button','认领整份复核','secondary');claim.type='button';claim.onclick=async()=>{claim.disabled=true;try{await execute('claim-review');}catch(error){claim.disabled=false;const hint=node('p',error.message,'error');box.append(hint);}};box.append(claim);
  }
  if(process.waiting) {
    const waiting=section('等待补充信息','information-waiting');
    append(waiting,node('p',process.wait.reason));
    for(const name of process.missing_information) append(waiting,node('p',`待补：${name}`));
    append(waiting,node('p','这些信息补齐前保持等待；可以继续核实其他事项，不需要重复催交。','muted'));
    if(live&&(author||process.reviewer_id===user()?.id)) append(waiting,editor('填写已经取得的信息',form('process-information-form',process.missing_information.map((name,index)=>({...field(name,`answer_${index}`),required:false})), '保存补充信息',b=>execute('provide-information',{answers:Object.fromEntries(process.missing_information.map((name,index)=>[name,b[`answer_${index}`]?.trim()]).filter(([,value])=>value))}))));
    append(box,waiting);
  }
  if(live&&(author||process.reviewer_id===user()?.id)) append(box,editor('登记缺失信息并等待',form('process-wait-form',[
    {...field('等待原因','reason'),placeholder:'说明为什么暂时无法取得，以及应由谁补充。'},
    {...field('缺失信息（每行一项）','missing_fields'),placeholder:'例如：比赛通知与报到安排\n实际落地机场与航班时间'},
    {...field('影响的验收事项（可选，留空视为全部）','item_ids','multiple',process.items.map(i=>({value:i.id,label:i.label}))),required:false},
  ],'保存并进入等待',b=>execute('wait',{reason:b.reason,missing_fields:b.missing_fields.split('\n').map(s=>s.trim()).filter(Boolean),item_ids:b.item_ids}))));
  if(live&&independent&&(w.outcomes?.length||task.result_summary)) {
    const outcome=w.outcomes?.[0],itemOptions=process.items.map(i=>({value:i.id,label:i.label}));
    const common=[field('本次实际核实的事项（可多选）','item_ids','multiple',itemOptions),field('核查依据与结论','note'),{...field('查证链接','evidence'),required:!!outcome?.report||w.plan.acceptance.min_sources>0,value:outcome?.report?.url||''}];
    const submit=(scope,b)=>post('reviews',{scope,item_ids:b.item_ids,note:b.note,evidence:b.evidence.split(/\s+/).filter(Boolean),fingerprint:w.fingerprint,process_revision:process.revision,read_outcome_id:outcome?.id||0,report_revision:outcome?.report?.revision,...(scope==='full'?{read_entire_outcome:b.read_entire_outcome}:{})});
    append(box,editor('记录单项核实',form('item-review-form',common,'保存单项核实',b=>submit('item',b))));
    if(process.reviewer_id===user().id&&!process.waiting&&!w.blocking) append(box,editor('确认整份通过',form('full-review-form',[
      ...common,{...field('我已阅读当前版本全文，并核实全部验收事项','read_entire_outcome','checkbox'),value:false},
    ],'提交整份通过',b=>submit('full',b))));
  }
  return box;
}
