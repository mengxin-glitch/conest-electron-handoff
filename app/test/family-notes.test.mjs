import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';

function fixture(){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'cohabit-family-notes-')),vault=fakeVault();
  const s=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model:()=>{throw Error('Unexpected model');},connectorFactory:()=>{throw Error('Unexpected QQ');}});
  vault.bind(s.db);s.family.ensure();
  const save=(content,extra={})=>s.family.notes.save({content,binding:s.family.notes.view().binding,requestId:randomUUID(),...extra});
  return {s,save,directory,close(){s.shutdown();s.db.close();}};
}

test('owner notebook works without a model, shares one version, corrects all readers and survives restart',()=>{
  const f=fixture();let reopened;
  try{
    const {id}=f.save('小家的名字叫青禾。'),home=f.s.family.record(),room=f.s.db.groups.room(home.model),old=f.s.family.notes.record(id);
    assert(old.usable);assert.equal(old.version,1);
    for(const m of home.members)assert.match(f.s.db.groups.shareEvidence(old.shareId,f.s.db.memory.scope(m.id,room)).view.summary,/青禾/);
    f.save('小家的名字更正为青铃。',{id,expectedVersionId:old.versionId});
    const current=f.s.family.notes.record(id);assert(current.usable);assert.equal(current.version,2);assert.notEqual(current.shareId,old.shareId);
    for(const m of home.members){
      assert.throws(()=>f.s.db.groups.shareEvidence(old.shareId,f.s.db.memory.scope(m.id,room)));
      assert.match(f.s.db.groups.shareEvidence(current.shareId,f.s.db.memory.scope(m.id,room)).view.summary,/青铃/);
      assert.throws(()=>f.s.db.groups.shareEvidence(current.shareId,f.s.db.memory.scope(m.id,'desktop')));
      assert.throws(()=>f.s.db.groups.shareEvidence(current.shareId,f.s.db.memory.scope(m.id,f.s.db.groups.room(home.preview))));
    }
    assert.throws(()=>f.save('旧窗口覆盖',{id,expectedVersionId:old.versionId}),/新版本|更正/);
    assert.equal(f.s.db.db.prepare('SELECT count(*) n FROM model_requests').get().n,0);
    f.close();const vault=fakeVault();reopened=new Studio({directory:f.directory,vault,autoEnrollNewWithdrawals:true});vault.bind(reopened.db);
    assert.equal(reopened.family.notes.record(id).content,'小家的名字更正为青铃。');
    reopened.family.notes.remove({id,expectedVersionId:current.versionId});
    assert.equal(reopened.family.notes.record(id).status,'retracted');assert.equal(reopened.family.notes.record(id).usable,false);
    for(const m of home.members)assert.throws(()=>reopened.db.groups.shareEvidence(current.shareId,reopened.db.memory.scope(m.id,room)));
  }finally{if(reopened){reopened.shutdown();reopened.db.close();}else if(!f.s.closed)f.close();}
});

test('notebook duplicate saves are idempotent, stale scope rejects, and older notes remain reachable',()=>{
  const f=fixture();try{
    const args={content:'第一件事',binding:f.s.family.notes.view().binding,requestId:randomUUID()};
    const first=f.s.family.notes.save(args);assert.deepEqual(f.s.family.notes.save(args),first);
    assert.throws(()=>f.s.family.notes.save({...args,content:'不同的内容'}));
    assert.throws(()=>f.save('范围变化',{binding:'outdated'}));assert.equal(f.s.family.notes.view().notes.length,1);
    for(let n=0;n<20;n++)f.save('小事'+n);
    const page=f.s.family.notes.view();assert.equal(page.notes.length,20);assert.equal(f.s.family.notes.view(page.nextBefore).notes[0].id,first.id);
    f.s.db.setSetting('p0.restoreIsolation',{isolated:true});assert.throws(()=>f.save('恢复隔离中'));assert.throws(()=>f.s.family.notes.remove({id:first.id,expectedVersionId:f.s.family.notes.record(first.id).versionId}));
  }finally{f.close();}
});

test('every family member recalls a notebook entry once and loses it when its shared permission is withdrawn',()=>{
  const f=fixture();try{
    const {id}=f.save('共同记事杯垫-637'),note=f.s.family.notes.record(id),home=f.s.family.record(),room=f.s.db.groups.room(home.model);
    const post=f.s.family.start({mode:'model',content:'先停一下',requestId:randomUUID()});
    const context=member=>{
      const input=f.s.db.db.prepare('SELECT m.id FROM messages m JOIN group_message_links l ON l.message_id=m.id WHERE l.post_id=? AND m.role_id=?').get(post.postId,member.id);
      return f.s.db.memory.buildContext(member.id,room,{inputId:input.id});
    };
    for(const member of home.members)assert.equal(context(member).memories.filter(m=>m.content.includes('共同记事杯垫-637')).length,1,member.key);
    f.s.db.groups.revoke(note.shareId);assert.equal(f.s.family.notes.record(id).usable,false);
    for(const member of home.members)assert.equal(context(member).memories.filter(m=>m.content.includes('共同记事杯垫-637')).length,0,member.key);
  }finally{f.close();}
});

test('approved preview memory cannot be brought directly or through another shared space into the real family',()=>{
  const f=fixture();try{
    const home=f.s.family.record(),roleId=home.members[0].id;
    const id=f.s.saveMemory({roleId,room:f.s.db.groups.room(home.preview),content:'合成对白中的旅行',kind:'inference'});
    const version=f.s.db.memory.listMemories(roleId).find(m=>m.id===id).version_id;
    assert.throws(()=>f.s.db.groups.propose({roleId,memoryId:id,memoryVersionId:version,sceneId:home.model,summary:'旅行'}),/试聊/);
    const privateNote=f.s.saveMemory({roleId,room:'desktop',content:'私人原文',kind:'inference'});
    assert.throws(()=>f.s.family.notes.remove({id:privateNote,expectedVersionId:version}));
    assert.equal(f.s.family.notes.view().notes.length,0);
    const other=f.s.db.groups.create({name:'练习资料',roleIds:home.members.map(m=>m.id),cooldownMs:0,unaddressed:true});
    const grant=f.s.db.groups.propose({roleId,memoryId:id,memoryVersionId:version,sceneId:other.scene_id,summary:'练习旅行'});
    f.s.db.groups.approve({id:grant.id,revision:grant.revision,reviewHash:grant.reviewHash});
    assert.throws(()=>f.s.family.assertShareSource(home.model,new Map([['G:'+grant.id,{}]])),/试聊/);
  }finally{f.close();}
});
