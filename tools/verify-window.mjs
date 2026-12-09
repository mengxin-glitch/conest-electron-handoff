import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {BrowserWindow} from 'electron';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root,'preview');
const sourceAudit = () => JSON.parse(fs.readFileSync(path.join(out,'profile-audit.json'),'utf8'));
const hash = text => createHash('sha256').update(text).digest('hex');

export async function runWindowCheck({window,studio,pets,integration,profile,phase}) {
  const checks=[];
  const log = value => {checks.push(value);};
  const run = (fn,...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`,true);
  const query = selector => run(q=>!!document.querySelector(q),selector);
  const choose = (selector,value) => run((q,v)=>{const node=document.querySelector(q);node.value=v;node.dispatchEvent(new Event('change'));},selector,value);
  const click = selector => run(q=>{const b=document.querySelector(q);if (!b || b.disabled) throw Error('missing control: '+q);b.click();},selector);
  const wait = async (check,label) => {
    for (let i=0;i<100;i++) {if (await check()) return;await pause(70);}
    throw Error('等待界面状态超时：'+label);
  };
  const requests = () => studio.db.db.prepare('SELECT COUNT(*) n FROM model_requests').get().n;
  const scope = studio.family.record().members.find(o=>o.key==='fish');
  const roleId = scope.id;
  const roleName=studio.db.role(roleId).name;
  const conversationId=studio.db.db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop'").get(roleId).id;
  const pathFor = name=>path.join(profile.directory,name);
  const remember = () => studio.story.view({roleId});
  const beforeDraft = remember();
  const draftsBefore = beforeDraft.drafts.map(({taskId})=>hash(studio.story.draft({roleId,storyId:beforeDraft.work.id,taskId}).body));
  const beforeCount = requests();
  const archive=phase==='archive';
  const syntheticArchive=archive&&studio.db.setting('offline.profile')?.kind==='private-candidate';
  const resumeSelector=archive?'[data-home-landing-story]':'.home-resume button';
  await wait(()=>query(resumeSelector),'客厅上次共创入口');
  assert.equal(window.isVisible(),true);
  assert.equal(await query('.home-hero-copy'),true);
  if(archive){
    assert(await run(()=>document.querySelector('[data-home-landing-talk]')?.textContent==='查看原私聊'));
    assert(await run(()=>document.querySelector('[data-home-landing-story]')?.textContent==='看看上次写到哪儿'));
    assert(await run(()=>document.querySelector('.home-landing-notice')?.textContent.includes('原档查阅副本')));
  }else{
    assert(await run(()=>document.querySelector('.home-resume').textContent.includes('上次和')));
    assert(!await run(()=>document.querySelector('.home-resume').textContent.includes('窗边的纸鲸鱼')));
  }
  assert.equal(requests(),beforeCount);
  log('真实 Electron 客厅保留上次共创入口且没有自动调用');

  if (phase==='archive') {
    const expected = syntheticArchive?JSON.parse(fs.readFileSync(pathFor('home-landing-fixture.json'),'utf8')):sourceAudit().members.find(o=>o.seat==='fish');
    assert.equal(roleId,expected.stableRoleId);
    assert.equal(conversationId,expected.originalPrivateConversationId);
    assert.equal(beforeDraft.work.draftCount,2);
    const old = studio.db.history(roleId,'desktop');
    const copies = studio.db.memories(roleId,'desktop');
    if(!syntheticArchive){
      assert.equal(old.length,expected.originalPrivateMessageCount);
      assert.equal(copies.length,expected.privateMemoryRecords);
    }
    assert(copies[0].sourceIds.length);
    const source = studio.db.memory.inspectSourceForOwner(roleId,'desktop',copies[0].sourceIds[0]);
    assert(source.body);
    assert.throws(()=>studio.db.memory.inspectSourceForOwner(studio.family.record().members.find(o=>o.key==='mom').id,'desktop',source.id));
    assert.equal(studio.db.memory.memoryAvailable(roleId,'desktop',copies[0].id),false);
    log('隔离副本保留原身份、原私聊、两稿和可查来源，其他角色无法查看此出处');
    await click('[data-home-landing-talk]');
    await wait(()=>run(id=>document.querySelector('.page-content')?.dataset.chatScope===JSON.stringify([id,'desktop'])&&!!document.querySelector('.chat-box'),roleId),'查看原私聊');
    assert.equal(await query('.composer textarea'),false);
    assert.equal(requests(),beforeCount);
    await click('button[data-view="family"]');
    await wait(()=>query(resumeSelector),'回到只读首屏');
    await click(resumeSelector);
    await wait(()=>query('.story-card[data-home-resumed="true"]'),'原稿回访');
    assert(await run(name=>document.querySelector('#page-title').textContent.includes(name),roleName));
    assert.equal(await query('.composer textarea'),false);
    await run(()=>{[...document.querySelectorAll('.story-card button')].find(b=>b.textContent==='查看稿件').click();});
    await wait(()=>query('.story-draft-dialog[open]'),'原稿详情');
    assert(await run(()=>document.querySelector('.story-draft-body').textContent.trim().length>10));
    await click('.story-draft-dialog button');
    await click('button[data-view="memory"]');
    await wait(()=>query('.memory-item'),'原记忆书架');
    await run(()=>{[...document.querySelectorAll('.memory-item button')].find(b=>b.textContent==='查看来源').click();});
    await wait(()=>run(()=>[...document.querySelectorAll('dialog[open] h2')].some(n=>n.textContent==='来源原文')),'出处原文');
    assert.equal(requests(),beforeCount);
    assert.equal((await run((id)=>window.studio.invoke('chat.send',{roleId:id,content:'验收不应生成'}),roleId)).ok,false);
    assert.equal(requests(),beforeCount);
    log('通过正常界面进入原私聊，能打开原稿、记忆来源并核对原档副本保持查阅');
  } else {
    if (phase==='before-restart') {
      assert.equal(beforeDraft.work.draftCount,1);
      fs.writeFileSync(path.join(out,'客厅首页.png'),(await window.capturePage()).toPNG());
      await click('.integration-room summary');
      await click('button[data-family-focus="integration-room-choice-0"]');
      assert.equal(integration.view().residents.find(r=>r.roleId===roleId).location,'客厅');
      const portraits = await run(()=>[...document.querySelectorAll('.integration-room select option')].find(o=>o.textContent==='小女儿')?.value);
      assert(portraits);
      await choose('.integration-room select',portraits);
      await click('.integration-room__move-confirm');
      await wait(()=>Promise.resolve(integration.view().residents.find(r=>r.roleId===roleId).location==='厨房'),'保存位置');
      await wait(()=>run(()=>document.querySelector('.home-person.fish small')?.textContent.startsWith('厨房')),'客厅人物位置');
      assert(await run(()=>document.querySelector('.integration-room__picture')?.src.endsWith('kitchen.webp')));
      await wait(()=>run(()=>{const img=document.querySelector('.integration-room__picture');return img?.complete&&img.naturalWidth>0;}),'房间图片');
      await run(()=>document.querySelector('.integration-room').scrollIntoView({block:'start',behavior:'instant'}));
      await pause(160);
      fs.writeFileSync(path.join(out,'客厅和小屋.png'),(await window.capturePage()).toPNG());
      assert.equal((await run(()=>window.studio.invoke('pets.legacy'))).ok,true);
      await wait(()=>Promise.resolve(pets.status().visible),'桌宠窗口显示');
      const pet = BrowserWindow.getAllWindows().find(w=>w!==window&&w.webContents.getURL().startsWith('cohabit://pets/'));
      assert(pet?.isVisible());
      await wait(()=>pet.webContents.executeJavaScript(`(() => {const m=document.querySelector('.pet.fish');return m?.querySelector('.pet-location')?.textContent==='位置：厨房' && m?.querySelector('img.pet-whale')?.naturalWidth>0;})()`),'桌宠位置与小鲸鱼立绘');
      assert(await pet.webContents.executeJavaScript(`document.querySelector('footer').getBoundingClientRect().bottom<=innerHeight && document.querySelector('#quit').getBoundingClientRect().bottom<=innerHeight`));
      fs.writeFileSync(path.join(out,'桌面伙伴.png'),(await pet.capturePage()).toPNG());
      await pet.webContents.executeJavaScript(`document.querySelector('.pet.fish').click();document.querySelector('#private').click();`);
      await wait(()=>query('.chat-box'),'桌宠回到原私聊');
      assert(await run(name=>document.querySelector('#page-title').textContent.includes(name),roleName));
      log('切房只查看，显式移动保存后客厅和桌宠共享房间与角色，桌宠能回原私聊');
      await click('button[data-view="family"]');
      await wait(()=>query('.home-resume button'),'回到客厅');
      fs.writeFileSync(pathFor('before-restart.json'),JSON.stringify({pid:process.pid,roleId,conversationId,
        storyId:beforeDraft.work.id,draftsBefore,requests:beforeCount}));
    } else {
      const previous=JSON.parse(fs.readFileSync(pathFor('before-restart.json'),'utf8'));
      assert.notEqual(previous.pid,process.pid);
      assert.equal(roleId,previous.roleId);
      assert.equal(conversationId,previous.conversationId);
      assert.equal(beforeDraft.work.id,previous.storyId);
      assert.deepEqual(draftsBefore,previous.draftsBefore);
      assert.equal(beforeCount,previous.requests);
      assert.equal(integration.view().residents.find(r=>r.roleId===roleId).location,'厨房');
      log('退出整个 Electron 进程后重开，原身份、私聊、稿件和房间位置一致');
      await click('.home-resume button');
      await wait(()=>query('.story-card[data-home-resumed="true"] .story-input-jump'),'回原稿件和输入区');
      await click('.story-input-jump');
      assert(await run(()=>document.activeElement===document.querySelector('.composer textarea')));
      const send = async input => {
        const count = requests();
        await run(value=>{const field=document.querySelector('.composer textarea');field.value=value;field.dispatchEvent(new Event('input'));document.querySelector('.composer button.primary').click();},input);
        await wait(()=>Promise.resolve(requests()===count+1&&!studio.jobs.size),'本机回合完成');
      };
      await send('散步时记得带哪一个保温杯？');
      await wait(()=>run(()=>[...document.querySelectorAll('.message.assistant')].some(x=>x.textContent.includes('按原来保存的约定')&&x.textContent.includes('蓝色保温杯'))),'实际回复引用合成记忆');
      assert.equal(remember().work.draftCount,1);
      await send('接着上次写一稿。');
      await wait(()=>Promise.resolve(remember().work.draftCount===2),'真实本地保存第二稿');
      assert.equal(remember().work.id,previous.storyId);
      assert.equal(hash(studio.story.draft({roleId,storyId:beforeDraft.work.id,taskId:beforeDraft.drafts[0].taskId}).body),draftsBefore[0]);
      await wait(()=>run(()=>document.querySelector('.story-save-state')?.textContent.includes('2 稿')),'新稿实际显示');
      fs.writeFileSync(path.join(out,'重开接续.png'),(await window.capturePage()).toPNG());
      log('原来保存的这条合成记忆出现在回话中，手动续写实际新增一稿，旧稿逐字保留');

      await run(()=>{
        const button=[...document.querySelectorAll('.story-card button')].find(b=>b.textContent==='先暂停创作');
        if(!button||button.disabled)throw Error('找不到暂停共创按钮。');
        button.click();
      });
      await wait(()=>query('.story-card[data-story-active="false"]'),'切回普通私聊');
      const input='验证普通私聊能保存这一句。';
      const answer='这是一句本机演练回应。';
      await send(input);
      await wait(()=>run((text,reply)=>{
        const rows=[...document.querySelectorAll('.messages .message p')];
        return rows.at(-2)?.textContent===text&&rows.at(-1)?.textContent===reply;
      },input,answer),'普通回复出现在原私聊');
      const saved=studio.db.db.prepare(`SELECT t.conversation_id,t.state,t.model_state,t.context_id,
          m.content,s.id AS source_id,s.status AS source_status,d.context_id AS source_context,
          a.state AS attempt_state,a.evidence_json,r.status AS request_status
        FROM messages u JOIN task_messages i ON i.message_id=u.id AND i.phase='input'
        JOIN runtime_tasks t ON t.id=i.task_id JOIN task_messages o ON o.task_id=t.id AND o.phase='output'
        JOIN messages m ON m.id=o.message_id JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id
        JOIN message_derivations d ON d.message_id=m.id
        JOIN task_attempts a ON a.task_id=t.id AND a.kind='model'
        JOIN model_requests r ON r.id=a.request_id
        WHERE u.role_id=? AND u.room='desktop' AND u.content=?`).all(roleId,input);
      assert.equal(saved.length,1);
      const row=saved[0];
      assert.equal(row.conversation_id,conversationId);
      assert.equal(row.source_context,row.context_id);
      assert.equal(row.source_status,'active');
      assert.equal(studio.db.memory.readSourceForContext(roleId,'desktop',row.source_id).body,answer);
      assert.equal(row.content,answer);
      assert.equal(row.state,'completed');
      assert.equal(row.model_state,'completed');
      assert.equal(row.request_status,'completed');
      assert.equal(row.attempt_state,'succeeded');
      assert.equal(JSON.parse(row.evidence_json).local,'adopted');
      assert.equal(remember().work.draftCount,2);
      log('暂停共创后从界面正常发出私聊，原会话的回复、可核对来源和完成回执一致。');
    }
  }

  const report={ok:true, phase, electron:process.versions.electron, checks,
    beforeRequests:beforeCount, afterRequests:requests(), archive:profile.archive,
    modelMode:profile.archive?'closed':'deterministic-local',
    savedDrafts:remember().work.draftCount};
  fs.writeFileSync(syntheticArchive?pathFor(`window-${phase}.json`):path.join(out,`window-${phase}.json`),JSON.stringify(report,null,2)+'\n');
}
