import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {verifyBackup} from '../core/backup.mjs';
import {assertSafeModeCommand, enterSafeMode} from '../core/safe-mode.mjs';
import {Studio} from '../core/service.mjs';
import {createCommandDispatcher} from '../desktop/commands.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const blocked = {ok: false, code: 'SAFE_MODE'};
const success = response => {
  assert.equal(response.ok, true, response.error);
  return response.value;
};

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-safe-mode-dispatch-'));
  const studio = new Studio({directory: path.join(root, 'library'),
    vault: {get() { assert.fail('本组测试不读真实凭据'); }},
    model() { assert.fail('本组测试不请求真实模型'); },
    connectorFactory() { assert.fail('本组测试不启动真实接入'); }, ...options});
  const role = studio.saveRole({name: '合成角色', persona: '合成设定'});
  const id = studio.db.addMessage(role.id, 'desktop', 'user', '同一原私聊保留的合成来信。');
  const memoryId = studio.saveMemory({roleId: role.id, sourceId: id, content: '同一原私聊保留的合成来信。'});
  const safety = () => enterSafeMode(studio.db, '合成验证');
  t.after(() => { try { studio.shutdown(); } finally { try { studio.db.close(); } finally { fs.rmSync(root, {recursive: true, force: true}); } } });
  return {root, studio, role, memoryId, safety};
}

test('shared safe-mode commands allow existing reads, stop, backup and exit only', async t => {
  const {root, studio, role, memoryId} = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('安全模式不请求网络'));
  const dialog = {async showOpenDialog() { return {canceled: false, filePaths: [root]}; }};
  const picker = t.mock.method(dialog, 'showOpenDialog');
  const invoke = createCommandDispatcher({studio, dialog});
  success(await invoke('safe.enter', {reason: '合成测试'}));

  const roleId = role.id;
  for (const [command, args] of [
    ['role.save', {id: roleId, name: '不应修改'}], ['roles.import', {}],
    ['memory.save', {roleId, content: '不应保存'}], ['memory.revise', {roleId, id: memoryId, content: '不应修正'}],
    ['memory.source.retract', {roleId}], ['conversation.create', {roleId, name: '不应创建'}],
    ['family.setup', {}], ['group.intro.preview', {}], ['home.apply', {roleId, action: 'use', object: 'sofa'}],
    ['model.save', {roleId, baseUrl: 'https://fixture.invalid/v1', model: 'synthetic'}],
    ['model.list', {roleId, baseUrl: 'https://fixture.invalid/v1', authMode: 'none'}],
    ['account.connect', {}], ['plugins.enable', {}], ['plugins.run', {roleId}], ['web.read', {}],
    ['chat.send', {roleId, content: '不应提交'}], ['runtime.resume', {scope: {type: 'platform', id: 'all'}}],
    ['maintenance.turnRepair.apply', {}], ['maintenance.withdrawals.recheck', {}], ['maintenance.restore', {}],
    ['history', {roleId, room: 'local:未登记'}],
  ]) {
    const response = await invoke(command, args);
    assert.equal(response.ok, blocked.ok, command);
    assert.equal(response.code, blocked.code, command);
  }
  assert.equal(picker.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(studio.db.rooms(roleId).length, 1);
  assert.equal(studio.db.role(roleId).persona, '合成设定');
  assert.equal(success(await invoke('history', {roleId})).memories[0].id, memoryId);
  assert.equal(success(await invoke('story.view', {roleId})).work, null);
  assert.equal(success(await invoke('snapshot', {})).safe.active, true);
  assert.equal(success(await invoke('chat.stop', {roleId})), true);
  success(await invoke('runtime.stop', {scope: {type: 'platform', id: 'all'}}));
  assert.equal(studio.db.runtime.control('platform', 'all').paused, 1);
  const saved = success(await invoke('maintenance.backup', {}));
  assert.equal(verifyBackup(saved.directory).manifest.backupId, saved.backupId);
  assert.equal(success(await invoke('safe.exit', {})).active, false);
  assert.equal(studio.db.runtime.control('platform', 'all').paused, 1);
  assert.equal(typeof success(await invoke('memory.save', {roleId, content: '退出安全模式后可保存。'})), 'string');
});

test('entering safe mode during a file selection prevents a late role import', async t => {
  const {root, studio, safety} = fixture(t);
  const config = path.join(root, 'synthetic-role.json');
  fs.writeFileSync(config, JSON.stringify({persona: {botName: '不应导入', roleText: '仅合成'}}));
  let finish;
  const invoke = createCommandDispatcher({studio, dialog: {showOpenDialog: () => new Promise(resolve => { finish = resolve; })}});
  const pending = invoke('roles.import', {});
  safety();
  finish({canceled: false, filePaths: [config]});
  assert.equal((await pending).code, 'SAFE_MODE');
  assert.equal(studio.db.roles().length, 1);
});

test('the shared guard classifies separate desktop and local sharing branches consistently', t => {
  const {studio, safety} = fixture(t);
  safety();
  for (const action of ['core.turn.submit', 'core.share.open', 'integration.appearance', 'home.away.return', 'pets.open']) {
    assert.throws(() => assertSafeModeCommand(studio.db, action, {}), {code: 'SAFE_MODE'}, action);
  }
  for (const action of ['core.turn.status', 'core.turn.read', 'core.share.state', 'core.share.stop', 'recall.mode', 'persona.revision']) {
    assert.doesNotThrow(() => assertSafeModeCommand(studio.db, action, {}), action);
  }
  assert.throws(() => assertSafeModeCommand(studio.db, 'recall.mode', {mode: 'hybrid'}), {code: 'SAFE_MODE'});
});

test('preparing a synthetic model credential cannot commit after entry into safe mode', async t => {
  let finishEncrypt;
  const {studio, role} = fixture(t, {vault: {encrypt: () => new Promise(resolve => { finishEncrypt = resolve; })}});
  const previous = studio.db.modelConfig(role.id);
  const invoke = createCommandDispatcher({studio});
  const pending = invoke('model.save', {roleId: role.id, baseUrl: 'https://fixture.invalid/v1',
    model: 'synthetic', key: '仅合成密钥'});
  assert.equal(typeof finishEncrypt, 'function');
  success(await invoke('safe.enter', {reason: '在模拟加密期间切换'}));
  finishEncrypt('synthetic-sealed-value');
  assert.equal((await pending).code, 'SAFE_MODE');
  assert.equal(studio.db.modelConfig(role.id).id, previous.id);
  assert.equal(studio.db.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'secret:%'").get().n, 0);
});

test('trusted role.save forwards explicit approval separately from role data', async t => {
  const {studio, role} = fixture(t);
  const approval = {sourceVersion: 2, includeDesktop: true};
  const data = {id: role.id, name: role.name, persona: '合成设定'};
  let called = false;
  t.mock.method(studio, 'saveRole', (incoming, options) => {
    called = true;
    assert.deepEqual(incoming, data);
    assert.deepEqual(options, {personaApproval: approval});
    return role;
  });
  const invoke = createCommandDispatcher({studio});
  assert.equal(success(await invoke('role.save', {...data, personaApproval: approval})).id, role.id);
  assert.equal(called, true);
});
