import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const transcript = '这是合成转写，等待确认发送。';
const unexpected = () => { throw Error('此轮界面验收不读写外部文件。'); };
export const fixtureDialog = () => ({showOpenDialog:unexpected,showSaveDialog:unexpected});
export const fixtureAwayClock = () => undefined;
const testVoice = {probes:0, listens:0, stops:0, spoken:[]};
export function fixtureVoice({onChange}) {
  let status = {state:'idle',recognition:'unchecked',synthesis:'unchecked'};
  let listener;
  const change = next => {status={...status,...next};onChange();return status;};
  return {
    status:()=>status,
    async probe(){testVoice.probes++;return change({recognition:'available',synthesis:'available'});},
    async listen(){
      const index=++testVoice.listens;
      change({state:'listening'});
      return new Promise((resolve,reject)=>{
        listener={reject,timer:setTimeout(()=>{
          listener=null;change({state:'idle'});resolve({text:transcript,confidence:0.96});
        },index===1?200:8000)};
      });
    },
    async speak({text}){testVoice.spoken.push(text);return status;},
    async stop(){
      if(!listener)return status;
      testVoice.stops++;
      const {timer,reject}=listener;
      listener=null;clearTimeout(timer);
      reject(Object.assign(Error('已停止'),{code:'VOICE_STOPPED'}));
      return change({state:'idle'});
    },
    async close(){if(listener)await this.stop();return change({state:'closed'});},
  };
}

const shareText = '由本机共享发送的合成话。';
const ok = response => {assert.equal(response.ok,true,response.error?.message ?? response.error);return response.value;};

