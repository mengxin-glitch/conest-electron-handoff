import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as pause} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const tools=path.dirname(fileURLToPath(import.meta.url));
const runFile=promisify(execFile);
async function wait(check,label){for(let i=0;i<120;i++){if(await check())return;await pause(75);}throw Error('等待'+label+'超时。');}

export async function runDailyCandidateWindowCheck({window,studio,nativePet,profile,phase,identity}){
  assert.match(profile.name,/^daily-candidate-verify-[a-f0-9]{12}$/);
  assert.equal(studio.snapshot().offline.active,true);
  const {roleId,conversationId}=identity;
  const db=studio.db.db;
  const fish=studio.family.record().members.find(x=>x.key==='fish').id;
  assert.equal(fish,roleId);
  const run=(fn,...args)=>window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const invoke=(action,args={})=>run((action,args)=>window.studio.invoke(action,args),action,args);
  const get=async(action,args={})=>{const result=await invoke(action,args);assert.equal(result.ok,true,result.error);return result.value;};
  const calls=()=>db.prepare('SELECT count(*) AS n FROM model_requests').get().n;
  const original=()=>db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop'").get(roleId).id;
  const firstPath=path.join(profile.directory,'candidate-first.json');
  const before=calls();
  const checks=[];
  const sizes=[];
  const goHome=async()=>{
    await run(()=>document.querySelector('[data-view="family"]').click());
    await wait(()=>run(()=>!!document.querySelector('.home-landing [data-home-landing-talk]')),'回到客厅首屏');
  };
  const captureHome=async file=>{
    await run(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
    fs.writeFileSync(path.join(profile.directory,file),(await window.capturePage()).toPNG());
  };
  const inChat=(focused=false)=>run((id,focused)=>{
    const input=document.querySelector('.composer textarea');
    return document.querySelector('.page-content')?.dataset.chatScope===JSON.stringify([id,'desktop'])&&!!input&&(!focused||document.activeElement===input);
  },roleId,focused);
  const layout=()=>run(()=>{
    const present=selector=>{const node=document.querySelector(selector),box=node?.getBoundingClientRect();return !!box&&box.width>0&&box.height>0&&box.top>=0&&box.bottom<=innerHeight&&box.left>=0&&box.right<=innerWidth;};
    const stage=document.querySelector('.home-landing .home-stage');
    return {width:innerWidth,height:innerHeight,stageHeight:Math.round(stage?.getBoundingClientRect().height||0),
      loaded:document.querySelector('.home-landing .home-room-art')?.naturalWidth>0,
      whale:document.querySelector('.home-landing-whale.is-ready img')?.naturalWidth>0,
      presence:document.querySelector('.home-landing-presence')?.textContent,
      chat:present('[data-home-landing-talk]'),story:present('[data-home-landing-story]'),
      toolsClosed:document.querySelector('.home-window-tools')?.open===false,
      headerHidden:getComputedStyle(document.querySelector('.topbar')).display==='none',
      actionCount:document.querySelectorAll('.home-landing button').length};
  });
  const record=async()=>{
    await wait(()=>run(()=>{
      const art=document.querySelector('.home-landing .home-room-art');
      const resident=document.querySelector('.home-landing-whale');
      return art?.naturalWidth>0&&(!resident||resident.classList.contains('is-ready'));
    }),'客厅插画和小鲸鱼');
    const sample=await layout();
    assert(sample.loaded&&sample.chat&&sample.toolsClosed&&sample.headerHidden,JSON.stringify(sample));
    assert(sample.stageHeight>=Math.floor(sample.height*0.70),JSON.stringify(sample));
    sizes.push(sample);
    return sample;
  };
  await wait(()=>run(()=>!!document.querySelector('.home-landing [data-home-landing-talk]')),'客厅首屏');
  if(phase==='candidate-first'){
    assert.equal(before,0);
    await wait(()=>run(()=>document.querySelector('.home-landing-whale img')?.naturalWidth>0),'小鲸鱼在客厅');
    const [width,height]=window.getSize();
    const standard=await record();
    assert(standard.whale&&standard.presence.includes('在客厅')&&standard.actionCount===1,JSON.stringify(standard));
    await captureHome('home-landing.png');
    window.setSize(920,650);
    await wait(async()=>(await layout()).width<1000,'最小窗口尺寸');
    const compact=await record();
    assert(compact.whale&&compact.actionCount===1,JSON.stringify(compact));
    window.setSize(width,height);
    await run(()=>document.querySelector('[data-home-landing-talk]').click());
    await wait(()=>inChat(true),'首页按钮回到原私聊并聚焦输入');
    assert.equal(original(),conversationId);assert.equal(calls(),before);
    checks.push('默认和最小窗口首屏显示客厅、小鲸鱼和主按钮，技术工具折叠；点击直接聚焦原私聊且不发言');
    await goHome();
  }else{
    const prior=JSON.parse(fs.readFileSync(firstPath,'utf8'));
    assert.equal(prior.roleId,roleId);assert.equal(prior.conversationId,conversationId);
    assert.equal(before,prior.calls);
    assert.equal(studio.story.homeResume({})?.storyId,prior.storyId);
    assert.equal(studio.story.view({roleId}).work.draftCount,1);
    assert.equal(studio.home.read(roleId).actor.room,'bedroom');
    await wait(()=>run(()=>document.querySelector('[data-home-landing-story]')?.textContent==='接着写'),'首屏续稿入口');
    const sample=await record();
    assert(sample.presence.includes('在卧室')&&!sample.whale&&sample.story&&sample.actionCount===2,JSON.stringify(sample));
    checks.push('退出再开仍是原角色、原私聊和同一稿件。首页按卧室的实际位置显示，原画里不出现小鲸鱼');
  }
  await run(()=>{
    const tools=document.querySelector('.home-window-tools');
    tools.querySelector('summary').click();
    tools.querySelector('[data-family-focus="pets.open"]').click();
  });
  await wait(()=>nativePet.status().open,'原生小鲸鱼');
  let pet=nativePet.status();
  assert.equal(pet.roleId,roleId);assert.ok(pet.hwnd);
  const python=path.join(process.env.LOCALAPPDATA,'Programs','Python','Python312','python.exe');
  await runFile(python,['-I','-B','-X','utf8',path.join(tools,'verify-native-hwnd.py'),'private',String(pet.hwnd),String(pet.pid)],{windowsHide:true,timeout:8000,encoding:'utf8'});
  await wait(()=>run(id=>document.querySelector('.page-content')?.dataset.chatScope===JSON.stringify([id,'desktop'])&&!!document.querySelector('.composer textarea'),roleId),'原私聊与输入框');
  assert.equal(original(),conversationId);assert.equal(calls(),before);
  checks.push('原生小鲸鱼双击进入同一角色的原私聊，不自动发言');

  async function typeAndSend(text,submissionCount){
    await run(value=>{
      const input=document.querySelector('.composer textarea'),send=[...document.querySelectorAll('.composer button')].find(b=>b.textContent==='发送');
      if(!input||!send)throw Error('找不到原对话的输入框或发送按钮');
      input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));send.click();
    },text);
    await wait(()=>calls()===submissionCount&&db.prepare("SELECT count(*) AS n FROM model_requests WHERE status='completed'").get().n===submissionCount,'合成回执落盘');
    await wait(()=>run(value=>[...document.querySelectorAll('.message.user p')].some(n=>n.textContent===value),text),'聊天记录显示');
  }
  if(phase==='candidate-first'){
    await typeAndSend('散步时要带哪一个保温杯？',1);
    assert.ok(studio.db.history(roleId).some(row=>row.speaker==='assistant'&&row.content.includes('蓝色保温杯')));
    await get('story.start',{roleId,expectedStoryId:null,expectedVersion:0,allowMemory:false});
    await wait(()=>run(()=>!!document.querySelector('.composer textarea')),'共创输入框');
    await typeAndSend('写一段窗边的纸鲸鱼。',2);
    let work=studio.story.view({roleId}).work;
    assert.equal(work.draftCount,1);
    await goHome();
    await run(()=>{const tools=document.querySelector('.home-window-tools');if(tools.open)tools.querySelector('summary').click();});
    await wait(()=>run(()=>document.querySelector('[data-home-landing-story]')?.textContent==='接着写'&&document.querySelector('.home-landing-whale img')?.naturalWidth>0),'客厅和续稿按钮一起出现');
    const normal=await record();
    assert(normal.story&&normal.whale&&normal.actionCount===2,JSON.stringify(normal));
    await captureHome('home-landing-with-story.png');
    const [width,height]=window.getSize();window.setSize(920,650);
    await wait(async()=>(await layout()).width<1000,'两按钮最小窗口尺寸');
    const compact=await record();assert(compact.story&&compact.whale&&compact.actionCount===2,JSON.stringify(compact));
    window.setSize(width,height);
    await get('story.control',{roleId,storyId:work.id,expectedVersion:work.version,userPaused:true});
    await wait(()=>run(()=>document.querySelector('[data-home-landing-story]')?.textContent==='看看上次写到哪儿'),'暂停后的原稿查阅');
    await run(()=>document.querySelector('[data-home-landing-story]').click());
    await wait(()=>run(()=>document.querySelector('.story-card[data-home-resumed]')?.open===true),'暂停后查看原稿');
    assert.equal(calls(),2);
    work=studio.story.view({roleId}).work;
    assert.equal(work.userPaused,true);
    await get('story.control',{roleId,storyId:work.id,expectedVersion:work.version,userPaused:false});
    const snap=await get('integration.view');
    await get('integration.move',{roleId,location:'卧室',revision:snap.revision});
    await wait(()=>nativePet.status().location==='卧室','桌宠显示已保存位置');
    checks.push('问到已有约定、保存第一稿；续稿按钮在默认与最小窗口首屏可见。暂停时只打开原稿，不触发请求');
  }else{
    await goHome();
    await wait(()=>run(()=>document.querySelector('[data-home-landing-story]')?.textContent==='接着写'),'重开后同一稿次的按钮');
    await run(()=>document.querySelector('[data-home-landing-story]').click());
    await wait(()=>run(()=>document.querySelector('.story-card[data-home-resumed]')?.open===true),'从首页打开同一故事');
    assert.equal(original(),conversationId);assert.equal(calls(),before);
    await typeAndSend('接着原稿继续写。',before+1);
    assert.equal(studio.story.view({roleId}).work.draftCount,2);
    assert.equal((await get('core.turn.status')).state,'completed');
    const denied=await invoke('model.list',{roleId});assert.equal(denied.ok,false);
    const queen=await invoke('account.connect',{});assert.equal(queen.ok,false);
    await get('safe.enter',{reason:'合成验收用只读'});
    const blocked=await invoke('integration.move',{roleId,location:'厨房',revision:(await get('integration.view')).revision});
    assert.equal(blocked.code,'SAFE_MODE');
    assert.equal((await get('history',{roleId,room:'desktop'})).conversation.id,conversationId);
    await get('safe.exit');
    assert.equal(studio.home.read(roleId).actor.room,'bedroom');
    checks.push('同一个故事继续到第二稿；外部接入保持关闭；安全模式拦写保留原话');
  }
  pet=nativePet.status();
  await get('pets.close');
  assert.equal(nativePet.status().open,false);
  const work=studio.story.view({roleId}).work;
  fs.writeFileSync(path.join(profile.directory,phase+'.json'),JSON.stringify({ok:true,phase,checks,layouts:sizes,roleId,conversationId,storyId:work.id,draftCount:work.draftCount,calls:calls(),petWasOpen:!!pet.hwnd},null,2)+'\n');
}
