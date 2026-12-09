import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {fixture,mockPages,address,manual} from './web-study-fixture.mjs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {createBackup,restoreBackup,migrateWithBackup,dumpTables} from '../core/backup.mjs';
import {Studio as PreviousStudio} from './fixtures/accepted-reading-plans/core/service.mjs';

const report=makeTestTempDir('conest-study-drafts-');
fs.mkdirSync(report,{recursive:true});
const directory=()=>fs.mkdtempSync(path.join(report,'lib-'));
const hour=(time,day='04')=>Date.parse('2026-11-'+day+'T'+(time.length===5?time+':00':time)+'+08:00');
const answer='草稿独有标记_琥珀 [P2]';
test('schema10 upgrades keep the live reading plan and start with zero model grants',async()=>{
  const dir=directory(),vault=fakeVault(),now=()=>hour('08:50');
  const old=new PreviousStudio({directory:dir,vault,now,autoEnrollNewWithdrawals:true});vault.bind(old.db);
  const role=old.saveRole({name:'已有阅读计划'});
  old.readingPlans.configure({roleId:role.id,urls:[address],times:['09:00'],dailyLimit:2,enabled:true,expectedVersion:0});
  const before=dumpTables(old.db.db);old.shutdown();old.db.close();
  await assert.rejects(migrateWithBackup(dir,path.join(directory(),'backup'),{checkpoint:s=>{if(s==='after-step:10-11')throw Error('rollback');}}));
  const migrated=await migrateWithBackup(dir,path.join(directory(),'backup'));assert.equal(migrated.schemaVersion,12);
  const restored=new Studio({directory:dir,vault:fakeVault(),now});
  try{const after=dumpTables(restored.db.db);assert.deepEqual(after.reading_plans,before.reading_plans);assert.deepEqual(after.roles,before.roles);
    assert.deepEqual(after.study_drafts,[]);assert.deepEqual(after.study_grants,[]);assert.equal(restored.studyDrafts.status(role.id).enabled,false);
  }finally{restored.shutdown();restored.db.close();}
});
async function setup(reply=()=>({content:answer})){
  let now=hour('08:50'),seconds=17;
  const f=await fixture({directory:directory(),now:()=>now,reply});
  const transport=mockPages(()=>({body:manual(seconds)}));
  f.studio.readingPlans.start();
  const plan=(roleId=f.scope.roleId)=>f.call('plan.save',{roleId,times:['09:00','09:05','09:10'],dailyLimit:3,enabled:true,expectedVersion:0,urls:[address]});
  const grant=(delta={})=>f.call('draft.grant',{expectedConfigId:f.studio.db.modelConfig(delta.roleId||f.scope.roleId).id,expectedPlanVersion:1,expectedVersion:0,enabled:true,dailyLimit:1,...delta});
  const tick=(time,day)=>{now=hour(time,day);return f.studio.readingPlans.tick();};
  return {...f,plan,grant,tick,transport,page:n=>{seconds=n;},clock:()=>now,at:(time,day)=>{now=hour(time,day);},close(){transport.close();f.close();}};
}
test('draft authority is independent, prospective and tied to the model and plan version',async()=>{
  const f=await setup();try{
    await f.plan();await f.tick('09:00');assert.equal(f.bodies.length,0);
    await assert.rejects(f.grant({expectedConfigId:'stale-preview'}),/配置已变化/);await f.grant();await f.tick('09:05');assert.equal(f.bodies.length,0);
    f.page(21);await f.tick('09:10');assert.equal(f.bodies.length,1);
    await f.studio.saveModel({roleId:f.scope.roleId,baseUrl:'https://example.invalid/v1',model:'another',authMode:'none'});
    assert.equal((await f.call('draft.status')).enabled,false);f.page(24);await f.tick('09:00','05');assert.equal(f.bodies.length,1);
    await f.grant({expectedVersion:1});await f.call('plan.pause',{expectedVersion:1});
    assert.equal((await f.call('draft.status')).enabled,false);assert.equal(f.transport.calls.http.length,4);
  }finally{f.close();}
});
test('draft remains outside real chat prompts until owner approval, then saves once with source citations',async()=>{
  const f=await setup(body=>({content:JSON.stringify(body.messages).includes('整理本次阅读材料')?answer:'聊天回执'}));
  try{
    await f.plan();await f.grant();await Promise.all([f.tick('09:00'),f.tick('09:00')]);
    const d=(await f.call('draft.status')).drafts[0];assert.equal(d.body,answer);assert.equal(d.citations[0].id,'P2');assert.match(d.citations[0].text,/17/);
    assert.equal(f.studio.db.history(f.scope.roleId,'desktop').length+f.studio.db.memories(f.scope.roleId).length,0);
    await f.studio.chat({...f.scope,content:'聊天一'});assert.ok(!JSON.stringify(f.bodies.at(-1)).includes(answer));
    assert.equal((await f.call('draft.status',{roleId:f.roles[1].id})).drafts.length,0);
    const room=f.studio.db.memory.createLocal(f.scope.roleId,{name:'另一个主题'}).room;
    assert.equal((await f.call('draft.status',{room})).drafts.length,0);
    const review={taskId:d.id,expectedHash:d.hash,decision:'approved'};
    await assert.rejects(f.call('draft.review',{...review,roleId:f.roles[1].id}));
    await assert.rejects(f.call('draft.review',{...review,room}));
    const saved=await f.call('draft.review',review);assert.equal((await f.call('draft.review',review)).memoryId,saved.memoryId);
    assert.equal(f.studio.db.memories(f.scope.roleId).length,1);
    await f.studio.chat({...f.scope,content:'聊天二'});assert.ok(JSON.stringify(f.bodies.at(-1)).includes(answer));
    await f.call('web.withdraw',{readId:d.readId,expectedHash:d.hash});
    assert.equal((await f.call('draft.status')).drafts[0].body,null);
    assert.equal(f.studio.db.memory.memoryAvailable(f.scope.roleId,'desktop',saved.memoryId),false);
  }finally{f.close();}
});
test('independent Shanghai daily quotas and content deduplication survive alternate snapshots and dates',async()=>{
  const f=await setup();try{
    const b=f.roles[1].id;await f.plan();await f.plan(b);await f.grant();await f.grant({roleId:b,dailyLimit:2});
    await f.tick('09:00');f.page(21);await f.tick('09:05');assert.equal(f.bodies.length,3);
    await f.call('web.read',{url:address});f.page(17);await f.tick('09:00','05');assert.equal(f.bodies.length,3);
    f.page(24);await f.tick('09:05','05');assert.equal(f.bodies.length,5);
    assert.equal((await f.call('draft.status')).used,1);assert.equal((await f.call('draft.status',{roleId:b})).used,1);
    await f.grant({enabled:false,expectedVersion:1});f.page(30);const http=f.transport.calls.http.length;await f.tick('09:10','05');
    assert.equal(f.transport.calls.http.length-http,2);assert.equal(f.bodies.length,6);
  }finally{f.close();}
});
test('pre-submission budget failures release the draft allowance while unknown results keep it across read IDs',async()=>{
  const f=await setup(()=>{throw Error('lost transport');});try{
    await f.plan();await f.grant();f.policy('requests',0);await f.tick('09:00');
    assert.equal(f.bodies.length,0);assert.equal((await f.call('draft.status')).used,0);
    f.policy('requests',3);f.page(21);await f.tick('09:05');
    const state=await f.call('draft.status'),d=state.drafts[0];assert.equal(state.used,1);assert.ok(d.unknown);assert.equal(f.bodies.length,1);
    const reread=await f.call('web.read',{url:address});assert.notEqual(reread.readId,d.readId);assert.ok(reread.summary.retry.requiresAcknowledgement);
    const args={readId:reread.readId,expectedHash:reread.textHash};await assert.rejects(f.call('web.summarize',args));await assert.rejects(f.call('web.summarize',{...args,retryOf:'incorrect',acknowledgeUnknown:true}));
    assert.equal(f.bodies.length,1);await f.tick('09:00','05');assert.equal(f.bodies.length,1);
    await assert.rejects(f.call('web.summarize',{...args,retryOf:d.id,acknowledgeUnknown:true}));assert.equal(f.bodies.length,2);
  }finally{f.close();}
});
test('enabling during an active HTTP read cannot authorize that earlier slot',async()=>{
  const f=await setup();let reached,release;
  const atTls=new Promise(r=>{reached=r;}),hold=new Promise(r=>{release=r;});
  try{
    await f.plan();f.transport.beforeTls(async()=>{reached();await hold;});
    const read=f.tick('09:00');await atTls;await f.grant();release();await read;
    assert.equal(f.bodies.length,0);f.page(21);await f.tick('09:05');assert.equal(f.bodies.length,1);
  }finally{release();f.close();}
});
for(const [grantTime,firstCalls] of [['08:59:58',1],['09:00:00',0],['09:00:01',0]])test('draft authorization at '+grantTime+' has its own next-minute boundary',async()=>{
  const f=await setup();try{
    await f.plan();await f.tick('08:59:57');f.at(grantTime);await f.grant();
    await f.tick('09:00:02');assert.equal(f.transport.calls.http.length,1);assert.equal(f.bodies.length,firstCalls);
    assert.equal((await f.call('draft.status')).used,firstCalls);
    f.page(21);await f.tick('09:05:02');assert.equal(f.bodies.length,1);assert.equal(f.transport.calls.http.length,2);
  }finally{f.close();}
});
test('an older stored grant without an activation boundary needs fresh authorization, including after a clock rewind',async()=>{
  const f=await setup();try{
    await f.plan();f.at('09:05');await f.grant();
    f.at('08:59');await f.grant({expectedVersion:1});await f.tick('09:00');
    f.page(21);await f.tick('09:05');assert.equal(f.bodies.length,0);
    const p=f.studio.readingPlans.plan(f.scope.roleId);f.studio.db.db.prepare('DELETE FROM settings WHERE key=?').run('study.grantWindow.'+p.id);
    f.page(24);await f.tick('09:10');assert.equal((await f.call('draft.status')).enabled,false);assert.equal(f.bodies.length,0);
  }finally{f.close();}
});
test('31 real drafts remain reachable by cursor and pending filter after processing the newest 30',async()=>{
  const f=await setup();let copy;
  try{
    const times=Array.from({length:6},(_,i)=>'09:0'+i);
    await f.call('plan.save',{urls:[address],times,dailyLimit:6,enabled:true,expectedVersion:0});await f.grant({dailyLimit:6});
    for(let i=0;i<31;i++){f.page(i);await f.tick(times[i%6],String(4+Math.floor(i/6)).padStart(2,'0'));}
    const first=await f.call('draft.status',{filter:'pending'});assert.equal(first.pendingCount,31);assert.equal(first.drafts.length,30);assert.ok(first.nextBefore);
    const second=await f.call('draft.status',{filter:'pending',before:first.nextBefore});assert.equal(second.nextBefore,null);assert.equal(second.drafts.length,1);
    const oldest=second.drafts[0];assert.ok(oldest.usable);assert.ok(first.drafts.every(d=>d.id!==oldest.id));
    for(const d of first.drafts)await f.call('draft.review',{taskId:d.id,expectedHash:d.hash,decision:'discarded'});
    f.close();const vault=fakeVault();copy=new Studio({directory:f.directory,vault,now:f.clock});vault.bind(copy.db);
    const pending=copy.studyDrafts.status(f.scope.roleId,'desktop',{filter:'pending'});
    assert.equal(pending.pendingCount,1);assert.deepEqual(pending.drafts.map(d=>d.id),[oldest.id]);assert.equal(f.bodies.length,31);
    assert.equal(copy.studyDrafts.status(f.roles[1].id,'desktop',{before:first.nextBefore}).drafts.length,0);
  }finally{if(copy){copy.shutdown();copy.db.close();}else if(!f.studio.closed)f.close();}
});
test('a manual unknown submission blocks automatic processing of the same text across later read IDs',async()=>{
  const f=await setup(()=>{throw Error('interrupted');});try{
    await f.plan();const initial=await f.call('web.read',{url:address});
    await assert.rejects(f.call('web.summarize',{readId:initial.readId,expectedHash:initial.textHash}));
    f.page(21);await f.call('web.read',{url:address});await f.grant();f.page(17);await f.tick('09:00');
    assert.equal((await f.call('plan.status')).slots[0].state,'changed');
    const drafts=await f.call('draft.status');assert.equal(drafts.drafts.length+drafts.used,0);assert.equal(f.bodies.length,1);
  }finally{f.close();}
});
test('withdrawing an in-flight source or revoking the grant discards the late model result',async()=>{
  for(const reason of ['withdraw','disable']){
    let start,release;const sent=new Promise(r=>{start=r;}),hold=new Promise(r=>{release=r;});
    const f=await setup(async()=>{start();await hold;return {content:answer};});
    try{
      await f.plan();await f.grant();const pending=f.tick('09:00');await sent;
      const d=(await f.call('draft.status')).drafts[0];
      if(reason==='withdraw')await f.call('web.withdraw',{readId:d.readId,expectedHash:d.hash});
      else await f.grant({enabled:false,expectedVersion:1});
      release();await pending;
      assert.equal((await f.call('draft.status')).drafts[0].body,null);assert.equal(f.studio.db.history(f.scope.roleId).length,0);
    }finally{release();f.close();}
  }
});
test('owners may discard drafts and restored copies cannot enable or adopt them',async()=>{
  const f=await setup();let copy;try{
    await f.plan();await f.grant();await f.tick('09:00');const d=(await f.call('draft.status')).drafts[0];
    const root=directory(),b=await createBackup(f.directory,path.join(root,'backup')),restore=await restoreBackup(b.directory,path.join(root,'copy'));
    const vault=fakeVault();copy=new Studio({directory:restore.directory,vault,now:f.clock});vault.bind(copy.db);
    assert.equal(copy.studyDrafts.status(f.scope.roleId).enabled,false);
    assert.throws(()=>copy.studyDrafts.review({...f.scope,taskId:d.id,expectedHash:d.hash,decision:'approved'}));
    await f.call('draft.review',{taskId:d.id,expectedHash:d.hash,decision:'discarded'});assert.equal((await f.call('draft.status')).drafts[0].body,null);
    assert.equal(f.studio.db.memories(f.scope.roleId).length,0);
  }finally{if(copy){copy.shutdown();copy.db.close();}f.close();}
});
for(const phase of ['before-model','after-submit','after-commit'])test('reopening a draft after process exit at '+phase+' never resubmits',async()=>{
  const dir=directory(),worker=fileURLToPath(new URL('./study-draft-crash-worker.mjs',import.meta.url));
  const child=spawnSync(process.execPath,[worker,dir,phase],{env:process.env,windowsHide:true,encoding:'utf8',timeout:20000});
  assert.equal(child.status,83,child.stderr);let models=0;const net=mockPages(()=>({body:manual()})),vault=fakeVault();
  const studio=new Studio({directory:dir,vault,now:()=>hour('09:00'),model:()=>{models++;throw Error('unexpected resubmission');}});vault.bind(studio.db);
  try{studio.readingPlans.start();await studio.readingPlans.tick();const role=studio.db.db.prepare('SELECT role_id FROM reading_plans').get().role_id;
    const state=studio.studyDrafts.status(role),d=state.drafts[0];assert.equal(state.used,phase==='before-model'?0:1);
    assert.equal(d.usable,phase==='after-commit');assert.equal(d.unknown,phase==='after-submit');assert.equal(models+net.calls.http.length,0);
  }finally{net.close();studio.shutdown();studio.db.close();}
});
