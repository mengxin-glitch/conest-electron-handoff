import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const OWNER = '12345678';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-home-qq-'));
  const store = new Store(path.join(root, 'library'));
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  const first = store.saveRole({name: 'QQ甲', persona: '甲的设定。'});
  const second = store.saveRole({name: 'QQ乙', persona: '乙的设定。'});
  return {store, first, second};
}

function bindPrivate(store, role, accountId, selfId) {
  const room = 'qq:' + accountId;
  store.memory.bindQq(role.id, room, {kind: 'qq-private', room, accountId, selfId, userId: OWNER});
  return room;
}

test('two QQ accounts bind to two roles and keep separate private rooms', t => {
  const {store, first, second} = fixture(t);
  const accountA = store.saveAccount({roleId: first.id, wsUrl: 'ws://127.0.0.1:3001', replyEnabled: true, owners: OWNER});
  const accountB = store.saveAccount({roleId: second.id, wsUrl: 'ws://127.0.0.1:3002', replyEnabled: true, owners: OWNER});
  assert.notEqual(accountA, accountB);

  const roomA = bindPrivate(store, first, accountA, '11111111');
  const roomB = bindPrivate(store, second, accountB, '22222222');
  store.addMessage(first.id, roomA, 'user', '我是甲这边说的话', 'qq', 'ext-a-1');
  store.addMessage(second.id, roomB, 'user', '我是乙这边说的话', 'qq', 'ext-b-1');

  assert.deepEqual(store.history(first.id, roomA).map(m => m.content), ['我是甲这边说的话']);
  assert.deepEqual(store.history(second.id, roomB).map(m => m.content), ['我是乙这边说的话']);
  assert.equal(store.history(first.id, roomB).length, 0, '甲不该看到乙的会话');
});

test('each QQ private room verifies its own audience instead of borrowing another role', t => {
  const {store, first, second} = fixture(t);
  const accountA = store.saveAccount({roleId: first.id, wsUrl: 'ws://127.0.0.1:3003', replyEnabled: true, owners: OWNER});
  const accountB = store.saveAccount({roleId: second.id, wsUrl: 'ws://127.0.0.1:3004', replyEnabled: true, owners: OWNER});
  const roomA = bindPrivate(store, first, accountA, '11111111');
  const roomB = bindPrivate(store, second, accountB, '22222222');
  const scopeA = store.memory.scope(first.id, roomA);
  const scopeB = store.memory.scope(second.id, roomB);
  assert.equal(scopeA.verifiedAudience, true);
  assert.equal(scopeB.verifiedAudience, true);
  assert.ok(scopeA.audience.includes('role:' + first.id));
  assert.ok(!scopeA.audience.includes('role:' + second.id), '甲的会话不含乙的身份');
  assert.ok(scopeB.audience.includes('role:' + second.id));
});

test('the same incoming QQ message is stored once and stays in its own role', t => {
  const {store, first, second} = fixture(t);
  const accountA = store.saveAccount({roleId: first.id, wsUrl: 'ws://127.0.0.1:3005', replyEnabled: true, owners: OWNER});
  const roomA = bindPrivate(store, first, accountA, '11111111');
  assert.ok(store.addMessage(first.id, roomA, 'user', '同一条消息', 'qq', 'ext-dup-1'));
  assert.equal(store.addMessage(first.id, roomA, 'user', '同一条消息', 'qq', 'ext-dup-1'), null);
  assert.equal(store.history(first.id, roomA).filter(m => m.source === 'qq').length, 1);
  assert.equal(store.history(second.id, roomA).length, 0);
});
