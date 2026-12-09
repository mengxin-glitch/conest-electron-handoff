import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {Studio} from '../core/service.mjs';
import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {ModelCallError} from '../core/model-outcome.mjs';
import {enterSafeMode} from '../core/safe-mode.mjs';
import {createCommandDispatcher} from '../desktop/commands.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {fakeVault} from './fake-vault.mjs';
import {makeTestTempDir} from './test-temp.mjs';

async function createFixture(t, {answer = '统一回合服务回复', modelError, withImage = false} = {}) {
  const root = makeTestTempDir('conest-turn-service-');
  let dialog = null;
  if (withImage) {
    const file = path.join(root, 'synthetic-attachment.png');
    writeFileSync(
      file,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNg6LgLAAHxAWYQQSWJAAAAAElFTkSuQmCC',
        'base64'
      )
    );
    dialog = {showOpenDialog: async () => ({canceled: false, filePaths: [file]})};
  }
  const calls = [];
  const modelMessages = [];
  const vault = fakeVault();
  const studio = new Studio({
    directory: path.join(root, 'library'),
    vault,
    autoEnrollNewWithdrawals: true,
    model: async input => {
      assert.equal(input.beforeSubmit(), true);
      calls.push(input.requestContext.taskId);
      modelMessages.push(input.messages);
      if (modelError) throw modelError;
      return {answer, usage: {prompt_tokens: 10, completion_tokens: 12}};
    },
    connectorFactory() {
      assert.fail('synthetic test must not connect QQ');
    },
  });
  vault.bind(studio.db);
  t.after(() => {
    studio.shutdown();
    studio.db.close();
    studio.db.executionLock.close();
  });

  const role = studio.saveRole({name: '小鲸鱼', persona: '使用合成测试数据。', dailyLimit: 500000});
  await studio.saveModel({
    roleId: role.id,
    baseUrl: 'https://synthetic.invalid/v1',
    model: 'synthetic-v1',
    authMode: 'none',
  });
  const conversation = studio.db.memory.conversation(role.id, 'desktop');
  const scope = {roleId: role.id, room: 'desktop', conversationId: conversation.id};

  const dispatchCore = createCommandDispatcher({studio, window: null, dialog: null});
  const dispatchReview = createReviewDispatcher({
    studio,
    window: null,
    dialog,
    integration: {view: () => ({}), appearance: () => ({whale: false})},
    friend: true,
    standalone: true,
    daily: true,
  });

  return {studio, calls, modelMessages, role, scope, dispatchCore, dispatchReview};
}

test('turn.* IPC, review.turn.* aliases, and createCoreTurnApi share one idempotent TurnService engine', async t => {
  const {studio, calls, scope, dispatchCore, dispatchReview} = await createFixture(t);
  const submissionId = 'sub-' + randomUUID();
  const text = '你好，这是通过统一 TurnService 提交的回合。';

  const submitted = await dispatchCore('turn.submit', {...scope, submissionId, text});
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.value.reused, false);
  assert.equal(submitted.value.submissionId, submissionId);

  // Re-submitting the same submissionId through review.turn.submit alias replays without duplicate work.
  const replayed = await dispatchReview('review.turn.submit', {...scope, submissionId, text});
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
  assert.equal(replayed.value.turnId, submitted.value.turnId);
  assert.equal(replayed.value.submissionId, submissionId);
  assert.equal(replayed.value.reused, true);
  assert.ok(['queued', 'running', 'completed'].includes(replayed.value.state));

  // Conflicting text on the same submissionId is rejected consistently across surfaces.
  const conflict = await dispatchCore('turn.submit', {...scope, submissionId, text: '另一段冲突文本'});
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'SUBMISSION_CONFLICT');

  await studio.runner.pending.get(submitted.value.turnId);
  assert.equal(calls.length, 1);

  const statusCore = await dispatchCore('turn.status', {...scope, submissionId});
  const statusReview = await dispatchReview('review.turn.status', {...scope, turnId: submitted.value.turnId});
  const coreHandle = createCoreTurnApi(studio, {roleId: scope.roleId, conversationId: scope.conversationId});
  assert.equal(statusCore.ok, true);
  assert.equal(statusReview.ok, true);
  assert.equal(statusCore.value.state, 'completed');
  assert.deepEqual(statusCore.value, statusReview.value);
  assert.deepEqual(coreHandle.status({submissionId}), statusCore.value);

  const readCore = await dispatchCore('turn.read', {...scope, turnId: submitted.value.turnId});
  const readReview = await dispatchReview('review.turn.read', {...scope, turnId: submitted.value.turnId});
  assert.equal(readCore.ok, true);
  assert.equal(readCore.value.reply.status, 'available');
  assert.equal(readCore.value.reply.text, '统一回合服务回复');
  assert.deepEqual(readReview.value, readCore.value);
  assert.deepEqual(coreHandle.read({turnId: submitted.value.turnId}), readCore.value);
});

