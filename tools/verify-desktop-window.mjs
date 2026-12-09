import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const message = '实窗验收时把蓝色纸船放在窗边。';
const outputMarker = 'CONEST_DESKTOP_OK';
const expectedWindows = Object.freeze(['main', 'pet', 'recovery']);
const recallControl = '.turn-recall [aria-label="本轮记忆依据"]';
const sourceControl = '[aria-label="核对来源原话"]';
const reviewFixtures = process.defaultApp === true ? await import('./verify-review-window.mjs') : null;

function nativeHandle(window) {
  const handle = window.getNativeWindowHandle();
  assert.ok(
    handle.some(byte => byte !== 0),
    '必须存在真实的 Windows 窗口句柄。'
  );
  return handle.toString('hex');
}

async function checkPetTransparency(pet) {
  const requirePackage = createRequire(new URL('../app.asar/package.json', import.meta.url));
  const sharp = requirePackage('sharp');
  const image = await pet.capturePage();
  assert.equal(image.isEmpty(), false, '真实桌宠窗口应绘制出内容。');
  const alpha = await sharp(image.toPNG()).ensureAlpha().extractChannel('alpha').raw().toBuffer();
  assert.ok(alpha.includes(0), '桌宠窗口应有完全透明的像素。');
  assert.ok(
    alpha.some(value => value > 0),
    '桌宠窗口应有可见内容。'
  );
}

async function moveAndCheckPet({ui, window, getPets, role, room, turnScope}) {
  await ui.clickButton('.stage-topbar', '家庭客厅');
  await ui.wait(
    () =>
      ui.run(name => {
        const target = [...document.querySelectorAll('.constellation-node')].find(
          control => control.querySelector('strong')?.textContent === name
        );
        if (!target) return false;
        target.click();
        return true;
      }, role.name),
    '选中客厅里的合成伙伴'
  );
  await ui.fill('.eco-wrap select', '厨房');
  await ui.wait(() => ui.hasText('.constellation-node.targeted small', '厨房'), '客厅位置');
  await ui.click('[title="透明桌面伙伴"]');
  const pet = await ui.wait(() => {
    const candidate = getPets();
    return candidate?.isVisible() && candidate;
  }, '桌面伙伴窗口');
  assert.match(pet.webContents.getURL(), /^cohabit:\/\/pets\/pet\.html$/u);
  assert.equal(pet.isResizable(), false);
  const pets = reviewFixtures.driver(pet);
  await pets.wait(
    () =>
      pets.run(name => {
        const card = [...document.querySelectorAll('.pet-card')].find(
          item => item.querySelector('strong')?.textContent === name
        );
        return card?.querySelector('.pet-location')?.textContent.trim() === '位置：厨房';
      }, role.name),
    '桌宠同步显示厨房'
  );
  const handle = nativeHandle(pet);
  await checkPetTransparency(pet);
  await pets.clickButton('.pet-actions', '暂停全部');
  await pets.wait(() => pets.hasText('.pet-card[data-state="paused"] .pet-status', '全家已暂停'), '桌宠暂停状态');
  await ui.wait(async () => (await ui.call('snapshot')).runtime.paused === true, '主窗口收到暂停状态');
  await pets.wait(
    () =>
      pets.run(name => {
        const card = [...document.querySelectorAll('.pet-card')].find(
          item => item.querySelector('strong')?.textContent === name
        );
        if (!card) return false;
        card.click();
        return card.getAttribute('aria-pressed') === 'true';
      }, role.name),
    '桌宠选择伙伴'
  );
  await pets.clickButton('.pet-actions', '单独聊聊');
  await ui.wait(
    async () => window.webContents.getURL().endsWith('#/chat') && (await ui.hasText('.spatial-turn.is-owner', message)),
    '桌宠返回原私聊'
  );
  assert.equal((await ui.call('history', room)).conversation.id, turnScope.conversationId);
  return handle;
}

function recoveryFiles(database) {
  const directory = path.dirname(database);
  return {
    filenames: fs.readdirSync(directory).sort(),
    databaseSha256: reviewFixtures.digest(database),
    reportSha256: reviewFixtures.digest(path.join(directory, 'restore-report.json')),
  };
}

