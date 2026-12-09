import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {createBackup, restoreBackup} from '../core/backup.mjs';
import {createHomeAway} from '../core/home-away.mjs';
import {createLifeMemory} from '../core/life-memory.mjs';
import {Studio} from '../core/service.mjs';
import {storyReceipt} from '../core/story-evidence.mjs';
import {fakeVault} from './fake-vault.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const baseTime = Date.parse('2026-11-24T08:00:00+08:00');
const afternoon = Date.parse('2026-11-24T14:30:00+08:00');
const firstChoice = '我想下次继续写这个故事。';
const otherChoice = '我愿意明天把这本小书读完。';
const draftText = '这是一篇合成稿。纸船在窗边停了下来。';
const draftReply = ({decision = 'continue', draft = draftText, plan = {title: '纸船与小灯', steps: ['读完这一页']}} = {}) => JSON.stringify({
  format: 'conest-story-v1', reply: '这是合成创作回复。', decision, reason: '合成选择理由。', plan, draft, remember: false,
});
const findCandidate = (f, kind) => f.service.view({roleId: f.roleId}).items.find(item => item.kind === kind);
const expectedEvidenceError = error => error.code === 'LIFE_MEMORY_EVIDENCE';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-life-memory-'));
  const directory = path.join(root, 'library');
  let current, service, away, now = baseTime, answer = '', calls = 0;
  const open = () => {
    if (current) { current.shutdown(); current.db.close(); }
    const vault = fakeVault();
    current = new Studio({directory, vault, autoEnrollNewWithdrawals: true, now: () => now,
      model: async request => {
        calls++;
        assert(request.beforeSubmit());
        return {answer, usage: {prompt_tokens: 2, completion_tokens: 4}};
      },
      connectorFactory: () => assert.fail('Unexpected connector'),
    });
    vault.bind(current.db);
    service = createLifeMemory(current);
    away = createHomeAway(current, {now: () => now, monotonic: () => now - baseTime, readingChoices: true});
  };
  open();
  const home = current.family.ensure();
  const roleId = home.members.find(member => member.key === 'fish').id;
  const otherRoleId = home.members.find(member => member.key === 'mom').id;
  const scopeId = current.db.memory.conversation(roleId, 'desktop').id;
  current.db.memory.conversation(otherRoleId, 'desktop');
  t.after(() => {
    current.shutdown();
    current.db.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, directory, roleId, otherRoleId, scopeId, open, get studio() { return current; }, get service() { return service; },
    get store() { return current.db; }, get db() { return current.db.db; }, get calls() { return calls; },
    get away() { return away; }, get now() { return now; }, set now(value) { now = value; },
    async init() {
      for (const role of [roleId, otherRoleId]) await current.saveModel({roleId: role,
        baseUrl: 'https://synthetic.invalid/v1', model: 'local-fixture', authMode: 'none'});
    },
    async chat(value, {role = roleId, room = 'desktop', content = '合成本机来信。'} = {}) {
      answer = value;
      const task = current.runner.createChatTask({roleId: role, room, content});
      await current.runner.schedule(task);
      return task.id;
    },
    start() { return current.story.start({roleId, allowMemory: false, expectedStoryId: null, expectedVersion: 0}).work; },
    async firstDraft() { this.start(); return this.chat(draftReply()); },
    retained() { return current.db.memories(roleId, 'desktop'); },
    sealedRows() { return current.db.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'life.memory.item.v1:%'").all(); },
    travel(start, end) {
      now = start;
      const active = away.leave({expectedRevision: away.status().revision}).active;
      now = end;
      away.returnHome({visitId: active.id});
      return away.read({visitId: active.id});
    },
  };
}

function decide(f, item, decision = 'accept') {
  return f.service.review({roleId: f.roleId, id: item.id, reviewHash: item.reviewHash, decision});
}

function stopShort(f, item) {
  return f.service.forget({roleId: f.roleId, id: item.id, reviewHash: item.reviewHash});
}

test('explicit choices require post-consent committed original private turns, retain exact text and skip idempotently', async t => {
  const f = fixture(t);
  await f.init();
  const before = await f.chat(firstChoice);
  assert.deepEqual(f.service.view({roleId:f.roleId}), {mode:'off', items:[]});
  assert.equal(f.service.onTurn(before), null);
  assert.equal(f.service.configure({roleId: f.roleId, mode: 'review'}).mode, 'review');
  assert.equal(f.service.onTurn(before), null);
  const branch = f.store.memory.createLocal(f.roleId, {name:'合成支线'});
  const branchTurn = await f.chat(firstChoice, {room:branch.room});
  const other = await f.chat(firstChoice, {role:f.otherRoleId});
  assert.equal(f.service.onTurn(branchTurn), null);
  assert.equal(f.service.onTurn(other), null);
  for (const answer of ['「我想下次继续写这个故事。」', '我想下次继续写这个故事吗？', '你想下次继续写这个故事。',
    '如果有空，我想下次继续写这个故事。', '我想下次继续写这个故事。你喜欢蓝色。',
    '你说过“我想读一会儿书”。', '我想明天去外面见你。']) {
    assert.equal(f.service.onTurn(await f.chat(answer)), null);
  }
  const task = await f.chat(firstChoice);
  const calls = f.calls;
  const item = f.service.onTurn(task);
  assert.equal(item?.kind, 'role-choice');
  assert.equal(item.text, firstChoice);
  assert.equal(item.conversationId, f.scopeId);
  assert.equal(item.status, 'pending');
  assert.equal(f.store.memory.readSourceForContext(f.roleId, 'desktop', item.sourceId).body, firstChoice);
  assert.equal(f.retained().length, 0);
  assert.equal(f.service.onTurn(task), null);
  assert.equal(f.calls, calls);
  assert.throws(() => f.service.review({roleId:f.otherRoleId,id:item.id,decision:'accept',reviewHash:item.reviewHash}));
  assert.equal(decide(f, item, 'skip').status, 'skipped');
  assert.equal(decide(f, item, 'skip').status, 'skipped');
  assert.throws(() => decide(f, item, 'accept'), expectedEvidenceError);
  assert.equal(f.retained().length, 0);
});

test('turn cadence survives reopening and option changes without rescanning past replies', async t => {
  const f = fixture(t);
  await f.init();
  f.service.configure({roleId:f.roleId,mode:'review'});
  const first = await f.chat(firstChoice);
  assert(f.service.onTurn(first));
  f.now += HOUR;
  assert.equal(f.service.onTurn(await f.chat(otherChoice)), null);
  f.open();
  f.service.configure({roleId:f.roleId,mode:'limited'});
  assert.equal(f.service.onTurn(await f.chat(otherChoice)), null);
  f.now += 6 * HOUR;
  assert.equal(f.service.onTurn(await f.chat(firstChoice)), null, 'same quote is not offered twice within one day');
  assert.equal(f.service.onTurn(first), null);
  assert.equal(f.service.onTurn(await f.chat(otherChoice))?.status, 'pending');
  assert.equal(f.service.view({roleId:f.roleId}).items.length, 2);
});

test('a saved first draft offers a checked choice; human adoption survives replay and restart', async t => {
  const f = fixture(t);
  await f.init();
  f.service.configure({roleId:f.roleId,mode:'review'});
  const task = await f.firstDraft();
  const receipt = storyReceipt(f.db, task).event;
  const beforeCalls = f.calls;
  const item = f.service.onTurn(task);
  assert.equal(item?.kind, 'story-choice');
  assert.equal(item.status, 'pending');
  assert.equal(item.storyId, receipt.storyId);
  assert.equal(item.draftNumber, 1);
  assert.equal(item.sourceId, receipt.reply.sourceId);
  assert.match(item.reason, /第 1 稿已实际保存/u);
  assert.equal(f.service.acceptedStory(f.roleId), null);
  f.now += HOUR;
  const accepted = decide(f, item);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.memoryId, decide(f, item).memoryId);
  assert.equal(f.retained().length, 1);
  assert.equal(f.retained()[0].claim.createdBy, 'human:local-owner');
  assert.deepEqual(f.retained()[0].sourceIds, [receipt.reply.sourceId]);
  const signal = {id:item.id,roleId:f.roleId,conversationId:f.scopeId,storyId:item.storyId,draftNumber:1,at:f.now,
    sourceId:receipt.reply.sourceId,sourceVersion:receipt.reply.version,memoryId:accepted.memoryId};
  assert.deepEqual(f.service.acceptedStory(f.roleId), signal);
  f.open();
  assert.deepEqual(f.service.acceptedStory(f.roleId), signal);
  assert.equal(f.service.onTurn(task), null);
  assert.equal(f.calls, beforeCalls);
  f.studio.reviseMemory({roleId:f.roleId,id:accepted.memoryId,expectedVersionId:f.retained()[0].version_id,
    content:'对先前共创选择的补充说明。',kind:'inference'});
  assert.equal(f.service.acceptedStory(f.roleId), null);
  const revised = findCandidate(f, 'story-choice');
  assert.equal(revised.status, 'withdrawn');
  assert.equal(revised.text, '');
  assert.equal(revised.reviewHash, undefined);
  assert.equal(f.studio.story.draft({roleId:f.roleId,storyId:item.storyId,taskId:task}).usable, true);
});