test('a clear request for quiet ends the private turn without consulting the model or unrelated memories', async t => {
  const {studio, calls, scope, dispatchCore} = await createFixture(t);
  const send = async (text, submissionId = randomUUID()) => {
    const request = {...scope, submissionId, text, storyId: null};
    const accepted = await dispatchCore('turn.submit', request);
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    const {turnId} = accepted.value;
    await studio.runner.pending.get(turnId);
    const result = await dispatchCore('turn.read', {...scope, turnId});
    assert.equal(result.ok, true);
    return {request, turnId, ...result.value};
  };
  await send('我回来啦。');
  const quiet = await send('我想安静一会儿，别给我建议，也不用问我为什么。');
  assert.equal(quiet.reply.text, '好，我在。');
  const sit = await send('陪我坐一会儿就好。');
  assert.equal(sit.reply.text, '好，我在。');
  const listen = await send('被打断的那一刻挺难受的。先让我说完吧。');
  assert.equal(listen.reply.text, '好，我在听。');
  const close = await send('晚安，我先睡啦。');
  assert.equal(close.reply.text, '晚安。');
  assert.equal(calls.length, 1);
  for (const {request, turnId} of [quiet, sit, listen, close]) {
    const task = studio.db.runtime.task(turnId);
    assert.equal(task.model_state, 'not_requested');
    const inputs = studio.db.db
      .prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?")
      .get(task.input_id);
    const proofs = studio.db.db
      .prepare('SELECT source_key FROM context_sources WHERE context_id=?')
      .all(task.context_id);
    assert.deepEqual(
      proofs.map(row => row.source_key),
      ['S:' + inputs.id]
    );
    const replay = await dispatchCore('turn.submit', request);
    assert.equal(replay.value.turnId, turnId);
    assert.equal(replay.value.reused, true);
  }
  const mixed = await send('陪我坐一会儿，顺便看看我们的约定。');
  assert.equal(mixed.reply.text, '统一回合服务回复');
  assert.equal(calls.length, 2);
  const question = await send('你也想安静一会儿吗？');
  assert.equal(question.reply.text, '统一回合服务回复');
  assert.equal(calls.length, 3);
  const quote = await send('同事说：「我还没完。先听我说完。」');
  assert.equal(quote.reply.text, '统一回合服务回复');
  const mixedListen = await send('先听我说完。你刚才为什么走开？');
  assert.equal(mixedListen.reply.text, '统一回合服务回复');
  assert.equal(calls.length, 5);
});

test('a failed model submission marker rolls back the attempt and task before handling the error', async t => {
  const {studio, calls, scope, dispatchCore} = await createFixture(t);
  studio.db.db.exec(`CREATE TEMP TRIGGER fail_submission_marker BEFORE UPDATE OF status ON model_requests
    WHEN NEW.status='submitted' BEGIN SELECT RAISE(ABORT,'synthetic submission marker failure'); END`);
  const original = studio._handleTurnFailure.bind(studio);
  let stateAtFailure;
  studio._handleTurnFailure = args => {
    stateAtFailure = {
      attempt: studio.db.runtime.attempt(args.attemptId).state,
      task: studio.db.runtime.task(args.task.id).model_state,
      request: studio.db.modelRequests(scope.roleId)[0].status,
    };
    return original(args);
  };
  const accepted = await dispatchCore('turn.submit', {
    ...scope,
    submissionId: 'marker-' + randomUUID(),
    text: '合成提交记录失败',
  });
  assert.equal(accepted.ok, true);
  await Promise.allSettled([studio.runner.pending.get(accepted.value.turnId)]);
  assert.deepEqual(stateAtFailure, {attempt: 'prepared', task: 'preparing', request: 'preparing'});
  assert.equal(calls.length, 0);
  assert.equal(studio.db.modelRequests(scope.roleId)[0].outcome.externalOutcome, 'not_submitted');
});

