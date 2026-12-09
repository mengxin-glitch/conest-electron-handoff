const keys={execution_controls:['scope_type','scope_id'],runtime_tasks:['id'],task_attempts:['id'],outbox_parts:['id'],budget_reservations:['id'],budget_allocations:['reservation_id','scope_type'],usage:['id'],model_requests:['id']};
const zero={requests:0,tokens:0,images:0,tools:0,costMicros:0};
export function recoverySnapshot(db){return{
  runtime_order:db.prepare("SELECT * FROM runtime_order WHERE kind='legacy_task'").all(),
  execution_controls:db.prepare("SELECT * FROM execution_controls WHERE scope_type='platform' AND scope_id='all'").all(),
  runtime_tasks:db.prepare("SELECT * FROM runtime_tasks WHERE state IN ('queued','running','ready','sending')").all(),
  task_attempts:db.prepare("SELECT * FROM task_attempts WHERE state IN ('prepared','submitted')").all(),
  outbox_parts:db.prepare("SELECT * FROM outbox_parts WHERE state IN ('ready','submitted')").all(),
  budget_reservations:db.prepare("SELECT * FROM budget_reservations WHERE state='reserved'").all(),
  budget_allocations:db.prepare("SELECT * FROM budget_allocations WHERE reservation_id IN (SELECT id FROM budget_reservations WHERE state='reserved')").all(),
  usage:db.prepare("SELECT * FROM usage WHERE id IN (SELECT usage_id FROM budget_reservations WHERE state='reserved')").all(),
  model_requests:db.prepare("SELECT * FROM model_requests WHERE usage_id IN (SELECT usage_id FROM budget_reservations WHERE state='reserved')").all()
};}
export function planRuntimeRecovery(tables,{now=Date.now(),isolated=false}={}){const result=structuredClone(tables),reason=isolated?'RESTORED_ISOLATED':'PROCESS_RESTART',attempts=new Map((result.task_attempts||[]).map(a=>[a.id,a]));
  const legacyTasks=new Set((result.runtime_order||[]).filter(o=>o.kind==='legacy_task').map(o=>o.task_id));
  for(const r of result.budget_reservations||[]){if(r.state!=='reserved')continue;const notSubmitted=attempts.get(r.attempt_id)?.state==='prepared';r.state=notSubmitted?'released':'unknown';r.actual_json=notSubmitted?JSON.stringify({...zero,costEvidence:JSON.parse(r.pricing_json).costEvidence}):null;r.settled=now;
    if(notSubmitted){for(const a of result.budget_allocations||[])if(a.reservation_id===r.id)Object.assign(a,{requests:0,tokens:0,images:0,tools:0,cost_micros:0});const usage=(result.usage||[]).find(u=>u.id===r.usage_id);if(usage)Object.assign(usage,{input:0,output:0,status:'not_submitted'});for(const request of result.model_requests||[])if(r.usage_id&&request.usage_id===r.usage_id)Object.assign(request,{status:'failed',error_code:'LOCAL_NOT_SUBMITTED'});}
    else{const usage=(result.usage||[]).find(u=>u.id===r.usage_id);if(usage)Object.assign(usage,{input:null,output:null,status:'usage_unknown'});}}
  for(const a of result.task_attempts||[])if(['prepared','submitted'].includes(a.state)){const pending=a.state==='prepared';a.state=pending?'cancelled':'unknown';a.evidence_json=JSON.stringify({local:isolated?'restored_isolated':'process_restart',external:pending?'not_submitted':'unknown'});a.ended=now;}
  for(const part of result.outbox_parts||[])if(part.state==='ready')part.state='cancelled';else if(part.state==='submitted')part.state='unknown';
  for(const task of result.runtime_tasks||[]){const unverified=task.state==='queued'&&legacyTasks.has(task.id);if(!['running','ready','sending'].includes(task.state)&&!(isolated&&task.state==='queued')&&!unverified)continue;task.state=task.model_state==='submitted'||task.state==='sending'?'unknown':'cancelled';task.reason=unverified?'QUEUE_ORDER_UNVERIFIED':reason;if(task.model_state==='submitted')task.model_state='unknown';else if(task.model_state==='preparing')task.model_state='cancelled';if(task.send_state==='submitted')task.send_state='unknown';else if(['pending','ready'].includes(task.send_state))task.send_state='cancelled';}
  if(isolated&&result.execution_controls){const old=result.execution_controls.find(c=>c.scope_type==='platform'&&c.scope_id==='all');if(old)Object.assign(old,{epoch:old.epoch+1,paused:1,reason,changed:now});else result.execution_controls.push({scope_type:'platform',scope_id:'all',epoch:1,paused:1,reason,changed:now});}
  const updates=[];for(const[table,identity]of Object.entries(keys)){if(!result[table])continue;const index=new Map((tables[table]||[]).map(row=>[JSON.stringify(identity.map(k=>row[k])),row]));for(const row of result[table]){const old=index.get(JSON.stringify(identity.map(k=>row[k])));if(!old){updates.push({table,insert:row});continue;}const fields=Object.keys(row).filter(k=>!identity.includes(k)&&row[k]!==old[k]);if(fields.length)updates.push({table,keys:Object.fromEntries(identity.map(k=>[k,row[k]])),fields:Object.fromEntries(fields.map(k=>[k,row[k]]))});}}
  return{tables:result,updates};
}
export function applyRuntimeRecovery(db,plan){for(const update of plan.updates){if(!keys[update.table])throw Error('Recovery table is not registered');if(update.insert){const names=Object.keys(update.insert);db.prepare('INSERT INTO '+update.table+'('+names.join(',')+') VALUES('+names.map(()=>'?').join(',')+')').run(...names.map(k=>update.insert[k]));}
  else{const fields=Object.keys(update.fields),identity=Object.keys(update.keys);db.prepare('UPDATE '+update.table+' SET '+fields.map(k=>k+'=?').join(',')+' WHERE '+identity.map(k=>k+'=?').join(' AND ')).run(...fields.map(k=>update.fields[k]),...identity.map(k=>update.keys[k]));}}}
