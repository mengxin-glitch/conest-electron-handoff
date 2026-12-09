import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture,mockPages,manual,address,report} from './web-study-fixture.mjs';

const receipts=[];
for(const stop of ['platform','chat'])test('locally cancelled '+stop+' request cannot hide an unknown provider result or reservation',async()=>{
  let release,start,calls=0;const entered=new Promise(r=>start=r);
  const f=await fixture({reply:async()=>{
    if(++calls===1){start();await new Promise(r=>release=r);throw Error('lost after submission');}
    return {content:'已重新整理 [P2]。'};
  }}),net=mockPages(()=>({body:manual()}));
  try{
    const p=await f.call('web.read',{url:address}),a={readId:p.readId,expectedHash:p.textHash};
    const job=f.dispatch('web.summarize',{...f.scope,...a});await entered;
    if(stop==='platform'){await f.call('runtime.stop',{scope:{type:'platform',id:'all'}});await f.call('runtime.resume',{scope:{type:'platform',id:'all'}});}
    else await f.call('chat.stop');
    await assert.rejects(f.call('web.summarize',a),/等待|收尾/);
    release();assert.equal((await job).ok,false);
    const prior=(await f.call('web.view',a)).summary;
    assert.equal(prior.state,'cancelled');assert.equal(prior.retry.requiresAcknowledgement,true);
    assert.equal(prior.retry.budgetState,'unknown');assert.equal(prior.retry.external,'unknown');assert.equal(prior.retry.taskId,prior.taskId);
    for(const extra of [{},{retryOf:'another-task',acknowledgeUnknown:true},{retryOf:prior.taskId}])await assert.rejects(f.call('web.summarize',{...a,...extra}),/未知/);
    assert.equal(calls,1);
    const accepted={...a,retryOf:prior.taskId,acknowledgeUnknown:true};
    f.policy('requests',0);await assert.rejects(f.call('web.summarize',accepted),/请求次数/);
    const afterDenied=(await f.call('web.view',a)).summary;
    assert.notEqual(afterDenied.taskId,prior.taskId);assert.equal(afterDenied.retry.taskId,prior.taskId);
    f.policy('requests',1);await assert.rejects(f.call('web.summarize',a),/未知/);
    const fresh=await f.call('web.summarize',accepted);
    assert.equal(fresh.summary.state,'completed');assert.equal(calls,2);assert.equal(f.studio.db.runtime.budget.snapshot().unknownReservations,1);
    const trigger=JSON.parse(f.studio.db.runtime.task(fresh.summary.taskId).input_json);
    assert.deepEqual(trigger.acceptedUnknown,{taskId:prior.taskId,attemptId:prior.retry.attemptId});
    receipts.push({stop,prior,afterDenied,unacknowledgedAdditionalCalls:0,acknowledgedAdditionalCalls:1,originalUnknownRetained:true});
  }finally{release?.();net.close();f.close();}
});
test('a cancellation after a known response with settled usage permits an ordinary new summary',async()=>{
  let release,start,calls=0;const entered=new Promise(r=>start=r);
  const f=await fixture({reply:async()=>{if(++calls===1){start();await new Promise(r=>release=r);}return {content:'确定响应 [P2]。'};}}),net=mockPages(()=>({body:manual()}));
  try{
    const p=await f.call('web.read',{url:address}),a={readId:p.readId,expectedHash:p.textHash};
    const job=f.dispatch('web.summarize',{...f.scope,...a});await entered;await f.call('chat.stop');release();assert.equal((await job).ok,false);
    const prior=(await f.call('web.view',a)).summary;assert.equal(prior.state,'cancelled');assert.equal(prior.retry.external,'response_received');
    assert.equal(prior.retry.budgetState,'settled');assert.equal(prior.retry.requiresAcknowledgement,false);
    assert.equal((await f.call('web.summarize',a)).summary.state,'completed');assert.equal(calls,2);
    receipts.push({stop:'known-return',prior});
  }finally{release?.();net.close();f.close();}
});
test('cancellation before submission carries no unknown model fee',async()=>{
  const f=await fixture(),net=mockPages(()=>({body:manual()}));let start,release;
  const entered=new Promise(r=>start=r);
  try{
    await f.studio.saveModel({roleId:f.scope.roleId,baseUrl:'https://example.invalid/v1',model:'test-model',authMode:'bearer',key:'synthetic-before-submit'});
    const get=f.studio.vault.get.bind(f.studio.vault);
    f.studio.vault.get=async(...args)=>{start();await new Promise(r=>release=r);return get(...args);};
    const p=await f.call('web.read',{url:address}),a={readId:p.readId,expectedHash:p.textHash};
    const job=f.dispatch('web.summarize',{...f.scope,...a});await entered;await f.call('chat.stop');release();assert.equal((await job).ok,false);
    const prior=(await f.call('web.view',a)).summary;
    assert.equal(prior.state,'cancelled');assert.equal(prior.retry.requiresAcknowledgement,false);assert.equal(f.bodies.length,0);
    f.studio.vault.get=get;
    assert.equal((await f.call('web.summarize',a)).summary.state,'completed');assert.equal(f.bodies.length,1);
    receipts.push({stop:'before-submit',prior});
  }finally{release?.();net.close();f.close();}
});
test.after(()=>{
  if(receipts.length===4)fs.writeFileSync(path.join(report,'retry-'+(process.versions.electron?'electron':'node')+'.json'),JSON.stringify(receipts,null,2));
});
