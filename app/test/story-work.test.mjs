import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {storyReceipt,storyProgressEvidence} from '../core/story-evidence.mjs';
import {createCommandDispatcher} from '../desktop/commands.mjs';
const stage=makeTestTempDir('conest-story-work-');
const proposal={format:'conest-story-v1',reply:'我们从一段雨夜开始。',decision:'continue',reason:'先完成一个小片段。',plan:{title:'雨夜灯火',steps:['商量主角','写出短稿','讨论一次修改']},draft:'虚构故事：小狐狸在雨夜拾到一盏星星灯。',remember:true};
function fixture(model=null,directory=fs.mkdtempSync(path.join(stage,'core-'))){
  const vault=fakeVault(),calls=[];const studio=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model:async args=>{calls.push(args);return model?model(args):{answer:JSON.stringify(proposal),usage:{prompt_tokens:20,completion_tokens:40}};}});vault.bind(studio.db);
  return {studio,calls,directory,close(){studio.shutdown();const lock=studio.db.executionLock;studio.db.close();lock.close();}};
}
async function ready(f,name='合成故事伙伴'){
  const r=f.studio.saveRole({name,persona:'只按获准来源保持个人身份。',dailyLimit:1000000});
  await f.studio.saveModel({roleId:r.id,baseUrl:'http://127.0.0.1:9/v1',model:'local-substitute',authMode:'none',maxOutputTokens:2048});
  f.studio.story.start({roleId:r.id,allowMemory:true,expectedStoryId:null,expectedVersion:0});return r;
}
test('story commits actual plan, versioned draft and correctly attributed role-selected operation memory',async()=>{
  const f=fixture();try{
    const r=await ready(f);assert.equal(f.calls.length,0);assert.equal(f.studio.db.history(r.id).length,0);
    await f.studio.chat({roleId:r.id,content:'我们一起写一段虚构小故事吧。'});
    const view=f.studio.story.view({roleId:r.id}),w=view.work;assert.equal(view.usable,true);assert.equal(w.draftCount,1);assert.deepEqual(w.plan,proposal.plan);assert.equal(w.lastChoice,'continue');
    const receipt=storyReceipt(f.studio.db.db,w.lastTurnId);assert.equal(receipt.task.state,'completed');assert.equal(receipt.user.content,'我们一起写一段虚构小故事吧。');assert.match(receipt.draft.content,/第1稿（虚构作品）/);
    const memory=f.studio.db.memory.listMemories(r.id,'desktop')[0];assert.equal(memory.claim.createdBy,'role:'+r.id);assert.equal(memory.claim.creationMethod,'story_progress_choice');assert.equal(memory.claim.verification,'system_evidence');assert.match(memory.content,/保存第1稿/);assert(!memory.content.includes('拾到一盏星星灯'));
    f.studio.db.memory._memory(memory.id,f.studio.db.memory.scope(r.id),new Map());assert.equal(storyProgressEvidence(f.studio.db.db,w.lastTurnId).storyId,w.id);
    assert.equal(f.studio.db.history(r.id).filter(m=>m.speaker==='user').length,1);
  }finally{f.close();}
});
test('reopen continues from persisted state without depending on current message keywords',async()=>{
  let f=fixture();let id,first;try{const r=await ready(f);id=r.id;await f.studio.chat({roleId:id,content:'写一个故事'});first=f.studio.story.view({roleId:id}).work;const directory=f.directory;f.close();f=fixture(args=>({answer:JSON.stringify({...proposal,reply:'我想保留第一稿，再改一处。',decision:'revise',plan:{title:'雨夜灯火',steps:['补充灯的来历']},draft:'虚构第二稿：星星灯原来属于迷路的萤火虫。'}),usage:{prompt_tokens:30,completion_tokens:40}}),directory);
    assert.equal(f.calls.length,0);const reopened=f.studio.story.view({roleId:id});assert.equal(reopened.usable,true);assert.equal(reopened.work.id,first.id);assert.equal(reopened.work.draftCount,1);
    await f.studio.chat({roleId:id,content:'你现在怎么想？'});const prompt=JSON.stringify(f.calls[0].messages);assert(prompt.includes('雨夜灯火'));assert(prompt.includes('拾到一盏星星灯'));assert(prompt.includes('allowRoleMemory'));
    const view=f.studio.story.view({roleId:id});assert.equal(view.work.draftCount,2);assert.equal(view.work.lastChoice,'revise');assert.equal(view.drafts.length,2);assert.match(f.studio.story.draft({roleId:id,storyId:first.id,taskId:first.lastTurnId}).body,/第1稿/);assert.deepEqual(f.studio.story.view({roleId:id,beforeDraft:2}).drafts.map(d=>d.number),[1]);assert.throws(()=>f.studio.story.view({roleId:id,beforeDraft:'2'}));
  }finally{f.close();}
});
test('unchanged chat preserves the meaningful role decision and never adds a progress memory',async()=>{
  let next=proposal;const f=fixture(()=>({answer:JSON.stringify(next),usage:{prompt_tokens:10,completion_tokens:30}}));try{const r=await ready(f);await f.studio.chat({roleId:r.id,content:'第一稿'});const before=f.studio.story.view({roleId:r.id}).work;next={...proposal,reply:'今天也想聊点别的。',decision:'unchanged',reason:'',plan:null,draft:null,remember:false};await f.studio.chat({roleId:r.id,content:'今天过得如何？'});assert.deepEqual(f.studio.story.view({roleId:r.id}).work,before);assert.equal(f.studio.db.memory.listMemories(r.id).length,1);
  }finally{f.close();}
});
test('owner correction has owner authorship; withdrawing progress memory does not withdraw the original first draft',async()=>{
  const f=fixture();try{const r=await ready(f);await f.studio.chat({roleId:r.id,content:'第一稿'});const before=f.studio.story.view({roleId:r.id}).work,m=f.studio.db.memory.listMemories(r.id)[0];
    f.studio.reviseMemory({id:m.id,roleId:r.id,expectedVersionId:m.version_id,kind:'inference',content:'我想把这次写作记成一次尝试。'});let revised=f.studio.db.memory.listMemories(r.id)[0];assert.equal(revised.claim.createdBy,'human:local-owner');assert.equal(revised.claim.creationMethod,'correction');assert.equal(f.studio.story.view({roleId:r.id}).usable,true);
    f.studio.reviseMemory({id:m.id,roleId:r.id,expectedVersionId:revised.version_id,status:'retracted'});assert.equal(f.studio.story.view({roleId:r.id}).usable,true);assert.equal(f.studio.story.draft({roleId:r.id,storyId:before.id,taskId:before.lastTurnId}).usable,true);
  }finally{f.close();}
});
test('tampering with stored plan cannot override the actual model output source',async()=>{
  const f=fixture();try{const r=await ready(f);await f.studio.chat({roleId:r.id,content:'第一稿'});const w=f.studio.story.view({roleId:r.id}).work;f.studio.db.setSetting('story.work.v1:'+w.id,{...w,plan:{title:'未经讨论的替换',steps:['假称已完成']}});assert.equal(f.studio.story.view({roleId:r.id}).usable,false);await assert.rejects(f.studio.chat({roleId:r.id,content:'继续'}),/不一致/);assert.equal(f.calls.length,1);
  }finally{f.close();}
});
test('role pause and abandon remain real decisions; owner pause is separate and resumes no automatic work',async()=>{
  let next=proposal;const f=fixture(()=>({answer:typeof next==='string'?next:JSON.stringify(next),usage:{prompt_tokens:10,completion_tokens:30}}));try{
    const r=await ready(f);await f.studio.chat({roleId:r.id,content:'先写第一段'});
    next={...proposal,decision:'pause',reason:'想先放一放。',plan:null,draft:null};await f.studio.chat({roleId:r.id,content:'你现在还想继续吗？'});
    let w=f.studio.story.view({roleId:r.id}).work;assert.equal(w.lastChoice,'pause');assert.equal(w.userPaused,false);assert.equal(w.draftCount,1);
    f.studio.story.control({roleId:r.id,storyId:w.id,expectedVersion:w.version,userPaused:true});next='我在，今天可以聊其他事情。';await f.studio.chat({roleId:r.id,content:'今天换个话题。'});
    w=f.studio.story.view({roleId:r.id}).work;assert.equal(w.lastChoice,'pause');assert.equal(w.userPaused,true);assert.equal(w.draftCount,1);assert(JSON.stringify(f.calls.at(-1).messages).includes('userPaused\\\":true'));
    const count=f.calls.length;f.studio.story.control({roleId:r.id,storyId:w.id,expectedVersion:w.version,userPaused:false});assert.equal(f.calls.length,count);
    next={...proposal,decision:'abandon',reason:'这次就停在这里。',plan:null,draft:null};await f.studio.chat({roleId:r.id,content:'这次计划还想保留吗？'});w=f.studio.story.view({roleId:r.id}).work;assert.equal(w.lastChoice,'abandon');assert.equal(w.draftCount,1);assert.equal(f.studio.story.view({roleId:r.id}).drafts.length,1);
  }finally{f.close();}
});
test('three role identities, plans, drafts and selected memories never enter another private scope',async()=>{
  const f=fixture(args=>{const suffix=args.requestContext.roleId.slice(0,8);return {answer:JSON.stringify({...proposal,plan:{title:'秘密-'+suffix,steps:['只给自己的一步']},draft:'只属于'+suffix+'的虚构故事'}),usage:{prompt_tokens:10,completion_tokens:30}};});try{
    const roles=[];for(const name of ['合成妈妈','合成龙娘','合成DS'])roles.push(await ready(f,name));
    for(const r of roles)await f.studio.chat({roleId:r.id,content:'我们开始吧。'});
    for(const r of roles){await f.studio.chat({roleId:r.id,content:'现在呢？'});const prompt=JSON.stringify(f.calls.at(-1).messages);for(const other of roles.filter(x=>x.id!==r.id))assert(!prompt.includes('秘密-'+other.id.slice(0,8)));const w=f.studio.story.view({roleId:r.id}).work;assert.equal(w.draftCount,2);assert(f.studio.db.memory.listMemories(r.id).every(m=>m.claim.createdBy==='role:'+r.id));}
    const w=f.studio.story.view({roleId:roles[0].id}).work;assert.throws(()=>f.studio.story.draft({roleId:roles[1].id,storyId:w.id,taskId:w.lastTurnId}),/不属于/);
  }finally{f.close();}
});
test('permission is explicit; unknown fields and wrong room cannot start or modify a story',async()=>{
  const f=fixture();try{const r=await ready(f),dispatch=createCommandDispatcher({studio:f.studio}),before=f.studio.story.view({roleId:r.id}).work;
    for(const extra of [{room:'other'},{createdBy:'role:'+r.id},{allowMemory:'yes'},{userPaused:0}]){
      const args={roleId:r.id,storyId:before.id,expectedVersion:before.version,userPaused:true,...extra};assert.throws(()=>f.studio.story.control(args));assert.equal((await dispatch('story.control',args)).ok,false);
    }
    assert.deepEqual(f.studio.story.view({roleId:r.id}).work,before);assert.equal(f.calls.length,0);
    f.studio.story.control({roleId:r.id,storyId:before.id,expectedVersion:before.version,allowMemory:false});await f.studio.chat({roleId:r.id,content:'写第一稿'});assert.equal(f.studio.db.memory.listMemories(r.id).length,0);assert.equal(f.studio.story.view({roleId:r.id}).work.draftCount,1);
  }finally{f.close();}
});
test('unknown or malformed model output creates no fake plan, draft or chosen memory',async()=>{
  const f=fixture(()=>({answer:'我已经完成全部人生计划，并保存了十篇作品。',usage:{prompt_tokens:10,completion_tokens:20}}));try{const r=await ready(f);await assert.rejects(f.studio.chat({roleId:r.id,content:'先聊一个短故事'}),/结构/);const w=f.studio.story.view({roleId:r.id}).work;assert.equal(w.plan,null);assert.equal(w.lastChoice,'unchanged');assert.equal(w.draftCount,0);assert.equal(f.studio.db.memory.listMemories(r.id).length,0);assert.equal(f.studio.db.history(r.id).filter(m=>m.speaker==='assistant').length,0);
  }finally{f.close();}
});
test('owner pause discards late response even if provider ignores abort',async()=>{
  let resolve,started;const waiting=new Promise(r=>started=r),f=fixture(()=>new Promise(r=>{resolve=r;started();}));try{const role=await ready(f),pending=f.studio.chat({roleId:role.id,content:'写第一稿'});const rejected=assert.rejects(pending,/停止|改变/);await waiting;const w=f.studio.story.view({roleId:role.id}).work;f.studio.story.control({roleId:role.id,storyId:w.id,expectedVersion:w.version,userPaused:true});await rejected;resolve({answer:JSON.stringify(proposal),usage:{prompt_tokens:10,completion_tokens:30}});await new Promise(r=>setImmediate(r));assert.equal(f.studio.story.view({roleId:role.id}).work.draftCount,0);assert.equal(f.studio.db.memory.listMemories(role.id).length,0);assert.equal(f.studio.jobs.size,0);assert.equal(f.calls.length,1);
  }finally{f.close();}
});
test('withdrawing actual input invalidates story progress and prevents implicit continuation',async()=>{
  const f=fixture();try{const r=await ready(f);await f.studio.chat({roleId:r.id,content:'第一稿'});const w=f.studio.story.view({roleId:r.id}).work,receipt=storyReceipt(f.studio.db.db,w.lastTurnId),memory=f.studio.db.memory.listMemories(r.id)[0];f.studio.db.memory.retractSource(r.id,'desktop',receipt.event.input.sourceId);assert.equal(f.studio.story.view({roleId:r.id}).usable,false);assert.throws(()=>f.studio.db.memory._memory(memory.id,f.studio.db.memory.scope(r.id),new Map()));await assert.rejects(f.studio.chat({roleId:r.id,content:'继续'}));assert.equal(f.calls.length,1);assert.equal(f.studio.story.draft({roleId:r.id,storyId:w.id,taskId:w.lastTurnId}).usable,false);
  }finally{f.close();}
});
