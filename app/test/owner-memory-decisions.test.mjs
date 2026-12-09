import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';

const stage = makeTestTempDir('conest-owner-memory-decisions-');
fs.mkdirSync(stage,{recursive:true});
const marker = '本机操作回执（主人在这条来信之前作出的决定）：';
const usage = {prompt_tokens:20,completion_tokens:30};
function fixture(directory=fs.mkdtempSync(path.join(stage,'source-'))) {
  const vault=fakeVault(), calls=[];
  let ordinary=async()=>({answer:'本轮合成回复',usage});
  const studio=new Studio({
    directory,vault,autoEnrollNewWithdrawals:true,now:()=>1780000000000,
    model:async request=>{
      calls.push(request);
      const task=studio.db.runtime.task(request.requestContext.taskId);
      if(JSON.parse(task.input_json).action!=='chat_memory_candidate') return ordinary(request);
      return {answer:JSON.stringify({
        format:'conest-memory-chat-v1',answer:'收到这次来信。',
        candidate:{content:request.messages.at(-1).content,reason:'合成的提议理由标记。'}
      }),usage};
    }
  });
  vault.bind(studio.db);
  return {
    studio,calls,directory,setOrdinary(fn){ordinary=fn;},
    close(){studio.shutdown();const lock=studio.db.executionLock;studio.db.close();lock.close();}
  };
}

async function role(f,name='合成回执伙伴') {
  const r=f.studio.saveRole({name,dailyLimit:1000000});
  await f.studio.saveModel({roleId:r.id,baseUrl:'http://127.0.0.1:9/v1',model:'local-substitute',authMode:'none'});
  return r.id;
}
async function propose(f,roleId,content) {
  await f.studio.chat({roleId,content,memoryCandidate:true});
  return f.studio.memoryCandidates.view({roleId})[0];
}
function decide(f,roleId,proposal,decision) {
  return f.studio.memoryCandidates.review({
    roleId,id:proposal.id,expectedVersion:proposal.version,reviewHash:proposal.reviewHash,decision
  });
}
const chat=(f,roleId,content='今天想聊些普通的事。',room='desktop')=>f.studio.chat({roleId,content,room});
function receipts(request) {
  const row=request.messages[0].content.split(marker)[1]?.split('\n')[0];
  return row ? JSON.parse(row) : [];
}

test('real private turn uses accepted/rejected decisions once, with no copied words or extra request',async()=>{
  let f=fixture();
  try {
    const roleId=await role(f), a=await propose(f,roleId,'合成原话甲'), b=await propose(f,roleId,'合成拒绝原话乙');
    decide(f,roleId,a,'accepted');
    decide(f,roleId,b,'rejected');
    assert.equal(decide(f,roleId,a,'accepted').duplicate,true);
    assert.equal(f.calls.length,2);
    const directory=f.directory;
    f.close();
    f=fixture(directory);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.length,0);
    await chat(f,roleId);
    const request=f.calls[0], items=receipts(request);
    assert.deepEqual(items.map(x=>[x.提议标识,x.决定]),[[a.id,'采纳'],[b.id,'拒绝']]);
    assert.doesNotMatch(JSON.stringify(items),/合成原话甲|合成拒绝原话乙|提议理由标记/);
    const task=f.studio.db.runtime.task(request.requestContext.taskId);
    assert.equal(task.state,'completed');
    assert.equal(JSON.parse(task.input_json).maintenance,true);
    assert(f.studio.db.db.prepare('SELECT 1 FROM context_sources WHERE context_id=? AND source_key=?').get(task.context_id,'R:'+task.id));
    f.studio.db.memory.assertContext(task.context_id);
    assert.equal(f.studio.db.memory.listMemories(roleId).length,1);
    await chat(f,roleId);
    assert.equal(f.calls.length,2);
    assert.deepEqual(receipts(f.calls[1]),[]);
  } finally { f.close(); }
});

test('only latest three by decision order, input/task failure preserves allocation opportunity',async()=>{
  const f=fixture();
  try {
    const roleId=await role(f), proposals=[];
    for(let i=0;i<5;i++) proposals.push(await propose(f,roleId,'合成原话 '+i));
    for(const p of proposals.toReversed()) decide(f,roleId,p,'rejected');
    await assert.rejects(chat(f,roleId,' '));
    const createTask=f.studio.db.runtime.createTask.bind(f.studio.db.runtime);
    const historyLength=f.studio.db.history(roleId).length;
    f.studio.db.runtime.createTask=()=>{throw Error('synthetic task creation failure');};
    try { await assert.rejects(chat(f,roleId),/synthetic task creation failure/); }
    finally { f.studio.db.runtime.createTask=createTask; }
    assert.equal(f.studio.db.history(roleId).length,historyLength);
    await chat(f,roleId);
    assert.deepEqual(receipts(f.calls.at(-1)).map(x=>x.提议标识),[proposals[2].id,proposals[1].id,proposals[0].id]);
    await chat(f,roleId);
    assert.deepEqual(receipts(f.calls.at(-1)),[]);
  } finally { f.close(); }
});

test('late decisions cannot enter an already created task',async()=>{
  const f=fixture();
  let release;
  try {
    const roleId=await role(f), a=await propose(f,roleId,'合成较早提议'), b=await propose(f,roleId,'合成晚到提议');
    decide(f,roleId,a,'rejected');
    f.studio.runner.tails.set(roleId+'|desktop',new Promise(resolve=>{release=resolve;}));
    const first=chat(f,roleId,'冻结当前已知决定。');
    decide(f,roleId,b,'rejected');
    release();
    await first;
    assert.deepEqual(receipts(f.calls.at(-1)).map(x=>x.提议标识),[a.id]);
    await chat(f,roleId);
    assert.deepEqual(receipts(f.calls.at(-1)).map(x=>x.提议标识),[b.id]);
  } finally { release?.();f.close(); }
});

