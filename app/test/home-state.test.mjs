import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {HomeState} from '../core/home-state.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-home-state-'));
  const store = new Store(path.join(root, 'library'));
  const role = store.saveRole({name: '测试角色', persona: '这是测试角色的设定。'});
  const home = new HomeState({db: store});
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, store, role, home};
}

test('home state starts empty and is owned by the core role id', t => {
  const {home, role} = fixture(t);
  const snapshot = home.snapshot(role.id);
  assert.equal(snapshot.format, 1);
  assert.equal(snapshot.roleId, role.id);
  assert.equal(snapshot.actor.roleId, role.id);
  assert.equal(snapshot.actor.room, 'living');
  assert.equal(snapshot.events.length, 0);
  assert.equal(Object.keys(snapshot.furniture).length, 9);
});

test('home state records room, furniture and item events without a renderer', t => {
  const {home, role} = fixture(t);
  const moved = home.apply({roleId: role.id, action: 'move', room: 'bedroom', x: 620, y: 330});
  assert.equal(moved.state.actor.room, 'bedroom');
  assert.equal(moved.event.type, 'room.enter');
  const used = home.apply({roleId: role.id, action: 'use', object: 'lamp'});
  assert.equal(used.state.furniture.lamp.used, true);
  const placed = home.apply({roleId: role.id, action: 'place', object: 'table', item: '旧书'});
  assert.equal(placed.state.furniture.table.items[0].text, '旧书');
  assert.deepEqual(home.events(role.id).map(e => e.type), ['room.enter', 'furniture.use', 'item.place']);
});

test('home state survives reopening and can reset itself', t => {
  const {home, role, store} = fixture(t);
  home.apply({roleId: role.id, action: 'place', object: 'table', item: '纸条'});
  const reopened = new HomeState({db: store});
  assert.equal(reopened.snapshot(role.id).furniture.table.items[0].text, '纸条');
  const reset = reopened.apply({roleId: role.id, action: 'reset'});
  assert.equal(reset.state.events.length, 1);
  assert.equal(reset.state.furniture.table.items.length, 0);
  assert.equal(reset.state.actor.room, 'living');
  assert.equal(reset.state.actor.place, 'home');
});

test('places outside the house belong to the same role and reject unknown ids', t => {
  const {home, role} = fixture(t);
  const park = home.apply({roleId: role.id, action: 'move', place: 'park', x: 460, y: 615});
  assert.equal(park.state.actor.place, 'park');
  assert.equal(park.event.type, 'place.enter');
  assert.match(park.event.text, /公园/u);
  // 回屋后房间仍然保留，地点和房间互不覆盖。
  const back = home.apply({roleId: role.id, action: 'move', place: 'home', room: 'kitchen'});
  assert.equal(back.state.actor.place, 'home');
  assert.equal(back.state.actor.room, 'living');
  const kitchen = home.apply({roleId: role.id, action: 'move', room: 'kitchen'});
  assert.equal(kitchen.state.actor.room, 'kitchen');
  assert.equal(kitchen.state.actor.place, 'home');
  assert.throws(() => home.apply({roleId: role.id, action: 'move', place: 'moon'}), /地点不存在/u);
  assert.deepEqual(home.snapshot(role.id).places.map(p => p.id), ['home', 'park']);
});

test('a state written before places existed still reads and gains a place', t => {
  const {home, role, store} = fixture(t);
  // 模拟地点字段加入之前写下的状态。
  const legacy = {
    format: 1,
    roleId: role.id,
    actor: {roleId: role.id, room: 'bedroom', x: 620, y: 330},
    rooms: [{id: 'living', name: '客厅'}],
    furniture: {sofa: {id: 'sofa', name: '沙发', room: 'living', used: true, items: []}},
    events: [],
    seq: 0,
    updatedAt: null,
  };
  store.setSetting('home.state.v1.' + role.id, legacy);
  const state = home.snapshot(role.id);
  assert.equal(state.actor.room, 'bedroom');
  assert.equal(state.actor.place, 'home');
  assert.equal(state.furniture.sofa.used, true);
  assert.deepEqual(state.places.map(p => p.id), ['home', 'park']);
});
