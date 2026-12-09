import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {once} from 'node:events';
import path from 'node:path';
import test from 'node:test';
import {Studio} from '../core/service.mjs';
import {enterSafeMode, exitSafeMode} from '../core/safe-mode.mjs';
import {createFriendActivities} from '../desktop/friend-activities.mjs';

const sampleTime = Date.parse('2026-11-26T16:03:00Z');
const absent = () => assert.fail('日记、提示和固定玩法不调用模型、密钥或接入。');
const prefsKey = 'friend.activities.v1';

function fixture(t, {family = true, clock = sampleTime} = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'conest-friend-activities-'));
  const directory = path.join(root, 'library');
  let studio, activities;
  function shutdown() {
    if (!studio) return;
    activities?.close();
    studio.shutdown();
    studio.db.close();
  }
  function open() {
    shutdown();
    studio = new Studio({directory, now:() => clock, autoEnrollNewWithdrawals:true,
      vault:{get:absent,encrypt:absent}, connectorFactory:absent, model:absent});
    if (family) studio.family.ensure();
    activities = createFriendActivities(studio);
  }
  t.after(() => {
    try { shutdown(); }
    finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:3}); }
  });
  open();
  return {get studio() { return studio; }, get activities() { return activities; }, reopen:open,
    role(key = 'fish') { return studio.family.record()?.members.find(member => member.key === key)?.id; },
    turnKey() { return studio.db.memory.scope(this.role(),'desktop'); },
    see(action, args = {}) { return activities.invoke(action,args); },
    tick(ms) { clock += ms; studio.update(); },
    perform(input, key = 'fish') {
      const {event} = studio.home.apply({roleId:this.role(key),source:'desktop',...input});
      studio.update();
      return event;
    },
    place(item, source = 'desktop', key = 'fish') { return this.perform({action:'place',object:'table',item,source},key); },
  };
}

const lines = result => result.days.flatMap(day => day.items);
const posted = f => f.studio.db.db.prepare('SELECT (SELECT count(*) FROM messages) AS messages, (SELECT count(*) FROM model_requests) AS modelRequests, (SELECT count(*) FROM outgoing) AS outgoing').get();
const currentVersion = (f,event) => f.studio.db.memories(f.role(),'desktop').find(memory => memory.id === event.memoryId).version_id;
const enableNudges = f => f.see('activities.nudges.set',{enabled:true});

test('日记以原私聊家事证明按北京时间分组，两条同文同时的家事仍能分别查源', t => {
  const f = fixture(t,{clock:sampleTime-5*60000}); // 23:58 before the local date change.
  assert.deepEqual(f.activities.status(),{available:true,readOnly:false,roleId:f.role(),nudgesEnabled:false,prompt:null,
    plugins:[{id:'lamp-helper',name:'台灯帮手',version:1,capabilities:['home.use:lamp'],enabled:false,canRun:false}]});
  const yesterday = f.place('昨夜真实便签');
  f.tick(5*60000);
  const first = f.perform({action:'move',place:'park',source:'godot'});
  const second = f.perform({action:'move',place:'park',source:'godot'});
  const outside = f.place('另一个角色的便签','desktop','dragon');
  const simulated = f.place('离家模拟不当亲历','catchup');
  const unknown = f.place('没有来源不当亲历',null);
  const helper = f.place('插件代劳不当亲历','plugin:test-fixture');
  const unwitnessed = f.studio.saveMemory({roleId:f.role(),content:'未经见证的普通推测',kind:'inference'});
  assert.ok(outside.memoryId && simulated.memoryId && unknown.memoryId && unwitnessed);
  assert.equal(helper.memoryId,undefined);
  const result = f.see('activities.journal');
  assert.equal(result.roleId,f.role());
  assert.equal(result.conversationId,f.turnKey().conversation.id);
  assert.deepEqual(result.days.map(day => day.label),['今天','昨天','前天']);
  assert.deepEqual(result.days.map(day => day.date),['2026-11-27','2026-11-26','2026-11-25']);
  assert.deepEqual(result.days[0].items.map(item => [item.eventId,item.memoryId,item.sourceId]),
    [[first.id, first.memoryId, first.memorySourceId], [second.id, second.memoryId, second.memorySourceId]]);
  assert.deepEqual(result.days[1].items.map(item => item.eventId),[yesterday.id]);
  assert.ok(lines(result).every(item => !item.corrected));
  assert.equal(f.see('activities.journal',{days:1}).days.length,1);
  assert.equal(f.see('activities.journal',{days:7}).days.length,7);
  assert.equal(f.studio.db.setting(prefsKey),null);
  assert.equal(f.activities.status().prompt,null);
  assert.deepEqual({...posted(f)}, {messages:0,modelRequests:0,outgoing:0});
});