test('direct requests for physical help or a timed reminder get a truthful scoped reply', async t => {
  const {studio, calls, scope, dispatchCore} = await createFixture(t, {answer: '我明早替你办好。'});
  const send = async text => {
    const {value, ok} = await dispatchCore('turn.submit', {...scope, submissionId: randomUUID(), text, storyId: null});
    assert.equal(ok, true);
    await studio.runner.pending.get(value.turnId);
    const result = await dispatchCore('turn.read', {...scope, turnId: value.turnId});
    assert.equal(result.ok, true);
    return {answer: result.value.reply.text, task: studio.db.runtime.task(value.turnId)};
  };
  const water = await send('能帮我明天早上给薄荷浇三勺水吗？我怕忘了。');
  assert.match(water.answer, /没法替你浇水.*手机.*提醒/u);
  assert.equal(water.task.model_state, 'not_requested');
  const reminder = await send('明早八点提醒我带钥匙。');
  assert.match(reminder.answer, /手机.*提醒/u);
  assert.equal(reminder.task.model_state, 'not_requested');
  const packagePickup = await send('能不能帮我下楼取快递？');
  assert.match(packagePickup.answer, /没法替你取快递/u);
  assert.equal(packagePickup.task.model_state, 'not_requested');
  assert.equal(calls.length, 0);
  for (const text of [
    '我明天早上给薄荷浇三勺水就好。',
    '能帮我看看该怎么给薄荷浇水吗？',
    '她问我：「能帮我下楼取快递吗？」',
    '能帮我下楼取快递吗？顺便帮我给书签起个名字。',
    '提醒我刚才聊到了哪儿？',
  ]) {
    const turn = await send(text);
    assert.equal(turn.task.model_state, 'completed', text);
  }
  assert.equal(calls.length, 5);
});

