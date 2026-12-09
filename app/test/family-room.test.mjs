import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Studio} from '../core/service.mjs';
import {complete} from '../core/model.mjs';
import {fakeVault} from './fake-vault.mjs';
import {MANUAL_RESOURCE_POLICY} from '../core/budget.mjs';
import {readFamilyAnswer} from '../core/family-policy.mjs';

const report=makeTestTempDir('conest-family-room-');
fs.mkdirSync(report,{recursive:true});
function fixture(reply,dir=fs.mkdtempSync(path.join(report,'room-'))){
  const vault=fakeVault(),calls=[];let network=0;
  const s=new Studio({directory:dir,vault,autoEnrollNewWithdrawals:true,connectorFactory:()=>{network++;throw Error('unexpected QQ connection');},
    model:request=>complete({...request,fetchImpl:async(url,options)=>{
      const body=JSON.parse(options.body),roleId=request.requestContext.roleId;calls.push({roleId,body,url});
      const answer=await reply?.({body,roleId,s,calls});
      return new Response(JSON.stringify({choices:[{message:{content:answer||'{"say":"聊到这儿。","next":null}'}}],usage:{prompt_tokens:5,completion_tokens:3}}));
    }})});
  vault.bind(s.db);
  const prep=async()=>{const r=s.family.ensure();for(const member of r.members)await s.saveModel({roleId:member.id,baseUrl:'https://example.invalid/v1',model:'model-'+member.key,authMode:'none'});return r;};
  const send=async(params={})=>{const mode=params.mode||'preview',v=s.family.view(mode),grant=Object.fromEntries(v.members.map(m=>[m.id,m.configId]));
    const accepted=s.family.start({mode,requestId:randomUUID(),content:'今天下雨，还要出门散步吗？',limit:3,expectedModels:mode==='model'?grant:null,...params});
    const round=s.family.active;await round?.done;return {accepted,room:s.family.view(mode)};};
  return {s,dir,calls,network:()=>network,prep,send,close(){s.shutdown();s.db.close();}};
}
test('fresh room reuses unambiguous roles, survives restart and gives three public turns with no QQ or model',async()=>{
  const f=fixture();let next;
  try{const old=f.s.saveRole({name:'GPT妈妈',persona:'PRIVATE_KEEP'});const config=f.s.family.ensure();assert.equal(config.members[0].id,old.id);
    assert.deepEqual(f.s.family.ensure(),config);assert.equal(f.s.db.roles().length,3);
    const {room}=await f.send({targetKey:'mom'});assert.equal(room.posts.length,4);assert.equal(room.busy,false);
    assert.deepEqual(room.posts.map(p=>p.actorLabel),['你','GPT妈妈','龙娘','大肥鱼']);assert.equal(room.posts[3].replyTo,'龙娘');
    assert.match(room.posts[3].body,/屋檐/);assert.equal(f.calls.length+f.network(),0);
    assert.equal(f.s.db.db.prepare('SELECT count(*) n FROM budget_reservations').get().n,0);
    f.close();next=fixture(null,f.dir);assert.deepEqual(next.s.family.view('preview').posts.map(p=>p.id),room.posts.map(p=>p.id));
    assert.deepEqual(next.s.family.view('model').posts,[]);assert.equal(next.s.family.record().preview,config.preview);
  }finally{if(next)next.close();else if(!f.s.closed)f.close();}
});
test('a real serialized model prompt receives the prior speaker’s new words and selects or stops without human input',async()=>{
  const f=fixture(({s,roleId,body,calls})=>{
    const seat=s.family.record().members.find(m=>m.id===roleId).key,payload=JSON.stringify(body.messages);
    assert.doesNotMatch(payload,/FAMILY_PRIVATE|LOCAL_ONLY_PREVIEW/);
    if(calls.length===1){assert.equal(seat,'mom');return '{"say":"龙娘，我给窗边的纸条写上青枣-731，你想放在哪里？","next":"dragon"}';}
    if(calls.length===2){assert.equal(seat,'dragon');assert.match(payload,/青枣-731/);assert.match(payload,/GPT 妈妈/);return '{"say":"我接妈妈的青枣-731，再添个银扣-542挂在窗钩上。","next":"fish"}';}
    assert.equal(seat,'fish');assert.match(payload,/银扣-542/);assert.match(payload,/龙娘/);return '{"say":"银扣挂窗钩，这个位置我记住了。","next":null}';
  });
  try{const data=await f.prep();f.s.db.addMessage(data.members[0].id,'desktop','user','FAMILY_PRIVATE');
    await f.send({content:'LOCAL_ONLY_PREVIEW',limit:1});
    const {room}=await f.send({mode:'model',content:'@GPT 妈妈，周末在窗边留个记号怎么样？'});
    assert.equal(f.calls.length,3);assert.equal(room.posts.length,4);assert.equal(f.network(),0);
    const tasks=f.s.db.db.prepare("SELECT t.id,t.root_id,t.parent_id,t.state FROM runtime_tasks t WHERE t.scene_id=? ORDER BY (SELECT sequence FROM runtime_order WHERE task_id=t.id)").all(data.model);
    assert.equal(new Set(tasks.map(t=>t.root_id)).size,1);assert.ok(tasks.every(r=>r.state==='completed'));
    assert.equal(tasks[1].parent_id,tasks[0].id);assert.equal(tasks[2].parent_id,tasks[1].id);
    const stats=f.s.db.db.prepare("SELECT count(*) n FROM task_attempts WHERE kind='model' AND state='succeeded'").get().n;assert.equal(stats,3);
    fs.writeFileSync(path.join(report,'causal-'+(process.versions.electron?'electron':'node')+'.json'),JSON.stringify({speakers:room.posts.map(p=>p.actorLabel),posts:room.posts.map(p=>p.body),actualPayloads:f.calls.map(c=>c.body.messages),root:tasks[0].root_id,requests:stats,realQq:0,realPaid:0},null,2));
  }finally{f.close();}
});
test('a named speaker can finish after one reply, and a farewell closes the round even if another role is suggested',async()=>{
  const f=fixture(({calls})=>JSON.stringify({say:'今天就先聊到这里吧。',next:calls.length===1?null:'dragon'}));try{
    await f.prep();await f.send({mode:'model',targetKey:'fish',limit:3});assert.equal(f.calls.length,1);assert.equal(f.s.family.view('model').posts.at(-1).actorLabel,'大肥鱼');
    await f.send({mode:'model',targetKey:'mom',content:'大家晚安'});assert.equal(f.calls.length,2);
    assert.equal(readFamilyAnswer('普通的一句，不接着聊。',[]).next,null);assert.equal(readFamilyAnswer('{"say":"好。","next":"unknown"}',[]).next,null);
  }finally{f.close();}
});
test('setting the contact default budget preserves three-speaker household conversations',async()=>{
  const order=['mom','dragon','fish'];
  let startFirstCall,releaseFirstCall;
  const firstCallStarted=new Promise(resolve=>{startFirstCall=resolve;});
  const firstCallGate=new Promise(resolve=>{releaseFirstCall=resolve;});
  const f=fixture(async({roleId,s,calls})=>{
    const index=(calls.length-1)%order.length,seat=s.family.record().members.find(member=>member.id===roleId).key;
    assert.equal(seat,order[index]);
    if(calls.length===1){startFirstCall();await firstCallGate;}
    return JSON.stringify({say:'第'+(index+1)+'位伙伴接上了。',next:order[index+1]||null});
  });
  let firstRound;
  try{
    const family=await f.prep(),send=async content=>{
      const expectedModels=Object.fromEntries(f.s.family.view('model').members.map(member=>[member.id,member.configId]));
      const accepted=f.s.family.start({mode:'model',requestId:randomUUID(),targetKey:'mom',content,limit:3,expectedModels});
      return {accepted,round:f.s.family.active};
    };
    const existing=await send('设置限额前聊聊小屋');
    firstRound=existing.round;
    await firstCallStarted;
    f.s.contacts.configureManualBudget({roleId:family.members[0].id,expectedBudgetId:null});
    assert.equal(f.s.db.runtime.budget.current().config.automatic,false);
    releaseFirstCall();
    await firstRound.done;
    assert.equal(f.s.family.view('model').posts.length,4);
    const next=await send('设置限额后继续聊小屋');
    await next.round.done;
    const posts=f.s.family.view('model').posts;
    assert.equal(posts.length,8);
    assert.deepEqual(posts.slice(-3).map(post=>post.actorLabel),['GPT 妈妈','龙娘','大肥鱼']);
    assert.equal(f.calls.length,6);
    assert.equal(f.s.db.runtime.budget.current().config.limits.root.requests,1);
    assert.equal(f.s.db.runtime.budget.rootSnapshot().limits.requests,1);
  }finally{f.close();}
});
test('a deliberately configured one-request root cap wins over three seats and a user-selected one-turn cap wins over suggestions',async()=>{
  const f=fixture(()=>JSON.stringify({say:'这是我的想法。',next:'dragon'}));try{
    await f.prep();const p=structuredClone(MANUAL_RESOURCE_POLICY);f.s.saveBudget(p);
    const a=await f.send({mode:'model',targetKey:'mom'});assert.equal(f.calls.length,1);assert.equal(a.room.posts.length,2);assert.match(a.room.outcome,/限额/);
    await f.send({mode:'model',targetKey:'mom',limit:1});assert.equal(f.calls.length,2);
  }finally{f.close();}
});
test('interrupting a submitted turn discards its late response and the new owner topic takes over',async()=>{
  let entered,release;const sent=new Promise(r=>{entered=r;}),hold=new Promise(r=>{release=r;});
  const f=fixture(async({calls})=>{if(calls.length===1){entered();await hold;return '{"say":"LATE_SHOULD_NOT_APPEAR","next":"dragon"}';}return '{"say":"收到新话题。","next":null}';});
  try{await f.prep();const original=f.send({mode:'model',targetKey:'mom'});await sent;
    const newer=f.send({mode:'model',targetKey:'fish',limit:1,content:'换个话题，我们聊晚饭。'});release();await Promise.all([original,newer]);
    const room=f.s.family.view('model');assert.equal(f.calls.length,2);assert.equal(room.posts.at(-1).body,'收到新话题。');assert.ok(room.posts.every(p=>!p.body.includes('LATE_SHOULD_NOT_APPEAR')));
    assert.equal(room.busy,false);
  }finally{release();f.close();}
});
test('local stop, duplicate input and closed profile never create an unrequested follow-up',async()=>{
  const f=fixture();try{
    f.s.family.ensure();const args={mode:'preview',content:'试聊',requestId:randomUUID(),limit:3};
    const first=f.s.family.start(args),round=f.s.family.active;assert.equal(f.s.family.start(args).id,first.id);
    f.s.family.stop();await round.done;assert.equal(f.s.family.view('preview').posts.length,1);assert.equal(f.calls.length,0);
    assert.throws(()=>f.s.family.start({...args,content:'不同'}));
    f.s.db.setSetting('p0.restoreIsolation',{isolated:true});assert.throws(()=>f.s.family.start({...args,requestId:randomUUID()}));assert.equal(f.s.family.view('preview').posts.length,1);
  }finally{f.close();}
});
test('a naming request gets actual names and an either-or question can settle before the three-speaker cap',async()=>{
  const f=fixture();try{
    f.s.family.ensure();let result=await f.send({content:'窗边那盆薄荷冒了两片叶子，大家想给它取什么名字？',targetKey:'mom'});
    assert.match(result.room.posts[1].body,/「双叶」/);assert.match(result.room.posts[2].body,/「双叶」.*「青铃」/);assert.match(result.room.posts[3].body,/「青铃」/);
    assert.doesNotMatch(result.room.posts.map(p=>p.body).join(' '),/先在窗边等一会儿/);
    result=await f.send({content:'晚饭吃面还是喝粥？',targetKey:'dragon'});assert.equal(result.room.posts.length,7);
    assert.match(result.room.posts.at(-1).body,/「喝粥」/);assert.equal(f.calls.length,0);
  }finally{f.close();}
});
test('duplicate names require an owner choice before setup and cannot create partial family rooms',()=>{
  const f=fixture();try{
    const a=f.s.saveRole({name:'旧档甲'});const second=f.s.saveRole({name:'旧档乙'});
    // Older imported rows may share a display name even though the current editor rejects new duplicates.
    f.s.db.db.prepare('UPDATE roles SET name=? WHERE id IN (?,?)').run('龙娘',a.id,second.id);assert.throws(()=>f.s.family.ensure(),/同名/);
    assert.equal(f.s.db.roles().length,2);assert.equal(f.s.db.groups.list().length,0);
    const created=f.s.family.ensure({dragon:second.id});assert.equal(created.members[1].id,second.id);assert.equal(f.s.db.groups.list().length,2);
  }finally{f.close();}
});
test('a typed request for silence stops without an extra model charge and preview cannot use a generic direct group route',async()=>{
  const f=fixture();try{
    const data=await f.prep();const result=await f.send({mode:'model',content:'不用再回复了。'});assert.equal(result.room.posts.length,1);assert.equal(f.calls.length,0);
    assert.throws(()=>f.s.db.groups.accept({sceneId:data.preview,content:'请到模型端'}),/家庭客厅/);
    assert.equal(f.s.db.db.prepare('SELECT count(*) n FROM model_requests').get().n,0);
  }finally{f.close();}
});
test('a typed stop cancels the active second speaker despite a paused addressee or stale role and model fields',async()=>{
  for(const invalidTarget of [false,true]){
    let release,entered;
    const held=new Promise(resolve=>{release=resolve;}),secondSubmitted=new Promise(resolve=>{entered=resolve;});
    const f=fixture(async({calls})=>{
      if(calls.length===1)return '{"say":"龙娘接着说吧。","next":"dragon"}';
      entered();await held;return '{"say":"迟到的第二句","next":"fish"}';
    });
    try{
      const data=await f.prep(),mom=data.members[0].id;
      const original=f.send({mode:'model',targetKey:'mom'});await secondSubmitted;
      f.s.stopScope({type:'role',id:mom});
      const args={mode:'model',content:invalidTarget?'@GPT 妈妈，先停一下':'先停一下',requestId:randomUUID(),
        targetKey:invalidTarget?'removed-seat':'mom',targetRoleId:invalidTarget?'old-role-id':mom,expectedModels:{}};
      const stop=f.s.family.start(args);
      assert.equal(f.s.family.view('model').busy,false);
      assert.equal(f.s.family.start({...args,targetKey:null,targetRoleId:null}).id,stop.id);
      release();await original;
      assert.equal(f.calls.length,2);assert.equal(f.s.family.view('model').posts.at(-1).body,args.content);
      assert.equal(f.s.family.view('model').posts.length,3);
    }finally{release();f.close();}
  }
});