test('an unsaved story plan and a retired draft source never become a current choice', async t => {
  const f = fixture(t);
  await f.init();
  f.service.configure({roleId:f.roleId,mode:'limited'});
  f.start();
  const planOnly = await f.chat(draftReply({draft:null}));
  assert.equal(f.service.onTurn(planOnly), null);
  const task = await f.chat(draftReply({plan:null}));
  const item = f.service.onTurn(task);
  const accepted = decide(f, item);
  assert(accepted.memoryId);
  const {event} = storyReceipt(f.db, task);
  f.store.memory.retractSource(f.roleId,'desktop',event.draft.sourceId);
  assert.equal(f.service.acceptedStory(f.roleId), null);
  assert.equal(findCandidate(f,'story-choice').status, 'withdrawn');
  assert.equal(f.store.memory.readSourceForContext(f.roleId,'desktop',event.reply.sourceId).kind,'message');
});

test('a pending write can retry without touching the committed reply, and a failed adoption is atomic', async t => {
  const f = fixture(t);
  await f.init();
  f.service.configure({roleId:f.roleId,mode:'review'});
  const task = await f.chat(firstChoice);
  f.db.exec(`CREATE TEMP TRIGGER life_item_insert_fail BEFORE INSERT ON settings
    WHEN NEW.key LIKE 'life.memory.item.v1:%' BEGIN SELECT RAISE(ABORT,'synthetic inserted item failure'); END`);
  assert.throws(() => f.service.onTurn(task), /synthetic inserted item failure/);
  assert.equal(f.store.runtime.task(task).state,'completed');
  assert(f.store.history(f.roleId).some(row => row.speaker === 'assistant' && row.content === firstChoice));
  f.db.exec('DROP TRIGGER life_item_insert_fail');
  const item = f.service.onTurn(task);
  assert.equal(item?.status,'pending');
  f.db.exec(`CREATE TEMP TRIGGER life_item_update_fail BEFORE UPDATE ON settings
    WHEN NEW.key LIKE 'life.memory.item.v1:%' BEGIN SELECT RAISE(ABORT,'synthetic adopted item failure'); END`);
  assert.throws(() => decide(f,item), /synthetic adopted item failure/);
  assert.equal(f.retained().length,0);
  assert.equal(findCandidate(f,'role-choice').status,'pending');
  f.db.exec('DROP TRIGGER life_item_update_fail');
  assert.equal(decide(f,item).status,'accepted');
  assert.equal(f.retained().length,1);
  assert.equal(f.calls,1);
});

