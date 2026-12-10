import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {createBackup, restoreBackup} from '../core/backup.mjs';
import {createHomeAway} from '../core/home-away.mjs';
import {createLifeDays} from '../core/life-days.mjs';
import {fakeVault} from './fake-vault.mjs';

const local = timestamp => Date.parse(timestamp + '+08:00');
const DRAFT = '纸鲸沿着虚构海岸把灯带回了房间。';
const title = '纸鲸与灯';

function fixture(t, start = '2026-11-23T10:00:00') {
  t.mock.timers.enable({apis:['Date'], now:local(start)});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-life-days-'));
  const instances = [];
  let modelCalls = 0;
  function open(directory, autoEnrollNewWithdrawals = false) {
    const vault = fakeVault();
    const studio = new Studio({directory, vault, autoEnrollNewWithdrawals, now:() => Date.now(), async model(args) {
      assert.equal(args.beforeSubmit(), true);
      modelCalls++;
      return {answer:JSON.stringify({format:'conest-story-v1', reply:'保留这份合成稿。', decision:'continue', reason:'接着写。',
        plan:{title,steps:['找到灯','带回灯']}, draft:DRAFT, remember:false}), usage:{prompt_tokens:1,completion_tokens:1}};
    }, connectorFactory() { assert.fail('Unexpected connector'); }});
    vault.bind(studio.db);
    instances.push(studio);
    return studio;
  }
  const studio = open(path.join(root,'library'), true);
  const store = studio.db, db = store.db;
  t.after(() => {
    for (const instance of instances.reverse()) {
      instance.shutdown();
      instance.db.close();
      instance.db.executionLock.close();
    }
    fs.rmSync(root, {recursive:true,force:true});
  });
  const advance = timestamp => t.mock.timers.setTime(local(timestamp));
  const role = (name = '合成伙伴') => studio.saveRole({name,persona:'合成验收。'}).id;
  const add = (roleId, content, room = 'desktop', speaker = 'user', source = 'desktop') =>
    store.addMessage(roleId,room,speaker,content,source);
  const sourceId = id => db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(id).id;
  const version = id => db.prepare('SELECT version_id FROM memory_heads WHERE memory_id=?').get(id).version_id;
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const {view, journey} = createLifeDays(studio);
  return {root,studio,store,db,role,add,sourceId,version,open,advance,view,journey,changes,modelCalls:() => modelCalls};
}

test('自然周和自然月按北京时间切分，连续空期仍能翻到更早记录', t => {
  const f = fixture(t, '2026-11-22T23:59:59.999');
  const roleId = f.role();
  const older = f.add(roleId,'星期日最后一句');
  f.advance('2026-11-23T00:00:00');
  const previous = f.add(roleId,'上周一第一句');
  f.advance('2026-11-30T00:00:00');
  const first = f.add(roleId,'本周一第一句');
  f.advance('2026-12-01T00:00:00');
  const monthly = f.add(roleId,'十二月第一句');
  f.advance('2026-12-10T08:00:00');
  const request = {roleId,period:'week'};
  const before = f.changes();
  const weekly = f.view(request);
  assert.equal(weekly.label,'2026-12-07 至 2026-12-13');
  assert.deepEqual(weekly.items,[]);
  assert.equal(weekly.hasOlder,true);
  const last = f.view({...request,offset:1});
  assert.equal(last.label,'2026-11-30 至 2026-12-06');
  assert.deepEqual(last.items.map(item=>item.messageId),[monthly,first]);
  assert.deepEqual(f.view({...request,offset:2}).items.map(item=>item.messageId),[previous]);
  const oldest = f.view({...request,offset:3});
  assert.deepEqual(oldest.items.map(item=>item.messageId),[older]);
  assert.equal(oldest.hasOlder,false);
  const month = f.view({roleId,period:'month'});
  assert.equal(month.label,'2026-12');
  assert.deepEqual(month.items.map(item=>item.messageId),[monthly]);
  assert.deepEqual(f.view({roleId,period:'month',offset:1}).items.map(item=>item.messageId),[first,previous,older]);
  assert(last.chronicle.every(line=>typeof line==='string'));
  assert.equal(last.items[0].at,local('2026-12-01T00:00:00'));
  assert.equal(f.changes(),before);
  assert.equal(f.modelCalls(),0);
});

