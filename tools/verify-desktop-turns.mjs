import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export const turnCases = Object.freeze([
  'running',
  'lost-text',
  'lost-image',
  'lost-candidate',
  'reselect-image',
  'cancel-image',
]);
export const turnMarker = 'CONEST_TURN_OK';

const electron = process.defaultApp === true ? await import('electron') : null;
const review = electron ? await import('./verify-review-window.mjs') : null;
const mode = process.env.CONEST_VERIFY_TURN_CASE;
const phase = process.env.CONEST_VERIFY_TURN_PHASE;
const lostReceipt = mode?.startsWith('lost-');
const needsImage = ['lost-image', 'reselect-image', 'cancel-image'].includes(mode);
const unaccepted = ['reselect-image', 'cancel-image'].includes(mode);
const original = '实窗验收原话只应入库一次。';
const updated = '未受理后编辑过的最新草稿。';
const otherDraft = '另一位伙伴的未发草稿。';
const partialReply = '合成模型还在生成的片段';
const unknownNotice = '已核对，消息已保存，回复结果待核对';
const input = '.omnibar-input';
const notice = '.turn-notice';
const imagePill = '.attach-row .pill';
const send = '[aria-label="发送消息"]';
const attempts = [];
let intercepted;

export function fixtureDialog(root) {
  const {ipcMain} = electron;
  const handle = ipcMain.handle;
  ipcMain.handle = function (channel, run) {
    if (channel !== 'studio:command') return handle.call(this, channel, run);
    ipcMain.handle = handle;
    return handle.call(this, channel, async (event, action, args) => {
      if (action !== 'turn.submit') return run(event, action, args);
      attempts.push(args);
      if (phase !== 'send' || args.text !== original) return run(event, action, args);
      if (unaccepted) {
        intercepted = {args};
        return null;
      }
      const reply = await run(event, action, args);
      if (!lostReceipt) return reply;
      intercepted = {args, reply};
      return new Promise(() => {});
    });
  };

  if (!needsImage) return null;
  const file = path.join(root, 'temp', 'synthetic-image.png');
  // A single pixel image for the real file picker and attachment path.
  const image =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNg6LgLAAHxAWYQQSWJAAAAAElFTkSuQmCC';
  fs.writeFileSync(file, Buffer.from(image, 'base64'));
  return {
    async showOpenDialog(_window, options) {
      assert.equal(options.title, '选择要给角色看的图片或动图');
      return {canceled: false, filePaths: [file]};
    },
  };
}