test('日记按最新授权版本呈现，更正或撤回立刻移除已显示的提示', t => {
  const f = fixture(t);
  enableNudges(f);
  const event = f.place('原先合成便签');
  assert.equal(f.activities.status().prompt.eventId,event.id);
  const original = currentVersion(f,event);
  f.studio.reviseMemory({roleId:f.role(),id:event.memoryId,expectedVersionId:original,
    kind:'observation',content:'已更正：放在桌上的是蓝色便签。'});
  assert.equal(f.activities.status().prompt,null);
  let [item] = lines(f.see('activities.journal'));
  assert.equal(item.eventId,event.id);
  assert.equal(item.sourceId,event.memorySourceId);
  assert.notEqual(item.versionId,original);
  assert.equal(item.corrected,true);
  assert.match(item.text,/蓝色便签/u);
  const second = f.place('下一条可撤回');
  assert.equal(f.activities.status().prompt.eventId,second.id);
  f.studio.db.memory.retractSource(f.role(),'desktop',second.memorySourceId);
  f.studio.update();
  assert.equal(f.activities.status().prompt,null);
  assert.equal(lines(f.see('activities.journal')).some(row => row.eventId === second.id),false);
  f.studio.reviseMemory({roleId:f.role(),id:event.memoryId,expectedVersionId:item.versionId,status:'retracted'});
  assert.deepEqual(lines(f.see('activities.journal')),[]);
  assert.equal(f.studio.db.withdrawals.status().state,'active');
  assert.deepEqual({...posted(f)}, {messages:0,modelRequests:0,outgoing:0});
});

test('提示仅对启用后仍新鲜的亲历，单条显示、去重且跨重开不补播', t => {
  const f = fixture(t);
  f.place('启动前已见的记录');
  assert.equal(enableNudges(f).prompt,null);
  f.place('预览模式记录','offline');
  f.place('另一位角色','desktop','dragon');
  f.studio.home.setMemorySync(false);
  f.place('缺少家事原文');
  f.studio.home.setMemorySync(true);
  assert.equal(f.activities.status().prompt,null);
  const first = f.perform({action:'move',place:'park',source:'godot'});
  const prompt = f.activities.status().prompt;
  assert.deepEqual([prompt.id,prompt.eventId,prompt.expiresAt],[first.id,first.id,first.at+120000]);
  assert.equal(prompt.text,'他从家里出门，去了小屋旁的公园。');
  assert.deepEqual(f.activities.status().prompt,prompt);
  const dismiss = f.see('activities.nudges.dismiss',{id:prompt.id});
  assert.equal(dismiss.prompt,null);
  f.perform({action:'move',place:'park',source:'desktop'});
  assert.equal(f.activities.status().prompt,null);
  const next = f.perform({action:'move',place:'home',source:'godot'});
  assert.equal(f.activities.status().prompt.id,next.id);
  f.tick(120001);
  assert.equal(f.activities.status().prompt,null);
  const last = f.place('本次有提示，重开不补播');
  assert.equal(f.activities.status().prompt.id,last.id);
  const original = f.turnKey().conversation.id;
  f.reopen();
  assert.equal(f.turnKey().conversation.id,original);
  assert.equal(f.activities.status().nudgesEnabled,true);
  assert.equal(f.activities.status().prompt,null);
  const after = f.place('重开后实际新记录');
  assert.equal(f.activities.status().prompt.eventId,after.id);
  assert.equal(f.see('activities.nudges.set',{enabled:false}).prompt,null);
  f.place('停用时记录不补播');
  assert.equal(enableNudges(f).prompt,null);
  assert.deepEqual({...posted(f)}, {messages:0,modelRequests:0,outgoing:0});
});

