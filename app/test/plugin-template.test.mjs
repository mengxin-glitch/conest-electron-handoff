import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {PluginGuard} from '../core/plugin-guard.mjs';
import {Store} from '../core/database.mjs';
import {HomeState} from '../core/home-state.mjs';
import {applyPluginActions} from '../core/plugin-actions.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const hostPath = path.join(import.meta.dirname, '..', 'plugins', 'host.mjs');
// 这份夹具就是 plugin-template 的副本，模板改成什么样，这里跟着改。
const pluginsDir = path.join(import.meta.dirname, 'fixtures', 'plugins');

test('the published template loads, answers and proposes an action the core can apply', async t => {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-plugin-template-'));
  const guard = new PluginGuard({hostPath, pluginsDir, timeoutMs: 2000, log: () => {}});
  const store = new Store(path.join(root, 'library'));
  t.after(async () => {
    await guard.stop();
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  const role = store.saveRole({name: '模板测试角色', persona: '测试用。'});
  const home = new HomeState({db: store});

  const hi = await guard.call('hello-house', 'hi', {context: {objects: ['lamp', 'table']}});
  assert.match(hi.text, /件能碰的东西/u);

  const touch = await guard.call('hello-house', 'touch', {context: {objects: ['lamp']}});
  assert.deepEqual(touch.actions, [{action: 'use', object: 'lamp'}]);

  const result = applyPluginActions(home, role.id, touch.actions, {pluginId: 'hello-house'});
  assert.equal(result.applied.length, 1);
  const event = home.snapshot(role.id).events.find(item => item.id === result.applied[0].eventId);
  assert.equal(event.source, 'plugin:hello-house');
});
