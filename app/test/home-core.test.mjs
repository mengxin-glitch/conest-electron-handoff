import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
const root=makeTestTempDir('conest-home-core-');
function fixture(directory=fs.mkdtempSync(path.join(root,'case-'))){
  const vault=fakeVault(),calls=[];
  const s=new Studio({directory,vault,autoEnrollNewWithdrawals:true,connectorFactory:()=>{throw Error('Unexpected QQ');},model:async request=>{calls.push(request);return{answer:'{"say":"收到。","next":null}',usage:{prompt_tokens:10,completion_tokens:10}};}});vault.bind(s.db);
  return{s,calls,directory,close(){s.shutdown();s.db.close();}};
}
const config=(s,id)=>s.saveModel({roleId:id,baseUrl:'https://example.invalid/v1',model:'synthetic-'+id,authMode:'none'});
async function familyAsk(f,key,content){const v=f.s.family.view('model');f.s.family.start({mode:'model',targetKey:key,limit:1,content,requestId:randomUUID(),expectedModels:Object.fromEntries(v.members.map(m=>[m.id,m.configId]))});await f.s.family.active?.done;assert(f.calls.length);return f.calls.at(-1).messages[0].content;}
const note=(s,content)=>s.family.notes.save({content,binding:s.family.notes.view().binding,requestId:randomUUID()});

test('house speaker identity stays distinct for legacy same-name roles and clears after owner stop',async()=>{
  const f=fixture();let release,entered;
  const held=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  try{
    const home=f.s.family.ensure();
    for(const member of home.members)await config(f.s,member.id);
    f.s.db.db.prepare('UPDATE roles SET name=? WHERE id IN (?,?)').run('同名伙伴',home.members[0].id,home.members[1].id);
    f.s.model=async()=>{entered();await held;return {answer:'{"say":"迟到的回答","next":null}',usage:{prompt_tokens:1,completion_tokens:1}};};
    const v=f.s.family.view('model');
    f.s.family.start({mode:'model',targetKey:'dragon',content:'你先说',requestId:randomUUID(),expectedModels:Object.fromEntries(v.members.map(m=>[m.id,m.configId]))});
    const round=f.s.family.active;await started;
    assert.equal(f.s.family.view('model').speaker,'同名伙伴');
    assert.equal(f.s.family.view('model').speakerId,home.members[1].id);
    f.s.family.stop();assert.equal(f.s.family.view('model').speakerId,null);
    release();await round.done;assert(!f.s.family.view('model').posts.some(p=>p.body==='迟到的回答'));
  }finally{release();f.close();}
});

test('home identity reuses standard and compact names without changing configs, memory or extra roles',async()=>{
  for(const names of [['GPT 妈妈','GPT 龙娘','DS 娘'],['GPT妈妈','GPT龙娘','DS娘']]){
    const f=fixture();try{
      const roles=names.map(name=>f.s.saveRole({name,persona:'private persona'}));const outsider=f.s.saveRole({name:'访客'});
      for(const r of roles)await config(f.s,r.id);
      const memory=f.s.saveMemory({roleId:roles[2].id,content:'DS private continuity'}),before=roles.map(r=>f.s.db.modelConfig(r.id).id);
      const home=f.s.family.ensure();assert.deepEqual(home.members.map(m=>m.id),roles.map(r=>r.id));assert.equal(f.s.db.roles().length,4);
      assert(!home.members.some(m=>m.id===outsider.id));assert.deepEqual(roles.map(r=>f.s.db.modelConfig(r.id).id),before);
      assert.equal(f.s.db.memories(roles[2].id).some(m=>m.id===memory),true);
      f.close();const reopened=fixture(f.directory);try{assert.deepEqual(reopened.s.family.ensure(),home);assert.equal(reopened.s.db.roles().length,4);}finally{reopened.close();}
    }finally{if(!f.s.closed)f.close();}
  }
});

test('ambiguous aliases require explicit identity choice and existing home bindings never silently migrate',()=>{
  const f=fixture();try{
    const old=f.s.saveRole({name:'DS 娘'}),other=f.s.saveRole({name:'大肥鱼'});
    assert.throws(()=>f.s.family.ensure(),/同名/);assert.equal(f.s.db.roles().length,2);assert.equal(f.s.db.groups.list().length,0);
    const home=f.s.family.ensure({fish:old.id});assert.equal(home.members[2].id,old.id);
    assert.deepEqual(f.s.family.ensure({fish:other.id}),home);assert.equal(f.s.db.roles().length,4);
    assert(f.s.family.view().members.find(m=>m.key==='fish').otherCandidates.some(r=>r.id===other.id));
    assert(f.s.family.seatAliases(old.id).includes('DS 娘'));
  }finally{f.close();}
});