test('提示到期在没有用户操作时刷新窗口状态，关闭移除观察者', {timeout:4500}, async t => {
  const f = fixture(t);
  enableNudges(f);
  t.mock.method(f.studio.home,'now',() => sampleTime-119850);
  const event = f.place('即将过期的合成记录');
  assert.equal(f.activities.status().prompt.id,event.id);
  // The store clock stands still; this proof is about the live timer rather
  // than polling status() with an advanced fake clock.
  const hold = setTimeout(() => {},3100); // The production timer is intentionally unref'ed.
  try { await once(f.studio,'change',{signal:AbortSignal.timeout(3000)}); }
  finally { clearTimeout(hold); }
  assert.equal(f.activities.status().prompt,null);
  const listeners = f.studio.listenerCount('change');
  f.activities.close();
  assert.equal(f.studio.listenerCount('change'),listeners-1);
  assert.equal(f.activities.status().available,false);
  assert.deepEqual({...posted(f)}, {messages:0,modelRequests:0,outgoing:0});
});

test('安全模式、角色暂停和范围更换关闭提示但授权仍在时可以查日记',t => {
  const f = fixture(t);
  enableNudges(f);
  f.place('安全模式前家事');
  assert.ok(f.activities.status().prompt);
  enterSafeMode(f.studio.db,'只使用合成验收资料');
  f.studio.update();
  assert.equal(f.activities.status().readOnly,true);
  assert.equal(f.activities.status().prompt,null);
  assert.equal(lines(f.see('activities.journal')).length,1);
  assert.throws(() => f.see('activities.plugin.set',{id:'lamp-helper',enabled:true}),{code:'SAFE_MODE'});
  exitSafeMode(f.studio.db);
  f.studio.update();
  assert.equal(f.activities.status().prompt,null);
  const pause = {type:'role',id:f.role()};
  f.studio.stopScope(pause);
  f.place('暂停期间只记来源和状态');
  assert.equal(f.activities.status().readOnly,true);
  assert.equal(lines(f.see('activities.journal')).length,2);
  f.studio.resumeScope(pause);
  assert.equal(f.activities.status().prompt,null);
  f.place('恢复后实际新家事');
  assert.ok(f.activities.status().prompt);
  const scope=f.turnKey();
  f.studio.db.db.prepare('INSERT INTO scene_members (scene_id,principal,joined_version,state) VALUES (?,?,?,?)')
    .run(scope.sceneId,'test-human:outside',scope.scene.version,'active');
  f.studio.update();
  assert.equal(f.activities.status().available,false);
  assert.equal(f.activities.status().prompt,null);
  assert.throws(() => f.see('activities.journal'),{code:'ACTIVITIES_UNAVAILABLE'});
  assert.throws(() => f.see('activities.plugin.run',{id:'lamp-helper'}),{code:'ACTIVITIES_UNAVAILABLE'});
  assert.equal(f.studio.db.setting(prefsKey).roleId,f.role());
});

