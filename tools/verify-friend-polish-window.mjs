import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as waitFor} from 'node:timers/promises';

// Loaded only by the development Electron runner in an isolated test tree.
export function fixtureDialog(_verifyRoot) {
  return {
    showOpenDialog(){ throw Error('此验收不打开外部资料。'); },
    showSaveDialog(){ throw Error('此验收不写外部资料。'); },
  };
}
export function fixtureAwayClock(_verifyRoot) { return undefined; }

export async function verifyReviewWindow({window,verifyRoot,studio,getPets}) {
  assert.equal(process.defaultApp,true);
  assert.equal(process.env.CONEST_REVIEW_VERIFY,'1');
  assert.equal(path.normalize(verifyRoot),path.resolve(process.env.LOCALAPPDATA));
  const phase=process.env.CONEST_FRIEND_POLISH_PHASE;
  assert(['baseline','first','reopen'].includes(phase));
  const isBaseline=phase==='baseline';
  const db=studio.db.db;
  const fish=studio.family.record().members.find(m=>m.key==='fish').id;
  const count=()=>db.prepare('SELECT count(*) AS n FROM model_requests').get().n;
  const scope=()=>studio.db.memory.scope(fish,'desktop').conversation.id;
  const checks=[];
  const run=(fn,...args)=>window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`,true);
  const wait=async(check,label)=>{
    for(let i=0;i<155;i++){
      const value=await check();if(value)return value;
      await waitFor(55);
    }
    throw Error('等待界面：'+label+'；提示 '+await run(()=>document.querySelector('#notice')?.textContent)+'；当前页 '+await run(()=>document.body.dataset.page));
  };
  const has=selector=>run(q=>!!document.querySelector(q),selector);
  const click=selector=>wait(()=>run(q=>{
    const control=document.querySelector(q);
    if(!control||control.disabled)return false;
    control.click();
    return true;
  },selector),'可用操作 '+selector);
  const open=async selector=>{
    await run(q=>{const d=document.querySelector(q);if(!d)throw Error('找不到 '+q);if(!d.open)d.querySelector('summary').click();},selector);
    await wait(()=>run(q=>document.querySelector(q)?.open===true,selector),selector);
  };
  const go=async view=>{
    await click(`#nav [data-view=${JSON.stringify(view)}]`);
    await wait(()=>run(id=>document.body.dataset.page===id,view),view);
  };
  const metrics=()=>run(()=>{
    // Closing a details suppresses all of its children other than its summary.
    const visible=n=>{
      if(n.closest('[hidden]')||!n.checkVisibility({visibilityProperty:true}))return false;
      for(let p=n.parentElement;p;p=p.parentElement){
        if(p.tagName==='DETAILS'&&!p.open&&!p.querySelector(':scope > summary')?.contains(n))return false;
      }
      return true;
    };
    const labels=q=>[...document.querySelectorAll(q)].filter(visible).map(n=>n.innerText.trim());
    return {
      nav:labels('#nav button'), hero:labels('.home-landing button'),
      duplicatePrivate:labels('.home-cast button.home-private, [data-recall-lab-open]').length,
      tools:labels('.home-window-tools button'), composer:labels('.composer button'),
      chatSide:labels('.notes-side button'), chooseRoom:labels('.page-content > .toolbar select').length,
    };
  });
  const image=async name=>{
    await run(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
    fs.writeFileSync(path.join(verifyRoot,name),(await window.capturePage()).toPNG());
  };
  const inChat=()=>run(fish=>document.querySelector('.page-content')?.dataset.chatScope===JSON.stringify([fish,'desktop'])&&!!document.querySelector('.composer textarea'),fish);
  const send=async text=>{
    await run(value=>{
      const input=document.querySelector('.composer textarea');input.value=value;
      input.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('[data-review-chat-send]').click();
    },text);
    await wait(()=>run(value=>[...document.querySelectorAll('.message.user p')].some(n=>n.textContent===value),text),'来信落盘');
    await wait(()=>db.prepare("SELECT count(*) AS n FROM model_requests WHERE status IN ('preparing','submitted')").get().n===0,'回合结束');
  };
  const storyButton='[data-home-landing-story]';
  const homeButton='[data-home-landing-talk]';
  const tools='.home-window-tools';
  const prefs='[data-view="preferences"]';
  const original=scope();
  const thought='出门的时候记得拿蓝色的伞。';
  const currentHomeNews='他在家里用了沙发。';
  const news=()=>run(()=>document.querySelector('.home-landing-news:not([hidden])')?.textContent||'');
  window.show();
  await wait(()=>has(homeButton),'首屏入口');
  await wait(()=>run(()=>document.querySelector('.home-landing-whale.is-ready img')?.naturalWidth>0),'小鲸鱼图像');
  const home=await metrics();
  if(phase==='reopen'){
    const previous=JSON.parse(fs.readFileSync(path.join(verifyRoot,'first.json'),'utf8'));
    assert.equal(previous.roleId,fish);assert.equal(previous.conversationId,original);assert.equal(previous.requests,count());
    await wait(async()=> (await news()).includes(currentHomeNews),'重开后的已存家事');
    assert(!(await news()).includes('书签'));
    await wait(()=>run(q=>document.querySelector(q)?.textContent==='接着写',storyButton),'原稿首屏入口');
    await image('home-now.png');
    await click(storyButton);
    await wait(()=>has('.story-card[data-home-resumed]'),'同一份稿件');
    assert(await inChat());assert.equal(studio.story.view({roleId:fish}).work.id,previous.storyId);
    assert(studio.db.memories(fish).some(m=>m.content===thought));
    await send('接着上次写一稿。');
    await wait(()=>studio.story.view({roleId:fish}).work.draftCount===2,'继续保存第二稿');
    checks.push('重开保留同一角色、私聊、记忆与稿件；从首页接着写到第二稿');
  }else{
    await open(tools);
    const pets=await metrics();
    const navExpected=isBaseline?9:5;
    assert.equal(home.nav.length,navExpected);
    assert.equal(home.hero.length,1);
    assert.equal(pets.tools.length,isBaseline?5:1);
    assert.equal(home.duplicatePrivate,isBaseline?4:0);
    if(!isBaseline){
      assert.deepEqual(await run(()=>[...document.querySelectorAll('#nav button')].map(b=>b.dataset.view)),['family','chat','memory','works','preferences']);
      await click('[data-review-pets-open-in-tools]');
      await wait(()=>getPets()?.isVisible(),'桌面伙伴独立窗口');
      await wait(()=>has('button[data-review-pets-close]'),'同一位置变为收起');
      await click('button[data-review-pets-close]');
      await wait(()=>!getPets()||getPets().isDestroyed()||!getPets().isVisible(),'桌面伙伴收起');
      await click(`${tools} summary`);
      await wait(()=>run(q=>document.querySelector(q)?.open===false,tools),'收拢桌宠项');
    }
    await image('home.png');
    await click(homeButton);
    await wait(inChat,'原私聊输入');
    await wait(()=>run(()=>document.activeElement===document.querySelector('.composer textarea')),'原输入框聚焦');
    assert.equal(scope(),original);assert.equal(count(),0);
    const chat=await metrics();
    assert.equal(chat.composer.length,isBaseline?3:1);
    assert.equal(chat.chatSide.length,isBaseline?1:0);
    if(!isBaseline){
      assert.equal(await run(()=>document.querySelector('.friend-chat-options').open),false);
      assert.equal(await run(()=>document.querySelector('.friend-composer-options').open),false);
      const fits=()=>run(()=>{
        const b=document.querySelector('[data-review-chat-send]').getBoundingClientRect();
        return b.width>0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight;
      });
      const [width,height]=window.getSize();
      assert(await fits(),'默认窗口应可直接发送');
      window.setSize(900,640);
      await wait(()=>run(()=>innerWidth<950),'最小窗口');
      assert(await fits(),'最小窗口应可直接发送');
      window.setSize(width,height);
      await wait(()=>run(()=>innerWidth>1000),'回到默认窗口');
      assert(await fits(),'还原窗口应可直接发送');
    }
    await image('chat.png');
    if(!isBaseline){
      await open('.friend-composer-options');
      assert((await metrics()).composer.some(label=>label.includes('图片')));
      await open('.friend-chat-options');assert(await has('[data-review-turn]'));
      await send(thought);
      await wait(()=>run(()=>[...document.querySelectorAll('.message.assistant p')].some(p=>p.textContent.startsWith('（本机示例）'))),'本机回应');
      const remember=await run(text=>{const item=[...document.querySelectorAll('.message.user')].find(m=>m.querySelector('p')?.textContent===text);return item?.getAttribute('data-review-message');},thought);
      assert(remember);
      const message=`[data-review-message=${JSON.stringify(remember)}]`;
      await open(`${message} .friend-message-actions`);
      await click(`${message} [data-review-message-remember]`);
      await wait(()=>has('#editor[open]'),'记忆编辑');
      await click('#editor-form [type=submit]');
      await wait(()=>run(()=>!document.querySelector('#editor[open]')),'记忆确认保存');
      await go('memory');
      await wait(()=>has('[data-review-memory-source]'),'记忆书架出现原话');
      await click('[data-review-memory-source]');await wait(()=>has('[data-review-memory-source-dialog][open]'),'原话弹窗');
      assert.equal(await run(()=>document.querySelector('[data-review-memory-source-body]').textContent),thought);
      await run(()=>document.querySelector('[data-review-memory-source-dialog]').close());
      await go('preferences');
      assert(await has(prefs));
      assert.deepEqual(await run(()=>[...document.querySelectorAll('.friend-preferences button')].map(b=>b.getAttribute('aria-label'))),['模型设置','伙伴管理','运行与预算','备份与恢复']);
      await click('.friend-preferences [aria-label="模型设置"]');
      await wait(()=>has('[data-review-model-form]'),'统一模型设置');
      const setting=await run(()=>({mode:document.querySelector('[data-review-model-mode]').dataset.reviewModelMode,advanced:[...document.querySelectorAll('.friend-model-advanced')].map(x=>x.open)}));
      assert.deepEqual(setting,{mode:'local-demo',advanced:[false,false]});
      const beforeSettings=count();
      await run(()=>{
        for(const [field,value] of Object.entries({baseUrl:'http://127.0.0.1:18755/v1',model:'ui-polish-fixture',authMode:'none'})){
          const input=document.querySelector(`[data-review-model-field=${field}]`);input.value=value;
          input.dispatchEvent(new Event(field==='authMode'?'change':'input',{bubbles:true}));
        }
      });
      await click('[data-review-model-save]');
      await wait(()=>has('[data-review-model-mode="external"]'),'保存模型配置');
      assert.equal(studio.db.modelConfig(fish).settings.model,'ui-polish-fixture');
      assert.equal(count(),beforeSettings);
      await click('[data-review-demo-enable]');
      await wait(()=>has('#editor[open]'),'切回本机示例确认');
      await click('#editor-form [type=submit]');
      await wait(()=>has('[data-review-model-mode="local-demo"]'),'恢复本机示例');
      await click('[data-review-model-return]');await wait(inChat,'设置回原私聊');
      await open('.story-card');await click('[data-review-work-start]');
      await wait(()=>has('.story-card[data-story-active=true]'),'开始共创');
      await send('写第一稿，纸鲸鱼在窗边。');
      await wait(()=>studio.story.view({roleId:fish}).work?.draftCount===1,'第一稿保存');
      await go('works');
      await wait(()=>has('[data-review-work-read]'),'作品页稿件');
      assert.equal(await run(()=>[...document.querySelectorAll('.review-works button')].filter(b=>/开始共创|暂停创作|共创设置|另起一段/.test(b.textContent)).length),0);
      await click('[data-review-work-read]');
      await wait(()=>has('[data-review-work-draft][open]'),'从作品页打开同一稿');
      assert.match(await run(()=>document.querySelector('.story-draft-body').textContent),/第1稿/);
      await click('[data-review-work-draft] button');
      await go('family');
      await wait(()=>has(homeButton),'再回客厅');
      assert.equal(await news(),'','没有家事的新档保持空白');
      const beforeNews=count();
      const {event}=studio.home.apply({roleId:fish,action:'place',object:'table',item:'原版合成书签',source:'desktop'});
      assert(event.memoryId);
      studio.update();
      await wait(async()=> (await news()).includes('原版合成书签'),'显示已有家事');
      const memory=()=>studio.db.memories(fish).find(m=>m.id===event.memoryId);
      studio.reviseMemory({roleId:fish,id:event.memoryId,expectedVersionId:memory().version_id,kind:'observation',content:'他把蓝色合成书签放在了桌上。'});
      await wait(async()=> (await news()).includes('蓝色合成书签'),'家事更正后更新近况');
      assert(!(await news()).includes('原版合成书签'));
      studio.reviseMemory({roleId:fish,id:event.memoryId,expectedVersionId:memory().version_id,status:'retracted'});
      await wait(async()=> !(await news()),'家事撤回后近况消失');
      studio.home.apply({roleId:fish,action:'use',object:'sofa',source:'desktop'});
      const other=studio.family.record().members.find(m=>m.id!==fish).id;
      studio.home.apply({roleId:other,action:'place',object:'table',item:'另一位伙伴的待办卡',source:'desktop'});
      studio.update();
      await wait(async()=> (await news()).includes(currentHomeNews),'首页只读当前伙伴的家事');
      assert(!(await news()).includes('待办卡'));
      assert.equal(count(),beforeNews);
      const [width,height]=window.getSize();window.setSize(900,640);
      await wait(()=>run(()=>innerWidth<950),'有近况时的最小窗口');
      const actions=await run(()=>[...document.querySelectorAll('.home-landing button')].map(b=>{
        const rect=b.getBoundingClientRect();return rect.width>0&&rect.top>=0&&rect.bottom<=innerHeight;
      }));
      assert.deepEqual(actions,[true,true]);
      window.setSize(width,height);
      checks.push('导航、设置、消息来源、桌宠与私聊保留可达，作品页可读原稿');
      checks.push('小屋此刻显示已有家事，更正同步、撤回隐藏，不串角色或新增任何模型调用');
    }
    fs.writeFileSync(path.join(verifyRoot,'counts-'+phase+'.json'),JSON.stringify({home,pets,chat},null,2)+'\n');
  }
  const work=studio.story.view({roleId:fish}).work;
  fs.writeFileSync(path.join(verifyRoot,phase+'.json'),JSON.stringify({ok:true,phase,checks,roleId:fish,conversationId:original,requests:count(),storyId:work?.id??null,draftCount:work?.draftCount??0},null,2)+'\n',{flag:'wx'});
}