export async function verifyReviewWindow({window,verifyRoot,studio}) {
  assert.equal(process.defaultApp,true);
  assert.equal(process.env.CONEST_REVIEW_VERIFY,'1');
  assert.equal(path.normalize(verifyRoot),path.resolve(process.env.LOCALAPPDATA));
  const phase=process.env.CONEST_FRIEND_POLISH_PHASE;
  assert(['ordinary','extension-first','extension-reopen'].includes(phase));
  const checks=[];
  const fish=studio.family.record().members.find(m=>m.key==='fish').id;
  const db=studio.db.db;
  const scope=()=>studio.db.memory.scope(fish,'desktop').conversation.id;
  const requests=()=>db.prepare('SELECT count(*) AS n FROM model_requests').get().n;
  const run=(fn,...args)=>window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`,true);
  const invoke=(action,args={})=>run((action,args)=>window.studio.invoke(action,args),action,args);
  const wait=async(check,label)=>{
    for(let i=0;i<155;i++){
      const value=await check(); if(value)return value;
      await delay(60);
    }
    throw Error('等待界面：'+label+' '+await run(()=>document.querySelector('#notice')?.textContent));
  };
  const click=q=>run(q=>{const b=document.querySelector(q);if(!b||b.disabled)throw Error('没有可点击项 '+q);b.click();},q);
  const has=q=>run(q=>!!document.querySelector(q),q);
  const text=q=>run(q=>document.querySelector(q)?.textContent?.trim()??'',q);
  const fill=value=>run(value=>{const field=document.querySelector('.composer textarea');field.value=value;field.dispatchEvent(new Event('input',{bubbles:true}));},value);
  const setting=()=>click('#nav [data-view="preferences"]');
  const connections=async()=>{
    await setting();await wait(()=>has('.friend-preferences [aria-label="接入"]'),'统一接入入口');
    await click('.friend-preferences [aria-label="接入"]');
    await wait(()=>has('[data-friend-voice-toggle]'),'本机接入页');
  };
  const home=async()=>{
    await click('#nav [data-view="family"]');
    await wait(()=>has('[data-home-landing-talk]'),'客厅');
  };
  const chat=async()=>{
    await home();await click('[data-home-landing-talk]');
    await wait(()=>run(id=>document.querySelector('.page-content')?.dataset.chatScope===JSON.stringify([id,'desktop'])&&!!document.querySelector('.composer textarea'),fish),'原私聊');
  };
  const out=()=>run(()=>document.querySelector('.composer textarea')?.value??'');
  const openComposer=async()=>{
    if(!await run(()=>document.querySelector('.friend-composer-options')?.open))await click('.friend-composer-options > summary');
  };
  const readState=async()=>ok(await invoke('snapshot')).integration;
  window.show();
  await wait(()=>has('.home-landing [data-home-landing-talk]'),'已打磨客厅');
  assert.equal(await run(()=>document.querySelectorAll('#nav button').length),5);
  assert.equal(await run(()=>document.querySelectorAll('.home-landing button').length),1);
  const original=scope();

  if(phase==='ordinary'){
    assert(!Object.hasOwn(await readState(),'extensions'));
    await setting();await wait(()=>has('.friend-preferences'),'普通朋友版设置');
    assert.equal(await has('.friend-preferences [aria-label="接入"]'),false);
    assert.equal((await invoke('friend.voice.enable')).code,'REVIEW_COMMAND');
    checks.push('普通朋友版没有装载新增扩展或改变原私聊');
  }else if(phase==='extension-first'){
    assert.equal((await readState()).extensions.voice.enabled,false);
    assert.equal((await readState()).extensions.share.active,false);
    assert.equal(testVoice.probes+testVoice.listens,0);
    await connections();
    await click('[data-friend-voice-toggle]');
    await wait(async()=> (await text('[data-friend-voice-toggle]'))==='关闭语音','只在点选后启用语音');
    await wait(()=>run(()=>!document.querySelector('[data-core-share-open]')?.disabled),'共享操作可用');
    await click('[data-core-share-open]');
    const pairing=await wait(()=>run(()=>document.querySelector('[data-core-share-pairing]')?.value),'手动开启共享');
    const {connectCoreShare}=await import('../app/local-ipc/core-share.mjs');
    const client=await connectCoreShare(pairing);
    try {
      const receipt=ok(await client.call('turn.submit',{submissionId:'friend-window-example-1',text:shareText}));
      await studio.runner.pending.get(receipt.turnId);
      const fromCore=ok(await invoke('review.turn.read',{roleId:fish,conversationId:original,room:'desktop',turnId:receipt.turnId}));
      assert.equal(fromCore.state,'completed');
      assert.equal(fromCore.reply.status,'available');
      await chat();await wait(()=>run(line=>[...document.querySelectorAll('.message.user p')].some(p=>p.textContent===line),shareText),'共享来信落在原私聊');
      await fill('我已经写了一行。');
      await openComposer();await click('[data-friend-voice-listen]');
      await wait(async()=> (await out())==='我已经写了一行。\n'+transcript,'转写追加在同一输入框');
      assert.equal(requests(),1);
      assert.equal(studio.db.history(fish,'desktop').some(record=>record.content.includes(transcript)),false);
      const reply=`[data-review-message=${JSON.stringify(fromCore.reply.messageId)}]`;
      await click(reply+' .friend-message-actions > summary');
      await click(reply+' [data-friend-voice-speak]');
      await wait(()=>testVoice.spoken.length===1,'按消息来源朗读');
      assert.equal(testVoice.spoken[0],fromCore.reply.text);
      await openComposer();await click('[data-friend-voice-listen]');
      await wait(()=>has('[data-friend-voice-stop]'),'使用中可以停止');
      await connections();
      await wait(()=>testVoice.stops===1,'离开原私聊停止识别');
      await wait(()=>has('[data-core-share-stop]:not([hidden])'),'共享仍由接入页管理');
      await click('[data-core-share-stop]');
      await assert.rejects(client.call('turn.status',{}),{code:'SHARE_DISCONNECTED'});
      await wait(()=>run(()=>!document.querySelector('[data-core-share-pairing]')?.value),'配对码随停止撤回');
      const beforePet=(await readState()).extensions.pets;
      assert(beforePet.available.native);
      assert.equal(beforePet.active,null);
      assert.equal(beforePet.available.coop,false); // Fresh profile, no external Coop install.
      await run(()=>{
        const select=document.querySelector('[data-friend-pet-mode]');
        select.value='native';select.dispatchEvent(new Event('change',{bubbles:true}));
      });
      await wait(async()=> (await readState()).extensions.pets.selected==='native','仅设置切换外观');
      await home();
      if(!await run(()=>document.querySelector('.home-window-tools')?.open))await click('.home-window-tools summary');
      assert.equal(await run(()=>document.querySelectorAll('.home-window-tools button').length),1);
      await click('.home-window-tools [data-review-pets-open-in-tools]');
      await wait(async()=> (await readState()).extensions.pets.active==='native','正式布局包内 Python 打开原生窗');
      await wait(()=>has('.home-window-tools [data-review-pets-close]'),'仍用同一个按钮收起桌宠');
      await click('.home-window-tools [data-review-pets-close]');
      await wait(async()=> !(await readState()).extensions.pets.open,'原生窗口正常回收');
      await connections();
      const worldBefore=(await readState()).extensions.world;
      assert.deepEqual(worldBefore,{available:true,active:false,phase:'idle'});
      await click('[data-friend-world-toggle]');
      await wait(async()=> (await readState()).extensions.world.active,'打开真实 Godot 发行布局');
      await wait(async()=> (await text('[data-friend-world-toggle]'))==='收起小屋世界','世界启停使用同一位置');
      await click('[data-friend-world-toggle]');
      await wait(async()=> (await readState()).extensions.world.phase==='idle','关闭世界并撤权');
      checks.push('接入页选择原生小鲸鱼，从原有桌宠单一开关打开和收起包内运行时');
      checks.push('接入页打开和关闭真实 Godot 发行布局，无第二个角色库');
      // Capture only after the sensitive pairing has been cleared from the layout.
      await run(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      fs.writeFileSync(path.join(verifyRoot,'connections.png'),(await window.capturePage()).toPNG());
      assert.equal(requests(),1);
      checks.push('语音手动启用，只向原私聊草稿追加，离开时停止');
      checks.push('设置中手动共享后，本机连接写入同一原私聊，关闭后旧连接立即失效');
    } finally {await client.close();}
  }else{
    const earlier=JSON.parse(fs.readFileSync(path.join(verifyRoot,'extension-first.json'),'utf8'));
    assert.equal(earlier.conversationId,original);assert.equal(earlier.roleId,fish);
    assert.equal(requests(),earlier.requests);
    const {extensions}=await readState();
    assert.equal(extensions.voice.enabled,false);assert.equal(extensions.share.active,false);
    assert.equal(extensions.world.active,false);assert.equal(extensions.pets.active,null);
    assert.equal(extensions.pets.selected,'native');
    assert.equal(testVoice.probes+testVoice.listens,0);
    await chat();
    assert.equal(await has('[data-friend-voice-listen]'),false);
    await wait(()=>run(line=>[...document.querySelectorAll('.message.user p')].some(p=>p.textContent===line),shareText),'重开保留共享来信');
    assert.equal(await out(),'');
    checks.push('重开沿用同一原私聊，语音和共享回到关闭状态');
  }
  fs.writeFileSync(path.join(verifyRoot,phase+'.json'),JSON.stringify({ok:true,phase,checks,roleId:fish,conversationId:original,requests:requests()},null,2)+'\n',{flag:'wx'});
}
