import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {HomeState} from '../core/home-state.mjs';
import {applyPluginActions, normalizePluginActions} from '../core/plugin-actions.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-plugin-actions-'));
  const store = new Store(path.join(root, 'library'));
  const role = store.saveRole({name: '插件测试角色', persona: '测试用。'});
  const home = new HomeState({db: store});
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {store, role, home};
}

test('plugin actions are applied by the core and tagged with their source', t => {
  const {home, role} = fixture(t);
  const result = applyPluginActions(home, role.id, [{action: 'use', object: 'lamp'}], {pluginId: 'garden'});
  assert.equal(result.applied.length, 1);
  assert.equal(result.rejected.length, 0);
  const event = home.snapshot(role.id).events.find(item => item.id === result.applied[0].eventId);
  assert.equal(event.source, 'plugin:garden');
  assert.equal(event.payload.object, 'lamp');
  assert.match(event.note, /来自插件 garden/u);
});

test('an unknown action from a plugin is rejected without touching the house', t => {
  const {home, role} = fixture(t);
  const result = applyPluginActions(home, role.id, [{action: 'delete_everything'}], {pluginId: 'garden'});
  assert.equal(result.applied.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0].error, /不能提交这种动作/u);
  assert.equal(home.snapshot(role.id).events.length, 0);
});

test('one bad action does not block the good ones next to it', t => {
  const {home, role} = fixture(t);
  const result = applyPluginActions(home, role.id, [
    {action: 'use', object: 'sofa'},
    {action: 'teleport'},
    {action: 'place', object: 'table', item: '插件放的纸条'},
  ], {pluginId: 'garden'});
  assert.equal(result.applied.length, 2);
  assert.equal(result.rejected.length, 1);
  const state = home.snapshot(role.id);
  assert.equal(state.furniture.table.items[0].text, '插件放的纸条');
});

test('plugin action lists are capped so one plugin cannot flood the house', t => {
  const many = Array.from({length: 20}, () => ({action: 'use', object: 'sofa'}));
  assert.equal(normalizePluginActions(many, {limit: 3}).length, 3);
});

test('a plugin can change the house but never writes his memory', t => {
  const {store, home, role} = fixture(t);
  const result = applyPluginActions(home, role.id, [{action: 'use', object: 'lamp'}], {pluginId: 'garden'});
  assert.equal(result.applied.length, 1);
  const event = home.snapshot(role.id).events.find(item => item.id === result.applied[0].eventId);
  assert.equal(event.source, 'plugin:garden');
  assert.equal(event.memoryId, undefined);
  assert.match(event.memorySkipped, /插件代劳/u);
  // 记忆里没有这一条，按天记录也不会出现。
  assert.equal(store.memories(role.id).filter(m => m.content.includes('台灯')).length, 0);
  assert.equal(home.dayDigest(role.id).filter(day => day.items.length).length, 0);
  // 他自己动手，才进记忆。
  const own = home.apply({roleId: role.id, action: 'use', object: 'lamp'});
  assert.equal(typeof own.event.memoryId, 'string');
});
