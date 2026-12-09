import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {HomeState} from '../core/home-state.mjs';
import {auditLibrary} from '../core/home-audit.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-home-audit-'));
  const store = new Store(path.join(root, 'library'));
  const role = store.saveRole({name: '自检角色', persona: '测试用。'});
  const home = new HomeState({db: store});
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {store, role, home};
}

test('a healthy home reports nothing to fix', t => {
  const {store, role, home} = fixture(t);
  home.apply({roleId: role.id, action: 'place', object: 'table', item: '蓝封面的旧书'});
  home.apply({roleId: role.id, action: 'move', place: 'park'});
  const report = auditLibrary(store.db);
  assert.equal(report.roles, 1);
  assert.ok(report.memories >= 2);
  assert.deepEqual(report.issues, []);
});

test('a memory whose source disappeared is reported', t => {
  const {store, role, home} = fixture(t);
  const placed = home.apply({roleId: role.id, action: 'place', object: 'table', item: '纸条'});
  store.db.prepare("DELETE FROM content_sources WHERE kind='home_event' AND ref_id=?").run(placed.event.id);
  const report = auditLibrary(store.db);
  const kinds = report.issues.map(item => item.kind);
  assert.ok(kinds.includes('memory_source_missing'), kinds.join(','));
});

test('a retracted source that the world still treats as valid is reported', t => {
  const {store, role, home} = fixture(t);
  const used = home.apply({roleId: role.id, action: 'use', object: 'sofa'});
  store.db.prepare("UPDATE content_sources SET status='retracted' WHERE kind='home_event' AND ref_id=?").run(used.event.id);
  const report = auditLibrary(store.db);
  const kinds = report.issues.map(item => item.kind);
  assert.ok(kinds.includes('source_retracted_not_flagged'), kinds.join(','));
});

test('a leftover source pointing at a missing event is reported', t => {
  const {store, role, home} = fixture(t);
  home.apply({roleId: role.id, action: 'use', object: 'bed'});
  // 模拟：来源还在，但家庭状态里的那条事件被裁掉了。
  const state = home.read(role.id);
  state.events = [];
  store.setSetting('home.state.v1.' + role.id, state);
  const report = auditLibrary(store.db);
  const kinds = report.issues.map(item => item.kind);
  assert.ok(kinds.includes('orphan_source'), kinds.join(','));
});

test('a corrupted state row is reported instead of throwing', t => {
  const {store, role} = fixture(t);
  store.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run('home.state.v1.' + role.id, '{not json');
  const report = auditLibrary(store.db);
  assert.equal(report.issues[0].kind, 'state_unreadable');
  assert.match(report.issues[0].hint, /备份|重置/u, '每条问题都要给出怎么改');
});

test('a memory whose recorded time drifts from the event is reported', t => {
  const {store, role, home} = fixture(t);
  const used = home.apply({roleId: role.id, action: 'use', object: 'lamp'});
  assert.equal(typeof used.event.memoryId, 'string');
  // 记忆版本是不可变的，所以把事件时间往后挪十分钟来制造偏差。
  const state = home.read(role.id);
  const event = state.events.find(item => item.id === used.event.id);
  event.at = Number(event.at) - 10 * 60 * 1000;
  store.setSetting('home.state.v1.' + role.id, state);
  const report = auditLibrary(store.db);
  const kinds = report.issues.map(item => item.kind);
  assert.ok(kinds.includes('memory_time_drift'), kinds.join(','));
  const issue = report.issues.find(item => item.kind === 'memory_time_drift');
  assert.match(issue.detail, /相差 \d+ 秒/u);
  assert.match(issue.hint, /事件时间/u);
});