test('台灯帮手仅启用后可在家中卧室代劳，不能写经历或冒充角色', t => {
  const f = fixture(t);
  assert.equal(f.activities.handles('activities.plugin.run'),true);
  assert.equal(f.activities.handles('plugins.run'),false);
  assert.throws(() => f.see('activities.plugin.run',{id:'lamp-helper'}),{code:'ACTIVITIES_PLUGIN_DISABLED'});
  const opened = f.see('activities.plugin.set',{id:'lamp-helper',enabled:true});
  assert.equal(opened.plugins[0].enabled,true);
  assert.equal(opened.plugins[0].canRun,false);
  assert.throws(() => f.see('activities.plugin.run',{id:'lamp-helper'}),{code:'ACTIVITIES_LAMP_LOCATION'});
  assert.throws(() => f.see('activities.plugin.run',{id:'lamp-helper',object:'bed'}),{code:'ACTIVITIES_ARGUMENTS'});
  assert.throws(() => f.see('activities.plugin.set',{id:'untrusted',enabled:true}),{code:'ACTIVITIES_ARGUMENTS'});
  assert.throws(() => f.see('activities.journal',{days:'3'}),{code:'ACTIVITIES_ARGUMENTS'});
  assert.throws(() => f.see('activities.journal',{roleId:f.role('dragon')}),{code:'ACTIVITIES_ARGUMENTS'});
  f.perform({action:'move',room:'bedroom'});
  enableNudges(f);
  assert.equal(f.activities.status().plugins[0].canRun,true);
  const prior = f.studio.db.memories(f.role(),'desktop').length;
  const {event} = f.see('activities.plugin.run',{id:'lamp-helper'});
  const home = f.studio.home.snapshot(f.role());
  assert.equal(home.furniture.lamp.used,true);
  assert.equal(home.events.at(-1).id,event.id);
  assert.equal(home.events.at(-1).source,'plugin:lamp-helper');
  assert.equal(home.events.at(-1).memoryId,undefined);
  assert.match(event.text,/台灯帮手代劳/u);
  assert.equal(f.studio.db.memories(f.role(),'desktop').length,prior);
  assert.equal(f.activities.status().prompt,null);
  assert.ok(lines(f.see('activities.journal')).every(item => item.eventId !== event.id));
  f.perform({action:'move',place:'park'});
  assert.equal(f.activities.status().plugins[0].canRun,false);
  assert.throws(() => f.see('activities.plugin.run',{id:'lamp-helper'}),{code:'ACTIVITIES_LAMP_LOCATION'});
  f.see('activities.plugin.set',{id:'lamp-helper',enabled:false});
  assert.throws(() => f.see('activities.plugin.run',{id:'lamp-helper'}),{code:'ACTIVITIES_PLUGIN_DISABLED'});
  assert.deepEqual({...posted(f)}, {messages:0,modelRequests:0,outgoing:0});
});

test('缺失原会话读失败不创建新会话，离线、换绑定和关闭都撤回提示', t => {
  const f = fixture(t,{family:false});
  const count = () => f.studio.db.db.prepare('SELECT count(*) AS n FROM conversations').get().n;
  assert.equal(count(),0);
  assert.equal(f.activities.status().available,false);
  assert.throws(() => f.see('activities.journal'),{code:'ACTIVITIES_UNAVAILABLE'});
  assert.equal(count(),0);
  f.studio.family.ensure();
  assert.equal(f.activities.status().available,false); // A new household does not rebind a running mount.
  const bound = createFriendActivities(f.studio);
  t.after(() => bound.close());
  const home = f.studio.family.record();
  const fish=f.role();
  assert.equal(bound.status().roleId,fish);
  bound.invoke('activities.nudges.set',{enabled:true});
  f.place('原有授权的提示');
  assert.ok(bound.status().prompt);
  f.studio.db.setSetting('offline.profile',{kind:'synthetic-fixture'});
  f.studio.update();
  assert.equal(bound.status().prompt,null);
  assert.equal(bound.status().available,false);
  assert.throws(() => bound.invoke('activities.journal'),{code:'ACTIVITIES_UNAVAILABLE'});
  f.studio.db.setSetting('offline.profile',null);
  f.studio.update();
  assert.equal(bound.status().prompt,null);
  t.mock.method(f.studio.family,'record',() => ({...home,members:home.members.map(member =>
    member.key === 'fish' ? {...member,id:f.studio.db.roles().find(role => role.id !== fish).id} : member)}));
  assert.equal(bound.status().available,false);
  const previous = f.studio.listenerCount('change');
  bound.close();
  assert.equal(f.studio.listenerCount('change'),previous-1);
  assert.equal(bound.status().prompt,null);
  assert.equal(bound.status().available,false);
});