async function checkRecovery({ui, window, getRecovery, role, turnScope, verifyRoot}) {
  await ui.click('[aria-label="模型与安全控制台"]');
  await ui.clickButton('.right-wing', '安全');
  await ui.clickButton('.right-wing', '完整备份');
  await ui.wait(() => ui.hasText('.toast-text', '备份完成'), '合成资料完整备份');
  await ui.clickButton('.right-wing', '隔离恢复');
  await ui.wait(() => ui.hasText('.toast-text', '隔离恢复副本已建'), '隔离恢复副本就绪');
  const database = reviewFixtures.singleArtifact(verifyRoot, 'restores', path.join('library', 'life.sqlite'));
  const before = recoveryFiles(database);
  assert.ok(!before.filenames.some(name => /^life\.sqlite-(wal|shm|journal)$/u.test(name)));
  const {latestRestore, appVersion, schemaVersion} = await ui.call('maintenance.status');
  const {isolation} = JSON.parse(fs.readFileSync(path.join(path.dirname(database), 'restore-report.json'), 'utf8'));
  assert.equal(latestRestore?.restoreId, isolation.restoreId);
  await ui.clickButton('.right-wing', '打开最近恢复');
  const recovery = await ui.wait(() => {
    const candidate = getRecovery();
    return candidate?.isVisible() && candidate;
  }, '隔离恢复窗口');
  assert.match(recovery.webContents.getURL(), /^cohabit:\/\/app\/review-recovery\.html$/u);
  assert.equal(recovery.getParentWindow(), window);
  const handle = nativeHandle(recovery);
  const restored = reviewFixtures.driver(recovery);
  await restored.wait(() => restored.visible('[data-review-recovery-ready]'), '恢复窗口加载资料');
  await restored.fill('[data-review-recovery-role]', role.id);
  await restored.fill('[data-review-recovery-conversation]', turnScope.conversationId);
  const history = '[data-review-recovery-history]';
  const older = '[data-review-recovery-more="history"]';
  await restored.wait(() => restored.visible(older), '恢复窗口加载最新一页历史');
  assert.equal(await restored.hasText(history, message), false, '较早的原话应位于下一页。');
  await restored.click(older);
  await restored.wait(() => restored.hasText(history, message), '恢复窗口翻页显示原话');
  const status = await restored.call('recovery.status');
  assert.equal(status.schemaVersion, schemaVersion);
  assert.equal(status.isolated, true);
  assert.equal(status.readOnly, true);
  assert.equal(status.verified, true);
  assert.equal(status.restoreId, latestRestore.restoreId);
  assert.equal(
    (await restored.ipc('chat.send', {roleId: role.id, content: '隔离副本禁止提交'})).code,
    'REVIEW_RECOVERY_ACTION'
  );
  recovery.close();
  await ui.wait(() => recovery.isDestroyed(), '隔离恢复窗口关闭');
  assert.deepEqual(recoveryFiles(database), before, '隔离副本查阅前后的文件应完全一致。');
  return {handle, databaseSha256: before.databaseSha256, reportSha256: before.reportSha256, appVersion, schemaVersion};
}

async function checkMemoryShelfLayout(ui, window) {
  const [width, height] = window.getContentSize();
  window.setContentSize(940, 640);
  try {
    return await ui.wait(
      () =>
        ui.run(() => {
          if (innerWidth !== 940) return false;
          const shelf = document.querySelector('.right-wing .wing-scroll');
          const sourceLabel = shelf?.querySelector('.mem-label');
          const composer = document.querySelector('.omnibar-input');
          const bounds = composer?.getBoundingClientRect();
          if (!shelf || !sourceLabel || !bounds || bounds.width <= 100) return false;
          const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
          if (hit !== composer || shelf.scrollWidth > shelf.clientWidth + 1) return false;
          return {width: innerWidth, height: innerHeight, shelfAlongsideChat: true, fullMemoryLabel: true};
        }),
      '窄窗同时显示记忆和可用输入区，记忆可完整阅读'
    );
  } finally {
    window.setContentSize(width, height);
  }
}

