import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {createBackup, restoreBackup} from '../core/backup.mjs';
import {createLifeState} from '../core/life-state.mjs';
import {Studio} from '../core/service.mjs';
import {storyReceipt} from '../core/story-evidence.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const DAY = 86_400_000;
const ORIGIN = Date.parse('2026-11-24T23:25:00+08:00');
const OUTSIDE = () => assert.fail('生活状态测试不应使用外部通道');
const PLAN = {title:'合成作品｜窗边的蓝纸船', steps:['折船','把船放好']};
const REPLY = '这篇还没写完。下次我愿意接着写。';
const CONTROL_KEY_PATTERN = 'life.goal.control.v1:%';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-life-state-'));
  const directory = path.join(root, 'library');
  let studio, life, clock = ORIGIN, calls = 0, response;
  const accepted = new Map();

  function close() {
    if (!studio) return;
    studio.shutdown();
    const lock = studio.db.executionLock;
    studio.db.close();
    lock.close();
    studio = null;
  }
  function open(atDirectory = directory) {
    close();
    studio = new Studio({directory:atDirectory, now:() => clock, vault:{}, autoEnrollNewWithdrawals:true,
      model:async ({signal,beforeSubmit}) => {
        signal?.throwIfAborted();
        assert.equal(beforeSubmit(), true);
        calls++;
        assert.ok(response, '生活状态读取不应发起模型任务');
        return {answer:JSON.stringify(response), usage:{prompt_tokens:20,completion_tokens:25}};
      }, connectorFactory:OUTSIDE});
    life = createLifeState(studio, {acceptedStory:roleId => accepted.get(roleId) ?? null});
  }
  function tableSnapshot() {
    const db = studio.db.db;
    return {
      settings:db.prepare('SELECT key,value FROM settings ORDER BY key').all(),
      messages:db.prepare('SELECT id FROM messages ORDER BY id').all(),
      tasks:db.prepare('SELECT id,state FROM runtime_tasks ORDER BY id').all(),
      modelRequests:db.prepare('SELECT id,status FROM model_requests ORDER BY id').all(),
    };
  }
  async function start(name = '合成伙伴') {
    const role = studio.saveRole({name,persona:'这位伙伴只用本机合成资料。',dailyLimit:1000000});
    await studio.saveModel({roleId:role.id,baseUrl:'http://127.0.0.1:9/v1',model:'life-state-local-fixture',authMode:'none'});
    studio.story.start({roleId:role.id,allowMemory:false,expectedStoryId:null,expectedVersion:0});
    const baseline = await next(role.id, '第一稿', {plan:PLAN});
    return {roleId:role.id, baseline, conversationId:baseline.conversationId};
  }
  async function next(roleId, label, {plan = null, draft = `合成稿件正文 ${label}。`} = {}) {
    response = {format:'conest-story-v1',reply:REPLY,decision:'continue',reason:'合成的明确续写选择。',plan,draft,remember:false};
    try {
      await studio.chat({roleId,content:`合成稿件请求 ${label}。`});
      const current = studio.story.view({roleId}).work;
      return storyReceipt(studio.db.db,current.lastTurnId).event;
    } finally { response = null; }
  }
  function accept(event, {withMemory = false} = {}) {
    const signal = {id:randomUUID(),roleId:event.roleId,conversationId:event.conversationId,storyId:event.storyId,
      draftNumber:event.draft.number,at:clock,sourceId:event.reply.sourceId,sourceVersion:event.reply.version};
    if (withMemory) signal.memoryId = studio.saveMemory({roleId:event.roleId,room:'desktop',kind:'observation',
      content:REPLY,sourceId:event.reply.messageId});
    accepted.set(event.roleId, signal);
    return signal;
  }
  open();
  t.after(() => { close(); fs.rmSync(root,{recursive:true,force:true}); });
  return {root,directory,accepted,close,open,start,next,accept,tableSnapshot,
    get now() {return clock;}, get calls() {return calls;}, get studio() {return studio;}, get life() {return life;},
    advance(delta) {clock += delta;},
    view(roleId) {return life.view({roleId});},
    controls() {return studio.db.db.prepare('SELECT value FROM settings WHERE key LIKE ? ORDER BY key').all(CONTROL_KEY_PATTERN);},
  };
}