test('严格检查范围和时间参数，过滤其他角色、支线和未核对的记录', t => {
  const f = fixture(t);
  const roleId = f.role(), otherId = f.role('另一位合成伙伴');
  const scope = f.store.memory.scope(roleId);
  const localRoom = f.store.memory.createLocal(roleId,{name:'另一段私聊'}).room;
  const fictionRoom = f.store.memory.createLocal(roleId,{name:'虚构剧情',kind:'fiction'}).room;
  f.add(roleId,'同样的词只在支线',localRoom);
  f.add(roleId,'同样的词只在虚构',fictionRoom);
  f.add(otherId,'同样的词只在别的角色');
  f.add(roleId,'无上下文绑定的旧回信','desktop','assistant');
  const bad = f.add(roleId,'正文指纹已变化的消息');
  f.db.prepare('UPDATE messages SET content=? WHERE id=?').run('不可出现在回顾中的修改',bad);
  const good = f.add(roleId,'原私聊里能回查的原话');
  const request = {roleId,period:'week'};
  const actual = f.view(request);
  assert.deepEqual(actual.items.map(item=>item.messageId),[good]);
  const row = actual.items[0];
  assert.equal(row.room,'desktop');
  assert.equal(row.conversationId,scope.conversation.id);
  assert.equal(f.store.memory.inspectSourceForOwner(roleId,row.room,row.sourceId).body,row.text);
  assert.throws(() => f.view({...request,room:localRoom}),{code:'LIFE_DAYS_ARGUMENTS'});
  for (const [period,offset] of [['day',0],['week',-1],['week',521],['month',121],['month','1'],['month',1.5],['week',null],['year',31],['year',-1],['year','1']]) {
    assert.throws(() => f.view({roleId,period,offset}),{code:'LIFE_DAYS_ARGUMENTS'});
  }
  const before = f.changes();
  assert.deepEqual(f.view({roleId:'no-such-role',period:'week'}).items,[]);
  assert.equal(f.changes(),before);
  f.db.prepare("UPDATE scenes SET state='closed' WHERE id=?").run(scope.sceneId);
  assert.deepEqual(f.view(request).items,[]);
});

test('回顾读取最新记忆，来源更正或撤回后下次查看即时反映', t => {
  const f = fixture(t);
  const roleId = f.role();
  const body = '一起去散步的时候，带上蓝色水杯。';
  const input = f.add(roleId,body);
  const memoryId = f.studio.saveMemory({roleId,sourceId:input,content:body,kind:'observation'});
  f.studio.saveMemory({roleId,content:'只是一条未经核实的判断。',kind:'inference'});
  f.studio.saveMemory({roleId,content:'外部资料片段。',kind:'external'});
  const request = {roleId,period:'month'};
  const saved = f.view(request).items.find(item=>item.kind==='memory');
  assert.equal(saved.text,body);
  assert.equal(saved.sourceId,f.sourceId(input));
  assert.equal(saved.messageId,input);
  const correction = '后来的更正是带上红色水杯。';
  f.studio.reviseMemory({roleId,id:memoryId,expectedVersionId:f.version(memoryId),content:correction,kind:'observation'});
  const next = f.view(request);
  assert.deepEqual(next.items.filter(item=>item.kind==='memory').map(item=>item.text),[correction]);
  const current = next.items.find(item=>item.kind==='memory');
  assert.equal(f.store.memory.inspectSourceForOwner(roleId,current.room,current.sourceId).body,correction);
  f.store.memory.retractSource(roleId,'desktop',f.sourceId(input));
  const after = f.view(request);
  assert.deepEqual(after.items,[]);
  assert(!JSON.stringify(after.chronicle).includes('水杯'));
});

test('家事只取实际落盘记录，离家条目保留模拟性质及回查入口', t => {
  const f = fixture(t,'2026-11-23T08:29:45');
  const family = f.studio.family.ensure();
  f.store.setSetting('family.lastMode','model');
  const roleId = family.members.find(member=>member.key==='fish').id;
  const house = f.studio.home.apply({roleId,action:'use',object:'table'});
  assert(house.event.memorySourceId);
  f.studio.home.apply({roleId,action:'use',object:'lamp',source:'plugin:fixture'});
  let mono = 0;
  const away = createHomeAway(f.studio,{monotonic:()=>mono});
  const visitId = away.leave({expectedRevision:away.status().revision}).active.id;
  const roleFilter = createLifeDays(f.studio,{readAwayVisits:() => [away.read({visitId})]}).view;
  const request = {roleId,period:'week'};
  assert(roleFilter(request).items.every(item=>item.kind!=='simulation'));
  away.tick();
  f.advance('2026-11-23T08:30:15');
  mono += 30_000;
  away.tick();
  f.advance('2026-11-24T22:00:00');
  away.returnHome({visitId});
  const before = f.changes();
  const actual = roleFilter(request);
  const recorded = actual.items.filter(item=>item.kind==='home');
  assert.equal(recorded.length,1);
  assert.equal(recorded[0].sourceId,house.event.memorySourceId);
  assert.equal(f.store.memory.inspectSourceForOwner(roleId,'desktop',recorded[0].sourceId).kind,'home_event');
  const simulated = actual.items.filter(item=>item.kind==='simulation');
  assert(simulated.some(item=>item.title.startsWith('小屋模拟 · 运行时记下')));
  assert(simulated.some(item=>item.title.startsWith('小屋模拟 · 回家补记')));
  assert(simulated.every(item=>item.visitId===visitId && !Object.hasOwn(item,'sourceId')));
  assert.equal(f.changes(),before);
  const other = family.members.find(member=>member.key==='mom').id;
  assert(!roleFilter({...request,roleId:other}).items.some(item=>item.kind==='simulation'));
  f.store.memory.retractSource(roleId,'desktop',house.event.memorySourceId);
  const after = roleFilter(request);
  assert(after.items.every(item=>item.kind==='simulation'));
});

