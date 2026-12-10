import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {createBackup, restoreBackup} from '../core/backup.mjs';
import {createLifeReads} from '../core/life-service.mjs';
import {dayPeriod} from '../core/life-today.mjs';
import {fakeVault} from './fake-vault.mjs';

const local = timestamp => Date.parse(timestamp + '+08:00');

function fixture(t, start = '2026-12-09T09:00:00') {
  t.mock.timers.enable({apis: ['Date'], now: local(start)});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-life-today-'));
  const instances = [];
  let modelCalls = 0;
  function open(directory, autoEnrollNewWithdrawals = false) {
    const vault = fakeVault();
    const studio = new Studio({
      directory,
      vault,
      autoEnrollNewWithdrawals,
      now: () => Date.now(),
      async model() {
        modelCalls += 1;
        assert.fail('今天视图不应调用模型');
      },
      connectorFactory() {
        assert.fail('Unexpected connector');
      },
    });
    vault.bind(studio.db);
    instances.push(studio);
    return studio;
  }
  const studio = open(path.join(root, 'library'), true);
  const store = studio.db,
    db = store.db;
  t.after(() => {
    for (const instance of instances.reverse()) {
      instance.shutdown();
      instance.db.close();
      instance.db.executionLock.close();
    }
    fs.rmSync(root, {recursive: true, force: true});
  });
  let awayStatus = {active: null};
  const homeAway = {status: () => awayStatus};
  const reads = createLifeReads(studio, homeAway);
  const advance = timestamp => t.mock.timers.setTime(local(timestamp));
  const role = (name = '合成伙伴') => studio.saveRole({name, persona: '合成验收。'}).id;
  const add = (roleId, content, room = 'desktop', speaker = 'user') => store.addMessage(roleId, room, speaker, content, 'desktop');
  const sourceId = id => db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(id).id;
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  return {
    root,
    studio,
    store,
    db,
    role,
    add,
    sourceId,
    open,
    advance,
    changes,
    today: reads.today.view,
    days: reads.days.view,
    setAway: value => {
      awayStatus = value;
    },
    modelCalls: () => modelCalls,
  };
}

test('时段按北京时间划分，只是界面称呼', () => {
  const cases = [
    ['2026-12-09T00:30:00', 'night'],
    ['2026-12-09T05:00:00', 'morning'],
    ['2026-12-09T09:00:00', 'forenoon'],
    ['2026-12-09T12:00:00', 'noon'],
    ['2026-12-09T14:00:00', 'afternoon'],
    ['2026-12-09T18:00:00', 'evening'],
    ['2026-12-09T23:30:00', 'night'],
  ];
  for (const [at, id] of cases) assert.equal(dayPeriod(local(at)).id, id, at);
});

test('今天从同一核对路径取当日最近记录，8 条同日对话全部显示', t => {
  const f = fixture(t, '2026-12-08T22:00:00');
  const roleId = f.role();
  const scope = f.store.memory.scope(roleId);
  const yesterday = f.add(roleId, '昨天晚上的话');
  const sameDay = [];
  for (let index = 0; index < 8; index += 1) {
    f.advance(`2026-12-09T08:0${index}:00`);
    sameDay.push(f.add(roleId, `今天第 ${index + 1} 句`));
  }
  f.advance('2026-12-09T15:00:00');
  const before = f.changes();
  const view = f.today({roleId});
  assert.equal(view.date, '2026-12-09');
  assert.equal(view.period.id, 'afternoon');
  assert.equal(view.items.length, 8);
  assert.deepEqual(view.items.map(item => item.messageId), [...sameDay].reverse());
  assert(!view.items.some(item => item.messageId === yesterday));
  assert(view.items.every(item => item.kind === 'chat' && item.room === 'desktop'));
  assert(view.items.every(item => item.conversationId === scope.conversation.id && item.sourceId));
  assert.equal(view.empty, false);
  assert.equal(view.reason, null);
  assert.deepEqual(view.whereabouts, {
    place: 'home',
    placeName: '小屋',
    room: 'living',
    roomName: '客厅',
    inside: true,
    known: true,
  });
  assert.equal(view.away, null);
  assert.equal(f.changes(), before);
  assert.equal(f.modelCalls(), 0);
});

