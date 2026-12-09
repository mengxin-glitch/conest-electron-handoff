import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import child from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';

// This measures the app's own accepted chat path. The only model is a local fixture.
const root = fileURLToPath(new URL('..', import.meta.url));
const reportDir = path.join(root,'preview','core-iteration');
const sandbox = path.join(root,'profiles','verify');
const label = process.argv[2];
assert(/^(?:baseline|current|candidate)(?:-[1-9])?$/.test(label||''),'用 baseline、current 或 candidate 标记本次结果。');
for (const directory of [reportDir,sandbox]) {
  fs.mkdirSync(directory,{recursive:true});
  assert.equal(path.relative(directory,fs.realpathSync(directory)),'','验收目录需位于整合版内。');
}
const temp = fs.mkdtempSync(path.join(sandbox,'core-bench-'));
let blockedCalls=0;
const unavailable = () => {blockedCalls++;throw Error('合成基准只执行本地替身。');};
globalThis.fetch=unavailable;
globalThis.WebSocket=unavailable;
for (const protocol of [http,https]) protocol.get=protocol.request=unavailable;
net.connect=net.createConnection=net.Socket.prototype.connect=unavailable;
for (const method of ['exec','execFile','execFileSync','execSync','spawn','spawnSync','fork']) child[method]=unavailable;
syncBuiltinESMExports();

const {Studio}=await import('../app/core/service.mjs');
const {storyReceipt}=await import('../app/core/story-evidence.mjs');
const sha = text => createHash('sha256').update(text).digest('hex');
const digest = (...names) => Object.fromEntries(names.map(n=>[n,sha(fs.readFileSync(path.join(root,'app','core',n)))]));
const summarize = samples => {
  const sorted = [...samples].sort((a,b)=>a-b);
  const n=sorted.length;
  const round=x=>Number(x.toFixed(2));
  return {n,p50:round(n%2?sorted[n>>1]:(sorted[n/2-1]+sorted[n/2])/2),
    p95:round(sorted[Math.ceil(n*.95)-1]),total:round(samples.reduce((a,b)=>a+b,0))};
};
function metric() {
  return {calls:0,ms:0};
}
function instrument(instance,key,stats) {
  const original=instance[key];
  instance[key]=function(...args) {
    const start=performance.now();stats.calls++;
    try { return original.apply(this,args); }
    finally { stats.ms+=performance.now()-start; }
  };
}
function measure(s) {
  const stats = {preparedStatements:0,distinctStatements:0,build:metric(),validationRoots:metric(),withdrawalSync:metric()};
  const names = new Set();
  const prepare=s.db.db.prepare;
  s.db.db.prepare=function(sql){stats.preparedStatements++;names.add(sql);return prepare.call(this,sql);};
  instrument(s.db.memory,'_buildContext',stats.build);
  instrument(s.db.memory,'_checkedContext',stats.validationRoots);
  instrument(s.db.withdrawals,'synchronize',stats.withdrawalSync);
  return () => ({...stats,distinctStatements:names.size});
}
function close(s) {
  s.shutdown();
  try { s.db.close(); }
  finally { s.db.executionLock.close(); }
}
const vault=Object.freeze({get:unavailable});
const PLAN={title:'合成记录里的灯',steps:['先保留开头','续一小段并另存']};
let modelCalls=0;
function model({messages,beforeSubmit}) {
  modelCalls++;
  beforeSubmit();
  const n=Number(messages.at(-1).content.match(/\bBENCH_(\d+)\b/)?.[1]);
  assert(n>0);
  if(n>1)assert(messages[0].content.includes(`灯光标记-${String(n-1).padStart(2,'0')}。`),'续稿缺了上一稿实文');
  return {answer:JSON.stringify({format:'conest-story-v1',reply:'我保留上一次写的开头。',decision:'continue',
    reason:'按已确认的计划继续。',plan:n===1?PLAN:null,draft:`灯光标记-${String(n).padStart(2,'0')}。`,remember:true}),
    usage:{prompt_tokens:6,completion_tokens:4}};
}