test('turn.submit consumes private draft atomically and rejects stale draft revisions', async t => {
  const {studio, calls, scope, dispatchReview} = await createFixture(t);

  const draft = await dispatchReview('private.draft.put', {...scope, text: '先记在输入框里的草稿'});
  assert.equal(draft.ok, true, JSON.stringify(draft));
  assert.ok(draft.value.revision);

  const stale = await dispatchReview('turn.submit', {
    ...scope,
    submissionId: 'stale-' + randomUUID(),
    text: '和草稿不一致的正文',
    draftRevision: draft.value.revision,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DRAFT_CHANGED');
  assert.equal(calls.length, 0);

  const accepted = await dispatchReview('turn.submit', {
    ...scope,
    submissionId: 'draft-' + randomUUID(),
    text: '先记在输入框里的草稿',
    draftRevision: draft.value.revision,
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await studio.runner.pending.get(accepted.value.turnId);
  assert.equal(calls.length, 1);

  const after = await dispatchReview('private.draft.get', scope);
  assert.equal(after.ok, true);
  assert.equal(after.value.text, '');
  assert.equal(after.value.revision, null);
});

test('numbered desktop attachment replay checks the original payload after the attachment handle is consumed', async t => {
  const {studio, scope, calls, dispatchReview} = await createFixture(t, {withImage: true});
  const room = {roleId: scope.roleId, room: scope.room};
  const [picked] = (await dispatchReview('image.choose', room)).value;
  const submissionId = randomUUID();
  const request = {...scope, submissionId, text: '', attachments: [picked.id]};
  const originalTrial = createReviewDispatcher({studio, daily: true, originalBinding: scope});
  assert.equal((await originalTrial('turn.submit', request)).code, 'ORIGINAL_TRIAL_COMMAND');
  const core = createCoreTurnApi(studio, {roleId: scope.roleId, conversationId: scope.conversationId});
  assert.throws(() => core.submit({submissionId, text: '纯文字接口', attachments: [picked.id]}), {
    code: 'TURN_ARGUMENTS',
  });
  const accepted = await dispatchReview('turn.submit', request);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.value.reused, false);
  await studio.runner.pending.get(accepted.value.turnId);

  const reopened = createCommandDispatcher({studio});
  const status = await reopened('turn.status', {...scope, submissionId});
  assert.equal(status.value.turnId, accepted.value.turnId);
  assert.equal(status.value.state, 'completed');
  const replay = await reopened('turn.submit', request);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.value.reused, true);
  assert.equal((await reopened('turn.submit', {...request, attachments: [randomUUID()]})).code, 'SUBMISSION_CONFLICT');
  const expired = await reopened('turn.submit', {...request, submissionId: randomUUID()});
  assert.equal(expired.code, 'CHAT_ATTACHMENT');
  assert.equal(studio.db.history(room.roleId).filter(message => message.speaker === 'user').length, 1);
  assert.deepEqual(calls, [accepted.value.turnId]);
});

test('numbered desktop memory proposal shares the receipt and rejects changed send options', async t => {
  const text = '这条测试原话用于验证记忆提案。';
  const answer = JSON.stringify({
    format: 'conest-memory-chat-v1',
    answer: '这是核对过的模型回复。',
    candidate: {content: text, reason: '这句适合回归验证。'},
  });
  const {studio, scope, calls, dispatchReview} = await createFixture(t, {answer});
  const request = {...scope, submissionId: randomUUID(), text, memoryCandidate: true};
  const accepted = await dispatchReview('turn.submit', request);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await studio.runner.pending.get(accepted.value.turnId);
  const result = await dispatchReview('turn.read', {...scope, turnId: accepted.value.turnId});
  assert.equal(result.value.reply.text, '这是核对过的模型回复。');
  const {memoryCandidate, ...withoutCandidate} = request;
  assert.equal((await dispatchReview('turn.submit', withoutCandidate)).code, 'SUBMISSION_CONFLICT');
  const approved = await dispatchReview('memory.candidates', {roleId: scope.roleId, room: scope.room});
  assert.deepEqual(
    approved.value.filter(item => item.status === 'pending').map(item => item.content),
    [text]
  );
  assert.deepEqual(calls, [accepted.value.turnId]);
});

for (const option of ['attachment', 'memory proposal']) {
  test(`chat.send receipt distinguishes acceptance from model failure on the ${option} path`, async t => {
    const withImage = option === 'attachment';
    const modelError = new ModelCallError('MODEL_TRANSPORT_UNKNOWN', '合成模型连接中断');
    const {studio, scope, calls, dispatchReview} = await createFixture(t, {modelError, withImage});
    const room = {roleId: scope.roleId, room: scope.room};
    const content = '这条测试原话在调用本机模型前保存。';
    const draft = await dispatchReview('private.draft.put', {...scope, text: content});
    assert.equal(draft.ok, true);
    const submission = {
      ...room,
      content,
      withReceipt: true,
      draftConversationId: scope.conversationId,
      draftRevision: draft.value.revision,
    };
    const attachments = withImage ? (await dispatchReview('image.choose', room)).value.map(item => item.id) : [];
    const send = {...submission, attachments, memoryCandidate: !withImage};
    const rejected = await dispatchReview('chat.send', {...send, content: '与保存的草稿不同'});
    assert.equal(rejected.code, 'DRAFT_CHANGED');
    assert.equal(studio.db.history(room.roleId).length, 0);
    assert.deepEqual(calls, []);
    assert.deepEqual((await dispatchReview('private.draft.get', scope)).value, draft.value);

    const receipt = await dispatchReview('chat.send', send);
    assert.deepEqual(receipt, {
      ok: true,
      value: {accepted: true, replyState: 'unknown', detail: modelError.message},
    });
    const history = studio.db.history(room.roleId);
    assert.equal(history.length, 1);
    assert.equal(history[0].content, withImage ? content + '\n[本轮附图 1 张]' : content);
    assert.equal((await dispatchReview('private.draft.get', scope)).value.revision, null);
    assert.equal(calls.length, 1);
    if (withImage) {
      const replay = await dispatchReview('chat.send', {...room, content, attachments, withReceipt: true});
      assert.equal(replay.ok, false, 'accepted attachments must not be submitted a second time');
      assert.equal(studio.db.history(room.roleId).length, 1);
      assert.equal(calls.length, 1);
    }
  });
}

test('TurnService enforces safe mode and recalculates reply availability on source withdrawal', async t => {
  const {studio, scope, dispatchCore} = await createFixture(t);

  const accepted = await dispatchCore('turn.submit', {
    ...scope,
    submissionId: 'withdraw-' + randomUUID(),
    text: '测试撤回重算与安全模式。',
  });
  assert.equal(accepted.ok, true);
  await studio.runner.pending.get(accepted.value.turnId);

  const beforeWithdraw = await dispatchCore('turn.read', {...scope, turnId: accepted.value.turnId});
  assert.equal(beforeWithdraw.ok, true);
  assert.equal(beforeWithdraw.value.reply.status, 'available');

  const sourceRow = studio.db.db
    .prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?")
    .get(beforeWithdraw.value.reply.messageId);
  studio.db.memory.retractSource(scope.roleId, 'desktop', sourceRow.id);

  const afterWithdraw = await dispatchCore('turn.read', {...scope, turnId: accepted.value.turnId});
  assert.equal(afterWithdraw.ok, true);
  assert.equal(afterWithdraw.value.reply.status, 'withheld');
  assert.equal(afterWithdraw.value.reply.text, undefined);

  enterSafeMode(studio.db, 'CONSOL-02安全模式测试');
  const blocked = await dispatchCore('turn.submit', {
    ...scope,
    submissionId: 'safe-blocked-' + randomUUID(),
    text: '安全模式不可提交',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'SAFE_MODE');

  const readInSafe = await dispatchCore('turn.read', {...scope, turnId: accepted.value.turnId});
  assert.equal(readInSafe.ok, true);
  assert.equal(readInSafe.value.reply.status, 'withheld');

  const stopInSafe = await dispatchCore('turn.stop', {roleId: scope.roleId, room: 'desktop'});
  assert.equal(stopInSafe.ok, true);
});

test('a memory saved from a message through IPC drops out of the next model request after source withdrawal', async t => {
  const {studio, scope, dispatchCore, modelMessages} = await createFixture(t, {answer: '来源核对回复'});
  const room = {roleId: scope.roleId, room: scope.room};
  const marker = '核桃色验收书签';
  const send = content => dispatchCore('chat.send', {...room, content});

  assert.equal((await send(`我把${marker}放在上层。`)).ok, true);
  const userMessage = studio.db.history(room.roleId).find(row => row.speaker === 'user');
  const saved = await dispatchCore('memory.save', {
    ...room,
    sourceId: userMessage.id,
    content: marker,
    kind: 'observation',
  });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const row = studio.db.memories(room.roleId).find(item => item.id === saved.value);
  const source = studio.db.db
    .prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?")
    .get(userMessage.id);
  assert.deepEqual(row.sourceIds, [source.id]);

  const query = '还记得核桃色验收时用的书签吗？';
  const memoryLine = `"内容":"${marker}"`;
  assert.equal((await send(query)).ok, true);
  assert.ok(modelMessages.at(-1)[0].content.includes(memoryLine));

  assert.equal((await dispatchCore('memory.source.retract', {...room, id: source.id})).ok, true);
  assert.equal(studio.db.memory.memoryAvailable(room.roleId, room.room, row.id), false);
  assert.equal((await send('再次核对上层都有什么？')).ok, true);
  assert.ok(!modelMessages.at(-1)[0].content.includes(memoryLine));
  assert.doesNotMatch(JSON.stringify(modelMessages.at(-1)), new RegExp(marker, 'u'));
  assert.ok(studio.db.history(room.roleId).some(message => message.id === userMessage.id));
});

test('the private memory shelf checks the withdrawal witness once and preserves unusable entries for review', async t => {
  const {studio, scope, dispatchCore} = await createFixture(t);
  const {roleId, room} = scope;
  const saved = ['雨天要带伞。', '喜欢深绿色。', '周末去散步。'].map(content =>
    studio.saveMemory({roleId, room, content, kind: 'observation'})
  );
  const prior = studio.db.memories(roleId).find(record => record.id === saved[0]);
  studio.reviseMemory({roleId, room, id: prior.id, expectedVersionId: prior.version_id, status: 'retracted'});
  const withdrawals = studio.db.withdrawals;
  const synchronize = withdrawals.synchronize.bind(withdrawals);
  let synchronizations = 0;
  withdrawals.synchronize = (...args) => {
    synchronizations++;
    return synchronize(...args);
  };
  const response = await dispatchCore('history', {roleId, room});
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(synchronizations, 1);
  const shelf = response.value.memories;
  assert.deepEqual(
    saved.map(id => shelf.find(record => record.id === id).usable),
    [false, true, true]
  );
  assert.equal(shelf.find(record => record.id === saved[0]).withdrawalRecorded, true);
  withdrawals.synchronize = () => {
    throw new Error('unavailable witness in isolated fixture');
  };
  const archived = await dispatchCore('history', {roleId, room});
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.deepEqual(
    archived.value.memories.map(record => record.id),
    shelf.map(record => record.id)
  );
  assert.ok(archived.value.memories.every(record => !record.usable));
});