test('今天最多显示 12 条，超出只保留最近记录', t => {
  const f = fixture(t);
  const roleId = f.role();
  const ids = [];
  for (let index = 0; index < 15; index += 1) {
    f.advance(`2026-12-09T09:${String(index).padStart(2, '0')}:00`);
    ids.push(f.add(roleId, `第九点第 ${index + 1} 句`));
  }
  const view = f.today({roleId});
  assert.equal(view.items.length, 12);
  assert.deepEqual(view.items.map(item => item.messageId), ids.slice(-12).reverse());
  assert.equal(view.empty, false);
});

test('今天超过上限才标记截断，恰好 12 条不算截断', t => {
  const f = fixture(t);
  const crowded = f.role();
  for (let index = 0; index < 13; index += 1) {
    f.advance(`2026-12-09T09:${String(index).padStart(2, '0')}:00`);
    f.add(crowded, `超出上限的第 ${index + 1} 句`);
  }
  const over = f.today({roleId: crowded});
  assert.equal(over.items.length, 12);
  assert.equal(over.truncated, true);

  const exact = f.role('刚好十二句');
  for (let index = 0; index < 12; index += 1) {
    f.advance(`2026-12-09T10:${String(index).padStart(2, '0')}:00`);
    f.add(exact, `刚好十二句的第 ${index + 1} 句`);
  }
  const full = f.today({roleId: exact});
  assert.equal(full.items.length, 12);
  assert.equal(full.truncated, false);
});

test('今天只显示当前私聊范围，其他角色与支线都不混入', t => {
  const f = fixture(t);
  const roleId = f.role();
  const otherId = f.role('另一位合成伙伴');
  const localRoom = f.store.memory.createLocal(roleId, {name: '另一段私聊'}).room;
  const fictionRoom = f.store.memory.createLocal(roleId, {name: '虚构剧情', kind: 'fiction'}).room;
  const mine = f.add(roleId, '原私聊里能回查的原话');
  f.add(roleId, '同样的词只在支线', localRoom);
  f.add(roleId, '同样的词只在虚构', fictionRoom);
  f.add(otherId, '同样的词只在别的角色');
  const view = f.today({roleId});
  assert.deepEqual(view.items.map(item => item.messageId), [mine]);
  assert.deepEqual(f.today({roleId: otherId}).items.map(item => item.text), ['同样的词只在别的角色']);
});

test('撤回的来源不再出现在今天，停用见证待核对时给出原因', t => {
  const f = fixture(t);
  const roleId = f.role();
  const kept = f.add(roleId, '仍然可核对的一句');
  const retracted = f.add(roleId, '随后被撤回的一句');
  f.store.memory.retractSource(roleId, 'desktop', f.sourceId(retracted));
  const before = f.changes();
  const view = f.today({roleId});
  assert.deepEqual(view.items.map(item => item.messageId), [kept]);
  assert.equal(view.reason, null);
  assert.equal(f.changes(), before);

  const journal = f.store.withdrawals.journal;
  const current = journal.readWitness();
  const pending = t.mock.method(journal, 'readWitness', () => ({...current, pending: {}}));
  try {
    const withheld = f.today({roleId});
    assert.deepEqual(withheld.items, []);
    assert.equal(withheld.empty, true);
    assert.equal(withheld.reason.code, 'LIFE_VIEW_UNVERIFIED');
    assert.equal(typeof withheld.reason.message, 'string');
    assert.equal(f.changes(), before);
    assert.equal(f.db.prepare('PRAGMA query_only').get().query_only, 0);
  } finally {
    pending.mock.restore();
  }
  assert.equal(f.today({roleId}).items.length, 1);
});