test('limited mode keeps only the finished visit’s core reading result and persists a stop marker', t => {
  const f = fixture(t);
  f.service.configure({roleId:f.roleId,mode:'review'});
  const prior = f.travel(afternoon - HOUR,afternoon + 1);
  assert.equal(f.service.onReturn(prior), null);
  f.service.configure({roleId:f.roleId,mode:'limited'});
  assert.equal(f.service.onReturn(prior), null, 'no automatic retrospective authorization');
  const after = afternoon + 2 * DAY;
  f.now = after - HOUR;
  const active = f.away.leave({expectedRevision:f.away.status().revision}).active;
  f.now = after + 1;
  f.away.tick();
  assert.equal(f.service.onReturn(f.away.read({visitId:active.id})), null);
  f.away.returnHome({visitId:active.id});
  const visit = f.away.read({visitId:active.id});
  const forged = structuredClone(visit);
  forged.bookmark.page++;
  forged.events.find(row=>row.choice?.action === 'read').choice.pageAfter++;
  assert.equal(f.service.onReturn(forged), null);
  const item = f.service.onReturn(visit);
  assert.equal(item?.status, 'kept');
  assert.equal(item.kind, 'reading');
  assert.equal(item.adoptedBy,'system:life-memory');
  assert.equal(item.visitId,visit.id);
  assert.match(item.reason, /本机模拟阅读/u);
  assert.match(item.text,new RegExp(`第 ${visit.bookmark.page} 页`));
  assert.equal(item.sourceId,undefined);
  assert.equal(f.retained().length,0);
  assert.equal(f.calls,0);
  assert.equal(f.service.onReturn(visit),null);
  assert.equal(stopShort(f,item).status,'withdrawn');
  assert.equal(stopShort(f,item).status,'withdrawn');
  f.open();
  assert.equal(f.service.onReturn(visit),null);
  assert.equal(findCandidate(f,'reading').status,'withdrawn');
  assert.equal(findCandidate(f,'reading').text,'');
  assert.deepEqual(f.away.read({visitId:visit.id}).bookmark,visit.bookmark);
});