async function checkPrivateMemory({ui, window, role, room, turnScope}) {
  await ui.clickButton('.stage-topbar', '私聊主舞台');
  await ui.click(`.companion-orb-row[title=${JSON.stringify(role.name)}]`);
  await ui.fill('.omnibar-input', message);
  await ui.click('[aria-label="发送消息"]');
  await ui.wait(() => ui.visible('.spatial-turn.is-agent .spatial-text'), '收到合成本机回复');
  const turn = await ui.call('turn.status', turnScope);
  assert.ok(turn?.turnId);
  const save = '.spatial-turn.is-owner .spatial-meta [title="收入记忆书架"]';
  await ui.wait(() => ui.hasText(save, '记住'), '无需悬停的记住按钮');
  await ui.click(save);
  const memory = await ui.wait(async () => {
    const history = await ui.call('history', room);
    return history.memories.find(item => item.content === message && item.usable && item.sourceIds.length === 1);
  }, '带原话出处的记忆');
  const [sourceId] = memory.sourceIds;
  assert.equal((await ui.call('memory.source', {...room, id: sourceId})).body, message);
  await ui.wait(() => ui.hasText('.spatial-turn.is-owner .remembered-state', '已记住'), '记住操作反馈');
  if (await ui.visible('[title^="展开右边栏"]')) await ui.click('[title^="展开右边栏"]');
  const compactLayout = await checkMemoryShelfLayout(ui, window);
  await ui.click('.mem-glass-card .src-pill');
  await ui.clickButton('[aria-label="原文来源核对"]', '撤回该原文来源');
  await ui.wait(async () => {
    const history = await ui.call('history', room);
    return (
      history.messages.some(item => item.content === message) &&
      history.memories.some(item => item.id === memory.id && !item.usable)
    );
  }, '撤回后原话保留且记忆不可召回');
  assert.equal((await ui.call('turn.read', {...turnScope, turnId: turn.turnId})).reply.status, 'withheld');
  return {visibleRememberAction: true, showsSavedState: true, compactLayout};
}