test('共创只显示已保存的稿号与标题，撤回后重算且隔离恢复不扩权限', async t => {
  const f = fixture(t);
  const roleId = f.role();
  await f.studio.saveModel({roleId,baseUrl:'https://synthetic.invalid/v1',model:'synthetic',authMode:'none'});
  f.studio.story.start({roleId,allowMemory:false,expectedStoryId:null,expectedVersion:0});
  await f.studio.chat({roleId,room:'desktop',content:'请写第一稿，正文留作虚构共创。'});
  const request = {roleId,period:'week'};
  const view = f.view(request);
  assert.equal(view.items.length,1);
  const card = view.items[0];
  assert.equal(card.kind,'story');
  assert.match(card.title,/虚构共创《纸鲸与灯》保存了第 1 稿/u);
  assert(!JSON.stringify(view).includes(DRAFT));
  const picked = f.studio.story.draft({roleId,storyId:card.storyId,taskId:card.taskId});
  assert.equal(picked.usable,true);
  assert.equal(picked.number,1);
  assert(picked.body.includes(DRAFT));
  const draftSource = f.db.prepare(`SELECT s.id FROM content_sources s JOIN task_messages tm ON tm.message_id=s.ref_id
    JOIN messages m ON m.id=tm.message_id WHERE tm.task_id=? AND tm.phase='output' AND m.source='story-draft'`).get(card.taskId).id;
  const backup = await createBackup(f.store.directory,path.join(f.root,'backup'));
  f.store.memory.retractSource(roleId,'desktop',draftSource);
  assert.deepEqual(f.view(request).items,[]);
  const restored = await restoreBackup(backup.directory,path.join(f.root,'isolated'),{withdrawalAuthority:f.store.withdrawals.replayCapability()});
  const copy = f.open(restored.directory);
  const restoredView = createLifeDays(copy,{readAwayVisits:()=>assert.fail('isolated copies do not open living projections')});
  const before = copy.db.db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(copy.db.recoveryStatus().isolated,true);
  assert.deepEqual(restoredView.view(request).items,[]);
  assert.equal(copy.db.db.prepare('SELECT total_changes() AS n').get().n,before);
  assert.equal(f.modelCalls(),1);
});

test('停用见证待核对时不沿用旧回顾，正常后重新读取', t => {
  const f = fixture(t);
  const roleId = f.role();
  f.add(roleId,'仍需核对授权的原话。');
  const request = {roleId,period:'week'};
  assert.equal(f.view(request).items.length,1);
  const journal = f.store.withdrawals.journal;
  const current = journal.readWitness();
  const pending = t.mock.method(journal,'readWitness',() => ({...current,pending:{}}));
  const before = f.changes();
  try {
    const withheld = f.view(request);
    assert.deepEqual(withheld.items,[]);
    assert.deepEqual(withheld.chronicle,['部分资料或停用记录待核对，回顾暂未显示。']);
    assert.equal(f.changes(),before);
    assert.equal(f.db.prepare('PRAGMA query_only').get().query_only,0);
  } finally { pending.mock.restore(); }
  assert.equal(f.view(request).items.length,1);
});

test('单期摘录有上限，说明与返回内容一致', t => {
  const f = fixture(t);
  const roleId = f.role();
  const long = '灯🌊'.repeat(100);
  for (let i=0; i<20; i++) f.add(roleId,`${i} ${long}`);
  const view = f.view({roleId,period:'month'});
  assert.equal(view.items.length,6);
  assert(view.items.every(item=>Array.from(item.text).length===180 && item.text.at(-1)==='…' && item.text.isWellFormed()));
  assert(view.chronicle.some(line=>/每种最多显示 6 条/u.test(line)));
  assert(!JSON.stringify(view).includes(long));
});

