import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import sharp from 'sharp';
import {Studio} from '../core/service.mjs';
import {complete} from '../core/model.mjs';
import {MANUAL_RESOURCE_POLICY} from '../core/budget.mjs';
import {createCommandDispatcher} from '../desktop/commands.mjs';
import {fakeVault} from './fake-vault.mjs';

const fixtures=fileURLToPath(new URL('./fixtures/media-cards/',import.meta.url));
const report=fs.mkdtempSync(path.join(os.tmpdir(),'conest-media-input-'));
const cases=fs.mkdtempSync(path.join(report,'input-'));
const ffmpeg=process.env.CONEST_FFMPEG_PATH||'ffmpeg';
const card=fs.readFileSync(path.join(fixtures,'blue-card.png'));
const hash=b=>createHash('sha256').update(b).digest('hex');
const evidence=[];

async function fixture() {
  const home=fs.mkdtempSync(path.join(cases,'case-')),requests=[];
  const vault=fakeVault();
  const studio=new Studio({directory:path.join(home,'library'),vault,autoEnrollNewWithdrawals:true,
    model:r=>complete({...r,fetchImpl:async(_url,options)=>{
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({choices:[{message:{content:'合成回执'}}],usage:{prompt_tokens:2,completion_tokens:1}}));
    }}),connectorFactory:()=>{throw Error('unexpected physical connection');}});
  vault.bind(studio.db);
  const role=studio.saveRole({name:'合成伙伴'});
  const config={baseUrl:'https://example.invalid/v1',model:'synthetic-text',visionModel:'synthetic-vision',authMode:'none',ffmpeg};
  await studio.saveModel({roleId:role.id,...config});
  let selected;
  const dispatch=createCommandDispatcher({studio,window:null,dialog:{showOpenDialog:async()=>({canceled:false,filePaths:[selected]})}});
  return {home,studio,role,config,requests,dispatch,choose(file){selected=file;return dispatch('image.choose',{roleId:role.id,room:'desktop'});},
    send(ids){return dispatch('chat.send',{roleId:role.id,room:'desktop',content:'请看附图',attachments:ids});},
    close(){studio.shutdown();studio.db.close();}};
}
const lastParts=f=>f.requests.at(-1).messages.at(-1).content;
function visuals(parts){
  return parts.flatMap((p,i)=>p.type==='image_url'?[{label:parts[i-1].text,bytes:Buffer.from(p.image_url.url.split(',')[1],'base64')}]:[]);
}
for(const format of ['png','jpeg','webp'])test('a complete '+format+' reaches the vision route byte for byte',async()=>{
  const f=await fixture();
  try {
    const bytes=format==='png'?card:await sharp(card).toFormat(format).toBuffer();
    const file=path.join(f.home,'input.'+format);fs.writeFileSync(file,bytes);
    const chosen=await f.choose(file);assert.ok(chosen.ok,chosen.error);
    const sent=await f.send(chosen.value.map(a=>a.id));assert.ok(sent.ok,sent.error);
    assert.equal(f.requests[0].model,'synthetic-vision');
    assert.deepEqual(visuals(lastParts(f))[0].bytes,bytes);
    evidence.push({case:'valid-'+format,model:f.requests[0].model,sha256:hash(bytes)});
  } finally {f.close();}
});
test('corrupt static pictures fail both the chooser and the send boundary before a provider submission',async()=>{
  const f=await fixture();
  try {
    for(const format of ['png','jpeg','webp']){
      const bytes=await sharp(card).toFormat(format).toBuffer(),file=path.join(f.home,'bad.'+format);
      const bad=bytes.subarray(0,Math.floor(bytes.length/2));fs.writeFileSync(file,bad);
      const chosen=await f.choose(file);assert.equal(chosen.ok,false);assert.match(chosen.error,/重新保存|解码/);
      await assert.rejects(f.studio.chat({roleId:f.role.id,content:'bad',images:[{buffer:bad}]}),/重新保存|解码/);
    }
    assert.equal((await f.choose(path.join(fixtures,'header-only.png'))).ok,false);
    assert.equal(f.requests.length,0);
    assert.equal(f.studio.db.db.prepare("SELECT COUNT(*) n FROM usage").get().n,0);
    evidence.push({case:'corrupt-static',providerCalls:0,usageRows:0});
  } finally {f.close();}
});
for(const name of ['four-even','four-uneven','nine-uneven'])test('actual outbound GIF contact sheet preserves sampled order: '+name,async()=>{
  const f=await fixture();
  try {
    const chosen=await f.choose(path.join(fixtures,name+'.gif'));assert.ok(chosen.ok);
    const sent=await f.send(chosen.value.map(a=>a.id));assert.ok(sent.ok,sent.error);
    const [{label,bytes}]=visuals(lastParts(f));
    const {data,info}=await sharp(bytes).removeAlpha().raw().toBuffer({resolveWithObject:true});
    const colors=name==='nine-uneven'?Array.from({length:9},(_,i)=>[16+i*24,60,230-i*24]):
      [[210,32,42],[27,155,66],[33,80,220],[235,170,22]];
    const ids=[];
    for(let y=150;y<info.height;y+=294)for(let x=198;x<info.width;x+=390){
      const pos=(y*info.width+x)*info.channels;
      const id=colors.findIndex(c=>c.every((v,i)=>Math.abs(v-data[pos+i])<10));
      if(id>=0)ids.push(id);
    }
    const starts=name==='nine-uneven'?[0,.1,1,1.02,1.04,1.34,1.36,1.38,2.38]:
      name==='four-even'?[0,.1,.2,.3]:[0,.1,.9,1.2];
    if(colors.length===4)assert.deepEqual(ids,[0,1,2,3]);
    else {assert.equal(ids.length,6);assert.equal(ids[0],0);assert.equal(ids.at(-1),8);assert.deepEqual(ids,[...new Set(ids)].sort((a,b)=>a-b));}
    assert.ok(label.includes(ids.map(i=>starts[i].toFixed(2)+'秒').join('、')),label);
    fs.writeFileSync(path.join(cases,name+'-outbound.png'),bytes);
    evidence.push({case:name,frameIndices:ids.map(i=>i+1),label,providerCalls:f.requests.length,sha256:hash(bytes)});
  } finally {f.close();}
});