const scopeOf = ({roleId,conversationId}) => ({roleId,conversationId});
const empty = state => assert.deepEqual(state,{goal:null,mood:null,summary:'此刻没有可核对的惦记。',canControl:false,habit:null});
const act = (f, roleId, goalId, action) => f.life.change({roleId,goalId,action});

test('只有已采纳来源出现惦记，跨天情绪衰减而令牌稳定，到期只改变只读投影', async t => {
  const f = fixture(t);
  const {roleId,baseline,conversationId} = await f.start();
  empty(f.view(roleId));
  const signal = f.accept(baseline);
  const before = f.tableSnapshot();
  const first = f.view(roleId);
  assert.equal(first.goal.status,'active');
  assert.equal(first.goal.startedAt,signal.at);
  assert.equal(first.goal.expiresAt,signal.at+3*DAY);
  assert.equal(first.mood.label,'期待');
  assert.equal(first.mood.intensity,0.7);
  assert.equal(first.mood.at,signal.at);
  assert.equal(first.habit,null);
  assert.equal(f.life.petStatus(roleId),'想接着写');
  const cue = f.life.cue({roleId,conversationId});
  assert.match(cue.token,/^[a-f\d]{64}$/u);
  assert.deepEqual(cue.sourceIds,[baseline.input.sourceId,baseline.reply.sourceId,baseline.draft.sourceId]);
  assert(!cue.text.includes(PLAN.title) && !cue.text.includes(REPLY));
  f.advance(DAY);
  assert.equal(f.view(roleId).mood.intensity,0.35);
  assert.deepEqual(f.life.cue({roleId,conversationId}),cue);
  f.advance(2*DAY);
  const end = f.view(roleId);
  assert.equal(end.goal.status,'expired');
  assert.equal(end.goal.id,first.goal.id);
  assert.equal(end.mood,null);
  assert.equal(end.canControl,false);
  assert.equal(f.life.cue({roleId,conversationId}),null);
  assert.equal(f.life.petStatus(roleId),null);
  assert.throws(() => act(f,roleId,end.goal.id,'resume'),{code:'LIFE_STATE_FINISHED'});
  assert.deepEqual(f.tableSnapshot(),before);
  assert.equal(f.calls,1);
});

test('暂缓保留到重开，继续后的新令牌和原稿都保持准确，放下是终态', async t => {
  const f = fixture(t);
  const holder = await f.start();
  const {roleId,baseline} = holder, scope = scopeOf(holder);
  f.accept(baseline);
  const initial = f.life.cue(scope);
  const id = f.view(roleId).goal.id;
  const deferred = act(f,roleId,id,'defer');
  assert.equal(deferred.goal.status,'deferred');
  assert.equal(deferred.mood.label,'安静');
  assert.equal(f.life.petStatus(roleId),'先放一放');
  const saved = f.controls();
  const deferredCue = f.life.cue(scope);
  assert.notEqual(deferredCue.token,initial.token);
  f.advance(DAY);
  f.open();
  assert.equal(f.view(roleId).goal.status,'deferred');
  assert.equal(f.view(roleId).mood.intensity,0.35);
  assert.deepEqual(f.life.cue(scope),deferredCue);
  assert.equal(act(f,roleId,id,'defer').goal.status,'deferred');
  assert.deepEqual(f.controls(),saved);
  assert.equal(act(f,roleId,id,'resume').goal.status,'active');
  assert.notEqual(f.life.cue(scope).token,initial.token);
  assert.equal(f.studio.story.view({roleId}).work.draftCount,1);
  assert.equal(act(f,roleId,id,'drop').goal.status,'dropped');
  assert.equal(f.life.cue(scope),null);
  assert.equal(f.life.petStatus(roleId),null);
  await f.next(roleId,'放下后由人明确保存的新稿');
  assert.equal(f.view(roleId).goal.status,'dropped');
  assert.throws(() => act(f,roleId,id,'resume'),{code:'LIFE_STATE_FINISHED'});
});

