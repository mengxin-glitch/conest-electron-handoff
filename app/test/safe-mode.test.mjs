import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {HomeState} from '../core/home-state.mjs';
import {
  autoSafeModeIfNeeded,
  beginBoot,
  enterSafeMode,
  exitSafeMode,
  finishBoot,
  safeModeStatus,
} from '../core/safe-mode.mjs';

import {canonicalTmpDir} from './test-temp.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-safe-mode-'));
  const store = new Store(path.join(root, 'library'));
  const role = store.saveRole({name: '安全模式角色', persona: '测试用。'});
  const home = new HomeState({db: store});
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {store, role, home};
}

test('safe mode keeps reading but blocks writing to the house', t => {
  const {store, role, home} = fixture(t);
  home.apply({roleId: role.id, action: 'use', object: 'sofa'});
  enterSafeMode(store, '测试进入');
  assert.equal(safeModeStatus(store).active, true);
  // 读照常。
  assert.ok(home.snapshot(role.id).events.length > 0);
  // 写被拦下。
  assert.throws(() => home.apply({roleId: role.id, action: 'use', object: 'bed'}), error => error.code === 'SAFE_MODE');
  assert.throws(() => store.assertExternalAllowed(), error => error.code === 'SAFE_MODE');
});

test('leaving safe mode restores writing and clears the crash count', t => {
  const {store, role, home} = fixture(t);
  enterSafeMode(store, '测试进入');
  exitSafeMode(store);
  assert.equal(safeModeStatus(store).active, false);
  assert.equal(store.setting('boot.crashCount', 0), 0);
  const result = home.apply({roleId: role.id, action: 'use', object: 'lamp'});
  assert.equal(typeof result.event.id, 'string');
});

test('two unclean starts in a row put the core into safe mode automatically', t => {
  const {store} = fixture(t);
  // 第一次启动没有正常收尾。
  beginBoot(store);
  const second = beginBoot(store);
  assert.equal(second.crashes, 1);
  assert.equal(autoSafeModeIfNeeded(store).active, false);
  // 再欠一次就达到阈值。
  beginBoot(store);
  const status = autoSafeModeIfNeeded(store);
  assert.equal(status.active, true);
  assert.match(status.reason, /连续 2 次异常退出/u);
});

test('a clean shutdown keeps the core out of safe mode', t => {
  const {store} = fixture(t);
  beginBoot(store);
  finishBoot(store);
  const next = beginBoot(store);
  assert.equal(next.crashes, 0);
  assert.equal(autoSafeModeIfNeeded(store).active, false);
});
