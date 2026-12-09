import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture,mockPages,manual,address,report} from './web-study-fixture.mjs';
import {publicPageUrl} from '../core/web-page.mjs';

test('a successful host read, source-only summary and explicitly saved note have separate durable evidence',async()=>{
  const f=await fixture({reply:async()=>({content:'手册说采用琥珀滤片 17 秒 [P2]。',tool_calls:[{function:{name:'memory.save',arguments:'{"content":"NO"}'}}]})});
  const net=mockPages(()=>({body:manual()}));
  try{
    f.studio.saveMemory({roleId:f.scope.roleId,room:'desktop',content:'PRIVATE_UNRELATED',kind:'inference'});
    const article=await f.call('web.read',{url:address});
    assert.equal(article.author,'测试编辑');assert.equal(article.paragraphs.length,3);
    assert.deepEqual(net.calls.http,[address]);assert.equal(f.bodies.length,0);
    assert.equal(article.note,null);assert.equal(article.summary,null);
    const args={readId:article.readId,expectedHash:article.textHash};
    const summarized=await f.call('web.summarize',args);
    assert.equal(f.bodies.length,1);const messages=f.bodies[0].messages;
    assert.equal(messages.length,2);assert.equal(messages[0].role,'system');assert.ok(!messages[0].content.includes('SIDE_EFFECT'));
    assert.ok(messages[1].content.includes('SIDE_EFFECT'));assert.ok(messages[1].content.includes('YUAN-7Q'));
    assert.doesNotMatch(JSON.stringify(messages),/HIDDEN_DECOY|doNotExecute|PRIVATE_UNRELATED/);
    assert.equal(summarized.note,null);
    const saving={...args,summaryTaskId:summarized.summary.taskId};
    const saved=await f.call('web.save',saving),again=await f.call('web.save',saving);
    assert.equal(again.note.id,saved.note.id);assert.equal(net.calls.http.length,1);assert.equal(f.bodies.length,1);
    const memory=f.studio.db.memories(f.scope.roleId).find(m=>m.id===saved.note.id);
    assert.equal(memory.claim.kind,'inference');assert.equal(memory.claim.origin,address);
    assert.deepEqual(memory.claim.reading.paragraphIds,['P2']);assert.equal(memory.claim.reading.requestId,summarized.summary.requestId);
    const db=f.studio.db.db;
    assert.equal(db.prepare("SELECT COUNT(*) n FROM task_attempts WHERE json_extract(transport_json,'$.action')='web_read'").get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM outbox_parts').get().n,0);
    assert.equal(f.studio.db.memories(f.roles[1].id).length,0);
    fs.writeFileSync(path.join(report,'learning-'+(process.versions.electron?'electron':'node')+'.json'),
      JSON.stringify({directory:f.directory,reads:net.calls.http,article,summarized,saved,memory,providerMessages:messages,
        attempts:db.prepare('SELECT kind,state,transport_json,evidence_json FROM task_attempts').all()},null,2));
  }finally{net.close();f.close();}
});
test('no model needed for reading; HTTP 410 and non-text replies cannot produce notes',async()=>{
  const f=await fixture({configure:false}),net=mockPages(url=>url.pathname==='/gone'?{status:410,body:'never use'}:url.pathname==='/image'?{headers:{'content-type':'image/png'}}:{body:manual()});
  try{
    const p=await f.call('web.read',{url:address});
    await assert.rejects(f.call('web.summarize',{readId:p.readId,expectedHash:p.textHash}),/配置模型/);
    await assert.rejects(f.call('web.read',{url:address.replace('/manual','/gone')}),/410/);
    await assert.rejects(f.call('web.read',{url:address.replace('/manual','/image')}),/HTML/);
    const list=await f.call('web.list');assert.equal(list.filter(r=>r.state==='completed').length,1);
    assert.equal(list.find(r=>r.status===410).state,'failed');assert.equal(f.bodies.length,0);
  }finally{net.close();f.close();}
});
test('tool and model limits independently block external work before submission',async()=>{
  const f=await fixture(),net=mockPages(()=>({body:manual()}));
  try{
    f.policy('tools',0);await assert.rejects(f.call('web.read',{url:address}),/网页.*工具次数/);
    assert.deepEqual(net.calls,{dns:[],connections:[],http:[]});
    f.policy('requests',0);const p=await f.call('web.read',{url:address});
    await assert.rejects(f.call('web.summarize',{readId:p.readId,expectedHash:p.textHash}),/请求次数/);
    assert.equal(f.bodies.length,0);assert.equal(net.calls.http.length,1);assert.equal((await f.call('web.view',{readId:p.readId})).note,null);
    assert.equal(f.studio.db.db.prepare('SELECT COUNT(*) n FROM memories').get().n,0);
  }finally{net.close();f.close();}
});
test('reads and derived notes are scoped, and replacing a read invalidates its prior summary and saved note',async()=>{
  let seconds=17;const f=await fixture(),net=mockPages(()=>({body:manual(seconds)}));
  try{
    const p=await f.call('web.read',{url:address}),a={readId:p.readId,expectedHash:p.textHash};
    const s=await f.call('web.summarize',a),saved=await f.call('web.save',{...a,summaryTaskId:s.summary.taskId});
    const other=f.studio.db.memory.createLocal(f.scope.roleId,{name:'另一个主题'}).room;
    for(const spoof of [{roleId:f.roles[1].id},{room:other}]){
      assert.deepEqual(await f.call('web.list',spoof),[]);
      for(const action of ['web.view','web.summarize','web.save','web.withdraw'])await assert.rejects(f.call(action,{...a,...spoof,summaryTaskId:s.summary.taskId}));
    }
    seconds=21;const next=await f.call('web.read',{replaces:p.readId,expectedHash:p.textHash});
    assert.ok(next.paragraphs[1].text.includes('21'));assert.equal((await f.call('web.view',a)).usable,false);
    assert.equal(f.studio.db.memory.memoryAvailable(f.scope.roleId,'desktop',saved.note.id),false);
    await assert.rejects(f.call('web.save',{...a,summaryTaskId:s.summary.taskId}));await assert.rejects(f.call('web.summarize',a));
    await f.call('web.withdraw',{readId:next.readId,expectedHash:next.textHash});
    assert.equal((await f.call('web.view',{readId:next.readId})).usable,false);
  }finally{net.close();f.close();}
});
test('a revoked pending summary is discarded before it can be adopted',async()=>{
  let release,started;const entered=new Promise(r=>started=r);
  const f=await fixture({reply:async()=>{started();await new Promise(r=>release=r);return {content:'无效或迟到 [P999]'};}});
  const net=mockPages(()=>({body:manual()}));
  try{
    const p=await f.call('web.read',{url:address}),a={readId:p.readId,expectedHash:p.textHash};
    const promise=f.call('web.summarize',a);await entered;
    await f.call('web.withdraw',a);release();await assert.rejects(promise);
    assert.equal((await f.call('web.view',a)).summary.messageId,null);
    assert.equal(f.studio.db.db.prepare("SELECT COUNT(*) n FROM messages WHERE speaker='assistant'").get().n,0);
  }finally{release?.();net.close();f.close();}
});
test('invalid citations do not create a summary message or note, and an explicit retry can succeed',async()=>{
  let valid=false;const f=await fixture({reply:async()=>({content:valid?'第二次摘要 [P2]。':'编造引用 [P999]。'})}),net=mockPages(()=>({body:manual()}));
  try{
    const p=await f.call('web.read',{url:address}),args={readId:p.readId,expectedHash:p.textHash};
    await assert.rejects(f.call('web.summarize',args),/段落引用/);
    const discarded=(await f.call('web.view',args)).summary;
    assert.equal(discarded.messageId,null);assert.equal(discarded.state,'failed');assert.equal(discarded.reason,'WEB_CITATIONS');
    assert.equal(f.studio.db.runtime.budget.snapshot().unknownReservations,0);assert.equal(f.studio.db.memories(f.scope.roleId).length,0);
    valid=true;const s=await f.call('web.summarize',args);assert.equal(s.summary.usable,true);assert.equal(f.bodies.length,2);
  }finally{net.close();f.close();}
});
test('each redirect has its own budgeted attempt and a receipt preserves both URLs',async()=>{
  const f=await fixture(),net=mockPages(url=>url.pathname==='/manual'?{status:301,headers:{location:'/final'}}:{body:manual()});
  try{
    const p=await f.call('web.read',{url:address});assert.equal(p.requestedUrl,address);assert.equal(p.finalUrl,address.replace('/manual','/final'));
    assert.equal(net.calls.http.length,2);
    const policy=f.studio.db.runtime.budget.policy();policy.limits.root.tools=1;f.studio.saveBudget(policy);
    await assert.rejects(f.call('web.read',{url:address}),/工具次数/);
    assert.equal(net.calls.http.length,3);assert.equal(net.calls.dns.length,3);
  }finally{net.close();f.close();}
});
test('recoverable reads survive a restart; an offline profile cannot initiate reading or summarizing',async()=>{
  const f=await fixture(),net=mockPages(()=>({body:manual()}));let reopened;
  try{
    const p=await f.call('web.read',{url:address}),args={readId:p.readId,expectedHash:p.textHash};f.close();
    const {Studio}=await import('../core/service.mjs'),{fakeVault}=await import('./fake-vault.mjs');
    const vault=fakeVault();reopened=new Studio({directory:f.directory,vault,model:()=>{throw Error('must not call');}});vault.bind(reopened.db);
    assert.equal(reopened.webStudy.view(f.scope.roleId,'desktop',p.readId).textHash,p.textHash);
    reopened.db.setSetting('offline.profile',{kind:'test'});
    await assert.rejects(reopened.webStudy.read({...f.scope,url:address}),/离线/);
    await assert.rejects(reopened.webStudy.summarize({...f.scope,...args}),/离线/);
    assert.equal(net.calls.http.length,1);
  }finally{net.close();if(reopened){reopened.shutdown();reopened.db.close();}else if(!f.studio.closed)f.close();}
});
test('cross-domain redirect rechecks DNS and budget, rejecting a mixed private answer before the second connection',async()=>{
  const f=await fixture(),net=mockPages(()=>({status:302,headers:{location:'https://next.reader.test/secret'}}));
  net.lookup(name=>name.startsWith('next')?[{address:'93.184.216.34',family:4},{address:'::ffff:127.0.0.1',family:6}]:[{address:'93.184.216.34',family:4}]);
  try{
    await assert.rejects(f.call('web.read',{url:address}),/非公网/);
    assert.equal(net.calls.dns.length,2);assert.equal(net.calls.connections.length,1);assert.deepEqual(net.calls.http,[address]);
    for(const u of ['file:///x','http://reader.test','https://user:pw@reader.test','https://127.0.0.1','https://[::1]','https://reader.test:8443/'])assert.throws(()=>publicPageUrl(u));
  }finally{net.close();f.close();}
});
test('actual HTTP write checks the current budget and pause after DNS/TLS has begun',async()=>{
  for(const mode of ['stop','budget']){
    const f=await fixture(),net=mockPages(()=>({body:manual()}));
    try{
      net.beforeTls(()=>mode==='stop'?f.studio.stopScope({type:'platform',id:'all'}):f.policy('tools',0));
      await assert.rejects(f.call('web.read',{url:address}));assert.equal(net.calls.connections.length,1);assert.equal(net.calls.http.length,0);
      assert.equal(f.studio.db.db.prepare("SELECT COUNT(*) n FROM content_sources WHERE kind='external'").get().n,0);
    }finally{net.close();f.close();}
  }
});
test('operator can withdraw an existing page while the platform is paused, with no additional network or model use',async()=>{
  const f=await fixture(),net=mockPages(()=>({body:manual()}));
  try{
    const p=await f.call('web.read',{url:address});
    f.studio.stopScope({type:'platform',id:'all'});
    const result=await f.call('web.withdraw',{readId:p.readId,expectedHash:p.textHash});
    assert.equal(result.usable,false);assert.equal(net.calls.http.length,1);assert.equal(f.bodies.length,0);
  }finally{net.close();f.close();}
});
test('withdrawing only a saved interpretation leaves its independently read paragraphs available for fresh interpretation',async()=>{
  const f=await fixture(),net=mockPages(()=>({body:manual()}));
  try{
    const p=await f.call('web.read',{url:address}),args={readId:p.readId,expectedHash:p.textHash};
    const s=await f.call('web.summarize',args),saved=await f.call('web.save',{...args,summaryTaskId:s.summary.taskId});
    const record=f.studio.db.memories(f.scope.roleId).find(m=>m.id===saved.note.id);
    f.studio.reviseMemory({roleId:f.scope.roleId,id:record.id,expectedVersionId:record.version_id,status:'retracted'});
    const prior=await f.call('web.view',args);
    assert.equal(prior.usable,true);assert.equal(prior.summary.usable,false);assert.equal(prior.note.usable,false);
    const fresh=await f.call('web.summarize',args);
    assert.equal(fresh.summary.usable,true);assert.notEqual(fresh.summary.taskId,s.summary.taskId);assert.equal(fresh.note,null);
    assert.equal(net.calls.http.length,1);assert.equal(f.bodies.length,2);
  }finally{net.close();f.close();}
});
test('an unknown provider outcome keeps its reservation and needs an explicitly bound new call',async()=>{
  let fail=true;const f=await fixture({reply:async()=>{if(fail)throw Error('synthetic connection lost after submit');return {content:'新一次整理 [P2]。'};}}),net=mockPages(()=>({body:manual()}));
  try{
    const p=await f.call('web.read',{url:address}),a={readId:p.readId,expectedHash:p.textHash};
    await assert.rejects(f.call('web.summarize',a));const prior=(await f.call('web.view',a)).summary;
    assert.equal(prior.state,'unknown');assert.equal(f.studio.db.runtime.budget.snapshot().unknownReservations,1);
    await assert.rejects(f.call('web.summarize',a),/未知/);assert.equal(f.bodies.length,1);
    fail=false;const s=await f.call('web.summarize',{...a,retryOf:prior.taskId,acknowledgeUnknown:true});
    assert.equal(s.summary.state,'completed');assert.equal(f.bodies.length,2);assert.equal(f.studio.db.runtime.budget.snapshot().unknownReservations,1);
  }finally{net.close();f.close();}
});
test('an unstarted summary is not automatically submitted after restart',async()=>{
  const f=await fixture(),net=mockPages(()=>({body:manual()}));let next;
  try{
    const p=await f.call('web.read',{url:address});
    f.studio.runner.schedule=()=>{throw Error('simulated process exit before dispatch');};
    await assert.rejects(f.call('web.summarize',{readId:p.readId,expectedHash:p.textHash}));
    assert.equal((await f.call('web.view',{readId:p.readId})).summary.state,'queued');f.close();
    const {Studio}=await import('../core/service.mjs'),{fakeVault}=await import('./fake-vault.mjs');const vault=fakeVault();let calls=0;
    next=new Studio({directory:f.directory,vault,model:()=>{calls++;throw Error('must not submit');}});vault.bind(next.db);await new Promise(r=>setImmediate(r));
    assert.equal(next.webStudy.view(f.scope.roleId,'desktop',p.readId).summary.state,'cancelled');assert.equal(calls,0);
  }finally{net.close();if(next){next.shutdown();next.db.close();}else if(!f.studio.closed)f.close();}
});