test('今天与回顾共用同一条路径：无记录时没有原因，关闭私聊时给出范围原因', t => {
  const f = fixture(t);
  const roleId = f.role();
  const empty = f.today({roleId});
  assert.deepEqual(empty.items, []);
  assert.equal(empty.empty, true);
  assert.equal(empty.reason, null);
  const scope = f.store.memory.scope(roleId);
  f.add(roleId, '范围关闭前的一句');
  f.db.prepare("UPDATE scenes SET state='closed' WHERE id=?").run(scope.sceneId);
  const closed = f.today({roleId});
  assert.deepEqual(closed.items, []);
  assert.equal(closed.reason.code, 'LIFE_VIEW_SCOPE');
  assert.equal(f.days({roleId, period: 'week'}).reason.code, 'LIFE_VIEW_SCOPE');
});

test('地点区分室内、室外、未知与离家访问', t => {
  const f = fixture(t);
  const roleId = f.role();
  assert.equal(f.today({roleId}).whereabouts.room, 'living');

  f.studio.home.apply({roleId, action: 'move', place: 'park'});
  assert.deepEqual(f.today({roleId}).whereabouts, {
    place: 'park',
    placeName: '小屋旁的公园',
    room: null,
    roomName: null,
    inside: false,
    known: true,
  });

  f.studio.home.apply({roleId, action: 'move', place: 'home'});
  f.studio.home.apply({roleId, action: 'move', room: 'bedroom'});
  assert.equal(f.today({roleId}).whereabouts.roomName, '卧室');

  const home = f.studio.home;
  f.studio.home = undefined;
  try {
    const unknown = f.today({roleId});
    assert.deepEqual(unknown.whereabouts, {
      place: null,
      placeName: null,
      room: null,
      roomName: null,
      inside: null,
      known: false,
    });
    assert.equal(unknown.away, null);
  } finally {
    f.studio.home = home;
  }

  f.setAway({active: {id: 'visit-1', roleId, startedAt: '2026-12-09T06:00:00.000Z', days: 0}});
  const away = f.today({roleId});
  assert.deepEqual(away.away, {id: 'visit-1', startedAt: '2026-12-09T06:00:00.000Z', days: 0});
  assert.equal(away.whereabouts.known, false);
  assert.equal(away.whereabouts.room, null);
  f.setAway({active: {id: 'visit-2', roleId: 'someone-else', startedAt: '2026-12-09T06:00:00.000Z', days: 0}});
  const other = f.today({roleId});
  assert.equal(other.away, null);
  assert.equal(other.whereabouts.room, 'bedroom');
  f.setAway({active: {id: 'visit-3', roleId, startedAt: '2026-12-09T06:00:00.000Z', days: 'later'}});
  assert.equal(f.today({roleId}).away, null);
});

test('今天视图严格校验参数', t => {
  const f = fixture(t);
  const roleId = f.role();
  for (const bad of [null, {}, {roleId: ''}, {roleId, extra: 1}, {roleId: 'a b'}, {roleId, room: 'desktop'}]) {
    assert.throws(() => f.today(bad), {code: 'LIFE_TODAY_ARGUMENTS'});
  }
});

test('隔离恢复副本只给原因，不读也不写', async t => {
  const f = fixture(t);
  const roleId = f.role();
  f.add(roleId, '备份前的一句');
  const backup = await createBackup(f.store.directory, path.join(f.root, 'backup'));
  const restored = await restoreBackup(backup.directory, path.join(f.root, 'isolated'), {
    withdrawalAuthority: f.store.withdrawals.replayCapability(),
  });
  const copy = f.open(restored.directory);
  const reads = createLifeReads(copy, null);
  assert.equal(copy.db.recoveryStatus().isolated, true);
  const before = copy.db.db.prepare('SELECT total_changes() AS n').get().n;
  const view = reads.today.view({roleId});
  assert.deepEqual(view.items, []);
  assert.equal(view.empty, true);
  assert.equal(view.reason.code, 'LIFE_VIEW_ISOLATED');
  assert.deepEqual(reads.days.view({roleId, period: 'year'}).reason.code, 'LIFE_VIEW_ISOLATED');
  assert.equal(copy.db.db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.equal(f.modelCalls(), 0);
});
