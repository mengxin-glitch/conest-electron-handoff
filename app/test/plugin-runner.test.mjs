import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {HomeState} from '../core/home-state.mjs';
import {PluginRegistry} from '../core/plugin-registry.mjs';
import {PluginRunner} from '../core/plugin-runner.mjs';
import {enterSafeMode, exitSafeMode} from '../core/safe-mode.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const pluginsDir = path.join(import.meta.dirname, 'fixtures', 'plugins');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-plugin-runner-'));
  const store = new Store(path.join(root, 'library'));
  const role = store.saveRole({name: '插件执行角色', persona: '测试用。'});
  const home = new HomeState({db: store});
  const plugins = new PluginRegistry({db: store}, {directory: pluginsDir});
  const runner = new PluginRunner({db: store, home, plugins}, {timeoutMs: 2000});
  t.after(async () => {
    await runner.stop();
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {store, role, home, plugins, runner};
}

test('a plugin stays unplugged until it is switched on', async t => {
  const {runner, role} = fixture(t);
  await assert.rejects(runner.call(role.id, 'hello-house', 'hi'), error => error.code === 'PLUGIN_DISABLED');
});

test('an enabled plugin answers and its proposed action is applied by the core', async t => {
  const {runner, plugins, home, role} = fixture(t);
  plugins.setEnabled('hello-house', true);
  const result = await runner.call(role.id, 'hello-house', 'touch');
  assert.equal(result.applied.length, 1);
  assert.equal(result.rejected.length, 0);
  const event = home.snapshot(role.id).events.find(item => item.id === result.applied[0].eventId);
  assert.equal(event.source, 'plugin:hello-house');
});

test('safe mode cuts plugin calls before the host is even woken up', async t => {
  const {store, runner, plugins, role} = fixture(t);
  plugins.setEnabled('hello-house', true);
  enterSafeMode(store, '测试');
  await assert.rejects(runner.call(role.id, 'hello-house', 'hi'), error => error.code === 'SAFE_MODE');
  exitSafeMode(store);
  const result = await runner.call(role.id, 'hello-house', 'hi');
  assert.match(result.text, /件能碰的东西/u);
});

test('an unknown plugin is refused by name', async t => {
  const {runner, role} = fixture(t);
  await assert.rejects(runner.call(role.id, 'ghost', 'run'), error => error.code === 'PLUGIN_MISSING');
});

test('status reports plugins, guard health and safe mode together', async t => {
  const {runner} = fixture(t);
  const status = runner.status();
  assert.equal(status.safe, false);
  assert.ok(Array.isArray(status.plugins.plugins));
  assert.equal(typeof status.guard.state, 'string');
});