test('same role alternate conversation and other roles cannot read or consume decisions',async()=>{
  const f=fixture();
  try {
    const roleId=await role(f), other=await role(f,'隔离角色'), p=await propose(f,roleId,'仅原对话的合成决定');
    decide(f,roleId,p,'rejected');
    const alternate=f.studio.db.memory.createLocal(roleId,{name:'合成私人主题'});
    await chat(f,other);
    assert.deepEqual(receipts(f.calls.at(-1)),[]);
    await chat(f,roleId,'另一个话题。',alternate.room);
    assert.deepEqual(receipts(f.calls.at(-1)),[]);
    await propose(f,roleId,'另一条仍走一次性提议协议的来信');
    assert.deepEqual(receipts(f.calls.at(-1)),[]);
    await chat(f,roleId);
    assert.deepEqual(receipts(f.calls.at(-1)).map(x=>x.提议标识),[p.id]);
  } finally { f.close(); }
});

test('historical adoption distinguishes corrected and withdrawn memory heads',async()=>{
  const f=fixture();
  try {
    const roleId=await role(f), a=await propose(f,roleId,'将更正的合成原话'), b=await propose(f,roleId,'将撤回的合成原话');
    const savedA=decide(f,roleId,a,'accepted'), savedB=decide(f,roleId,b,'accepted');
    const versions=new Map(f.studio.db.memory.listMemories(roleId).map(m=>[m.id,m.version_id]));
    f.studio.reviseMemory({roleId,id:savedA.memoryId,expectedVersionId:versions.get(savedA.memoryId),content:'独立更正正文',kind:'inference'});
    f.studio.reviseMemory({roleId,id:savedB.memoryId,expectedVersionId:versions.get(savedB.memoryId),status:'retracted'});
    await chat(f,roleId);
    const request=f.calls.at(-1), items=receipts(request);
    assert.deepEqual(items.map(x=>x.决定),['采纳','采纳']);
    assert.match(items[0].当前记忆状态,/已更正/);
    assert.equal(items[1].当前记忆状态,'已撤回');
    assert.doesNotMatch(JSON.stringify(items),/合成原话|独立更正正文/);
    f.studio.db.memory.assertContext(request.requestContext.contextId);
  } finally { f.close(); }
});

test('withdrawal during an in-flight receipt turn discards its response and does not replay',async()=>{
  const f=fixture();
  let complete, signal;
  try {
    const roleId=await role(f), p=await propose(f,roleId,'合成需要撤回的原话');
    const saved=decide(f,roleId,p,'accepted');
    const started=new Promise(resolve=>{signal=resolve;});
    f.setOrdinary(async()=>new Promise(resolve=>{complete=resolve;signal();}));
    const pending=assert.rejects(chat(f,roleId,'合成在途来信。'));
    await started;
    assert.equal(receipts(f.calls.at(-1)).length,1);
    const memory=f.studio.db.memory.listMemories(roleId)[0];
    f.studio.reviseMemory({roleId,id:saved.memoryId,expectedVersionId:memory.version_id,status:'retracted'});
    await pending;
    complete({answer:'不可保存的合成迟到回复',usage});
    assert(!f.studio.db.history(roleId).some(m=>m.content==='不可保存的合成迟到回复'));
    assert(f.studio.db.usage(roleId).unknown>0);
    f.setOrdinary(async()=>({answer:'新一轮正常',usage}));
    await chat(f,roleId);
    assert.deepEqual(receipts(f.calls.at(-1)),[]);
  } finally { f.close(); }
});

test('a receipt does not outlive invalidation of a transitive earlier receipt context',async()=>{
  const f=fixture();
  try {
    const roleId=await role(f);
    const a=await propose(f,roleId,'甲的合成原话。');
    const saved=decide(f,roleId,a,'accepted');
    for(let i=0;i<14;i++) {
      f.studio.saveMemory({roleId,kind:'inference',content:'短尾雨燕的观察标记 '+i});
    }
    await chat(f,roleId,'讨论短尾雨燕的观察标记。');
    const request=f.calls.at(-1);
    assert.deepEqual(receipts(request).map(x=>x.提议标识),[a.id]);
    const db=f.studio.db.db;
    const proof=db.prepare('SELECT 1 FROM context_sources WHERE context_id=? AND source_key=?');
    assert(!proof.get(request.requestContext.contextId,'M:'+saved.memoryId));
    const b=await propose(f,roleId,'继续讨论短尾雨燕的观察标记。');
    const contextId=f.calls.at(-1).requestContext.contextId;
    assert(proof.get(contextId,'D:'+request.requestContext.contextId));
    assert(!proof.get(contextId,'M:'+saved.memoryId));
    decide(f,roleId,b,'accepted');
    const aVersion=f.studio.db.memory.listMemories(roleId).find(m=>m.id===saved.memoryId).version_id;
    f.studio.reviseMemory({roleId,id:saved.memoryId,expectedVersionId:aVersion,kind:'inference',content:'甲的合成更正。'});
    assert.equal(db.prepare('SELECT status FROM scoped_contexts WHERE id=?').get(contextId).status,'valid');
    assert.throws(()=>f.studio.db.memory.assertContext(contextId));
    await chat(f,roleId);
    assert.deepEqual(receipts(f.calls.at(-1)),[]);
  } finally { f.close(); }
});
