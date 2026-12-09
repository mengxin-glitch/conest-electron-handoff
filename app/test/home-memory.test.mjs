import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {HomeState} from '../core/home-state.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-home-memory-'));
  const store = new Store(path.join(root, 'library'), {autoEnrollNewWithdrawals: true});
  const role = store.saveRole({name: '记忆测试角色', persona: '这是记忆测试角色的设定。'});
  const home = new HomeState({db: store});
  const say = text => store.addMessage(role.id, 'desktop', 'user', text);
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, store, role, home, say};
}

function context(f, inputId) {
  return f.store.memory.buildContext(f.role.id, 'desktop', {inputId});
}

test('a trip to the park becomes one role memory with a verifiable source', t => {
  const f = fixture(t);
  const moved = f.home.apply({roleId: f.role.id, action: 'move', place: 'park', x: 460, y: 615});
  assert.equal(moved.event.type, 'place.enter');
  assert.equal(typeof moved.event.memoryId, 'string');
  assert.match(moved.event.memoryText, /公园/u);
  const sources = f.store.db.prepare("SELECT id,status FROM content_sources WHERE kind='home_event' AND ref_id=?").all(moved.event.id);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].status, 'active');
  const input = f.say('今天家里怎么样');
  const recalled = context(f, input).memories.filter(m => m.content.includes('公园'));
  assert.equal(recalled.length, 1);
  assert.match(recalled[0].content, /公园/u);
});

test('the same home event is registered once even if the world retries', t => {
  const f = fixture(t);
  const first = f.store.memory.saveHomeEvent({roleId: f.role.id, eventId: 'event-fixed-1', content: '他把一本书放在了桌子上。', eventType: 'item.place'});
  const again = f.store.memory.saveHomeEvent({roleId: f.role.id, eventId: 'event-fixed-1', content: '他把一本书放在了桌子上。', eventType: 'item.place'});
  assert.equal(again.duplicate, true);
  assert.equal(again.sourceId, first.sourceId);
  assert.equal(again.memoryId, first.memoryId);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM content_sources WHERE kind='home_event' AND ref_id='event-fixed-1'").get().n, 1);
});

test('withdrawing the source stops the desktop from recalling that home event', t => {
  const f = fixture(t);
  const placed = f.home.apply({roleId: f.role.id, action: 'place', object: 'table', item: '蓝封面的旧书'});
  assert.equal(typeof placed.event.memorySourceId, 'string');
  const input = f.say('桌子上的书是什么');
  assert.equal(context(f, input).memories.filter(m => m.content.includes('蓝封面的旧书')).length, 1);
  f.store.memory.retractSource(f.role.id, 'desktop', placed.event.memorySourceId);
  assert.equal(context(f, input).memories.filter(m => m.content.includes('蓝封面的旧书')).length, 0);
  assert.equal(f.home.markMemoryRetracted(f.role.id, placed.event.id), true);
  const stored = f.home.snapshot(f.role.id).events.find(e => e.id === placed.event.id);
  assert.equal(stored.memoryRetracted, true);
  assert.equal(f.home.memoryIndex(f.role.id)[0].status, 'retracted');
});

test('turning syncing off keeps world events but writes no memory', t => {
  const f = fixture(t);
  f.home.setMemorySync(false);
  const used = f.home.apply({roleId: f.role.id, action: 'use', object: 'sofa'});
  assert.equal(used.event.memoryId, undefined);
  assert.match(used.event.memorySkipped, /关闭/u);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM content_sources WHERE kind='home_event'").get().n, 0);
  f.home.setMemorySync(true);
  const again = f.home.apply({roleId: f.role.id, action: 'use', object: 'bed'});
  assert.equal(typeof again.event.memoryId, 'string');
});

test('one role never recalls another role home memory', t => {
  const f = fixture(t);
  const other = f.store.saveRole({name: '另一个角色', persona: '另一个角色的设定。'});
  f.home.apply({roleId: f.role.id, action: 'move', place: 'park', x: 460, y: 615});
  const otherInput = f.store.addMessage(other.id, 'desktop', 'user', '今天家里怎么样');
  const recalled = f.store.memory.buildContext(other.id, 'desktop', {inputId: otherInput}).memories;
  assert.equal(recalled.filter(m => m.content.includes('公园')).length, 0);
});

test('repeating the same furniture within the window is not retold as a new memory', t => {
  const f = fixture(t);
  const first = f.home.apply({roleId: f.role.id, action: 'use', object: 'sofa'});
  const second = f.home.apply({roleId: f.role.id, action: 'use', object: 'sofa'});
  assert.equal(typeof first.event.memoryId, 'string');
  assert.equal(second.event.memoryId, undefined);
  assert.match(second.event.memorySkipped, /窗口/u);
});