async function openPrivate({window, verifyRoot, studio}) {
  assert.equal(path.relative(path.join(verifyRoot, 'CoNest', 'profile', 'library'), studio.db.directory), '');
  assert.ok(window.getNativeWindowHandle().some(byte => byte !== 0));
  assert.match(window.webContents.getURL(), /^cohabit:\/\/app\//u);
  window.show();
  const ui = review.driver(window);
  await ui.wait(() => ui.visible('.companion-orb-row'), 'Vue 主窗口');
  const {roles} = await ui.call('snapshot');
  const fish = studio.family.record().members.find(member => member.key === 'fish').id;
  const role = roles.find(item => item.id === fish);
  const other = roles.find(item => item.id !== role?.id);
  assert.ok(role && other);
  const room = {roleId: role.id, room: 'desktop'};
  const scope = {...room, conversationId: (await ui.call('history', room)).conversation.id};
  const select = async person => {
    await ui.click(`.companion-orb-row[title=${JSON.stringify(person.name)}]`);
    await ui.wait(() => ui.visible(input), '私聊输入区');
  };
  if (phase === 'send') {
    await select(role);
  } else {
    await ui.wait(
      async () => (await ui.text('.stage-name')) === role.name && (await ui.visible(input)),
      '重开直达原伙伴的私聊'
    );
    assert.equal(window.webContents.getURL().endsWith('#/chat'), true);
  }
  const history = () => studio.db.history(role.id, room.room);
  const ownerRows = () => history().filter(row => row.speaker === 'user');
  const requests = () => studio.db.modelRequests(role.id);
  const receiptKey = 'conest.web.pendingTurn.v1:' + JSON.stringify([scope.roleId, scope.room, scope.conversationId]);
  const storedReceipt = () => ui.run(key => localStorage.getItem(key), receiptKey);
  const status = submissionId => ui.call('turn.status', {...scope, ...(submissionId ? {submissionId} : {})});
  return {ui, studio, role, other, scope, select, history, ownerRows, requests, storedReceipt, status};
}

async function selectImage(ui) {
  await ui.click('[aria-label="附加图片"]');
  await ui.wait(() => ui.visible(imagePill), '合成附图已加载');
}

async function prepareRunning({ui, studio, role, other, select}) {
  await select(other);
  await ui.fill(input, otherDraft);
  await select(role);
  await ui.wait(async () => (await ui.field(input)) === '', '原私聊输入区空白');
  studio.model = ({beforeSubmit, onDelta, signal}) => {
    assert.equal(beforeSubmit(), true);
    onDelta(partialReply);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  };
}

async function prepareLostReceipt({studio}) {
  const archive = new URL('../app.asar/core/model-outcome.mjs', import.meta.url);
  const {ModelCallError} = await import(archive);
  studio.model = async ({beforeSubmit}) => {
    assert.equal(beforeSubmit(), true);
    throw new ModelCallError('MODEL_TRANSPORT_UNKNOWN', '合成模型提交后断开');
  };
}

async function waitForFirstSubmission({ui, requests}) {
  if (mode === 'running') {
    await ui.wait(() => ui.hasText('.streaming-bubble .spatial-text', partialReply), '部分输出进入界面');
    await ui.wait(async () => (await ui.field(input)) === '', '渲染端收到受理回执');
  } else if (unaccepted) {
    await ui.wait(() => ui.hasText(notice, '受理结果待核对'), '宿主未受理');
  } else {
    await ui.wait(() => intercepted?.reply?.ok, '宿主已受理且回执已拦截');
    await ui.wait(() => requests()[0]?.error_code === 'MODEL_TRANSPORT_UNKNOWN', '回合结果已待核对');
    assert.equal(await ui.field(input), original);
  }
}

async function sendFirst(context) {
  const {ui, ownerRows, requests, scope, storedReceipt, status} = context;
  if (mode === 'running') await prepareRunning(context);
  if (lostReceipt) await prepareLostReceipt(context);
  if (needsImage) await selectImage(ui);
  if (mode === 'lost-candidate') await ui.clickButton('.omnibar-left-orbs', '记忆提案');
  await ui.fill(input, original);
  await ui.click(send);
  await waitForFirstSubmission(context);

  assert.equal(attempts.length, 1);
  const [args] = attempts;
  assert.equal(Boolean(args.attachments?.length), needsImage);
  assert.equal(Boolean(args.memoryCandidate), mode === 'lost-candidate');
  assert.equal(await storedReceipt(), args.submissionId);
  for (const text of [original, otherDraft]) {
    assert.equal(await ui.run(body => Object.values(localStorage).some(value => value.includes(body)), text), false);
  }
  const receipt = await status(args.submissionId);
  const userRows = ownerRows();
  const modelRequests = requests().length;
  assert.equal(userRows.length, unaccepted ? 0 : 1);
  assert.equal(modelRequests, unaccepted ? 0 : 1);
  assert.equal(receipt?.state ?? null, unaccepted ? null : mode === 'running' ? 'running' : 'unknown');
  if (unaccepted) {
    assert.equal((await ui.call('private.draft.get', scope)).text, original);
    await ui.fill(input, updated);
  }
  return {
    state: {args, scope, receipt, messageId: userRows[0]?.id},
    evidence: {userMessages: userRows.length, modelRequests, retainedNumber: true},
  };
}

async function checkUnaccepted({ui, scope, status, role, other, select, ownerRows, requests}, prior) {
  const submissionId = prior.args.submissionId;
  const reselect = mode === 'reselect-image';
  await ui.wait(() => ui.hasText(notice, '暂未查到上一条消息的保存回执'), '重查原编号');
  await ui.wait(async () => (await ui.field(input)) === updated, '恢复最新草稿');
  assert.equal(await status(submissionId), null);
  assert.equal(await ui.visible(imagePill), false);
  await select(other);
  await ui.wait(async () => (await ui.field(input)) === '', '另一位伙伴的草稿为空');
  await select(role);
  await ui.wait(async () => (await ui.field(input)) === updated, '切回后草稿保持');
  await ui.click(send);
  await ui.wait(() => ui.hasText(notice, '重新选择'), '发送前须确认已过期的附图');
  assert.equal(attempts.length, 0);
  assert.equal(ownerRows().length, 0);
  assert.equal(requests().length, 0);
  if (reselect) await selectImage(ui);
  else await ui.clickButton(notice, '取消附图');
  await ui.click(send);
  await ui.wait(() => ui.hasText('.spatial-turn.is-agent .spatial-text', '本机示例'), '手动补交已完成');
  const expected = reselect ? `${updated}\n[本轮附图 1 张]` : updated;
  assert.deepEqual(
    ownerRows().map(row => row.content),
    [expected]
  );
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].submissionId, submissionId);
  if (reselect) assert.notEqual(attempts[0].attachments?.[0], prior.args.attachments[0]);
  else assert.equal(attempts[0].attachments, undefined);
  assert.equal((await ui.call('private.draft.get', scope)).text, '');
  assert.equal(requests().length, 1);
  return {userMessages: 1, modelRequests: 1, reusedNumber: true, attachmentChoice: reselect ? 'reselect' : 'cancel'};
}

