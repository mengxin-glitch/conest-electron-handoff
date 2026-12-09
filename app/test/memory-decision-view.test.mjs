import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {createCommandDispatcher} from '../desktop/commands.mjs';
import {fakeVault} from './fake-vault.mjs';

const stage=makeTestTempDir('conest-memory-decision-view-');
fs.mkdirSync(stage,{recursive:true});
const usage={prompt_tokens:20,completion_tokens:30};
function fixture(directory=fs.mkdtempSync(path.join(stage,'source-'))) {
  const vault=fakeVault(),calls=[];
  const studio=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model:async request=>{
    calls.push(request);
    const input=JSON.parse(studio.db.runtime.task(request.requestContext.taskId).input_json);
    const answer=input.action==='chat_memory_candidate'
      ?JSON.stringify({format:'conest-memory-chat-v1',answer:'合成提议回复',candidate:{content:input.text,reason:'合成理由不可复制'}})
      :'合成普通回复';
    return {answer,usage};
  }});
  vault.bind(studio.db);
  const dispatch=createCommandDispatcher({studio});
  const invoke=async(action,args)=>{const result=await dispatch(action,args);assert(result.ok,result.error);return result.value;};
  return {studio,calls,directory,dispatch,invoke,close(){studio.shutdown();const lock=studio.db.executionLock;studio.db.close();lock.close();}};
}
async function role(f,name='合成回执核对伙伴') {
  const roleId=f.studio.saveRole({name,dailyLimit:1000000}).id;
  await f.studio.saveModel({roleId,baseUrl:'http://127.0.0.1:9/v1',model:'local-substitute',authMode:'none'});
  return roleId;
}
const send=(f,roleId,content,memoryCandidate=false)=>f.invoke('chat.send',{roleId,content,memoryCandidate});
const list=(f,roleId)=>f.invoke('memory.candidates',{roleId});
const original=(f,roleId,id)=>f.invoke('memory.candidate.source',{roleId,id});
const history=(f,roleId,room='desktop')=>f.invoke('history',{roleId,room,decisionSummaries:true});
async function propose(f,roleId,content) {
  await send(f,roleId,content,true);
  return (await list(f,roleId))[0];
}
const decide=(f,roleId,p,decision)=>f.invoke('memory.candidate.review',{roleId,id:p.id,expectedVersion:p.version,reviewHash:p.reviewHash,decision});

test('settled proposals give actual decision time and authorize only an exact current original at click time',async()=>{
  const f=fixture();
  try {
    const roleId=await role(f),other=await role(f,'另一个合成角色');
    const p=await propose(f,roleId,'合成精确原话不可复制');
    const {memoryId}=await decide(f,roleId,p,'accepted');
    let [row]=await list(f,roleId);
    assert.equal(row.status,'accepted');
    assert(Number.isFinite(row.decidedAt));
    assert.equal(row.originalAvailable,true);
    assert.doesNotMatch(JSON.stringify(row),/合成精确原话不可复制|合成理由不可复制/);
    assert.equal((await original(f,roleId,p.id)).body,'合成精确原话不可复制');
    await assert.rejects(original(f,other,p.id),/无法核对/);
    const local=f.studio.db.memory.createLocal(roleId,{name:'另一个合成私人主题'});
    assert.equal((await f.dispatch('memory.candidate.source',{roleId,room:local.room,id:p.id})).ok,false);
    const memory=f.studio.db.memory.listMemories(roleId)[0];
    f.studio.reviseMemory({roleId,id:memoryId,status:'retracted',expectedVersionId:memory.version_id});
    [row]=await list(f,roleId);
    assert.equal(row.status,'accepted');
    assert.equal(row.originalAvailable,true);
    assert.equal((await original(f,roleId,p.id)).body,'合成精确原话不可复制');
    f.studio.db.memory.retractSource(roleId,'desktop',p.sourceId);
    [row]=await list(f,roleId);
    assert.equal(row.status,'accepted');
    assert(Number.isFinite(row.decidedAt));
    assert.equal(row.originalAvailable,false);
    await assert.rejects(original(f,roleId,p.id),/无法核对/);
    assert.equal(f.calls.length,1);
  } finally { f.close(); }
});

test('only the exact completed reply with a current receipt proof projects a historical summary',async()=>{
  let f=fixture();
  try {
    const roleId=await role(f);
    const a=await propose(f,roleId,'合成待采纳原话'), b=await propose(f,roleId,'合成待拒绝原话');
    await decide(f,roleId,a,'accepted');await decide(f,roleId,b,'rejected');
    assert.deepEqual((await history(f,roleId)).decisionSummaries,[]);
    await send(f,roleId,'接下来的普通来信');
    let result=await history(f,roleId),[summary]=result.decisionSummaries;
    assert.equal(summary.status,'provided');
    assert.equal(result.messages.find(m=>m.id===summary.messageId).content,'合成普通回复');
    assert.deepEqual(summary.items.map(i=>[i.proposalId,i.decision]),[[a.id,'accepted'],[b.id,'rejected']]);
    assert(summary.items.every(i=>Number.isFinite(i.at)&&i.originalAvailable));
    assert.doesNotMatch(JSON.stringify(summary),/合成待采纳原话|合成待拒绝原话|合成理由不可复制/);
    await send(f,roleId,'再下一次普通来信');
    assert.deepEqual((await history(f,roleId)).decisionSummaries,[summary]);
    const directory=f.directory;f.close();f=fixture(directory);
    assert.deepEqual((await history(f,roleId)).decisionSummaries,[summary]);
    assert.equal(f.calls.length,0);
    const memory=f.studio.db.memory.listMemories(roleId)[0];
    f.studio.reviseMemory({roleId,id:memory.id,status:'retracted',expectedVersionId:memory.version_id});
    result=await history(f,roleId);
    assert.deepEqual(result.decisionSummaries,[{messageId:summary.messageId,status:'unavailable'}]);
    assert.equal((await list(f,roleId)).find(p=>p.id===a.id).status,'accepted');
  } finally { f.close(); }
});

test('a selected receipt batch omitted before request and a completed attempt missing its receipt cannot claim provision',async()=>{
  const f=fixture();
  let release;
  try {
    const roleId=await role(f), p=await propose(f,roleId,'合成将失效的拒绝原话');
    await decide(f,roleId,p,'rejected');
    f.studio.runner.tails.set(roleId+'|desktop',new Promise(resolve=>{release=resolve;}));
    const queued=send(f,roleId,'合成排队来信');
    f.studio.db.memory.retractSource(roleId,'desktop',p.sourceId);
    release();await queued;
    assert(JSON.parse(f.studio.db.runtime.task(f.calls.at(-1).requestContext.taskId).input_json).ownerMemoryDecisions.length);
    assert.deepEqual((await history(f,roleId)).decisionSummaries,[]);
    const second=await propose(f,roleId,'合成另一条决定');await decide(f,roleId,second,'rejected');
    const runtime=f.studio.db.runtime,finish=runtime.finishAttempt.bind(runtime);
    runtime.finishAttempt=(id,state,evidence)=>finish(id,state,state==='succeeded'?{}:evidence);
    await send(f,roleId,'实际完成的合成回执来信');
    const taskId=f.calls.at(-1).requestContext.taskId;
    const task=runtime.task(taskId);
    assert(f.studio.db.db.prepare('SELECT 1 FROM context_sources WHERE context_id=? AND source_key=?').get(task.context_id,'R:'+taskId));
    assert.deepEqual((await history(f,roleId)).decisionSummaries,[]);
  } finally { release?.();f.close(); }
});