async function checkTurnRecall(ui, room, turnScope, otherRole) {
  const original = '周日一起散步时带上蓝色保温杯。';
  const corrected = '周日一起散步时带上银色保温杯。';
  const question = '星期天出去遛弯，之前说好拿哪个装热茶的？';
  let lastTurnId = (await ui.call('turn.status', turnScope))?.turnId;
  const send = async text => {
    await ui.fill('.omnibar-input', text);
    await ui.click('[aria-label="发送消息"]');
    return ui.wait(async () => {
      const receipt = await ui.call('turn.status', turnScope);
      if (receipt?.state !== 'completed' || receipt.turnId === lastTurnId) return;
      const {reply} = await ui.call('turn.read', {...turnScope, turnId: receipt.turnId});
      if (reply.status !== 'available') return;
      if (await ui.visible(`.turn-recall[data-message-id=${JSON.stringify(reply.messageId)}]`)) {
        lastTurnId = receipt.turnId;
        return reply.messageId;
      }
    }, '本机回复及其召回依据');
  };
  const open = async id => {
    const reply = `.turn-recall[data-message-id=${JSON.stringify(id)}]`;
    await ui.click(`${reply} [aria-label="本轮记忆依据"]`);
    return `${reply} .recall-evidence`;
  };
  const remember = async text => {
    await send(text);
    await ui.wait(
      () =>
        ui.run(body => {
          const row = [...document.querySelectorAll('.spatial-turn.is-owner')].find(
            item => item.querySelector('.spatial-text')?.textContent.trim() === body
          );
          const button = row?.querySelector('.remember-message');
          if (!button || button.disabled || !button.getClientRects().length) return false;
          button.click();
          return true;
        }, text),
      '找到刚发送的原话旁的记住按钮'
    );
    return ui.wait(async () => {
      const {memories} = await ui.call('history', room);
      return memories.find(item => item.content === text && item.usable && item.sourceIds.length === 1);
    }, '为本轮召回保存合成原话');
  };
  const saveNote = async content => {
    const id = await ui.call('memory.save', {...room, content, kind: 'observation'});
    const {memories} = await ui.call('history', room);
    const note = memories.find(item => item.id === id && item.usable && item.sourceIds.length === 1);
    assert.ok(note, '合成便签须有通过核对的来源。');
    return note;
  };

  const memory = await remember(original);
  const messageId = await send(question);
  const scope = {...room, messageId};
  const panel = await open(messageId);
  const source = `${panel} ${sourceControl}`;
  await ui.wait(() => ui.hasText(panel, original), '本轮依据显示保存的记忆');
  assert.equal(await ui.visible(`${panel} blockquote`), false);
  await ui.click(source);
  await ui.wait(() => ui.hasText(`${panel} blockquote`, original), '本轮依据按需显示原话');
  const [sourceId] = memory.sourceIds;
  const deniedScope = {...scope, roleId: otherRole.id};
  assert.equal((await ui.ipc('recall.basis', deniedScope)).ok, false);
  assert.equal((await ui.ipc('recall.source', {...deniedScope, sourceId})).ok, false);

  await ui.call('memory.revise', {...room, id: memory.id, content: corrected, expectedVersionId: memory.version_id});
  await ui.wait(() => ui.hasText(panel, '已更正'), '打开的旧回复显示已更正');
  assert.equal(await ui.visible(source), false);
  assert.equal(await ui.hasText(panel, original), false);
  const superseded = await ui.call('recall.source', {...scope, sourceId});
  assert.deepEqual(superseded, {state: 'superseded', version: 1});

  const revisedReply = await send(question);
  const revisedPanel = await open(revisedReply);
  await ui.wait(() => ui.hasText(revisedPanel, corrected), '新回复采用更正后的记忆');
  assert.equal(await ui.hasText(revisedPanel, '第 2 版'), true);
  await ui.click(`${revisedPanel} ${sourceControl}`);
  await ui.wait(() => ui.hasText(`${revisedPanel} blockquote`, original), '第 2 版仍可核对其来源原话');
  await ui.call('memory.source.retract', {...room, id: sourceId});
  await ui.wait(() => ui.hasText(revisedPanel, '已撤回'), '打开的依据随撤回更新');
  assert.equal(await ui.visible(`${revisedPanel} ${sourceControl}`), false);
  assert.equal(await ui.hasText(revisedPanel, original), false);
  assert.equal(await ui.hasText(revisedPanel, corrected), false);
  const withdrawn = await ui.call('recall.source', {...room, messageId: revisedReply, sourceId});
  assert.equal(withdrawn.state, 'withdrawn');
  assert.equal(Object.hasOwn(withdrawn, 'body'), false);
  assert.ok((await ui.call('history', room)).messages.some(item => item.content === original));
  process.stdout.write('CONEST_WINDOW_STEP recall-source\n');
  const questions = await checkRecallQuestions({ui, room, send, open, remember, saveNote});
  return {
    originalOnDemand: true,
    deniedCrossRole: true,
    supersededBodyHidden: true,
    correctedVersionRead: true,
    withdrawnBodyHidden: true,
    historyPreserved: true,
    ...questions,
  };
}

async function checkTireRecall({ui, room, remember, saveNote, expectRecall, expectClarification}) {
  const repair = '自行车轮胎没气就用修补套件，骑车前检查胎压，车锁花了八十块。';
  const question = '单车外胎瘪掉了，上次有说怎么修么？';
  const memory = await remember(repair);
  await saveNote('汽车外胎瘪掉了，上次用充气泵临时补气，修理花了五十元。');
  await saveNote('自行车的车锁花了二十元。');
  const panel = await expectRecall(question, repair, 'concept');
  await ui.click(`${panel} ${sourceControl}`);
  await ui.wait(() => ui.hasText(`${panel} blockquote`, repair), '单车外胎的依据显示维修原话');
  await expectClarification('自行车轮胎多少钱来着？', 'unknown-detail', /相关原话.*别的线索/u);
  await ui.call('memory.source.retract', {...room, id: memory.sourceIds[0]});
  await ui.wait(() => ui.hasText(panel, '已撤回'), '撤回单车维修原话后更新依据');
  assert.equal(await ui.visible(`${panel} blockquote`), false);
  await expectClarification(question, 'no-match', /没找到能核对的原话.*线索/u);
  assert.ok((await ui.call('history', room)).messages.some(item => item.content === repair));
}