async function checkAccepted(
  {ui, studio, role, other, select, scope, ownerRows, history, status, storedReceipt, requests},
  prior
) {
  let extraModelCalls = 0;
  studio.model = () => {
    extraModelCalls++;
    throw Error('重开核对期间出现重复模型调用。');
  };
  await ui.wait(() => ui.hasText(notice, unknownNotice), '重开显示回合待核对');
  await ui.wait(() => ui.hasText('.spatial-turn.is-owner .spatial-text', original), '历史保留原话');
  assert.equal(await ui.field(input), '');
  assert.equal(await storedReceipt(), null);
  assert.deepEqual(
    ownerRows().map(row => row.id),
    [prior.messageId]
  );
  const expected = needsImage ? `${original}\n[本轮附图 1 张]` : original;
  assert.equal(ownerRows()[0].content, expected);
  assert.ok(!history().some(row => row.speaker === 'assistant'));
  assert.equal(attempts.length, 0);

  const receipt = await status(prior.args.submissionId);
  assert.equal(receipt.turnId, prior.receipt.turnId);
  assert.equal(receipt.state, 'unknown');
  assert.equal((await ui.call('turn.read', {...scope, turnId: receipt.turnId})).reply.status, 'none');
  await select(other);
  await ui.wait(async () => (await ui.field(input)) === (mode === 'running' ? otherDraft : ''), '另一段私聊的草稿');
  assert.equal(await ui.visible(notice), false);
  await select(role);
  await ui.wait(() => ui.hasText(notice, unknownNotice), '切回时原回合提示仍在');

  const replay = await ui.call('turn.submit', prior.args);
  assert.equal(replay.turnId, receipt.turnId);
  assert.equal(replay.reused, true);
  const changed = await ui.ipc('turn.submit', {...prior.args, text: '同编号下的新正文'});
  assert.equal(changed.code, 'SUBMISSION_CONFLICT');
  const errorCode = mode === 'running' ? 'PROCESS_RESTART' : 'MODEL_TRANSPORT_UNKNOWN';
  assert.deepEqual(
    requests().map(request => request.error_code),
    [errorCode]
  );
  assert.equal(ownerRows().length, 1);
  assert.equal(extraModelCalls, 0);
  return {userMessages: 1, modelRequests: 1, reusedNumber: true, replyState: 'unknown', reopenedModelCalls: 0};
}

export async function verifyReviewWindow(options) {
  assert.ok(turnCases.includes(mode) && ['send', 'reopen'].includes(phase));
  const context = await openPrivate(options);
  const file = path.join(options.verifyRoot, 'temp', 'turn-checkpoint.json');
  let evidence;
  if (phase === 'send') {
    const first = await sendFirst(context);
    fs.writeFileSync(file, JSON.stringify({...first.state, pid: process.pid}), {flag: 'wx'});
    const closed = once(options.window, 'closed');
    options.window.close();
    await closed;
    evidence = first.evidence;
  } else {
    const prior = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.notEqual(process.pid, prior.pid);
    assert.deepEqual(context.scope, prior.scope);
    evidence = await (unaccepted ? checkUnaccepted : checkAccepted)(context, prior);
  }
  console.log(
    `${turnMarker} ${JSON.stringify({electron: process.versions.electron, mode, phase, pid: process.pid, ...evidence})}`
  );
}