test('自然年按北京时间切分，跨年记录分属各自年份且说明空与失败的区别', t => {
  const f = fixture(t, '2025-12-31T23:59:59');
  const roleId = f.role();
  const lastOfYear = f.add(roleId, '去年最后一句');
  f.advance('2026-01-01T00:00:00');
  const firstOfYear = f.add(roleId, '新年第一句');
  f.advance('2026-03-01T00:00:00');
  const before = f.changes();
  const thisYear = f.view({roleId, period: 'year'});
  assert.equal(thisYear.label, '2026 年');
  assert.equal(thisYear.offset, 0);
  assert.deepEqual(thisYear.items.map(item => item.messageId), [firstOfYear]);
  assert.equal(thisYear.hasOlder, true);
  assert.equal(thisYear.reason, null);
  const lastYear = f.view({roleId, period: 'year', offset: 1});
  assert.equal(lastYear.label, '2025 年');
  assert.deepEqual(lastYear.items.map(item => item.messageId), [lastOfYear]);
  assert.equal(lastYear.hasOlder, false);
  const emptyYear = f.view({roleId, period: 'year', offset: 2});
  assert.deepEqual(emptyYear.items, []);
  assert.equal(emptyYear.reason, null);
  assert.deepEqual(emptyYear.chronicle, ['这段时间暂无可核对的记录。']);
  assert.equal(f.changes(), before);
  assert.equal(f.modelCalls(), 0);
});

test('一生总览逐年复用年度核对，计数只是展示样本', t => {
  const f = fixture(t, '2025-12-31T23:59:59');
  const roleId = f.role();
  for (let index = 0; index < 8; index += 1) f.add(roleId, `同一天的第 ${index + 1} 句`);
  f.advance('2026-03-01T00:00:00');
  const before = f.changes();
  const life = f.journey({roleId});
  assert.equal(life.roleId, roleId);
  assert.equal(life.name, '合成伙伴');
  assert.equal(life.bornAt, local('2025-12-31T23:59:59'));
  assert.equal(life.bornOn, '2025-12-31');
  assert.equal(life.daysTogether, 60);
  assert.equal(life.hasEarlier, false);
  assert.equal(life.countLimit, 6);
  assert.equal(life.reason, null);
  assert.deepEqual(
    life.years.map(year => [year.year, year.label]),
    [
      [2026, '2026 年'],
      [2025, '2025 年'],
    ]
  );
  const [current, previous] = life.years;
  assert.equal(current.empty, true);
  assert.deepEqual(current.counts, {chat: 0, memory: 0, home: 0, story: 0, simulation: 0});
  assert.deepEqual(current.highlights, []);
  assert.equal(previous.empty, false);
  assert.equal(previous.counts.chat, 6);
  assert(previous.highlights.length > 0);
  assert(previous.highlights.every(line => typeof line === 'string'));
  assert(previous.highlights.some(line => line.includes('原私聊')));
  assert(!JSON.stringify(life).includes('每种最多显示 6 条'));
  assert.equal(f.changes(), before);
  assert.equal(f.modelCalls(), 0);

  for (const bad of [{}, {roleId: 'no-such-role'}, {roleId, period: 'year'}, {roleId: ''}, null]) {
    assert.throws(() => f.journey(bad), {code: 'LIFE_DAYS_ARGUMENTS'});
  }
});

test('停用见证待核对时年度回顾与一生总览都给出原因而不沿用旧摘录', t => {
  const f = fixture(t);
  const roleId = f.role();
  f.add(roleId, '仍需核对授权的原话。');
  assert.equal(f.journey({roleId}).years[0].counts.chat, 1);
  const journal = f.store.withdrawals.journal;
  const current = journal.readWitness();
  const pending = t.mock.method(journal, 'readWitness', () => ({...current, pending: {}}));
  const before = f.changes();
  try {
    const withheld = f.view({roleId, period: 'year'});
    assert.deepEqual(withheld.items, []);
    assert.equal(withheld.reason.code, 'LIFE_VIEW_UNVERIFIED');
    assert.deepEqual(withheld.chronicle, [withheld.reason.message]);
    assert.equal(withheld.hasOlder, false);
    const life = f.journey({roleId});
    assert.equal(life.reason.code, 'LIFE_VIEW_UNVERIFIED');
    assert(life.years.every(year => year.empty && year.highlights.length === 0));
    assert.equal(f.changes(), before);
    assert.equal(f.db.prepare('PRAGMA query_only').get().query_only, 0);
  } finally {
    pending.mock.restore();
  }
  assert.equal(f.view({roleId, period: 'year'}).items.length, 1);
});