async function storyScenario() {
  const directory=path.join(temp,'story');
  let s=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model,connectorFactory:unavailable});
  let open=true;
  const turns=[];
  let reopenMs=0;
  const traces=[];
  const capture=()=>{const read=measure(s);traces.push(read);};
  try {
    const role=s.saveRole({name:'合成小鲸鱼',persona:'只使用已确认的私人来源。',dailyLimit:1000000});
    await s.saveModel({roleId:role.id,baseUrl:'http://127.0.0.1:9/v1',model:'bench-fixture',authMode:'none',maxOutputTokens:2048});
    s.story.start({roleId:role.id,allowMemory:true,expectedVersion:0,expectedStoryId:null});
    const scene=s.db.db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop'").get(role.id).id;
    const startWork=s.story.view({roleId:role.id}).work.id;
    capture();
    for(let i=1;i<=32;i++) {
      const a=performance.now();
      await s.chat({roleId:role.id,content:`请保存这一小段的续稿 BENCH_${i}`});
      turns.push(performance.now()-a);
      if(i===16) {
        const b=performance.now();
        close(s);open=false;
        s=new Studio({directory,vault,autoEnrollNewWithdrawals:true,model,connectorFactory:unavailable});open=true;
        assert.equal(s.story.view({roleId:role.id}).work.id,startWork);
        assert.equal(s.story.view({roleId:role.id}).work.draftCount,16);
        assert.equal(s.db.db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop'").get(role.id).id,scene);
        reopenMs=Number((performance.now()-b).toFixed(2));
        capture();
      }
    }
    const view=s.story.view({roleId:role.id});
    const final=storyReceipt(s.db.db,view.work.lastTurnId);
    const drafts=s.db.db.prepare("SELECT content FROM messages WHERE role_id=? AND source='story-draft' ORDER BY rowid").all(role.id);
    assert.equal(drafts.length,32);
    assert.equal(s.db.memory.listMemories(role.id,'desktop').length,32);
    assert.equal(modelCalls,32);
    const digestBefore=sha(JSON.stringify(drafts.map(d=>d.content)));
    const hot=[];
    const turnStats=traces.map(read=>read());
    const latestValidationStats=measure(s);
    for(let i=0;i<8;i++) {
      const a=performance.now();
      s.db.memory.assertContext(final.task.context_id,{roleId:role.id,room:'desktop'});
      hot.push(performance.now()-a);
    }
    // Snapshot the counters before probing withdrawal across two validation calls.
    const validStats=latestValidationStats();
    s.db.memory.retractSource(role.id,'desktop',final.event.input.sourceId);
    assert.throws(()=>s.db.memory.assertContext(final.task.context_id,{roleId:role.id,room:'desktop'}),{code:'CONTEXT_INVALIDATED'});
    return {turns:summarize(turns),early:summarize(turns.slice(0,8)),late:summarize(turns.slice(-8)),
      reopenMs,repeatValidation:summarize(hot),draftCount:32,draftDigest:digestBefore,validationAfterWithdrawal:'denied',turnStats,validStats};
  } finally {if(open)close(s);}
}

function recallScenario() {
  const s=new Studio({directory:path.join(temp,'recall'),vault,autoEnrollNewWithdrawals:true,model,connectorFactory:unavailable});
  try {
    const whale=s.saveRole({name:'合成召回',persona:'合成角色设定'});
    const other=s.saveRole({name:'旁边伙伴',persona:'另一人的设定'});
    const target='蓝玻璃邮筒下雨就封存，只在晴天打开 0987。';
    const memoryCount=420;
    const wrongRole='蓝玻璃邮筒只在晚上打开 0765。';
    const otherConversation='蓝玻璃邮筒只接绿色卡片 0432。';
    const realNow = Date.now;
    let seedTime = 1_700_000_000_000;
    s.db.db.exec('BEGIN IMMEDIATE');
    try {
      Date.now = () => seedTime++;
      s.saveMemory({roleId:other.id,kind:'inference',content:wrongRole});
      const separate=s.db.memory.createLocal(whale.id,{name:'另一条私聊'});
      s.saveMemory({roleId:whale.id,room:separate.room,kind:'inference',content:otherConversation});
      s.saveMemory({roleId:whale.id,kind:'inference',content:target});
      for(let i=1;i<memoryCount;i++)s.saveMemory({roleId:whale.id,kind:'inference',content:`序号 ${i} 的合成微型记录，记录内容只用于本机基准。`});
      s.db.db.exec('COMMIT');
    } catch(error){s.db.db.exec('ROLLBACK');throw error;}
    finally { Date.now = realNow; }
    const inputId=s.db.addMessage(whale.id,'desktop','user','还记得蓝玻璃邮筒的约定吗？');
    const read=measure(s);
    const speeds=[],valid=[];
    let context;
    for(let i=0;i<18;i++) {
      let a=performance.now();
      context=s.db.memory.buildContext(whale.id,'desktop',{inputId,markRecall:true});
      speeds.push(performance.now()-a);
      a=performance.now();
      s.db.memory.assertContext(context.id,{roleId:whale.id,room:'desktop'});
      valid.push(performance.now()-a);
      assert.equal(context.recall.eligible,memoryCount);
      assert.equal(context.memories[0].content,target);
      assert(context.memories.every(row=>row.content!==wrongRole&&row.content!==otherConversation));
    }
    return {memoryCount,build:summarize(speeds),validate:summarize(valid),sourceScoped:true,
      selectedDigest:sha(JSON.stringify(context.memories.map(m=>m.content))),counters:read()};
  } finally { close(s); }
}

try {
  const story=await storyScenario();
  const recall=recallScenario();
  assert.equal(blockedCalls,0);
  const result={label,node:process.versions.node,electron:process.versions.electron||null,
    timings:'elapsed milliseconds, fixed synthetic work, local model stub',
    changedSourceHashes:digest('memory-store.mjs','turn-order.mjs','memory-recall.mjs'),blockedCalls,story,recall};
  fs.writeFileSync(path.join(reportDir,label+'.json'),JSON.stringify(result,null,2)+'\n','utf8');
  console.log(JSON.stringify(result,null,2));
} finally { fs.rmSync(temp,{recursive:true,force:true}); }