test('家庭暂停代际变化后只可查阅旧回顾，关闭后状态接口停止工作', t => {
  const f = fixture(t);
  f.service.configure({roleId:f.roleId,mode:'limited'});
  const visit = f.travel(afternoon - HOUR,afternoon + 1);
  const scene = f.studio.family.record().model;
  f.store.runtime.setPaused({type:'scene',id:scene},true);
  assert.equal(f.service.onReturn(visit),null);
  f.store.runtime.setPaused({type:'scene',id:scene},false);
  assert.equal(f.service.onReturn(visit),null);
  assert(f.away.read({visitId:visit.id}).bookmark.page > 0);
  assert.deepEqual(f.service.view({roleId:f.roleId}).items,[]);
  const closed = f.service;
  f.open();
  assert.equal(closed.onTurn('old-task'),null);
  assert.equal(closed.onReturn(visit),null);
  assert.deepEqual(closed.view({roleId:f.roleId}),{mode:'off',items:[]});
  assert.throws(() => closed.configure({roleId:f.roleId,mode:'limited'}), {code:'LIFE_MEMORY_UNAVAILABLE'});
});

test('pause fences delayed hooks and reviews, and isolated recovery withholds every live life-memory operation', async t => {
  const f = fixture(t);
  await f.init();
  f.service.configure({roleId:f.roleId,mode:'limited'});
  const old = await f.chat(firstChoice);
  f.store.runtime.setPaused({type:'role',id:f.roleId},true);
  assert.equal(f.service.onTurn(old),null);
  assert.throws(() => f.service.configure({roleId:f.roleId,mode:'review'}), {code:'RUNTIME_STOPPED'});
  f.store.runtime.setPaused({type:'role',id:f.roleId},false);
  assert.equal(f.service.onTurn(old),null, 'resumed gate cannot readmit an older finished task');
  const item = f.service.onTurn(await f.firstDraft());
  f.store.runtime.setPaused({type:'platform',id:'all'},true);
  assert.equal(findCandidate(f,'story-choice').reviewHash,undefined);
  assert.throws(() => decide(f,item), {code:'RUNTIME_STOPPED'});
  f.store.runtime.setPaused({type:'platform',id:'all'},false);
  assert.equal(decide(f,findCandidate(f,'story-choice')).status,'accepted');
  const backup = await createBackup(f.directory,path.join(f.root,'backup'));
  const restored = await restoreBackup(backup.directory,path.join(f.root,'copy'),{withdrawalAuthority:f.store.withdrawals.replayCapability()});
  const copy = new Studio({directory:restored.directory,vault:{},model:()=>assert.fail('Unexpected request')});
  try {
    const memory = createLifeMemory(copy);
    assert.deepEqual(memory.view({roleId:f.roleId}),{mode:'off',items:[]});
    assert.equal(memory.acceptedStory(f.roleId),null);
    assert.equal(memory.onTurn(old),null);
    assert.throws(() => memory.configure({roleId:f.roleId,mode:'limited'}), {code:'LIFE_MEMORY_UNAVAILABLE'});
  } finally { copy.shutdown(); copy.db.close(); }
});
