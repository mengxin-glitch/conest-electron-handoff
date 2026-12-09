import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';

const root=fileURLToPath(new URL('..',import.meta.url));
const out=path.join(root,'preview','recall-lab');
const WALK='周日一起散步时带上蓝色保温杯。';
const QUESTION='星期天出去遛弯，之前说好拿哪个装热茶的？';
const BIKE='自行车轮胎没气就用修补套件，骑车前检查胎压。';
const BICYCLE_QUESTION='单车外胎瘪掉了，上次有说怎么修么？';

export async function runRecallWindowCheck({window,studio,profile,phase}) {
  fs.mkdirSync(out,{recursive:true});
  const db=studio.db.db;
  const roleId=studio.family.record().members.find(member=>member.key==='fish').id;
  const conversationId=db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop'").get(roleId).id;
  const requests=()=>db.prepare('SELECT count(*) n FROM model_requests').get().n;
  const run=(fn,...args)=>window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const ipc=(name,args={})=>run((name,args)=>window.studio.invoke(name,args),name,args);
  const wait=async(fn,label,ms=9000)=>{
    const until=Date.now()+ms;
    do {
      const result=await fn();
      if(result)return result;
      await pause(45);
    }while(Date.now()<until);
    throw Error('等待 '+label+' 超时。');
  };
  const checks=[];
  const marker=path.join(profile.directory,'recall-reopen-marker.json');
  const start=requests();
  await wait(()=>run(()=>!!document.querySelector('[data-recall-lab-open]')),'客厅召回入口');
  await run(()=>document.querySelector('[data-recall-lab-open]').click());
  await wait(()=>run(()=>!!document.querySelector('select[data-recall-mode]:enabled')),'召回切换控件');
  const closed=await ipc('recall.basis',{roleId:'00000000-0000-0000-0000-000000000000',room:'desktop',messageId:'00000000-0000-0000-0000-000000000000'});
  assert.equal(closed.ok,false);

  const mode=()=>run(()=>document.querySelector('select[data-recall-mode]')?.value);
  async function choose(value) {
    await run(value=>{
      const select=document.querySelector('select[data-recall-mode]:enabled');
      if(!select)throw Error('找不到召回选择器。');
      select.value=value;
      select.dispatchEvent(new Event('change'));
    },value);
    await wait(()=>run(value=>document.querySelector('select[data-recall-mode]:enabled')?.value===value,value),`切换 ${value}`);
    assert.equal(studio.recallLab.mode().mode,value);
  }
  async function send(question) {
    const count=requests();
    const before=new Set(studio.recallLab.ids(roleId,'desktop',studio.db.history(roleId,'desktop')));
    await run(question=>{
      const input=document.querySelector('.composer textarea'),send=document.querySelector('.composer button.primary');
      if(!input||!send||send.disabled)throw Error('私聊输入框尚未就绪。');
      input.value=question;input.dispatchEvent(new Event('input'));send.click();
    },question);
    return wait(async()=>{
      if(requests()!==count+1||studio.jobs.size)return null;
      return run(previous=>[...document.querySelectorAll('[data-recall-basis]')].map(node=>node.dataset.recallBasis)
        .find(id=>!previous.includes(id)),[...before]);
    },'私聊回复和本轮依据',16000);
  }
  async function openBasis(messageId) {
    await run(id=>document.querySelector(`[data-recall-basis="${id}"]`).click(),messageId);
    await wait(()=>run(id=>!!document.querySelector(`[data-recall-basis-panel="${id}"]:not([hidden]) > strong`),messageId),'逐轮依据');
    const result=await ipc('recall.basis',{roleId,room:'desktop',messageId});
    assert(result.ok,result.error);
    return result.value;
  }
  async function openSource(messageId,sourceId) {
    await run((mid,sid)=>document.querySelector(`[data-recall-basis-panel="${mid}"] [data-recall-source="${sid}"]`).click(),messageId,sourceId);
    return wait(()=>run(id=>document.querySelector(`[data-recall-basis-panel="${id}"] [data-recall-source-body]`)?.textContent,messageId),
      '来源原文');
  }

  if(phase==='recall-lab-reopen') {
    const prior=JSON.parse(fs.readFileSync(marker,'utf8'));
    assert.notEqual(process.pid,prior.pid);
    assert.equal(roleId,prior.roleId);
    assert.equal(conversationId,prior.conversationId);
    assert.equal(await mode(),'classic');
    assert.equal(requests(),prior.requests);
    const saved=await openBasis(prior.vectorId);
    assert.equal(saved.mode,'hybrid');
    assert.equal(saved.engine,'embedding');
    assert.equal(saved.items[0].method,'embedding');
    assert.equal(await openSource(prior.vectorId,saved.items[0].sources[0].id),BIKE);
    const retired=await openBasis(prior.hybridId);
    assert.equal(retired.items[0].state,'withdrawn');
    assert(!('content' in retired.items[0]));
    assert.equal(requests(),prior.requests);
    checks.push('完整退出重开后，角色和原私聊不变，当前模式保留，旧回合仍显示当时模式与有效来源。');
    checks.push('撤回状态随重开保留，且重开没有自动发出任何请求。');
  }else{
    assert.equal(await mode(),'hybrid');
    await choose('classic');
    const classicId=await send(QUESTION);
    const classic=await openBasis(classicId);
    assert.equal(classic.mode,'classic');
    assert.equal(classic.decision,'clarify');
    assert(classic.items.length>0&&classic.items.every(item=>item.method==='background'));
    await choose('hybrid');
    const hybridId=await send(QUESTION);
    const hybrid=await openBasis(hybridId);
    assert.equal(hybrid.mode,'hybrid');
    assert.equal(hybrid.decision,'matched');
    assert.equal(hybrid.items[0].content,WALK);
    assert.equal(hybrid.items[0].version,1);
    const sourceId=hybrid.items[0].sources[0].id;
    assert.equal(await openSource(hybridId,sourceId),WALK);
    checks.push('同一句中文改写经过两个模式，原版只补近期背景，混合版带入蓝色保温杯原约定。');
    checks.push('从对应回复真实点击展开记忆和来源，可核对原话及版本。');
    await run(id=>document.querySelector(`[data-recall-basis-panel="${id}"]`)?.scrollIntoView({block:'center'}),hybridId);
    await pause(120);
    fs.writeFileSync(path.join(out,'记忆依据实窗.png'),(await window.capturePage()).toPNG());

    const vectorId=await send(BICYCLE_QUESTION);
    const vector=await openBasis(vectorId);
    assert.equal(vector.decision,'matched');
    assert.equal(vector.engine,'embedding');
    assert.equal(vector.items[0].method,'embedding');
    assert.equal(vector.items[0].content,BIKE);
    checks.push('真实 Electron 宿主调用本机量化中文向量模型，在无充分字词重合时找回单车原话。');

    const unknownId=await send('保温杯是谁送的？');
    const unknown=await openBasis(unknownId);
    assert.equal(unknown.reason,'unknown-detail');
    assert.equal(unknown.items.length,0);
    assert(await run(()=>document.querySelector('.message.assistant:last-child p')?.textContent.includes('没写你问的细节')));
    const conflictId=await send('蓝雪花浇水的约定是什么？');
    const conflict=await openBasis(conflictId);
    assert.equal(conflict.reason,'ambiguous');
    assert.equal(conflict.items.length,0);
    assert(await run(()=>/周四/.test(document.querySelector('.message.assistant:last-child p')?.textContent)&&/周一/.test(document.querySelector('.message.assistant:last-child p')?.textContent)));
    const continued=await openBasis(await send('周四'));
    assert.equal(continued.decision,'matched');
    assert.equal(continued.items[0]?.method,'time');
    assert.match(continued.items[0]?.content,/^周四：给蓝雪花浇水前先看天/);
    checks.push('缺细节时先问线索。遇到两条日期不同的约定先请用户选，回复「周四」能接回原话。');

    const retracted=await ipc('memory.source.retract',{roleId,room:'desktop',id:sourceId});
    assert(retracted.ok,retracted.error);
    const frozen=await ipc('recall.basis',{roleId,room:'desktop',messageId:hybridId});
    assert.equal(frozen.value.items[0].state,'withdrawn');
    assert(!('content' in frozen.value.items[0]));
    const denied=await ipc('recall.source',{roleId,room:'desktop',messageId:hybridId,sourceId});
    assert(!denied.ok||!denied.value.body);
    const after=await openBasis(await send(QUESTION));
    assert(!after.items.some(item=>item.content===WALK));
    checks.push('撤回原始来源后，历史面板隐藏该版本正文，新一轮不再带入它。');
    await choose('classic');
    fs.writeFileSync(marker,JSON.stringify({pid:process.pid,roleId,conversationId,vectorId,hybridId,requests:requests()}));
  }
  fs.writeFileSync(path.join(out,`${phase}.json`),JSON.stringify({ok:true,phase,electron:process.versions.electron,
    model:'fixed-local',checks,requestsAdded:requests()-start},null,2)+'\n');
}