test('只有同一作品的已保存下一稿能完成，重复跨日保存建立有上限的习惯', async t => {
  const f = fixture(t);
  const holder = await f.start();
  const {roleId,baseline} = holder, scope = scopeOf(holder);
  const signal = f.accept(baseline,{withMemory:true});
  const active = f.life.cue(scope);
  assert.equal(active.memoryId,signal.memoryId);
  assert.equal(f.view(roleId).goal.progress,0);
  f.advance(DAY);
  const noDraft = await f.next(roleId,'只有继续表态没有保存',{draft:null});
  assert.equal(noDraft.draft,null);
  assert.equal(f.view(roleId).goal.status,'active');
  assert.deepEqual(f.life.cue(scope),active);
  const current = await f.next(roleId,'实际保存第二稿');
  const done = f.view(roleId);
  assert.equal(done.goal.status,'completed');
  assert.equal(done.goal.draftNumber,2);
  assert.equal(done.goal.progress,1);
  assert.equal(done.mood.label,'满足');
  assert.equal(done.mood.at,current.created);
  assert.equal(done.canControl,false);
  assert.equal(done.habit,null);
  const complete = f.life.cue(scope);
  assert.notEqual(complete.token,active.token);
  assert.ok(complete.sourceIds.includes(current.draft.sourceId));
  assert.equal(complete.memoryId,signal.memoryId);
  await f.next(roleId,'同一天第三稿');
  assert.equal(f.view(roleId).habit,null);
  f.advance(DAY);
  await f.next(roleId,'隔日第四稿');
  assert.equal(f.view(roleId).mood.intensity,0.425);
  assert.equal(f.view(roleId).habit.count,3);
  for (const draft of [5,6,7,8]) await f.next(roleId,`合成第 ${draft} 稿`);
  assert.equal(f.view(roleId).habit.count,6);
  assert.equal(f.view(roleId).goal.draftNumber,2);
  assert.equal(f.life.cue(scope).token,complete.token);
  f.advance(31*DAY);
  assert.equal(f.view(roleId).habit,null);
  assert.equal(f.view(roleId).mood,null);
  assert.equal(f.life.cue(scope),null);
});

test('下一稿超过期限时仍保留实际稿件，惦记不作为准时完成', async t => {
  const f = fixture(t);
  const {roleId,baseline} = await f.start();
  f.accept(baseline);
  f.advance(3*DAY);
  await f.next(roleId,'到期后才保存');
  assert.equal(f.studio.story.view({roleId}).work.draftCount,2);
  assert.equal(f.view(roleId).goal.status,'expired');
  assert.equal(f.view(roleId).mood,null);
});

test('撤回下一稿、原话或采纳记忆均停止提供状态和语气', async t => {
  for (const revoke of ['稿件','原话','采纳记忆','更正记忆']) {
    const f = fixture(t);
    const holder = await f.start();
    const {roleId,baseline} = holder, scope = scopeOf(holder);
    const signal = f.accept(baseline,{withMemory:true});
    const next = await f.next(roleId,'下一稿');
    assert.equal(f.view(roleId).goal.status,'completed');
    if (revoke === '采纳记忆' || revoke === '更正记忆') {
      const revision = revoke === '采纳记忆' ? {status:'retracted'} : {content:'合成更正：这次改为暂缓。',kind:'observation'};
      f.studio.reviseMemory({roleId,room:'desktop',id:signal.memoryId,...revision,
        expectedVersionId:f.studio.db.memories(roleId,'desktop').find(item=>item.id===signal.memoryId).version_id});
    } else {
      const sourceId = revoke === '原话' ? signal.sourceId : next.draft.sourceId;
      f.studio.db.memory.retractSource(roleId,'desktop',sourceId);
    }
    // Keep the callback stale on purpose. Life state must recheck its inputs.
    empty(f.view(roleId));
    assert.equal(f.life.cue(scope),null);
    assert.equal(f.life.petStatus(roleId),null);
    assert.equal(f.studio.story.view({roleId}).work.draftCount,2);
    assert.equal(f.calls,2);
  }
});