test('a hundred later notebook entries do not hide a relevant old record from any member; correction and revocation apply',async()=>{
  const f=fixture();try{
    const home=f.s.family.ensure();for(const member of home.members)await config(f.s,member.id);
    const old=note(f.s,'蓝铃草是我们最早约定的花名。');
    for(let i=0;i<100;i++)note(f.s,'无关的近期天气记录 '+i);
    for(const key of ['mom','dragon','fish'])assert.match(await familyAsk(f,key,'还记得最早约定的花名吗？'),/蓝铃草/);
    const previous=f.s.family.notes.record(old.id);
    f.s.family.notes.save({id:old.id,expectedVersionId:previous.versionId,content:'月见草是更正后的花名。',binding:f.s.family.notes.view().binding,requestId:randomUUID()});
    const corrected=await familyAsk(f,'fish','我们的花名是什么？');assert.match(corrected,/月见草/);assert.doesNotMatch(corrected,/蓝铃草/);
    f.s.db.groups.revoke(f.s.family.notes.record(old.id).shareId);
    for(const key of ['mom','dragon','fish'])assert.doesNotMatch(await familyAsk(f,key,'我们的花名是什么？'),/蓝铃草|月见草/);
  }finally{f.close();}
});

test('old personal memories are recalled in actual input but another role and another conversation stay private',async()=>{
  const f=fixture();try{
    const a=f.s.saveRole({name:'A'}),b=f.s.saveRole({name:'B'});await config(f.s,a.id);
    const old=f.s.saveMemory({roleId:a.id,content:'旧约定的钥匙放在紫色抽屉。'});
    for(let i=0;i<100;i++)f.s.saveMemory({roleId:a.id,content:'今天的午饭记录 '+i});
    f.s.saveMemory({roleId:b.id,content:'钥匙 SECRET_OTHER_ROLE'});
    const room=f.s.db.memory.createLocal(a.id,{name:'私人日记'}).room;
    f.s.saveMemory({roleId:a.id,room,content:'钥匙 SECRET_OTHER_ROOM'});
    await f.s.chat({roleId:a.id,content:'旧约定里钥匙放在哪里？'});
    let prompt=JSON.stringify(f.calls.at(-1).messages);assert.match(prompt,/紫色抽屉/);assert.doesNotMatch(prompt,/SECRET_OTHER/);
    f.s.reviseMemory({roleId:a.id,id:old,expectedVersionId:f.s.db.memory.listMemories(a.id).find(m=>m.id===old).version_id,status:'retracted'});
    await f.s.chat({roleId:a.id,content:'钥匙放在哪里？'});prompt=JSON.stringify(f.calls.at(-1).messages);assert.doesNotMatch(prompt,/紫色抽屉|SECRET_OTHER/);
    assert.match(f.calls.at(-1).messages[0].content,/未找到与本轮文字线索匹配/);
  }finally{f.close();}
});

test('personal and shared records each retain space; only selected records enter the dependency graph',async()=>{
  const f=fixture();try{
    const home=f.s.family.ensure(),mom=home.members[0].id,room=f.s.db.groups.room(home.model);await config(f.s,mom);
    for(let i=0;i<20;i++){f.s.saveMemory({roleId:mom,room,content:'窗台个人观察 '+i});note(f.s,'窗台共同记事 '+i);}
    const prompt=await familyAsk(f,'mom','说说窗台吧');
    assert.equal((prompt.match(/窗台个人观察/g)||[]).length,6);assert.equal((prompt.match(/窗台共同记事/g)||[]).length,6);
    const request=f.s.db.modelRequests(mom)[0];const context=f.s.db.db.prepare('SELECT context_id FROM request_contexts WHERE request_id=?').get(request.id);
    const proofs=f.s.db.db.prepare("SELECT source_key FROM context_sources WHERE context_id=? AND (source_key LIKE 'M:%' OR source_key LIKE 'G:%')").all(context.context_id);
    assert.equal(proofs.length,12);assert.match(prompt,/还有获准记录未带入本轮/);
  }finally{f.close();}
});
