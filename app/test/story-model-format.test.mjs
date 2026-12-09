import test from 'node:test';
import assert from 'node:assert/strict';
import {Studio} from '../core/service.mjs';
import {complete, modelPayload} from '../core/model.mjs';
import {storyResponseFormat} from '../core/story-policy.mjs';
import {fakeVault} from './fake-vault.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const draft = '她会游泳，但怕深水，所以从浅水一侧涉过小溪。';
const result = {
  format: 'conest-story-v1',
  reply: '写好了第一幕。',
  decision: 'continue',
  reason: '先写过河。',
  plan: {title: '渡口', steps: ['过河取信']},
  draft,
  remember: false,
};

test('unverified loopback models, remote aliases and different vision models keep the ordinary payload', () => {
  const config = {model: 'xingnu-local', baseUrl: 'http://localhost:1234/v1'};
  const options = {responseFormat: storyResponseFormat};
  const text = [{role: 'user', content: '合成故事测试'}];
  const image = [{role: 'user', content: [{type: 'image_url', image_url: {url: 'data:image/png;base64,AA=='}}]}];
  for (const [settings, messages] of [
    [{...config, baseUrl: 'https://example.invalid/v1'}, text],
    [{...config, model: 'some-local-model'}, text],
    [{...config, visionModel: 'unverified-vision'}, image],
  ]) {
    assert.deepEqual(modelPayload(settings, messages, options), modelPayload(settings, messages));
  }
});

test('a local story request constrains the actual transport while ordinary chat stays free text', async () => {
  const vault = fakeVault();
  const payloads = [];
  const studio = new Studio({
    directory: makeTestTempDir('conest-story-transport-'),
    vault,
    autoEnrollNewWithdrawals: true,
    model: args =>
      complete({
        ...args,
        fetchImpl: async (_url, request) => {
          const body = JSON.parse(request.body);
          payloads.push(body);
          const content = body.response_format ? JSON.stringify(result) : '我们来聊聊吧。';
          return new Response(
            JSON.stringify({choices: [{message: {content}}], usage: {prompt_tokens: 2, completion_tokens: 3}}),
            {headers: {'content-type': 'application/json'}}
          );
        },
      }),
  });
  vault.bind(studio.db);
  try {
    const role = studio.saveRole({name: '合成共创伙伴', dailyLimit: 1000000});
    await studio.saveModel({
      roleId: role.id,
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'xingnu-local',
      authMode: 'none',
    });
    const old = '这篇故事中的主角怕水。';
    const corrected = '这篇故事中的主角会游泳，但怕深水。';
    await studio.chat({roleId: role.id, content: old});
    assert.equal(Object.hasOwn(payloads[0], 'response_format'), false);
    const message = studio.db.history(role.id, 'desktop').find(row => row.content === old);
    const id = studio.saveMemory({roleId: role.id, room: 'desktop', sourceId: message.id, content: old});
    const prior = studio.db.memory.listMemories(role.id, 'desktop').find(note => note.id === id);
    studio.reviseMemory({
      roleId: role.id,
      room: 'desktop',
      id,
      expectedVersionId: prior.version_id,
      content: corrected,
    });
    studio.story.start({roleId: role.id, expectedStoryId: null, expectedVersion: 0, allowMemory: false});
    await studio.chat({roleId: role.id, content: '按这篇故事中的主角设定，写过河取信的第一幕。'});
    const format = payloads[1].response_format;
    assert.equal(format.type, 'json_schema');
    assert.deepEqual(format.json_schema.schema.required.toSorted(), Object.keys(result).toSorted());
    assert.equal(format.json_schema.schema.additionalProperties, false);
    assert.match(payloads[1].messages[0].content, /当前人物设定/);
    assert.ok(payloads[1].messages.at(-1).content.includes(corrected));
    assert.ok(!payloads[1].messages.at(-1).content.includes(old));
    assert.ok(!payloads[1].messages.some(message => message.content === old));
    assert.ok(!payloads[1].messages.some(message => message.content === '我们来聊聊吧。'));
    assert.ok(studio.db.history(role.id, 'desktop').some(message => message.content === old));
    const {work} = studio.story.view({roleId: role.id});
    assert.equal(work.draftCount, 1);
    assert.ok(studio.story.draft({roleId: role.id, storyId: work.id, taskId: work.lastTurnId}).body.includes(draft));
    const turns = studio.turns.bind({roleId: role.id, conversationId: work.conversationId});
    const plainInput = {submissionId: 'daily-after-story', text: '我今天有点累，陪我坐一会儿。'};
    const plain = turns.submit({...plainInput, storyId: null});
    await studio.runner.pending.get(plain.turnId);
    assert.equal(turns.read({turnId: plain.turnId}).reply.text, '我们来聊聊吧。');
    assert.equal(Object.hasOwn(payloads[2], 'response_format'), false);
    const ordinaryPrompt = JSON.stringify(payloads[2].messages);
    assert.doesNotMatch(ordinaryPrompt, /已有共创状态|走过河|过河取信|写好了第一幕|渡口|她会游泳/u);
    assert.match(payloads[2].messages[0].content, /日常私聊/u);
    assert.equal(studio.story.view({roleId: role.id}).work.draftCount, 1);
    assert.throws(() => turns.submit({...plainInput, storyId: work.id}), {code: 'SUBMISSION_CONFLICT'});
    assert.throws(() => turns.submit({...plainInput, submissionId: 'stale-story', storyId: 'another-story'}), {
      code: 'STORY_CHANGED',
    });
    const resumed = turns.submit({submissionId: 'explicit-story', text: '继续刚才的故事。', storyId: work.id});
    await studio.runner.pending.get(resumed.turnId);
    assert.equal(turns.read({turnId: resumed.turnId}).draft.status, 'available');
    assert.ok(payloads[3].response_format);
    assert.equal(studio.story.view({roleId: role.id}).work.draftCount, 2);
    assert.equal(payloads.length, 4);
  } finally {
    studio.shutdown();
    const lock = studio.db.executionLock;
    studio.db.close();
    lock.close();
  }
});
