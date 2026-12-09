import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Studio} from '../core/service.mjs';

const old = '砂金纹合成笔记';
const revised = '翡翠纹合成笔记';
const has = (request, text) => JSON.stringify(request.messages).includes(text);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-home-memory-'));
  const directory = path.join(root, 'library');
  const calls = [];
  let studio;
  function close() {
    if (!studio) return;
    const current = studio;
    studio = null;
    const lock = current.db.executionLock;
    current.shutdown();
    try { current.db.close(); } finally { lock.close(); }
  }
  function reopen() {
    close();
    studio = new Studio({directory, autoEnrollNewWithdrawals: true,
      vault: {get() { throw new Error('Synthetic test never reads credentials'); }},
      connectorFactory() { throw new Error('Synthetic test never connects an external channel'); },
      model: async request => {
        calls.push(request);
        return {answer: '合成回执。', usage: {prompt_tokens: 10, completion_tokens: 5}};
      }});
  }
  reopen();
  t.after(() => {
    close();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
  });
  return {get studio() { return studio; }, calls, reopen};
}

async function makeRole(f, name) {
  const roleId = f.studio.saveRole({name, dailyLimit: 1000000}).id;
  await f.studio.saveModel({roleId, baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture', authMode: 'none'});
  return roleId;
}

function place(studio, roleId) {
  const {event} = studio.home.apply({roleId, action: 'place', object: 'table', item: old});
  assert.ok(event.memoryId);
  assert.ok(event.memorySourceId);
  return event;
}

const version = (studio, roleId, id) => studio.db.memories(roleId).find(x => x.id === id).version_id;

test('dated home facts belong to the original private conversation, not a group or another role', async t => {
  const f = fixture(t);
  const roleId = await makeRole(f, '合成角色甲');
  const other = await makeRole(f, '合成角色乙');
  place(f.studio, roleId);
  await f.studio.chat({roleId, content: '今天在家做了什么？'});
  assert.ok(has(f.calls.at(-1), old));
  const group = f.studio.db.groups.create({name: '合成客厅', roleIds: [roleId, other], cooldownMs: 0});
  await f.studio.groupChat({sceneId: group.scene_id, targetRoleId: roleId, content: '今天如何？'});
  assert.equal(has(f.calls.at(-1), old), false);
  const {room} = f.studio.db.memory.createLocal(roleId, {name: '另一个私人主题'});
  await f.studio.chat({roleId, room, content: '今天如何？'});
  assert.equal(has(f.calls.at(-1), old), false);
  await f.studio.chat({roleId: other, content: '今天如何？'});
  assert.equal(has(f.calls.at(-1), old), false);
  assert.equal(f.calls.length, 4);
});

test('home correction replaces the dated entry and invalidates a reply that only read it there', async t => {
  const f = fixture(t);
  const roleId = await makeRole(f, '合成版本角色');
  const event = place(f.studio, roleId);
  await f.studio.chat({roleId, content: '随便聊聊。'});
  await f.studio.chat({roleId, content: '七乘八等于几？'});
  const prior = f.calls.at(-1);
  const system = prior.messages[0].content;
  const section = system.indexOf('按天的家里记录');
  assert.ok(section >= 0);
  assert.ok(system.slice(section).includes(old));
  assert.ok(!system.slice(0, section).includes(old));
  const contextId = prior.requestContext.contextId;
  const proofs = f.studio.db.db.prepare('SELECT source_key FROM context_sources WHERE context_id=?').all(contextId).map(x => x.source_key);
  assert.ok(proofs.includes('M:' + event.memoryId));
  assert.ok(proofs.includes('S:' + event.memorySourceId));
  f.studio.reviseMemory({roleId, id: event.memoryId, expectedVersionId: version(f.studio, roleId, event.memoryId),
    content: `他在家里把${revised}放在桌上。`, kind: 'observation'});
  assert.throws(() => f.studio.db.memory.assertContext(contextId), {code: 'CONTEXT_INVALIDATED'});
  const digest = JSON.stringify(f.studio.home.dayDigest(roleId));
  assert.ok(digest.includes(revised));
  assert.ok(!digest.includes(old));
  await f.studio.chat({roleId, content: '桌上放的是哪本笔记？'});
  assert.ok(has(f.calls.at(-1), revised));
  assert.equal(has(f.calls.at(-1), old), false);
});

for (const mode of ['shelf', 'source']) {
  test('home ' + mode + ' withdrawal keeps the ledger healthy and survives reopen', async t => {
    const f = fixture(t);
    const roleId = await makeRole(f, '合成撤回角色');
    const event = place(f.studio, roleId);
    const before = f.studio.db.memory.scope(roleId, 'desktop').conversation.id;
    assert.equal(f.studio.db.withdrawals.status().state, 'active');
    await f.studio.chat({roleId, content: '今天在家做了什么？'});
    assert.ok(has(f.calls.at(-1), old));
    if (mode === 'shelf') {
      f.studio.reviseMemory({roleId, id: event.memoryId,
        expectedVersionId: version(f.studio, roleId, event.memoryId), status: 'retracted'});
    } else {
      f.studio.db.memory.retractSource(roleId, 'desktop', event.memorySourceId);
    }
    assert.equal(f.studio.db.withdrawals.hasLocalEffect('source', event.memorySourceId), true);
    assert.equal(f.studio.db.withdrawals.status().state, 'active');
    assert.equal(f.studio.home.snapshot(roleId).events.find(x => x.id === event.id).memoryRetracted, true);
    assert.ok(!JSON.stringify(f.studio.home.dayDigest(roleId)).includes(old));
    await f.studio.chat({roleId, content: '再接着聊。'});
    assert.equal(has(f.calls.at(-1), old), false);
    f.reopen();
    assert.equal(f.studio.db.withdrawals.status().state, 'active');
    assert.equal(f.studio.db.memory.scope(roleId, 'desktop').conversation.id, before);
    await f.studio.chat({roleId, content: '重开后继续。'});
    assert.equal(has(f.calls.at(-1), old), false);
    assert.equal(f.calls.length, 3);
  });
}