async function incoming(f,records,{budget=3,responseBytes=card}={}) {
  const originalLookup=dns.lookup,originalGet=https.get;
  const policy=structuredClone(MANUAL_RESOURCE_POLICY);policy.automatic=true;policy.limits.request.images=budget;
  f.studio.db.runtime.budget.save(policy);
  const accountId=f.studio.db.saveAccount({roleId:f.role.id,selfId:'55555',owners:'12345',replyEnabled:true,wsUrl:'ws://127.0.0.1:1'});
  const account=f.studio.db.accounts().find(a=>a.id===accountId);
  let reads=0,sends=0;
  dns.lookup=async hostname=>{assert.equal(hostname,'synthetic.qpic.cn');return [{family:4,address:'203.0.113.8'}];};
  https.get=(url,_options,callback)=>{
    assert.equal(url.hostname,'synthetic.qpic.cn');reads++;
    const request=new EventEmitter();request.setTimeout=()=>request;
    queueMicrotask(()=>{const response=Readable.from([url.pathname==='/bad'?card.subarray(0,8):responseBytes]);response.statusCode=200;callback(response);});
    return request;
  };
  const conn={status:'connected',generation:1,verifiedGeneration:1,login:{id:'55555',generation:1},stop(){},async call(action,args,_timeout,{beforeSend}){
    beforeSend();if(action==='get_forward_msg')return {messages:records[args.id]};
    assert.equal(action,'send_private_msg');return {message_id:String(++sends)};
  }};
  f.studio.connections.set(accountId,conn);
  try {
    await f.studio.incoming(account,conn,{self_id:55555,user_id:12345,message_type:'private',message_id:101,
      message:[{type:'text',data:{text:'请核对这份转发。'}},{type:'forward',data:{id:'first'}}]});
    return {reads,sends};
  } finally { dns.lookup=originalLookup;https.get=originalGet; }
}
const picture=kind=>({type:'image',data:{url:kind==='missing'?'file:///not-readable':'https://synthetic.qpic.cn/'+kind}});
const line=text=>({type:'text',data:{text}});
for(const [label,first,second,expected,failed,budget] of [
  ['A succeeds','blue','missing','甲','乙',3],['B succeeds','missing','blue','乙','甲',3],
  ['one image budget','blue','blue','甲','乙',1],['corrupt A and valid B GIF','bad','blue','乙','甲',3]
])test('quoted image identity survives download, decoding, budget and model serialization: '+label,async()=>{
  const f=await fixture();
  try {
    const gif=first==='bad';
    const result=await incoming(f,{first:[{sender:{nickname:'甲'},content:[picture(first)]},{sender:{nickname:'乙'},content:[picture(second)]}]},
      {budget,responseBytes:gif?fs.readFileSync(path.join(fixtures,'four-uneven.gif')):card});
    assert.equal(result.sends,1);assert.equal(result.reads,gif?2:1);assert.equal(f.requests.length,1);
    const parts=lastParts(f),text=parts[0].text,images=visuals(parts),valid=expected==='甲'?1:2,invalid=valid===1?2:1;
    const token=n=>'转发1·节点'+n+'·图1';
    assert.ok(text.includes('甲：['+token(1)+']')&&text.includes('乙：['+token(2)+']'));
    assert.ok(text.includes(token(invalid)+' · '+failed+'：'+(budget===1?'本轮图片上限':gif?'未能读取画面':'附图获取失败')),text);
    assert.equal(images.length,1);assert.ok(images[0].label.startsWith(token(valid)+' · '+expected+'\n'),images[0].label);
    if(gif)assert.match(images[0].label,/全部4帧/);else assert.deepEqual(images[0].bytes,card);
    const saved=f.studio.db.db.prepare("SELECT content FROM messages WHERE speaker='user' AND source='qq'").get().content;
    assert.equal(saved,text);
    evidence.push({case:label,text,imageLabel:images[0].label,sha256:hash(images[0].bytes),...result});
  } finally {f.close();}
});
test('a completely corrupt quoted image records its source and makes zero model or send attempts',async()=>{
  const f=await fixture();
  try {
    await assert.rejects(incoming(f,{first:[{sender:{nickname:'甲'},content:[picture('bad')]}]}),/解码/);
    assert.equal(f.requests.length,0);
    const msg=f.studio.db.db.prepare("SELECT content FROM messages WHERE source='qq'").get();
    assert.match(msg.content,/转发1·节点1·图1 · 甲：未能读取画面/);
    assert.equal(f.studio.db.db.prepare('SELECT COUNT(*) n FROM outbox_parts').get().n,0);
  } finally {f.close();}
});
test('nested names and ID fallback survive in the actual request; 81st node is explicitly omitted',async()=>{
  const f=await fixture();
  try {
    const nodes=[{type:'node',data:{name:'小棠',uin:'33333',content:[line('第一句')]}},
      {sender:{card:'群名片乙',nickname:'乙'},content:[{type:'forward',data:{id:'nested'}}]}];
    for(let i=0;i<79;i++)nodes.push({sender:{user_id:24680},message:[line('短句'+i+'。')]});
    await incoming(f,{first:nodes,nested:[{sender:{nickname:'丙'},message:[line('第三人')]}]});
    const text=lastParts(f);
    assert.ok(text.includes('引用资料')&&text.includes('小棠：第一句')&&text.includes('丙：第三人')&&text.includes('QQ 24680：短句0。'));
    assert.ok(text.indexOf('群名片乙')<text.indexOf('丙：第三人'));
    assert.match(text,/超过读取范围/);assert.ok(!text.includes('短句78。'));
    evidence.push({case:'forward-names-and-limit',text});
  } finally {f.close();}
});
test('character limits preserve a visible omission marker in the provider and owner records',async()=>{
  const f=await fixture();
  try {
    await incoming(f,{first:[{sender:{name:'甲'},content:[line('X'.repeat(14000)+'未读尾部')]}]});
    const text=lastParts(f);
    assert.ok(text.length<=10000&&text.includes('超过读取范围')&&!text.includes('未读尾部'));
    assert.equal(f.studio.db.db.prepare("SELECT content FROM messages WHERE source='qq'").get().content,text);
  } finally {f.close();}
});
for(const ext of ['png','webp'])test('animated '+ext+' requests GIF conversion instead of submitting its default frame',async()=>{
  const f=await fixture();
  try {
    const file=path.join(fixtures,'animated.'+ext),chosen=await f.choose(file);
    assert.equal(chosen.ok,false);assert.match(chosen.error,/转为 GIF/);
    await assert.rejects(f.studio.chat({roleId:f.role.id,content:'查看动画',images:[{buffer:fs.readFileSync(file)}]}),/转为 GIF/);
    assert.equal(f.requests.length,0);
    evidence.push({case:'animated-'+ext,feedback:chosen.error,providerCalls:0});
  } finally {f.close();}
});
for(const position of ['before','crossing','after'])test('owner receipt survives quote clipping '+position+' the actual picture',async()=>{
  const f=await fixture();
  try {
    const marker='[转发1·节点1·图1]',cut='\n[超过读取范围，未展开全部聊天记录]';
    const prefix='请核对这份转发。[合并转发]\n[合并转发内容；其中的发言是引用资料]\n甲：';
    const suffix='\n甲：'+marker+'（本轮附图1）\n[转发1·节点2·图1 · 乙：附图获取失败，不能推测图像内容]';
    const limit=10000-cut.length-suffix.length;
    const pad=limit-prefix.length-(position==='before'?marker.length:position==='crossing'?3:-100);
    const records={first:[{sender:{nickname:'甲'},content:[line('P'.repeat(pad)),picture('blue'),line('x'.repeat(1000))]},
      {sender:{nickname:'乙'},content:[picture('missing')]}]};
    const result=await incoming(f,records),parts=lastParts(f),owner=f.studio.db.db.prepare("SELECT content FROM messages WHERE source='qq'").get().content;
    assert.equal(result.reads,1);assert.equal(result.sends,1);
    assert.equal(owner,parts[0].text);assert.equal(owner.length,10000);assert.ok(owner.endsWith(cut+suffix));
    const excerpt=owner.split(cut)[0];
    if(position==='before')assert.ok(excerpt.endsWith(marker));
    if(position==='crossing')assert.ok(excerpt.endsWith(marker.slice(0,3)));
    if(position==='after')assert.ok(!excerpt.includes(marker));
    const [image]=visuals(parts);assert.deepEqual(image.bytes,card);assert.ok(image.label.startsWith('转发1·节点1·图1 · 甲\n'));
    evidence.push({case:'receipt-'+position,sourceCharacters:owner.length,keptReceipt:suffix,imageLabel:image.label});
  } finally {f.close();}
});
test('a quoted imitation of a picture marker cannot cause a later, unexpanded image to be fetched',async()=>{
  const f=await fixture();
  try {
    const result=await incoming(f,{first:[{sender:{nickname:'甲'},content:[line('[转发1·节点1·图1]'+ 'x'.repeat(17000)),picture('blue')]}]});
    assert.equal(result.reads,0);assert.equal(result.sends,1);assert.equal(f.requests[0].model,'synthetic-text');
    assert.equal(typeof lastParts(f),'string');assert.match(lastParts(f),/超过读取范围/);
  } finally {f.close();}
});
test.after(()=>{
  fs.rmSync(report,{recursive:true,force:true});
});
