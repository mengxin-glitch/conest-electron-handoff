import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {fileURLToPath} from 'node:url';
import {Studio} from '../core/service.mjs';
import {readStoryAnswer,storyPlan,storyFailureReason,StoryResponseError,storyInstruction} from '../core/story-policy.mjs';
import {fakeVault} from './fake-vault.mjs';
import {ModelCallError} from '../core/model-outcome.mjs';

const legacyServiceUrl=new URL('../reports/story-20261107/candidate-beta2/source/core/service.mjs',import.meta.url);
const legacyPolicyUrl=new URL('../reports/story-20261107/candidate-beta2/source/core/story-policy.mjs',import.meta.url);
const hasLegacySnapshot=fs.existsSync(fileURLToPath(legacyServiceUrl))&&fs.existsSync(fileURLToPath(legacyPolicyUrl));
const PreviousStudio=hasLegacySnapshot?(await import(legacyServiceUrl.href)).Studio:null;
const oldReadStoryAnswer=hasLegacySnapshot?(await import(legacyPolicyUrl.href)).readStoryAnswer:null;

const stage=fs.mkdtempSync(path.join(os.tmpdir(),'conest-story-diagnostics-'));
test.after(()=>{fs.rmSync(stage,{recursive:true,force:true});});
const plan={title:'合成小灯',steps:['找到小灯','一起回家']},base={format:'conest-story-v1',reply:'继续写一段。',decision:'continue',reason:'先保留原来的方向。',plan,draft:'虚构的合成第一稿。',remember:true};
const privateMarker='SYNTHETIC_PRIVATE_RESPONSE_DO_NOT_PERSIST';
function fixture({model=()=>base,directory=fs.mkdtempSync(path.join(stage,'core-')),Class=Studio,now=Date.now}={}){
  const vault=fakeVault(),calls=[];const s=new Class({directory,vault,now,autoEnrollNewWithdrawals:true,model:async args=>{calls.push(args);const value=await model(args);return {answer:typeof value==='string'?value:JSON.stringify(value),usage:{prompt_tokens:20,completion_tokens:20}};}});vault.bind(s.db);
  return {s,calls,directory,close(){s.shutdown();const lock=s.db.executionLock;s.db.close();lock.close();}};
}
async function ready(f){const role=f.s.saveRole({name:'诊断合成伙伴'+f.s.db.roles().length,dailyLimit:1000000});await f.s.saveModel({roleId:role.id,baseUrl:'http://127.0.0.1:9/v1',model:'diagnostic-local-fixture',authMode:'none'});f.s.story.start({roleId:role.id,expectedStoryId:null,expectedVersion:0,allowMemory:true});return role.id;}
test('response categories are stable and sanitized while acceptance matches the delivered parser',()=>{
  const cases=[
    ['STORY_RESPONSE_TEXT','x'.repeat(18001),plan],
    ['STORY_RESPONSE_JSON',privateMarker,plan],
    ['STORY_RESPONSE_FIELDS',{...base,unexpected:privateMarker},plan],
    ['STORY_REPLY_TEXT',{...base,reply:privateMarker.repeat(100)},plan],
    ['STORY_REASON_TEXT',{...base,reason:privateMarker.repeat(20)},plan],
    ['STORY_PLAN_SHAPE',{...base,plan:{...plan,steps:[]}},plan],
    ['STORY_PLAN_TITLE',{...base,plan:{...plan,title:privateMarker.repeat(3)}},plan],
    ['STORY_PLAN_STEP',{...base,plan:{...plan,steps:['']}},plan],
    ['STORY_DRAFT_TEXT',{...base,draft:privateMarker.repeat(100)},plan],
    ['STORY_INACTIVE_MUTATION',{...base,decision:'pause'},plan],
    ['STORY_UNCHANGED_MEMORY',{...base,decision:'unchanged',plan:null,draft:null},plan],
    ['STORY_REVISION_PLAN_REQUIRED',{...base,decision:'revise',plan:null},plan],
    ['STORY_CONTINUE_PLAN_MISMATCH',{...base,plan:{...plan,steps:['找到了小灯','一起回家']}},plan],
    ['STORY_INITIAL_PLAN_REQUIRED',{...base,plan:null},null]
  ];
  for(const [code,value,current] of cases){const raw=typeof value==='string'?value:JSON.stringify(value);if(oldReadStoryAnswer)assert.throws(()=>oldReadStoryAnswer(raw,current));assert.throws(()=>readStoryAnswer(raw,current),error=>error instanceof StoryResponseError&&error.code===code&&!error.message.includes(privateMarker));assert(!JSON.stringify(storyFailureReason(code)).includes(privateMarker));}
  for(const value of [{...base,plan:null},base,{...base,decision:'revise',plan:{title:'新的明确计划',steps:['一个新步骤']}},{...base,decision:'pause',plan:null,draft:null},{...base,decision:'unchanged',plan:null,draft:null,remember:false}]){const parsed=readStoryAnswer(JSON.stringify(value),plan);if(oldReadStoryAnswer)assert.deepEqual(parsed,oldReadStoryAnswer(JSON.stringify(value),plan));}
  assert.throws(()=>storyPlan({title:'x',steps:[]}),error=>!(error instanceof StoryResponseError));
  assert.equal(storyFailureReason('provider echoed '+privateMarker),null);assert.equal(storyFailureReason(null),null);
  const prompt=storyInstruction({plan});assert(prompt.includes('decision="continue"且plan=null'));assert(prompt.includes('逐字原样'));assert(prompt.includes('decision="revise"'));assert(prompt.includes('不会把continue偷偷改成revise'));
});
test('mismatch retains existing work and cost, persists only safe code, and survives next-day reopen and 20 roundtrip',async()=>{
  let response=base,f=fixture({model:()=>response});try{
    const id=await ready(f);await f.s.chat({roleId:id,content:'先写第一稿'});const before=f.s.story.view({roleId:id}),history=f.s.db.history(id).filter(m=>m.speaker==='assistant');
    response={...base,plan:{...plan,steps:['改写原来的第一步','一起回家']},draft:privateMarker};await assert.rejects(f.s.chat({roleId:id,content:'继续写一稿'}),e=>e.code==='STORY_CONTINUE_PLAN_MISMATCH');
    let view=f.s.story.view({roleId:id});assert.deepEqual(view.work,before.work);assert.equal(view.execution.reason,'STORY_CONTINUE_PLAN_MISMATCH');assert.equal(view.execution.failure.message,'更换计划需要明确选择调整。');assert.equal(f.calls.length,2);assert.deepEqual(f.s.db.history(id).filter(m=>m.speaker==='assistant'),history);assert.equal(f.s.db.memory.listMemories(id).length,1);assert.equal(f.s.db.usage(id).charged,80);
    const db=f.s.db.db;for(const table of ['messages','settings','runtime_tasks','task_attempts','model_requests','events'])assert(!JSON.stringify(db.prepare('SELECT * FROM '+table).all()).includes(privateMarker),table);
    const row=db.prepare('SELECT id,reason FROM runtime_tasks WHERE reason=?').get('STORY_CONTINUE_PLAN_MISMATCH'),directory=f.directory;f.close();f=null;
    if(PreviousStudio){
      f=fixture({directory,Class:PreviousStudio,now:()=>Date.now()+86400000,model:()=>{throw Error('No old-version replay');}});await new Promise(r=>setImmediate(r));assert.equal(f.calls.length,0);assert.equal(f.s.db.runtime.task(row.id).reason,row.reason);f.close();f=null;
    }
    f=fixture({directory,now:()=>Date.now()+86400000,model:()=>({...base,plan:null,draft:'合成第二稿'})});await new Promise(r=>setImmediate(r));view=f.s.story.view({roleId:id});assert.equal(view.execution.failure.code,row.reason);assert.equal(view.work.draftCount,1);assert.equal(f.calls.length,0);
    await f.s.chat({roleId:id,content:'一次明确的手动续写'});view=f.s.story.view({roleId:id});assert.equal(view.work.draftCount,2);assert.equal(view.execution.failure,null);assert.equal(f.calls.length,1);
  }finally{f?.close();}
});
test('legacy generic failure stays unclassified and does not invent a plan mismatch',{skip:!PreviousStudio&&'需要历史 candidate-beta2 快照夹具'},async()=>{
  let response=base,f=fixture({Class:PreviousStudio,model:()=>response});try{const id=await ready(f);await f.s.chat({roleId:id,content:'第一稿'});response=privateMarker;await assert.rejects(f.s.chat({roleId:id,content:'只读旧版失败类别'}));const dir=f.directory;assert.equal(f.s.story.view({roleId:id}).execution.reason,'MODEL_RESULT_DISCARDED');f.close();f=null;f=fixture({directory:dir});const failure=f.s.story.view({roleId:id}).execution.failure;assert.equal(failure.code,'MODEL_RESULT_DISCARDED');assert.match(failure.message,/没有可回查的细分原因/);assert(!failure.message.includes('更换计划'));assert.equal(f.calls.length,0);}finally{f?.close();}
});
test('failure diagnostics remain private and unknown reasons do not become displayable diagnostics',async()=>{
  const f=fixture({model:()=>privateMarker});try{const a=await ready(f),b=await ready(f);await assert.rejects(f.s.chat({roleId:a,content:'触发合成格式拒绝'}));assert.equal(f.s.story.view({roleId:a}).execution.failure.code,'STORY_RESPONSE_JSON');assert.equal(f.s.story.view({roleId:b}).execution,null);
    const row=f.s.db.db.prepare("SELECT id FROM runtime_tasks WHERE role_id=?").get(a);f.s.db.db.prepare('UPDATE runtime_tasks SET reason=? WHERE id=?').run(privateMarker,row.id);assert.equal(f.s.story.view({roleId:a}).execution.failure,null);
  }finally{f.close();}
});
test('known transport interruption stays unknown with held usage and a safe persistent explanation',async()=>{
  let f=fixture({model:()=>{throw new ModelCallError('MODEL_TRANSPORT_UNKNOWN',privateMarker);}});try{const id=await ready(f);await assert.rejects(f.s.chat({roleId:id,content:'合成连接中断'}));let view=f.s.story.view({roleId:id});assert.equal(view.execution.state,'unknown');assert.equal(view.execution.failure.code,'MODEL_TRANSPORT_UNKNOWN');assert.match(view.execution.failure.message,/外部结果尚未确认/);assert(!view.execution.failure.message.includes(privateMarker));assert.equal(view.work.draftCount,0);assert(f.s.db.usage(id).unknown>0);const dir=f.directory;f.close();f=null;f=fixture({directory:dir});await new Promise(r=>setImmediate(r));view=f.s.story.view({roleId:id});assert.equal(view.execution.failure.code,'MODEL_TRANSPORT_UNKNOWN');assert(f.s.db.usage(id).unknown>0);assert.equal(f.calls.length,0);assert.equal(f.s.db.memory.listMemories(id).length,0);}finally{f?.close();}
});
