import assert from 'node:assert/strict';
import test from 'node:test';
import '../core/features/index.mjs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {makeTestTempDir} from './test-temp.mjs';

function makeStudio(model) {
  const dir = makeTestTempDir('conest-turn-stream-');
  const vault = fakeVault();
  const studio = new Studio({directory: dir, vault, model});
  vault.bind(studio.db);
  return studio;
}

test('Studio emits ordered turn:start -> turn:delta -> turn:done events only when subscribed and scrubs credentials', async t => {
  const secret = 'sk-stream-secret-998877';
  const modelCalls = [];
  const studio = makeStudio(async opts => {
    modelCalls.push(opts);
    opts.beforeSubmit?.();
    if (opts.onDelta) {
      opts.onDelta('你好，');
      opts.onDelta(`秘密 ${secret} `);
      opts.onDelta('我在。');
    }
    return {answer: '你好，我在。', usage: {prompt_tokens: 10, completion_tokens: 6}};
  });
  t.after(() => {
    studio.shutdown();
    studio.db.close();
  });

  const role = studio.db.saveRole({name: '小鲸鱼', persona: '温柔耐心'});
  await studio.saveModel({
    roleId: role.id,
    baseUrl: 'https://example.invalid/v1',
    model: 'mock-stream',
    key: secret,
  });

  // 1. Without a listener, onDelta is omitted (zero overhead / non-streaming backwards compat)
  await studio.chat({roleId: role.id, content: '第一句'});
  assert.equal(modelCalls[0].onDelta, undefined);

  // 2. With a turn:event listener, stream lifecycle emits start -> delta -> done with committed DB message id
  const events = [];
  studio.on('turn:event', ev => events.push(ev));
  const answer = await studio.chat({roleId: role.id, content: '第二句'});
  assert.equal(answer, '你好，我在。');
  assert.equal(typeof modelCalls[1].onDelta, 'function');

  assert.equal(events[0].type, 'turn:start');
  assert.equal(events[0].roleId, role.id);
  assert.equal(events[0].room, 'desktop');

  const deltas = events.filter(e => e.type === 'turn:delta');
  assert.equal(deltas.length, 3);
  assert.equal(deltas.map(d => d.text).join('').includes(secret), false);
  assert.match(deltas[1].text, /\[凭证已隐藏\]/);

  const done = events.at(-1);
  assert.equal(done.type, 'turn:done');
  assert.equal(done.turnId, events[0].turnId);
  assert.equal(done.message.content, '你好，我在。');
  assert.ok(done.message.id, 'done event must include committed message id');
  const persisted = studio.db.history(role.id, 'desktop').find(m => m.id === done.message.id);
  assert.equal(persisted?.content, '你好，我在。');
});

test('Studio emits turn:error when a streaming turn is aborted or fails validation without committing', async t => {
  const studio = makeStudio(async opts => {
    opts.beforeSubmit?.();
    opts.onDelta?.('说到一半...');
    throw new Error('模拟中断失败');
  });
  t.after(() => {
    studio.shutdown();
    studio.db.close();
  });

  const role = studio.db.saveRole({name: '阿龙', persona: '直爽'});
  await studio.saveModel({
    roleId: role.id,
    baseUrl: 'https://example.invalid/v1',
    model: 'mock-fail',
    key: 'sk-fail-key',
  });

  const events = [];
  studio.on('turn:event', ev => events.push(ev));
  await assert.rejects(() => studio.chat({roleId: role.id, content: '测试中断'}), /模拟中断失败/);

  assert.equal(events[0].type, 'turn:start');
  assert.equal(events[1].type, 'turn:delta');
  const errEvent = events.at(-1);
  assert.equal(errEvent.type, 'turn:error');
  assert.equal(errEvent.turnId, events[0].turnId);
  assert.match(errEvent.error, /模拟中断失败/);

  // Only the user message exists; partial delta was never persisted as an assistant reply.
  const assistantMessages = studio.db.history(role.id, 'desktop').filter(m => m.speaker === 'assistant');
  assert.equal(assistantMessages.length, 0);
});
