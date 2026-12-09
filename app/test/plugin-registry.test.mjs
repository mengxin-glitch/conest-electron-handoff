import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {PluginRegistry} from '../core/plugin-registry.mjs';

import {canonicalTmpDir} from './test-temp.mjs';

function fixture(t, {withBroken = false} = {}) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-plugin-registry-'));
  const plugins = path.join(root, 'plugins');
  fs.mkdirSync(path.join(plugins, 'good'), {recursive: true});
  fs.writeFileSync(path.join(plugins, 'good', 'plugin.json'), JSON.stringify({id: 'good', name: '好插件', apiVersion: 1, entry: 'index.js', capabilities: ['state.read']}));
  fs.writeFileSync(path.join(plugins, 'good', 'index.js'), 'export default () => ({run(){return {};}});\n');
  if (withBroken) {
    fs.mkdirSync(path.join(plugins, 'future'), {recursive: true});
    fs.writeFileSync(path.join(plugins, 'future', 'plugin.json'), JSON.stringify({id: 'future', apiVersion: 99, entry: 'index.js'}));
    fs.writeFileSync(path.join(plugins, 'future', 'index.js'), '');
  }
  const store = new Store(path.join(root, 'library'));
  const registry = new PluginRegistry({db: store}, {directory: plugins});
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {store, registry};
}

test('plugins are off by default and switching one on survives a restart', t => {
  const {store, registry} = fixture(t);
  const before = registry.list();
  assert.equal(before.plugins.length, 1);
  assert.equal(before.plugins[0].enabled, false);
  assert.equal(registry.setEnabled('good', true), true);
  // 换一个登记处实例读同一份库，模拟重启。
  const again = new PluginRegistry({db: store}, {directory: registry.directory});
  assert.equal(again.list().plugins[0].enabled, true);
  assert.equal(again.setEnabled('good', false), false);
});

test('turning on something that is not there is refused', t => {
  const {registry} = fixture(t);
  assert.throws(() => registry.setEnabled('ghost', true), /没有这个插件/u);
});

test('a plugin with a future api version is reported instead of crashing the scan', t => {
  const {registry} = fixture(t, {withBroken: true});
  const list = registry.list();
  assert.equal(list.plugins.length, 1);
  assert.equal(list.broken.length, 1);
  assert.match(list.broken[0].error, /接口版本/u);
});

test('a missing plugin directory is an empty list, not an error', t => {
  const {registry} = fixture(t);
  const empty = new PluginRegistry({db: registry.db}, {directory: path.join(registry.directory, 'nope')});
  assert.deepEqual(empty.list(), {plugins: [], broken: []});
});
