import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fixture,mockPages,manual,address} from './web-study-fixture.mjs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {createBackup,restoreBackup,migrateWithBackup,dumpTables} from '../core/backup.mjs';
import {Store} from '../core/database.mjs';
import {Store as AcceptedStore} from './fixtures/accepted-web-study/core/database.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),report=makeTestTempDir('conest-reading-plans-');
fs.mkdirSync(report,{recursive:true});const evidence=[];
const instant=(time,day='04')=>Date.parse('2026-11-'+day+'T'+(time.length===5?time+':00':time)+'+08:00');
async function setup(){
  let current=instant('08:59:00');
  const clock=()=>current;
  const f=await fixture({now:clock,directory:fs.mkdtempSync(path.join(report,'case-'))});
  f.studio.readingPlans.start();
  return {...f,clock,at:(t,day)=>{current=instant(t,day);},tick:()=>f.studio.readingPlans.tick(),
    plan:(overrides={})=>f.call('plan.save',{urls:[address],times:['09:00','09:05','09:10'],dailyLimit:2,enabled:true,expectedVersion:0,...overrides})};
}
function reopen(directory,clock){
  const vault=fakeVault();let models=0;
  const studio=new Studio({directory,now:clock,vault,model:()=>{models++;throw Error('unexpected model');}});
  vault.bind(studio.db);studio.readingPlans.start();
  return {studio,models:()=>models,close(){studio.shutdown();studio.db.close();}};
}
test('Shanghai slots are claimed once, share a role daily cap, and keep same-URL roles private',async()=>{
  const f=await setup(),net=mockPages(()=>({body:manual()}));
  try{
    await f.plan();const b=f.roles[1].id;await f.plan({roleId:b,times:['09:02','09:06'],dailyLimit:1});
    assert.equal(net.calls.dns.length,0);f.at('08:59:59');await f.tick();assert.equal(net.calls.http.length,0);
    f.at('09:00');await Promise.all([f.tick(),f.tick()]);f.at('09:00:20');await f.tick();
    assert.equal(net.calls.http.length,1);
    for(const t of ['09:02','09:05','09:06','09:10']){f.at(t);await f.tick();}
    const a=await f.call('plan.status'),other=await f.call('plan.status',{roleId:b});
    assert.deepEqual(a.slots.map(s=>s.state),['skipped','unchanged','new']);assert.equal(a.used,2);
    assert.deepEqual(other.slots.map(s=>s.state),['skipped','new']);assert.equal(other.used,1);
    assert.notEqual(a.slots.at(-1).read_id,other.slots.at(-1).read_id);
    await assert.rejects(f.call('web.view',{roleId:b,readId:a.slots.at(-1).read_id}));
    assert.equal(net.calls.http.length,3);assert.equal(f.bodies.length,0);
    assert.equal(f.studio.db.db.prepare('SELECT COUNT(*) n FROM memories').get().n,0);
    for(const slot of a.slots.filter(s=>s.task_id)){
      const t=f.studio.db.runtime.task(slot.task_id);assert.equal(slot.root_id,t.root_id);
      assert.equal(JSON.parse(t.input_json).readingPlan.slotId,slot.id);
    }
    evidence.push({case:'two-role-timeline',a,other,http:net.calls.http,modelCalls:0});
  }finally{net.close();f.close();}
});
test('closed windows, restart, clock rollback and next Shanghai date are distinct',async()=>{
  const f=await setup(),net=mockPages(()=>({body:manual()}));let next;
  try{
    await f.plan();f.close();f.at('09:09:59');next=reopen(f.directory,f.clock);
    await next.studio.readingPlans.tick();assert.equal(net.calls.http.length,0);
    f.at('09:10');await next.studio.readingPlans.tick();assert.equal(net.calls.http.length,1);
    next.close();next=reopen(f.directory,f.clock);await next.studio.readingPlans.tick();f.at('09:05');await next.studio.readingPlans.tick();
    assert.equal(net.calls.http.length,1);
    f.at('09:00','05');await next.studio.readingPlans.tick();assert.equal(net.calls.http.length,2);
    assert.equal(next.studio.readingPlans.status(f.scope.roleId).used,1);assert.equal(next.models(),0);
  }finally{net.close();if(next)next.close();else if(!f.studio.closed)f.close();}
});
test('unchanged extracted text preserves saved notes; changed text creates a separate pending snapshot',async()=>{
  const f=await setup();let seconds=17,comment=0;
  const net=mockPages(()=>({body:manual(seconds)+'<!--'+(++comment)+'-->'}));
  try{
    const seed=await f.call('web.read',{url:address}),args={readId:seed.readId,expectedHash:seed.textHash};
    const summary=await f.call('web.summarize',args),saved=await f.call('web.save',{...args,summaryTaskId:summary.summary.taskId});
    await f.plan({urls:[],readIds:[seed.readId]});f.at('09:00');await f.tick();
    let recent=(await f.call('plan.status')).slots[0];assert.equal(recent.state,'unchanged');assert.equal(recent.read_id,seed.readId);
    const sameAttempt=f.studio.db.db.prepare('SELECT evidence_json FROM task_attempts WHERE task_id=?').get(recent.task_id);
    assert.notEqual(JSON.parse(sameAttempt.evidence_json).rawHash,seed.rawHash);
    assert.equal((await f.call('web.list')).length,1);
    seconds=21;f.at('09:05');await f.tick();recent=(await f.call('plan.status')).slots[0];
    const changed=await f.call('web.view',{readId:recent.read_id});assert.equal(recent.state,'changed');
    assert.equal(changed.comparedTo,seed.readId);assert.ok(changed.paragraphs[1].text.includes('21'));
    assert.equal(changed.summary,null);assert.equal(changed.note,null);assert.equal(f.bodies.length,1);
    assert.equal(f.studio.db.memory.memoryAvailable(f.scope.roleId,'desktop',saved.note.id),true);
    evidence.push({case:'content-comparison',seedId:seed.readId,savedNote:saved.note.id,changed,summaryCalls:1,automaticSummaryCalls:0});
  }finally{net.close();f.close();}
});
test('paused slots, editing a plan, and exhausted tool budget cannot trigger catch-up or reset today’s count',async()=>{
  const f=await setup(),net=mockPages(()=>({body:manual()}));
  try{
    let v=(await f.plan({dailyLimit:1})).plan.version;
    f.studio.stopScope({type:'role',id:f.scope.roleId});f.at('09:00');await f.tick();
    f.studio.resumeScope({type:'role',id:f.scope.roleId});await f.tick();assert.equal(net.calls.dns.length,0);
    f.policy('tools',0);f.at('09:05');await f.tick();assert.equal(net.calls.dns.length,0);
    const blocked=(await f.call('plan.status')).slots[0];assert.equal(blocked.charged,0);assert.match(blocked.detail,/工具次数/);
    f.policy('tools',1);await f.tick();assert.equal(net.calls.dns.length,0);
    f.at('09:10');await f.tick();assert.equal(net.calls.http.length,1);
    v=(await f.call('plan.pause',{expectedVersion:v})).plan.version;
    await f.plan({expectedVersion:v,times:['09:10','09:12'],dailyLimit:1});await f.tick();
    f.at('09:12');await f.tick();assert.equal(net.calls.http.length,1);assert.equal((await f.call('plan.status')).used,1);
    await assert.rejects(f.plan({expectedVersion:v}),/变化/);
  }finally{net.close();f.close();}
});
test('editing or pausing after DNS closes submission and consumes no new model call',async()=>{
  for(const mode of ['pause','edit','scene','platform']){
    const f=await setup(),net=mockPages(()=>({body:manual()}));
    try{
      const v=(await f.plan()).plan.version;
      net.beforeTls(async()=>{
        if(mode==='pause')await f.call('plan.pause',{expectedVersion:v});
        else if(mode==='edit')await f.plan({expectedVersion:v,urls:[address.replace('/manual','/other')]});
        else f.studio.stopScope({type:mode,id:mode==='platform'?'all':f.studio.db.memory.scope(f.scope.roleId).sceneId});
      });
      f.at('09:00');await f.tick();assert.equal(net.calls.dns.length,1);assert.equal(net.calls.http.length,0);assert.equal(f.bodies.length,0);
      const slot=(await f.call('plan.status')).slots[0];assert.equal(slot.state,'unknown');assert.equal(slot.charged,1);
    }finally{net.close();f.close();}
  }
});
test('logical daily checks and per-hop tools are independent; redirecting outside the approved site cannot reach it',async()=>{
  const f=await setup();
  const net=mockPages(u=>u.pathname==='/manual'?{status:302,headers:{location:'/final'}}:u.pathname==='/other'?{status:301,headers:{location:'https://unapproved.reader.test/x'}}:{body:manual()});
  try{
    await f.plan({urls:[address,address.replace('/manual','/other')]});
    f.at('09:00');await f.tick();assert.equal((await f.call('plan.status')).used,1);assert.equal(net.calls.http.length,2);
    f.at('09:05');await f.tick();const s=await f.call('plan.status');assert.equal(s.used,2);assert.equal(s.slots[0].state,'failed');
    assert.equal(net.calls.dns.includes('unapproved.reader.test'),false);assert.equal(net.calls.http.length,3);
    assert.equal(f.studio.db.runtime.budget.snapshot().global.tools,3);
  }finally{net.close();f.close();}
});
test('a revoked source cannot silently be read again, another approved source can still take its turn',async()=>{
  const f=await setup(),net=mockPages(()=>({body:manual()}));
  try{
    const seed=await f.call('web.read',{url:address});await f.plan({urls:[address.replace('/manual','/other')],readIds:[seed.readId]});
    await f.call('web.withdraw',{readId:seed.readId,expectedHash:seed.textHash});
    f.at('09:00');await f.tick();assert.equal(net.calls.http.length,1);
    f.at('09:05');await f.tick();assert.equal(net.calls.http.length,2);
    assert.ok(net.calls.http[1].endsWith('/other'));
    await assert.rejects(f.plan({automaticModel:true}),/自动读页/);
    const room=f.studio.db.memory.createLocal(f.scope.roleId,{name:'其他私人主题'}).room;
    assert.equal((await f.call('plan.status',{room})).elsewhere,true);
    await assert.rejects(f.call('plan.pause',{room,expectedVersion:1}));
  }finally{net.close();f.close();}
});
test('revoking source authority or lowering budget between DNS and TLS stops the actual HTTP write',async()=>{
  for(const reason of ['source','budget']){
    const f=await setup(),net=mockPages(()=>({body:manual()}));
    try{
      const seed=await f.call('web.read',{url:address});await f.plan({urls:[],readIds:[seed.readId]});
      const before=net.calls.http.length;
      net.beforeTls(async()=>{if(reason==='source')await f.call('web.withdraw',{readId:seed.readId,expectedHash:seed.textHash});else f.policy('tools',0);});
      f.at('09:00');await f.tick();
      assert.equal(net.calls.dns.length,2);assert.equal(net.calls.http.length,before);assert.equal((await f.call('plan.status')).slots[0].state,'unknown');
      assert.equal(f.bodies.length,0);
    }finally{net.close();f.close();}
  }
});
test('withdrawing the newest scheduled snapshot prevents a later check from resurrecting it via an older seed',async()=>{
  const f=await setup();let seconds=17;const net=mockPages(()=>({body:manual(seconds)}));
  try{
    await f.plan({dailyLimit:3});f.at('09:00');await f.tick();seconds=21;f.at('09:05');await f.tick();
    const last=(await f.call('plan.status')).slots[0],p=await f.call('web.view',{readId:last.read_id});
    await f.call('web.withdraw',{readId:last.read_id,expectedHash:p.textHash});f.at('09:10');await f.tick();
    const today=await f.call('plan.status');assert.equal(today.slots[0].state,'skipped');assert.equal(today.used,2);assert.equal(net.calls.http.length,2);
  }finally{net.close();f.close();}
});
test('restored copies have paused plans; offline profiles cannot arm or enable the scheduler',async()=>{
  const f=await setup(),net=mockPages(()=>({body:manual()}));let restored;
  try{
    await f.plan();const home=fs.mkdtempSync(path.join(report,'restore-'));
    const b=await createBackup(f.directory,path.join(home,'bundle')),copy=await restoreBackup(b.directory,path.join(home,'copy'));
    assert.equal(copy.report.changes.readingPlansDisabled,1);
    restored=reopen(copy.directory,f.clock);assert.equal(restored.studio.readingPlans.armed,false);
    assert.equal(restored.studio.readingPlans.status(f.scope.roleId).plan.enabled,false);
    f.studio.db.setSetting('offline.profile',{kind:'test'});f.at('09:00');await f.tick();
    assert.equal(net.calls.dns.length,0);await assert.rejects(f.plan({expectedVersion:1}),/普通原资料/);
  }finally{restored?.close();net.close();f.close();}
});
for(const phase of ['after-claim','after-http','after-commit'])test('real exit '+phase+' retains a single slot and its actual submission evidence',async()=>{
  const directory=fs.mkdtempSync(path.join(report,'exit-'));
  const child=spawnSync(process.execPath,['test/reading-plan-crash-worker.mjs',directory,phase],{cwd:root,env:process.env,windowsHide:true,encoding:'utf8',timeout:30000});
  assert.equal(child.status,82,child.stderr);const next=reopen(directory,()=>instant('09:00:20')),net=mockPages(()=>({body:manual()}));
  try{
    await next.studio.readingPlans.tick();await next.studio.readingPlans.tick();
    const db=next.studio.db.db,row=db.prepare('SELECT * FROM reading_slots').get();assert.equal(db.prepare('SELECT COUNT(*) n FROM reading_slots').get().n,1);
    assert.equal(row.state,{'after-claim':'skipped','after-http':'unknown','after-commit':'new'}[phase]);
    assert.equal(row.charged,phase==='after-claim'?0:1);assert.equal(net.calls.http.length,0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM content_sources WHERE kind='external'").get().n,phase==='after-commit'?1:0);
    evidence.push({case:phase,slot:row,additionalNetwork:0});
  }finally{net.close();next.close();}
});
test.after(()=>{if(evidence.length===5)fs.writeFileSync(path.join(report,'plan-'+(process.versions.electron?'electron':'node')+'.json'),JSON.stringify(evidence,null,2));});
for(const entry of ['existing plan','new plan'])for(const tied of [false,true])for(const withdrawLatest of [false,true]){
  test(`source authority uses durable capture order after restart: ${entry}, tied=${tied}, withdrawLatest=${withdrawLatest}`,async()=>{
    const f=await setup();let seconds=17,next;
    const net=mockPages(()=>({body:manual(seconds)}));
    try{
      if(entry==='existing plan')await f.plan({times:['10:05']});
      f.at(tied?'09:00':'10:00');const older=await f.call('web.read',{url:address});
      f.at('09:00');seconds=21;const newer=await f.call('web.read',{url:address});
      const target=withdrawLatest?newer:older;
      await f.call('web.withdraw',{readId:target.readId,expectedHash:target.textHash});
      assert.deepEqual((await f.call('web.list')).map(r=>r.id),[newer.readId,older.readId]);
      f.close();f.at('10:04');next=reopen(f.directory,f.clock);
      const plans=next.studio.readingPlans;
      if(entry==='new plan'){
        const save=()=>plans.configure({...f.scope,orderedSources:[{url:address}],times:['10:05'],dailyLimit:1,enabled:true,expectedVersion:0});
        if(withdrawLatest)assert.throws(save);else assert.equal(save().plan.sources[0].seedId,newer.readId);
      }
      f.at('10:05');await Promise.all([plans.tick(),plans.tick()]);
      const status=plans.status(f.scope.roleId);
      if(withdrawLatest)assert.equal(status.slots[0]?.state,entry==='existing plan'?'skipped':undefined);
      else {assert.equal(status.slots[0].state,'unchanged');assert.equal(status.slots[0].read_id,newer.readId);}
      assert.equal(status.used,withdrawLatest?0:1);
      assert.equal(net.calls.dns.length,withdrawLatest?2:3);assert.equal(net.calls.http.length,net.calls.dns.length);
      assert.equal(next.models()+f.bodies.length,0);
    }finally{net.close();if(next)next.close();else if(!f.studio.closed)f.close();}
  });
}
test('a previous scheduled capture cannot supersede a later manual withdrawal after a clock rewind',async()=>{
  const f=await setup();let seconds=17;const net=mockPages(()=>({body:manual(seconds)}));
  try{
    await f.plan({times:['09:00','10:05']});f.at('09:00');await f.tick();
    f.at('08:30');seconds=21;const newer=await f.call('web.read',{url:address});
    await f.call('web.withdraw',{readId:newer.readId,expectedHash:newer.textHash});
    await assert.rejects(f.plan({expectedVersion:1,times:['10:05']}));
    f.at('10:05');await f.tick();assert.equal((await f.call('plan.status')).slots[0].state,'skipped');
    assert.equal(net.calls.dns.length,2);assert.equal(net.calls.http.length,2);assert.equal(f.bodies.length,0);
  }finally{net.close();f.close();}
});
test('a genuine schema9 library upgrades with a verified backup and no implicit plans; failed migration is reversible',async()=>{
  const home=fs.mkdtempSync(path.join(report,'migration-')),dir=path.join(home,'library'),old=new AcceptedStore(dir,{autoEnrollNewWithdrawals:true});
  const role=old.saveRole({name:'保留的伙伴'});old.addMessage(role.id,'desktop','user','原来的话','desktop');
  const before=dumpTables(old.db);old.close();
  await assert.rejects(migrateWithBackup(dir,path.join(home,'before-failure'),{checkpoint:step=>{if(step==='after-step:9-10')throw Error('injected migration failure');}}));
  const raw=new DatabaseSync(path.join(dir,'life.sqlite'),{readOnly:true});try{assert.equal(raw.prepare('PRAGMA user_version').get().user_version,9);assert.deepEqual(dumpTables(raw),before);}finally{raw.close();}
  const result=await migrateWithBackup(dir,path.join(home,'backup'));
  assert.equal(result.schemaVersion,12);const store=new Store(dir);
  try{const rows=dumpTables(store.db);for(const [key,value] of Object.entries(before))assert.deepEqual(rows[key],value,key);
    assert.deepEqual(rows.reading_plans,[]);assert.deepEqual(rows.reading_slots,[]);assert.equal(store.withdrawals.status().state,'active');
  }finally{store.close();}
});
