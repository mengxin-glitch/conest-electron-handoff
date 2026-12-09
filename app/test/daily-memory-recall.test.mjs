import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {createCommandDispatcher} from '../desktop/commands.mjs';
import {fakeVault} from './fake-vault.mjs';

const stage=makeTestTempDir('conest-daily-memory-recall-');
fs.mkdirSync(stage,{recursive:true});
const agreement='如果窗台土已经干透，就给蓝雪花浇水；下雨当天先不浇。';
const match='文字线索匹配', fill='近期补齐（本轮无匹配）';
const labels=request=>request.messages[0].content.split('\n').filter(line=>line.startsWith('{"性质":')).map(line=>JSON.parse(line));
async function fixture() {
  const directory=fs.mkdtempSync(path.join(stage,'source-')),vault=fakeVault(),calls=[];
  const studio=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model:async request=>{
    calls.push(request);
    const input=JSON.parse(studio.db.runtime.task(request.requestContext.taskId).input_json);
    return {answer:input.action==='chat_memory_candidate'
      ?JSON.stringify({format:'conest-memory-chat-v1',answer:'合成提议',candidate:{content:input.text,reason:'合成来源核对'}})
      :'合成占位回复',usage:{prompt_tokens:20,completion_tokens:30}};
  }});
  vault.bind(studio.db);
  const roleId=studio.saveRole({name:'合成检索伙伴',dailyLimit:1000000}).id;
  await studio.saveModel({roleId,baseUrl:'http://127.0.0.1:9/v1',model:'local-substitute',authMode:'none'});
  const dispatch=createCommandDispatcher({studio});
  const invoke=async(action,args={})=>{const r=await dispatch(action,{roleId,...args});assert(r.ok,r.error);return r.value;};
  return {studio,calls,roleId,invoke,close(){studio.shutdown();const lock=studio.db.executionLock;studio.db.close();lock.close();}};
}

test('ordinary private request distinguishes matched material from recent fill without changing ranking or scope',async()=>{
  const f=await fixture();
  try {
    await f.invoke('chat.send',{content:agreement,memoryCandidate:true});
    assert.doesNotMatch(f.calls[0].messages[0].content,/检索性质|近期补齐/);
    const [p]=await f.invoke('memory.candidates');
    const saved=await f.invoke('memory.candidate.review',{id:p.id,expectedVersion:p.version,reviewHash:p.reviewHash,decision:'accepted'});
    await f.invoke('chat.send',{content:'先前那件事是怎么说的？'});
    const small=f.calls.at(-1);
    assert.deepEqual(labels(small),[]);
    assert.match(small.messages[0].content,/未找到与本轮文字线索匹配/);
    assert.match(small.messages[0].content,/请用户补一个主题或时间线索/);
    assert.match(small.messages[0].content,/不要用近期补齐的资料或回执来猜约定内容/);
    for(let i=0;i<16;i++)f.studio.saveMemory({roleId:f.roleId,kind:'inference',content:'合成资料：铜质储物格的标签编号 '+i});
    await f.invoke('chat.send',{content:'给蓝雪花补水，我们当时是怎么商量的？'});
    const mixed=f.calls.at(-1),selected=labels(mixed);
    assert.equal(selected.length,1);
    assert.equal(selected[0].内容,agreement);
    assert.equal(selected[0].检索性质,match);
    const db=f.studio.db.db;
    assert(db.prepare('SELECT 1 FROM context_sources WHERE context_id=? AND source_key=?').get(mixed.requestContext.contextId,'M:'+saved.memoryId));
    await f.invoke('chat.send',{content:'阳台那株淡蓝色的小植物，遇上阴沉天气还要不要补水？'});
    assert.equal(labels(f.calls.at(-1))[0].检索性质,match);
    assert.match(f.calls.at(-1).messages[0].content,/单字或常用词重合不足以确认/);
    await f.invoke('chat.send',{content:'先前那件事是怎么说的？'});
    assert.equal(labels(f.calls.at(-1)).length,0);
    const row=f.studio.db.memories(f.roleId).find(m=>m.id===saved.memoryId);
    await f.invoke('memory.revise',{id:row.id,status:'retracted',expectedVersionId:row.version_id});
    await f.invoke('chat.send',{content:'给蓝雪花补水，我们当时是怎么商量的？'});
    assert(labels(f.calls.at(-1)).every(m=>m.内容!==agreement));
  } finally { f.close(); }
});

test('new retrieval guidance is confined to ordinary original private desktop chat',async()=>{
  const f=await fixture();
  try {
    const alternate=f.studio.db.memory.createLocal(f.roleId,{name:'合成另一个私聊'});
    f.studio.saveMemory({roleId:f.roleId,room:alternate.room,kind:'inference',content:'合成独立会话的铜铃约定。'});
    await f.invoke('chat.send',{room:alternate.room,content:'说说铜铃。'});
    assert.equal(labels(f.calls.at(-1))[0].检索性质,undefined);
    assert.doesNotMatch(f.calls.at(-1).messages[0].content,/近期补齐|请用户补一个主题/);
    f.studio.saveMemory({roleId:f.roleId,kind:'inference',content:'合成原会话的蓝雪花资料。'});
    await f.invoke('chat.send',{content:'这句用于合成记忆提议。',memoryCandidate:true});
    assert.equal(labels(f.calls.at(-1))[0].检索性质,undefined);
    assert.doesNotMatch(f.calls.at(-1).messages[0].content,/近期补齐|请用户补一个主题/);
  } finally { f.close(); }
});