async function checkBedtimeFanRecall({ui, room, remember, saveNote, expectRecall, expectClarification}) {
  const routine = '平常夜里睡觉先把落地扇关掉。';
  const question = '晚上就寝前那台风扇该怎么办？';
  const memory = await remember(routine);
  await saveNote('晚上就寝前把空调关闭，落地扇放床边。中午午睡前把风扇打开。');
  const panel = await expectRecall(question, routine, 'concept');
  await ui.click(`${panel} ${sourceControl}`);
  await ui.wait(() => ui.hasText(`${panel} blockquote`, routine), '睡前风扇的依据显示操作原话');
  const opposite = await saveNote('晚上就寝前把风扇打开。');
  await expectClarification(question, 'ambiguous');
  await ui.call('memory.source.retract', {...room, id: opposite.sourceIds[0]});
  await ui.call('memory.source.retract', {...room, id: memory.sourceIds[0]});
  await ui.wait(() => ui.hasText(panel, '已撤回'), '撤回睡前风扇原话后更新依据');
  assert.equal(await ui.visible(`${panel} blockquote`), false);
  await expectClarification(question, 'unknown-detail');
  assert.ok((await ui.call('history', room)).messages.some(item => item.content === routine));
}

async function checkRecallQuestions({ui, room, send, open, remember, saveNote}) {
  const nickname = '阿棠的卡放在玄关柜里。';
  const rescheduled = 'B-17 从周四改到周五下午。';
  const cardQuestion = '阿棠的卡放在哪儿？';
  const memory = await remember(nickname);
  await saveNote('阿棠棠的卡放在厨房柜里。阿桥的卡是二十元。');
  await remember(rescheduled);

  const expectRecall = async (question, text, method = 'text') => {
    const messageId = await send(question);
    const panel = await open(messageId);
    await ui.wait(() => ui.hasText(panel, text), '明确线索找到对应记忆');
    const result = await ui.call('recall.basis', {...room, messageId});
    assert.equal(result.decision, 'matched');
    assert.deepEqual(
      result.items.map(item => [item.method, item.content]),
      [[method, text]]
    );
    return panel;
  };
  const expectClarification = async (question, reason, localReply) => {
    const requestIds = async () => (await ui.call('model.requests', {roleId: room.roleId})).map(row => row.id);
    const before = localReply ? await requestIds() : null;
    const messageId = await send(question);
    const panel = await open(messageId);
    await ui.wait(() => ui.hasText(panel, '本轮需进一步确认'), '缺少细节时显示澄清');
    const result = await ui.call('recall.basis', {...room, messageId});
    assert.equal(result.decision, 'clarify');
    assert.equal(result.reason, reason);
    assert.deepEqual(result.items, []);
    if (localReply) {
      const {messages} = await ui.call('history', room);
      assert.match(messages.find(message => message.id === messageId)?.content ?? '', localReply);
      assert.deepEqual(await requestIds(), before, '本机澄清回合不应登记模型请求。');
    }
  };
  await expectRecall(cardQuestion, nickname);
  await expectClarification('阿棠的卡多少钱？', 'unknown-detail');
  await expectRecall('Ｂ－１７改到哪一天了？', rescheduled);
  await expectClarification('周四是 B-17 吗？', 'unknown-detail');
  await ui.call('memory.source.retract', {...room, id: memory.sourceIds[0]});
  await expectClarification(cardQuestion, 'no-match');
  process.stdout.write('CONEST_WINDOW_STEP recall-references\n');

  const album = '上次合照冲洗后装进蓝色相册。';
  const albumQuestion = '先前把洗好的照片收进哪个本子？';
  const photoMemory = await remember(album);
  await saveNote('读书摘抄收进红色本子。');
  const albumPanel = await expectRecall(albumQuestion, album, 'concept');
  const colorPanel = await expectRecall('之前放合照的影集是什么颜色？', album, 'concept');
  await expectClarification('上次说相册是多少钱？', 'unknown-detail');
  await ui.run(selector => {
    const controls = [...document.querySelectorAll(selector)];
    for (const control of controls.slice(-12)) {
      if (control.getAttribute('aria-expanded') === 'false') control.click();
    }
  }, recallControl);
  const expanded = `${recallControl}[aria-expanded="true"]`;
  await ui.wait(
    () => ui.run(selector => document.querySelectorAll(selector).length >= 12, expanded),
    '同时展开十二条记忆依据'
  );
  for (const panel of [albumPanel, colorPanel]) {
    await ui.click(`${panel} ${sourceControl}`);
    await ui.wait(() => ui.hasText(`${panel} blockquote`, album), '展开的依据显示照片原话');
  }
  await ui.call('memory.source.retract', {...room, id: photoMemory.sourceIds[0]});
  for (const panel of [albumPanel, colorPanel]) {
    await ui.wait(() => ui.hasText(panel, '已撤回'), '同时关闭多条依据中的撤回原话');
    assert.equal(await ui.hasText(panel, album), false);
  }
  await expectClarification(albumQuestion, 'no-match');
  assert.ok((await ui.call('history', room)).messages.some(item => item.content === album));
  process.stdout.write('CONEST_WINDOW_STEP recall-photos\n');
  const evidence = {ui, room, remember, saveNote, expectRecall, expectClarification};
  await checkTireRecall(evidence);
  process.stdout.write('CONEST_WINDOW_STEP recall-tires\n');
  await checkBedtimeFanRecall(evidence);
  return {
    exactReferences: true,
    photoParaphrase: true,
    bicycleTireParaphrase: true,
    bedtimeFanParaphrase: true,
    localClarification: true,
    refreshedMultipleCards: true,
  };
}

