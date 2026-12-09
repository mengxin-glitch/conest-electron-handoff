import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';

const base = path.resolve('profiles', 'verify');

async function fixture(model = async () => ({answer: '合成回复', usage: {prompt_tokens: 10, completion_tokens: 5}})) {
  fs.mkdirSync(base, {recursive: true});
  const directory = fs.mkdtempSync(path.join(base, 'memory-core-fixes-'));
  const vault = fakeVault();
  const calls = [];
  const studio = new Studio({directory, vault, autoEnrollNewWithdrawals: true, model: async request => {
    calls.push(request);
    return model(request);
  }});
  vault.bind(studio.db);
  const roleId = studio.saveRole({name: '合成修复验证', dailyLimit: 1000000}).id;
  await studio.saveModel({roleId, baseUrl: 'http://127.0.0.1:9/v1', model: 'local-stub', authMode: 'none'});
  return {studio, calls, roleId, close() {
    studio.shutdown();
    const lock = studio.db.executionLock;
    studio.db.close();
    lock.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }};
}

const injected = request => request.messages[0].content.split('\n')
  .filter(line => line.startsWith('{"性质":')).map(line => JSON.parse(line));

test('ordinary chat sends only relevant memories and never a background dump', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 16; i++) f.studio.saveMemory({roleId: f.roleId, kind: 'inference', content: `铜铃锌片登记序号 ${i}。`});
    f.studio.saveMemory({roleId: f.roleId, kind: 'observation', content: '如果窗台土已经干透，就给蓝雪花浇水。'});
    await f.studio.chat({roleId: f.roleId, content: '八乘以七等于几？'});
    assert.deepEqual(injected(f.calls.at(-1)), []);
    assert.equal(JSON.stringify(f.calls.at(-1).messages).includes('铜铃锌片'), false);
    await f.studio.chat({roleId: f.roleId, content: '蓝雪花什么时候浇水？'});
    const matched = injected(f.calls.at(-1));
    assert.equal(matched.length, 1);
    assert.equal(matched[0].内容, '如果窗台土已经干透，就给蓝雪花浇水。');
    assert.equal(matched[0].检索性质, '文字线索匹配');
  } finally { f.close(); }
});

test('an overlong memory is rejected instead of silently truncated', async () => {
  const f = await fixture();
  try {
    assert.throws(() => f.studio.saveMemory({roleId: f.roleId, content: '字'.repeat(1601)}), /1600/);
    const exact = '字'.repeat(1600);
    const id = f.studio.saveMemory({roleId: f.roleId, content: exact});
    const row = f.studio.db.memories(f.roleId).find(item => item.id === id);
    assert.equal(row.content.length, 1600);
    assert.throws(() => f.studio.reviseMemory({roleId: f.roleId, id, expectedVersionId: row.version_id, content: '字'.repeat(1601)}), /1600/);
  } finally { f.close(); }
});

test('withdrawing one memory keeps a sibling from the same original message usable', async () => {
  const f = await fixture();
  try {
    const message = f.studio.db.addMessage(f.roleId, 'desktop', 'user', '周六带蓝伞。路过邮局时取包裹。');
    const a = f.studio.saveMemory({roleId: f.roleId, sourceId: message, kind: 'observation', content: '周六带蓝伞。'});
    const b = f.studio.saveMemory({roleId: f.roleId, sourceId: message, kind: 'observation', content: '路过邮局时取包裹。'});
    const first = f.studio.db.memories(f.roleId).find(item => item.id === a);
    f.studio.reviseMemory({roleId: f.roleId, id: a, expectedVersionId: first.version_id, kind: 'observation', content: '改为周日带蓝伞。'});
    const second = f.studio.db.memories(f.roleId).find(item => item.id === a);
    f.studio.reviseMemory({roleId: f.roleId, id: a, expectedVersionId: second.version_id, status: 'retracted'});
    assert.equal(f.studio.db.memory.memoryAvailable(f.roleId, 'desktop', b), true);
    const source = f.studio.db.memories(f.roleId).find(item => item.id === b).sourceIds[0];
    assert.equal(f.studio.db.memory.readSourceForContext(f.roleId, 'desktop', source).body, '周六带蓝伞。路过邮局时取包裹。');
    assert.deepEqual(f.studio.db.memory.exportMemories(f.roleId, 'desktop').records.map(row => row.content), ['路过邮局时取包裹。']);
  } finally { f.close(); }
});

test('an unrelated note can be withdrawn without breaking the saved story continuation', async () => {
  const story = JSON.stringify({format: 'conest-story-v1', reply: '让兔子在屋檐下等雨停。', decision: 'continue',
    reason: '完成第一段', plan: {title: '雨途', steps: ['躲雨', '回家']},
    draft: '兔子停在屋檐下，把还在滴水的披风抖开。', remember: false});
  const f = await fixture(async () => ({answer: story, usage: {prompt_tokens: 20, completion_tokens: 12}}));
  try {
    const home = f.studio.family.ensure();
    const roleId = home.members.find(member => member.key === 'fish').id;
    await f.studio.saveModel({roleId, baseUrl: 'http://127.0.0.1:9/v1', model: 'local-stub', authMode: 'none'});
    const note = f.studio.saveMemory({roleId, kind: 'inference', content: '铜币收纳册的空格编号 457。'});
    f.studio.story.start({roleId, allowMemory: false, expectedStoryId: null, expectedVersion: 0});
    await f.studio.chat({roleId, content: '写一段小兔子冒雨回家的片段。'});
    assert.equal(JSON.stringify(f.calls.at(-1).messages).includes('铜币收纳册'), false);
    const before = f.studio.story.view({roleId});
    assert.equal(before.work.draftCount, 1);
    assert.equal(before.usable, true);
    const row = f.studio.db.memories(roleId).find(item => item.id === note);
    f.studio.reviseMemory({roleId, id: note, expectedVersionId: row.version_id, status: 'retracted'});
    const after = f.studio.story.view({roleId});
    assert.equal(after.usable, true);
    assert.equal(f.studio.story.homeResume({})?.storyId, before.work.id);
  } finally { f.close(); }
});