test('核对角色、原私聊、来源版本和作品，缺失的范围读出空态', async t => {
  const f = fixture(t);
  const holder = await f.start();
  const {roleId,baseline,conversationId} = holder;
  const otherId = f.studio.saveRole({name:'另一位伙伴'}).id;
  const signal = f.accept(baseline);
  assert(f.view(roleId).goal);
  assert.equal(f.life.cue({roleId,conversationId:randomUUID()}),null);
  assert.equal(f.life.cue({roleId:otherId,conversationId}),null);
  const conn = f.studio.db.db;
  const rooms = () => conn.prepare("SELECT count(*) n FROM conversations WHERE role_id=? AND room='desktop'").get(otherId).n;
  const before = rooms();
  f.accepted.set(otherId,{...signal,roleId:otherId});
  empty(f.view(otherId));
  assert.equal(rooms(),before);
  for (const patch of [{sourceVersion:signal.sourceVersion+1},{sourceId:baseline.draft.sourceId},{storyId:randomUUID()},{draftNumber:2}]) {
    f.accepted.set(roleId,{...signal,...patch});
    empty(f.view(roleId));
  }
  f.accepted.set(roleId,signal);
  const work = f.studio.story.view({roleId}).work;
  const previousGoal = f.view(roleId).goal.id;
  f.studio.story.start({roleId,allowMemory:false,expectedStoryId:work.id,expectedVersion:work.version});
  empty(f.view(roleId));
  assert.throws(() => act(f,roleId,previousGoal,'drop'),{code:'LIFE_STATE_CHANGED'});
  assert.deepEqual(f.controls(),[]);
});

test('暂停只读，真实备份恢复保持隔离且不会推进生活状态', async t => {
  const f = fixture(t);
  const holder = await f.start();
  const {roleId,baseline} = holder, scope = scopeOf(holder);
  f.accept(baseline);
  const id = f.view(roleId).goal.id;
  f.studio.stopScope({type:'platform',id:'all'});
  const paused = f.tableSnapshot();
  assert.equal(f.view(roleId).goal.status,'active');
  assert.equal(f.view(roleId).canControl,false);
  assert.equal(f.life.cue(scope),null);
  assert.equal(f.life.petStatus(roleId),null);
  f.advance(DAY);
  assert.equal(f.view(roleId).mood.intensity,0.35);
  assert.throws(() => act(f,roleId,id,'defer'),{code:'LIFE_STATE_PAUSED'});
  assert.deepEqual(f.tableSnapshot(),paused);
  f.studio.resumeScope({type:'platform',id:'all'});
  assert.equal(act(f,roleId,id,'defer').goal.status,'deferred');
  const backup = await createBackup(f.directory,path.join(f.root,'bundle'));
  const restored = await restoreBackup(backup.directory,path.join(f.root,'restored'));
  f.open(restored.directory);
  assert.equal(f.studio.db.recoveryStatus().isolated,true);
  const readonly = f.tableSnapshot();
  empty(f.view(roleId));
  assert.equal(f.life.cue(scope),null);
  assert.equal(f.life.petStatus(roleId),null);
  assert.throws(() => act(f,roleId,id,'resume'),{code:'LIFE_STATE_READ_ONLY'});
  assert.deepEqual(f.tableSnapshot(),readonly);
  assert.equal(f.calls,1);
});
