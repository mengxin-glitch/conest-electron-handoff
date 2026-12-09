import assert from 'node:assert/strict';
import path from 'node:path';
import {
  alternateDraft, avatarKey, draftKey, firstDraft, firstTurn, keyword, original, readLibrary,
  retainedDraft, secondDraft, secondTurn, targetCount,
} from './continuity-fixture.mjs';

const older = '[data-continuity-older]';
const search = '[data-continuity-search]';
const query = '[data-continuity-query]';
const result = '[data-continuity-result]';
const message = id => `.message[data-continuity-message="${id}"]`;
const latest = '[data-continuity-latest]';
const saved = '[data-continuity-draft-state="saved"]';
const roomPicker = 'select[aria-label="会话"]';
const rolePicker = 'select[aria-label="聊天伙伴"]';
const setting = (db,key) => JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');

export async function verifyContinuity({marker,seedOnly,scratch,library,tools,exec,withWindow,until,click,shown,
  goHome,homeChat,scoped,draft,setDraft,enter,screenshot,history,checks,calls,requestCount}) {
  const {roleId,otherRoleId,conversationId,alternativeRoom,alternateConversationId,ids,originalMessageId} = marker;
  const originalRow = message(originalMessageId);
  const view = read => readLibrary(library,read);
  const originalRows = db => db.prepare("SELECT id,speaker,content,created FROM messages WHERE role_id=? AND room='desktop' ORDER BY created,rowid").all(roleId);
  const assertCalls = expected => {
    assert.deepEqual(calls(),expected);
    assert.equal(requestCount(),expected.length,'包含无效请求在内的回环总次数');
  };
  const checkDraft = (id,text) => {
    const value = view(db => setting(db,draftKey(id)));
    assert.equal(value?.format,1);
    assert.equal(value.text,text);
    assert(value.revision && Number.isSafeInteger(value.updatedAt));
    return value;
  };
  const backup = async () => {
    const child = await exec(process.execPath,['--no-warnings',path.join(tools,'continuity-fixture.mjs'),'backup',scratch],
      {timeout:60000,windowsHide:true});
    const summary = JSON.parse(child.stdout);
    assert(summary.isolated && summary.roles >= 3 && summary.messages >= targetCount);
    if (!seedOnly) assert(summary.memories >= 1 && summary.persistedDrafts >= 2);
    checks.push(`生产备份与分离恢复校验通过：${summary.roles} 个角色、${summary.messages} 条消息、${summary.memories} 条记忆、${summary.persistedDrafts} 份未送草稿；恢复档禁止模型且原档资料不变`);
  };
  assertCalls([firstTurn]);
  const seeded = view(db => {
    const rows = originalRows(db);
    assert.deepEqual(rows.slice(0,targetCount).map(row => row.id),ids);
    assert.equal(rows.length,targetCount+3,'预置历史、共创来信、回复与稿件');
    assert(new Set(rows.slice(0,targetCount).map(row => new Date(row.created).toISOString().slice(0,10))).size >= 3);
    assert.equal(rows.find(row => row.content === firstTurn).created,marker.yesterday);
    assert.equal(new Date(marker.yesterday+86_400_000).toISOString().slice(0,10),new Date().toISOString().slice(0,10));
    const sameKeyword = db.prepare('SELECT id,role_id,room FROM messages WHERE instr(content,?)>0').all(keyword);
    assert.deepEqual(sameKeyword.filter(row => row.role_id === roleId && row.room === 'desktop').map(row => row.id),[originalMessageId]);
    assert(sameKeyword.some(row => row.id === marker.alternateId && row.role_id===roleId && row.room===alternativeRoom));
    assert(sameKeyword.some(row => row.id === marker.otherId && row.role_id===otherRoleId && row.room==='desktop'));
    assert(sameKeyword.some(row => row.role_id===roleId && row.room===marker.groupRoom));
    assert.equal(setting(db,avatarKey(roleId))?.revision,marker.avatarRevision);
    return rows.length;
  });
  checks.push(`正式 core 预置 ${targetCount} 条三日原私聊、另一角色／会话／群的同词阴性，以及前一 UTC 日的回环首稿`);
  if (seedOnly) { await backup(); assertCalls([firstTurn]); return; }

  const buttonText = (d,container,name) => until(() => d.run((q,text) => {
    const button = [...document.querySelectorAll(q)].find(node => !node.disabled && node.getClientRects().length && node.textContent.trim() === text);
    if (!button) return false;
    button.click();
    return true;
  },container,name),`点击「${name}」`);
  const pick = (d,selector,value) => until(() => d.run((q,v) => {
    const select = document.querySelector(q);
    if (!select || ![...select.options].some(option => option.value === v)) return false;
    select.value = v;
    select.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  },selector,value),`切换 ${selector}`);
  const waitScope = (d,id,room='desktop') => until(() => scoped(d,id,room),'私聊角色会话范围');
  const openPrivate = async d => {
    await click(d,homeChat);
    await waitScope(d,roleId);
  };
  const update = async (d,text) => {
    await until(() => shown(d,'textarea[data-daily-chat-input]'),'私聊输入框');
    await setDraft(d,text);
    await until(() => shown(d,saved),'草稿已写入 SQLite');
    assert.equal(await draft(d),text);
  };
  const pendingDraft = async (d, text) => {
    const pending = await d.run(value => {
      const input = document.querySelector('textarea[data-daily-chat-input]');
      if (!input) throw new Error('私聊输入框尚未打开');
      // Keep this test edit pending until the real close handshake runs.
      const originalTimer = window.setTimeout;
      window.setTimeout = (action, timeout, ...args) => originalTimer.call(window, action, timeout === 200 ? 30_000 : timeout, ...args);
      try {
        input.focus();
        input.value = value;
        input.dispatchEvent(new InputEvent('input', {bubbles:true}));
        return !!document.querySelector('[data-continuity-draft-state="unsaved"]');
      } finally { window.setTimeout = originalTimer; }
    }, text);
    assert.equal(pending, true, '关闭前最后一笔文字仍等候自动保存');
  };
  const searchKeyword = async (d,expected) => {
    if (!(await d.run(q => !!document.querySelector(q)?.getClientRects().length,query))) await click(d,search);
    await until(() => d.run((q,value) => {
      const input = document.querySelector(q);
      if (!input || !input.getClientRects().length) return false;
      input.focus();
      input.value = value;
      input.dispatchEvent(new InputEvent('input',{bubbles:true}));
      return true;
    },query,keyword),'搜索栏输入合成关键词');
    await until(() => shown(d,`${result}[data-continuity-result="${expected}"]`),'指定范围中的搜索结果');
    const found = await d.run(q => [...document.querySelectorAll(q)].map(row => row.dataset.continuityResult),result);
    assert.deepEqual(found,[expected],'搜索仅返回当前私聊的匹配，不串角色、分支或群');
  };
  const checkMemorySource = async d => {
    await click(d,'#nav [data-view="memory"]');
    await until(() => d.run(text => [...document.querySelectorAll('.memory-item > p')].some(node => node.textContent === text),original),'书架显示新保存的合成原话');
    await buttonText(d,'.memory-item button','查看来源');
    await until(() => d.run(text => [...document.querySelectorAll('dialog[open] > pre')].some(node => node.textContent === text),original),'书架打开关联的来源原文');
    await screenshot(d,'原话来源.png');
    await buttonText(d,'dialog[open] > button','关闭');
  };
  const checkStory = async (d,count,text) => {
    await until(() => d.run(n => document.querySelector('.story-card .story-save-state')?.textContent.includes(`实际保存：${n} 稿`),count),`原共创实际已保存 ${count} 稿`);
    if (!(await shown(d,'.story-card[open]'))) await click(d,'.story-card summary');
    await buttonText(d,'.story-card button','查看稿件');
    await until(() => d.run((n,body) => {
      const dialog = document.querySelector('.story-draft-dialog[open]');
      return dialog?.querySelector('h2')?.textContent.endsWith(`第${n}稿`) && dialog?.querySelector('.story-draft-body')?.textContent.includes(body);
    },count,text),`核对第 ${count} 稿正文`);
    await screenshot(d,`共创第${count}稿.png`);
    await buttonText(d,'.story-draft-dialog button','关闭稿件');
  };

  await withWindow('隔夜首次启动',async d => {
    await openPrivate(d);
    assert(!(await shown(d,originalRow)),'最旧的原话未由初页预加载');
    for (let i=0;i<10 && !(await shown(d,originalRow));i++) {
      const count = await d.run(() => document.querySelectorAll('[data-continuity-message]').length);
      await click(d,older);
      await until(async () => await d.run(() => document.querySelectorAll('[data-continuity-message]').length) > count,'分页追加更早记录');
    }
    assert(await shown(d,originalRow),'实际向前翻出旧原话');
    const ordered = await d.run(() => [...document.querySelectorAll('[data-continuity-message]')].map(row => row.dataset.continuityMessage));
    assert.equal(new Set(ordered).size,ordered.length,'翻页未引入重复消息');
    const subsequence = ordered.filter(id => ids.includes(id));
    assert.deepEqual(subsequence,ids.filter(id => subsequence.includes(id)),'更早消息保持原顺序');
    await click(d,latest);
    await until(async () => await shown(d,message(ids.at(-1))) && !(await shown(d,originalRow)),'返回最新后旧原话不在 DOM');
    await searchKeyword(d,originalMessageId);
    await click(d,`${result}[data-continuity-result="${originalMessageId}"]`);
    await until(() => d.run((q,h,text) => {
      const row = document.querySelector(q), log = document.querySelector(h);
      const r = row?.getBoundingClientRect(), l = log?.getBoundingClientRect();
      return row?.textContent.includes(text) && r?.height > 0 && l && r.top < l.bottom && r.bottom > l.top;
    },`${originalRow}.continuity-located`,history,original),'点搜索结果实际滚入原消息');
    await screenshot(d,'搜索定位旧原话.png');
    await buttonText(d,`${originalRow} button`,'记住这件事');
    await until(() => d.run(text => document.querySelector('#editor[open] #editor-title')?.textContent === '记下一件事' &&
      document.querySelector('#editor-fields textarea')?.value === text,original),'记忆编辑器引用原消息');
    await pick(d,'#editor select[aria-label="这条记录的性质"]','observation');
    await click(d,'#editor-form button[type="submit"]');
    await until(async () => !(await shown(d,'#editor[open]')),'保存记忆编辑器');
    // Re-open the search anchor after the ordinary editor refresh, then return to the latest page.
    await searchKeyword(d,originalMessageId);
    await click(d,`${result}[data-continuity-result="${originalMessageId}"]`);
    await click(d,latest);
    await until(() => shown(d,message(ids.at(-1))),'定位之后返回最新私聊');
    await checkMemorySource(d);
    await goHome(d);
    await openPrivate(d);
    const heldDraft = '合成原私聊草稿：退出前还要改一句。';
    await update(d,heldDraft);
    checkDraft(conversationId,heldDraft);
    await pick(d,roomPicker,alternativeRoom);
    await waitScope(d,roleId,alternativeRoom);
    await until(async () => await draft(d) === '','另一会话空草稿');
    await searchKeyword(d,marker.alternateId);
    await update(d,alternateDraft);
    checkDraft(alternateConversationId,alternateDraft);
    await pick(d,rolePicker,otherRoleId);
    await waitScope(d,otherRoleId);
    await until(async () => await draft(d) === '','另一位角色的输入框已打开且草稿为空');
    await searchKeyword(d,marker.otherId);
    await goHome(d);
    await openPrivate(d);
    await until(async () => await draft(d) === heldDraft,'原会话保持自己的草稿');
    await pendingDraft(d,secondTurn);
    assert.equal(checkDraft(conversationId,heldDraft).text,heldDraft,'点击关闭前旧版本仍在磁盘');
    assertCalls([firstTurn]);
  });
  const submitted = checkDraft(conversationId,secondTurn);
  assert.equal(view(db => originalRows(db).length),seeded,'首次 Win32 关闭前未自动送出草稿');
  checks.push('实窗分页、搜索定位和原话记忆通过；同词互为阴性的角色、支线和群未串入；关闭主窗口保存自动保存前的最后一笔草稿');

  await withWindow('隔夜重开与续稿',async d => {
    await click(d,'#open-pets');
    await d.withPet(async pet => {
      await until(() => pet.run(role => {
        const selected = [...document.querySelectorAll('#members .pet')].find(button => button.dataset.roleId === role);
        if (!selected) return false;
        selected.click();
        const privateChat = document.querySelector('#private');
        if (!privateChat || privateChat.disabled) return false;
        privateChat.click();
        return true;
      },roleId),'桌面伙伴回到原私聊');
    });
    await waitScope(d,roleId);
    await until(async () => await draft(d) === secondTurn,'桌面伙伴带回原私聊的待发草稿');
    await goHome(d);
    await buttonText(d,'button','回到这段共创');
    await waitScope(d,roleId);
    await until(async () => await draft(d) === secondTurn,'Win32 关闭重开后回显待发草稿');
    assertCalls([firstTurn]);
    await checkStory(d,1,firstDraft);
    await d.run(() => document.querySelector('textarea[data-daily-chat-input]').focus());
    await enter(d);
    await checkStory(d,2,secondDraft);
    await until(async () => await draft(d) === '','接收来信后清空当前编辑框');
    assertCalls([firstTurn,secondTurn]);
    const after = view(db => setting(db,draftKey(conversationId)));
    assert(!after || (after.text === '' && after.revision !== submitted.revision),'事务消费已发送的持久草稿版本');
    checkDraft(alternateConversationId,alternateDraft);
  });
  view(db => {
    const after = originalRows(db);
    const received = after.filter(row => row.speaker === 'user' && row.content === secondTurn);
    assert.equal(after.length,seeded+3);
    assert.equal(received.length,1);
    assert.equal(new Date(received[0].created).toISOString().slice(0,10),new Date(marker.yesterday+86_400_000).toISOString().slice(0,10));
    const work = setting(db,`story.work.v1:${marker.storyId}`);
    assert(work?.conversationId === conversationId && work.draftCount === 2);
    assert.equal(db.prepare('SELECT source_id FROM memories WHERE role_id=? AND content=?').get(roleId,original)?.source_id,originalMessageId);
  });
  checks.push('Win32 正常关闭和重开后打开同一段共创，合成隔夜首稿留存且无自动发送；手动键入回车只落一条来信，消费 SQLite 草稿并保存第二稿');

  const finalDraft = retainedDraft + '\n退出前这句也已保留。';
  await withWindow('备份前原档',async d => {
    await openPrivate(d);
    await until(async () => await draft(d) === '','再次重开未恢复已发送草稿');
    await click(d,'#open-pets');
    await d.withPet(pet => until(() => shown(pet,'#quit'),'桌面伙伴退出按钮就绪'));
    await update(d,retainedDraft);
    await screenshot(d,'待发草稿已保存.png');
    await pendingDraft(d,finalDraft);
    checkDraft(conversationId,retainedDraft);
  }, {exitFromPet:true});
  checkDraft(conversationId,finalDraft);
  checkDraft(alternateConversationId,alternateDraft);
  checks.push('桌面伙伴的全部退出同样会保存自动保存前的最后一笔文字');
  await backup();
  await withWindow('分离恢复副本',async d => {
    await openPrivate(d);
    await until(() => d.run(text => {
      const restored = document.querySelector('[data-continuity-draft-preview]');
      return restored?.textContent === text && !document.querySelector('textarea[data-daily-chat-input]') &&
        document.querySelector('[data-continuity-draft-state="readonly"]');
    },finalDraft),'恢复副本回读草稿且保持只读');
    await searchKeyword(d,originalMessageId);
    await click(d,`${result}[data-continuity-result="${originalMessageId}"]`);
    await until(() => shown(d,`${originalRow}.continuity-located`),'恢复副本可定位原话');
    await screenshot(d,'恢复副本只读.png');
  }, {restored:true});
  checkDraft(conversationId,finalDraft);
  assertCalls([firstTurn,secondTurn]);
  checks.push('以分离恢复副本启动正式程序，原私聊可以搜回原话并只读查看草稿，模型请求零增加');

  const {verifyProposalSettings} = await import('./continuity-proposal.mjs');
  await verifyProposalSettings({withWindow, until, click, shown, screenshot, goHome, library, checks});

  const {verifyTimeline} = await import('./timeline-verify.mjs');
  await verifyTimeline({withWindow, until, click, shown, screenshot, goHome, homeChat, scoped, library, checks});
}