async function checkRecallScopeSwitch(ui, originalRole, otherRole) {
  const selectRole = target => ui.click(`.companion-orb-row[title=${JSON.stringify(target.name)}]`);
  const expanded = `${recallControl}[aria-expanded="true"]`;
  await selectRole(otherRole);
  try {
    await ui.wait(() => ui.run(selector => !document.querySelector(selector), recallControl), '切换伙伴后清除旧依据');
  } catch (error) {
    const dom = await ui.run(selector => {
      const entries = [...document.querySelectorAll(selector)];
      const article = entries[0]?.closest('article');
      return {
        role: document.querySelector('.companion-orb-row.active')?.title,
        stage: document.querySelector('.stage-name')?.textContent,
        cardCount: entries.length,
        articleStyle: article?.getAttribute('style'),
        articleAnimation: article?.getAnimations().map(animation => animation.playState),
        isExpanded: entries[0]?.getAttribute('aria-expanded'),
      };
    }, recallControl);
    process.stderr.write(`Recall switch state ${JSON.stringify(dom)}\n`);
    throw error;
  }
  await selectRole(originalRole);
  await ui.wait(() => ui.visible(recallControl), '返回原私聊后恢复依据入口');
  assert.equal(await ui.visible(expanded), false);
}

async function checkMemoryDraftScope(ui, role, otherRole) {
  const note = '.right-wing textarea[placeholder="写入想让伙伴记住的事实或设定..."]';
  const content = '这张测试便签只属于第一位伙伴。';
  const selectRole = target => ui.click(`.companion-orb-row[title=${JSON.stringify(target.name)}]`);
  await ui.clickButton('.stage-topbar', '私聊主舞台');
  await selectRole(role);
  if (await ui.visible('[title^="展开右边栏"]')) await ui.click('[title^="展开右边栏"]');
  await ui.clickButton('.right-wing', '记忆');
  await ui.clickButton('.right-wing', '记一条');
  await ui.fill(note, content);
  await selectRole(otherRole);
  await ui.wait(() => ui.run(selector => !document.querySelector(selector), note), '另一位伙伴没有旧便签');
  await selectRole(role);
  await ui.wait(async () => (await ui.field(note)) === content, '回到原私聊后恢复便签草稿');
  await ui.click('[aria-label="收起右边栏"]');
  const closed = await ui.wait(
    () =>
      ui.run(() => {
        if (!document.querySelector('[title^="展开右边栏"]')) return false;
        return {released: !document.querySelector('.right-wing-host')};
      }),
    '记忆面板切换为收起'
  );
  assert.equal(closed.released, true, '收起的记忆面板应同步释放聊天区空间。');
  await ui.click('[title^="展开右边栏"]');
  await ui.wait(async () => (await ui.field(note)) === content, '重新打开记忆面板后恢复便签草稿');
  await ui.clickButton('.right-wing', '收起');
}