test('recent home events are offered as things he can bring up himself', t => {
  const f = fixture(t);
  const park = f.home.apply({roleId: f.role.id, action: 'move', place: 'park', x: 460, y: 615});
  const ctx = context(f, f.say('随便聊聊'));
  assert.ok(Array.isArray(ctx.home));
  assert.equal(ctx.home.length, 1);
  assert.match(ctx.home[0].content, /公园/u);
  assert.ok(Number.isSafeInteger(ctx.home[0].at));
  f.store.memory.retractSource(f.role.id, 'desktop', park.event.memorySourceId);
  const later = context(f, f.say('再聊两句'));
  assert.equal(later.home.length, 0);
});

test('home memory keeps time in a structured field instead of baking it into the text', t => {
  const f = fixture(t);
  f.home.apply({roleId: f.role.id, action: 'move', place: 'park', x: 460, y: 615});
  const row = f.store.memories(f.role.id).find(item => item.content.includes('公园'));
  assert.ok(row, '应有一条关于公园的记忆');
  assert.doesNotMatch(row.content, /\d+月\d+日/u);
  assert.match(row.claim.eventTimeText, /年.+月.+日/u);
  assert.ok(Number.isSafeInteger(row.claim.occurredAt));
});

test('the same home event is not brought up again on the next turn', t => {
  const f = fixture(t);
  const park = f.home.apply({roleId: f.role.id, action: 'move', place: 'park', x: 460, y: 615});
  const first = context(f, f.say('随便聊聊'));
  assert.equal(first.home.length, 1, '第一次应该提一次');
  const second = context(f, f.say('再聊两句'));
  assert.equal(second.home.length, 0, '紧接着的下一轮不该重复同一件事');
  f.home.markSurfaced(f.role.id, [park.event.id]);
  const state = f.home.read(f.role.id);
  const event = state.events.find(item => item.id === park.event.id);
  event.surfacedAt = Date.now() - 7 * 60 * 60 * 1000;
  f.store.setSetting('home.state.v1.' + f.role.id, state);
  const third = context(f, f.say('后来呢'));
  assert.equal(third.home.length, 1, '冷却过后应该能再提');
});

test('home digest groups by Beijing day so 昨天 and 前天 can be answered', t => {
  const f = fixture(t);
  const at = Date.parse('2026-11-27T18:00:00+08:00');
  f.home.now = () => at;
  const park = f.home.apply({roleId: f.role.id, action: 'move', place: 'park', x: 460, y: 615});
  const today = f.home.dayDigest(f.role.id);
  assert.equal(today[0].label, '今天');
  assert.match(today[0].items[0].text, /公园/u);
  assert.equal(today[1].label, '昨天');
  assert.equal(today[1].items.length, 0);
  f.home.now = () => at + 86400000;
  const shifted = f.home.dayDigest(f.role.id);
  assert.equal(shifted[0].items.length, 0);
  assert.match(shifted[1].items[0].text, /公园/u);
  const original = f.home.read(f.role.id);
  const drifted = structuredClone(original);
  drifted.events.find(item => item.id === park.event.id).at = f.home.now();
  f.store.setSetting('home.state.v1.' + f.role.id, drifted);
  assert.equal(f.home.dayDigest(f.role.id).filter(day => day.items.length).length, 0);
  f.store.setSetting('home.state.v1.' + f.role.id, original);
  // 撤回之后两个档位都不该再出现。
  f.home.markMemoryRetracted(f.role.id, park.event.id);
  assert.equal(f.home.dayDigest(f.role.id).filter(day => day.items.length).length, 0);
});

test('the built context carries the day digest for time questions', t => {
  const f = fixture(t);
  f.home.apply({roleId: f.role.id, action: 'use', object: 'sofa'});
  const ctx = context(f, f.say('前天我在家做了什么'));
  assert.ok(Array.isArray(ctx.homeDays));
  assert.equal(ctx.homeDays[0].label, '今天');
  assert.match(ctx.homeDays[0].items[0].text, /沙发/u);
});

test('withdrawing a home memory from the shelf also clears the world event', t => {
  const f = fixture(t);
  const used = f.home.apply({roleId: f.role.id, action: 'use', object: 'sofa'});
  assert.equal(typeof used.event.memoryId, 'string');
  const row = f.store.memories(f.role.id).find(item => item.content.includes('沙发'));
  assert.ok(row, '应有一条关于沙发的记忆');
  assert.equal(row.claim.sourceKind, 'home_event');
  assert.match(row.label, /家里发生的事/u);
  f.store.memory.reviseMemory({id: row.id, roleId: f.role.id, expectedVersionId: row.version_id, status: 'retracted'});
  const event = f.home.snapshot(f.role.id).events.find(item => item.id === used.event.id);
  assert.equal(event.memoryRetracted, true);
  assert.equal(f.home.memoryIndex(f.role.id)[0].status, 'retracted');
});
