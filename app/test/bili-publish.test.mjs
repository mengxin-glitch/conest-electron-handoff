import test from 'node:test';import assert from 'node:assert/strict';
import {fixture,confirmation} from './bili-publish-fixture.mjs';
import {BiliPublisher} from '../core/bili-publish.mjs';
import {MANUAL_RESOURCE_POLICY} from '../core/budget.mjs';

test('preview is one exact public action, carries no cookie binding, and makes no submission',async()=>{
 const f=fixture(),{context,comment,dm}=f;try{
  const p=await f.publisher.prepare({...comment,text:'  只发这句。  '});assert.equal(p.text,'  只发这句。  ');assert.equal(p.state,'prepared');assert(!('sessionBinding' in p));
  assert.equal(p.accountId,'101');assert.equal(p.aid,'70');assert.equal(p.cid,'702');assert.equal(p.from,2.1);assert.equal(p.toMs,4200);assert.equal(f.posts(),0);
  for(const bad of [{kind:'like'},{text:' '},{text:'x'.repeat(1001)},{kind:'danmaku',atMs:9000},{kind:'danmaku',atMs:null},{atMs:100},{text:'x\r\ny'}])
    await assert.rejects(f.publisher.prepare({...comment,...bad}));
  assert.equal(f.publisher.status({roleId:f.otherRole}).items.length,0);
 }finally{f.close();}
});
test('confirmation cannot change role, preview, epoch, text or kind; double click and competing previews produce one write',async()=>{
 const f=fixture(),{context,comment,dm}=f;try{
  const a=await f.publisher.prepare(comment),b=await f.publisher.prepare(comment);
  for(const bad of [{ownerConfirmed:false},{roleId:f.otherRole},{windowId:'other'},{epoch:8},{previewHash:'old'},{text:'different'},{kind:'danmaku'}])await assert.rejects(f.publisher.confirm({...confirmation(a),...bad}));
  let release;f.waitFor(new Promise(r=>release=r));const jobs=[a,b,a].map(p=>f.publisher.confirm(confirmation(p)));release();await Promise.all(jobs);
  assert.equal(f.posts(),1);assert.equal(f.publisher.status({roleId:context.roleId}).items.filter(x=>x.state==='confirmed').length,1);
  assert.equal((await f.publisher.confirm(confirmation(a))).receiptId,'6677');assert.equal(f.posts(),1);
  f.advance(25*3600000);await assert.rejects(f.publisher.prepare(comment),/重复/);
 }finally{f.close();}
});
test('all native account, window, evidence and target fields are checked at the wire boundary',async()=>{
 for(const [key,value] of Object.entries({roleId:'different-role',accountId:'202',windowId:'window-B',epoch:8,evidenceId:'changed',fromMs:2200,toMs:4300,bvid:'BV1cd411c7fg',part:3,aid:'71',cid:'703',sessionBinding:'b'.repeat(64)})){
  const f=fixture(),{context,comment,dm}=f;try{const p=await f.publisher.prepare(dm);f.binding({[key]:value});assert.equal((await f.publisher.confirm(confirmation(p))).state,'not_sent',key);assert.equal(f.posts(),0,key);}finally{f.close();}
 }
});
test('unknown survives time and a new evidence number; definite rejection permits a new independent preview',async()=>{
 const f=fixture(),{context,comment,dm}=f;try{
  const p=await f.publisher.prepare(dm);f.respond(Error('lost response'));assert.equal((await f.publisher.confirm(confirmation(p))).state,'unknown');
  f.advance(3*86400000);f.binding({evidenceId:'clip-new'});await assert.rejects(f.publisher.prepare({...dm,evidenceId:'clip-new'}),/重复/);
  const r=await f.publisher.prepare({...comment,evidenceId:'clip-new'});f.respond({state:'rejected'});assert.equal((await f.publisher.confirm(confirmation(r))).state,'rejected');
  f.respond({state:'confirmed',receiptId:'7777'});const fresh=await f.publisher.prepare({...comment,evidenceId:'clip-new'});assert.equal((await f.publisher.confirm(confirmation(fresh))).receiptId,'7777');assert.equal(f.posts(),3);
 }finally{f.close();}
});
test('previews expire, stop and isolated profiles cannot publish, even if a runnable preview exists',async()=>{
 const f=fixture(),{context,comment,dm}=f;try{
  const p=await f.publisher.prepare(comment);f.advance(120000);assert.equal((await f.publisher.confirm(confirmation(p))).state,'expired');
  const d=await f.publisher.prepare(dm);f.pause(true);await assert.rejects(f.publisher.confirm(confirmation(d)));f.pause(false);f.isolate(true);
  await assert.rejects(f.publisher.confirm(confirmation(d)));await assert.rejects(f.publisher.prepare(dm));assert.equal(f.publisher.status({roleId:context.roleId}).items.length,2);
  assert.equal(f.posts(),0);
 }finally{f.close();}
});
test('status cursor exposes earlier intents only for the selected role',async()=>{
 const f=fixture(),{context,comment,dm}=f;try{
  for(let i=0;i<31;i++)await f.publisher.prepare({...comment,text:'preview '+i});
  const first=f.publisher.status({roleId:context.roleId});assert.equal(first.items.length,30);assert(first.nextBefore);
  const next=f.publisher.status({roleId:context.roleId,before:first.nextBefore});assert.equal(next.items[0].text,'preview 0');assert.equal(next.nextBefore,null);
  assert.equal(f.publisher.status({roleId:f.otherRole,before:first.nextBefore}).items.length,0);assert.equal(f.posts(),0);
 }finally{f.close();}
});
test('the exact preview seal is checked again after asynchronous preparation',async()=>{
 const f=fixture();try{
  let release;f.waitFor(new Promise(r=>release=r));
  const p=await f.publisher.prepare(f.comment),pending=f.publisher.confirm(confirmation(p));
  await new Promise(r=>setImmediate(r));
  const k='bili.publish.intent.'+p.id,record=f.studio.db.setting(k);
  f.studio.db.setSetting(k,{...record,text:'已变化的文字'});release();
  assert.equal((await pending).state,'not_sent');assert.equal(f.posts(),0);
  await assert.rejects(f.publisher.confirm(confirmation(p)),/预览/);
 }finally{f.close();}
});
test('zero tool budget prevents writing and releases the effect; unknown counts exactly one tool, no model or QQ activity',async()=>{
 const f=fixture();try{
  const runtime=f.studio.db.runtime,policy=structuredClone(MANUAL_RESOURCE_POLICY);
  policy.limits.role.tools=0;runtime.budget.save(policy);
  const first=await f.publisher.prepare(f.comment),denied=await f.publisher.confirm(confirmation(first));
  assert.equal(denied.state,'not_sent');assert.equal(denied.reason,'BUDGET_BLOCKED');assert.equal(f.posts(),0);
  assert.equal(runtime.list().length,0);assert.equal(runtime.budget.snapshot(f.context.roleId).role.tools,0);
  policy.limits.role.tools=1;runtime.budget.save(policy);
  const second=await f.publisher.prepare(f.comment);f.respond(Error('lost receipt'));const unknown=await f.publisher.confirm(confirmation(second));
  const usage=runtime.budget.snapshot(f.context.roleId);assert.equal(unknown.state,'unknown');assert.equal(usage.role.tools,1);assert.equal(usage.role.requests,0);assert.equal(usage.unknownReservations,1);
  assert.equal(runtime.attempt(unknown.attemptId).kind,'media');assert.equal(runtime.parts(unknown.taskId).length,0);
 }finally{f.close();}
});
test('a fast failing competing preview does not finalize or unlock the still-pending winner',async()=>{
 const f=fixture();try{
  let resume,started,n=0;const entered=new Promise(r=>started=r),hold=new Promise(r=>resume=r);
  let survivor;const api=new BiliPublisher(f.studio,{inspect:async()=>f.context,async publish(intent,arm){
   n++;if(intent.id!==survivor)throw Error('independent preflight failed');
   started();await hold;assert(arm(f.context));return {state:'confirmed',receiptId:'8910'};
  }});
  const a=await api.prepare(f.comment),b=await api.prepare(f.comment);survivor=a.id;
  const slow=api.confirm(confirmation(a));await entered;const repeat=api.confirm(confirmation(a));
  assert.equal((await api.confirm(confirmation(b))).state,'not_sent');
  assert.equal(api.status({roleId:f.context.roleId}).items.find(r=>r.id===a.id).state,'prepared');
  resume();assert.deepEqual(await repeat,await slow);assert.equal((await slow).state,'confirmed');assert.equal(n,2);
  assert.equal(f.studio.db.runtime.budget.snapshot(f.context.roleId).role.tools,1);await assert.rejects(api.prepare(f.comment),/重复/);
 }finally{f.close();}
});