async function checkClosingRequests(ui, window) {
  const {app} = await import('electron');
  const quit = app.quit;
  let quitCalls = 0;
  app.quit = () => {
    if (++quitCalls === 1) quit.call(app);
  };
  try {
    window.close();
    await ui.wait(() => quitCalls === 2, '宿主完成退出清理后准备关闭主窗口');
    const read = await ui.ipc('snapshot');
    const write = await ui.ipc('role.save');
    for (const reply of [read, write]) {
      assert.equal(reply.ok, false);
      assert.equal(reply.code, 'REVIEW_EXITING');
    }
  } finally {
    app.quit = quit;
  }
  const closed = once(window, 'closed');
  app.quit();
  await closed;
}

export async function verifyReviewWindow({window, verifyRoot, studio, getRecovery, getPets}) {
  assert.equal(path.relative(path.join(verifyRoot, 'CoNest', 'profile', 'library'), studio.db.directory), '');
  const ui = reviewFixtures.driver(window);
  const listenerWarnings = [];
  window.webContents.on('console-message', ({message: text}) => {
    if (/MaxListenersExceededWarning.*studio:change/u.test(text)) listenerWarnings.push(text);
  });
  window.show();
  assert.equal(window.isVisible(), true);
  const main = nativeHandle(window);
  assert.match(window.webContents.getURL(), /^cohabit:\/\/app\//u);
  await ui.wait(() => ui.visible('.constellation-node'), 'Vue 客厅加载');
  assert.equal(await ui.visible('.right-wing'), false);
  const {roles} = await ui.call('snapshot');
  assert.equal(roles.length, 3);
  for (const role of roles) assert.equal(role.modelConfig?.localDemo, true);
  const fish = studio.family.record().members.find(member => member.key === 'fish');
  const role = roles.find(item => item.id === fish?.id);
  const otherRole = roles.find(item => item.id !== role?.id);
  assert.ok(role && otherRole);
  const room = {roleId: role.id, room: 'desktop'};
  const turnScope = {...room, conversationId: (await ui.call('history', room)).conversation.id};

  const context = {ui, window, getPets, getRecovery, role, room, turnScope, verifyRoot};
  await checkMemoryDraftScope(ui, role, otherRole);
  process.stdout.write('CONEST_WINDOW_STEP memory-draft\n');
  const experience = await checkPrivateMemory(context);
  process.stdout.write('CONEST_WINDOW_STEP private-memory\n');
  const recall = await checkTurnRecall(ui, room, turnScope, otherRole);
  process.stdout.write('CONEST_WINDOW_STEP recall\n');
  await checkRecallScopeSwitch(ui, role, otherRole);
  process.stdout.write('CONEST_WINDOW_STEP recall-scope\n');
  assert.deepEqual(listenerWarnings, [], '展开多条记忆依据时不应出现监听数量警告。');
  const pet = await moveAndCheckPet(context);
  process.stdout.write('CONEST_WINDOW_STEP pet\n');
  const {handle: recovery, databaseSha256, reportSha256, appVersion, schemaVersion} = await checkRecovery(context);
  process.stdout.write('CONEST_WINDOW_STEP recovery\n');
  assert.equal(new Set([main, pet, recovery]).size, 3, '验收应观察到三个独立的 Windows 窗口。');
  await checkClosingRequests(ui, window);
  const result = {
    electron: process.versions.electron,
    appVersion,
    schemaVersion,
    windows: expectedWindows,
    petHasTransparentPixels: true,
    experience: {...experience, startsWithShelfClosed: true},
    recall: {...recall, clearedOnRoleSwitch: true, noChangeListenerWarning: true},
    recovery: {readOnly: true, databaseSha256, reportSha256},
    closingRequestsRejected: true,
  };
  process.stdout.write(`${outputMarker} ${JSON.stringify(result)}\n`);
}

export function fixtureDialog(verifyRoot, options) {
  const dialogs = reviewFixtures.fixtureDialog(verifyRoot, options);
  return {
    showOpenDialog(window, options) {
      assert.notEqual(options.title, '打开本评审版已生成的隔离恢复副本', '打开最近恢复应直接显示副本。');
      return dialogs.showOpenDialog(window, options);
    },
  };
}

function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function readWindowEvidence(output, electronVersion) {
  const markers = output.split(/\r?\n/u).filter(line => line.startsWith(outputMarker + ' '));
  if (markers.length === 0) return null;
  assert.equal(markers.length, 1, 'Electron 返回了多份实窗验收结果。');
  const evidence = JSON.parse(markers[0].slice(outputMarker.length + 1));
  assert.equal(evidence?.electron, electronVersion, '实窗报告的 Electron 版本与验收运行时不符。');
  assert.ok(typeof evidence.appVersion === 'string' && evidence.appVersion.trim(), '实窗报告缺少应用版本。');
  assert.ok(Number.isSafeInteger(evidence.schemaVersion) && evidence.schemaVersion > 0, '实窗报告缺少资料库版本。');
  assert.deepEqual(evidence.windows, expectedWindows, '实窗报告须包含主窗口、桌宠和隔离恢复窗口。');
  assert.equal(evidence.petHasTransparentPixels, true, '实窗报告缺少桌宠透明像素的证据。');
  assert.deepEqual(evidence.experience, {
    visibleRememberAction: true,
    showsSavedState: true,
    compactLayout: {width: 940, height: 640, shelfAlongsideChat: true, fullMemoryLabel: true},
    startsWithShelfClosed: true,
  });
  assert.deepEqual(
    evidence.recall,
    {
      originalOnDemand: true,
      deniedCrossRole: true,
      supersededBodyHidden: true,
      correctedVersionRead: true,
      withdrawnBodyHidden: true,
      historyPreserved: true,
      exactReferences: true,
      photoParaphrase: true,
      bicycleTireParaphrase: true,
      bedtimeFanParaphrase: true,
      localClarification: true,
      refreshedMultipleCards: true,
      clearedOnRoleSwitch: true,
      noChangeListenerWarning: true,
    },
    '实窗报告缺少记忆依据、原话核对、撤回或同义问法的证据。'
  );
  assert.equal(evidence.recovery?.readOnly, true, '实窗报告缺少隔离恢复窗口的只读结果。');
  assert.equal(evidence.closingRequestsRejected, true, '实窗报告缺少退出前的请求回执。');
  assert.ok(
    isSha256(evidence.recovery.databaseSha256) && isSha256(evidence.recovery.reportSha256),
    '实窗报告缺少隔离副本与恢复报告的 SHA-256。'
  );
  return evidence;
}

export function windowDriverResult({code, signal, output, electronVersion}) {
  const exitCode = code === null ? null : `0x${(code >>> 0).toString(16).padStart(8, '0').toUpperCase()}`;
  try {
    const evidence = readWindowEvidence(output, electronVersion);
    return {
      ok: code === 0 && evidence !== null,
      exitCode,
      signal,
      evidence,
      ...(code === 0 && !evidence ? {error: 'Electron 未返回实窗验收结果。'} : {}),
    };
  } catch (error) {
    return {ok: false, exitCode, signal, evidence: null, error: error.message};
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const {verifyUnpackedDirectory} = await import('./desktop-verification-runner.mjs');
  await verifyUnpackedDirectory(windowDriverResult);
}
