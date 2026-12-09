import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {Studio} from '../core/service.mjs';
import {createCoreLife} from '../core/life-service.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {prepareReviewPaths} from '../desktop/review-profile.mjs';
import {prepareOriginalTrial, preflightOriginalTrial} from '../desktop/original-trial-import.mjs';
import {openOriginalTrialProfile} from '../desktop/original-trial-profile.mjs';

function value(result) {
  assert.equal(result.ok,true,result.error);
  return result.value;
}
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const offlineSettings = {model:'synthetic-archive',baseUrl:'http://127.0.0.1:9/v1',authMode:'none'};
const note = '试接合成旧约定：桌上只留一盏蓝灯。';
const oldText = '这份合成第一稿有一盏蓝灯。';

async function makeOriginal(sourceDirectory, {pending = false} = {}) {
  const studio = new Studio({directory:sourceDirectory, vault:{}, model:async request => {
    request.beforeSubmit();
    return {answer:JSON.stringify({format:'conest-story-v1',reply:'已保存合成第一稿。',decision:'continue',
      reason:'这项测试使用合成内容。',plan:{title:'蓝灯',steps:['点灯','开窗']},draft:oldText,remember:false}),
      reportedModel:'合成替身',usage:{prompt_tokens:0,completion_tokens:0}};
  }});
  const {db:store} = studio;
  try {
    const home = studio.family.ensure();
    const fish = home.members.find(member=>member.key==='fish').id;
    const other = home.members.find(member=>member.key==='mom').id;
    const conversationId = store.memory.scope(fish,'desktop').conversation.id;
    const originalMessage = store.addMessage(fish,'desktop','user',note);
    const memoryId = studio.saveMemory({roleId:fish,room:'desktop',kind:'observation',content:note,sourceId:originalMessage});
    store.setSetting('secret:synthetic-retired-key','synthetic sealed value for local fixture');
    await studio.saveModel({roleId:fish,...offlineSettings});
    const {work} = studio.story.start({roleId:fish,allowMemory:false,expectedVersion:0});
    await studio.chat({roleId:fish,content:'请保存合成第一稿。'});
    if (pending) studio.runner.createChatTask({roleId:fish,content:'未处理的合成输入。'});
    return {fish,other,conversationId,storyId:work.id,memoryId,oldLibraryId:store.withdrawals.libraryId};
  } finally { studio.shutdown(); store.close(); }
}

function temp(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'conest-origin-test-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  return root;
}

test('original trial can reopen the same story, preserve links, and continue locally without touching the source', async t=>{
  t.mock.method(globalThis,'fetch',()=>assert.fail('trial sends no HTTP'));
  const root = temp(t);
  const source = path.join(root,'original');
  const original = await makeOriginal(source);
  const file = path.join(source,'life.sqlite');
  const before = hash(file);
  const flags = {daily:true,coreEdition:true,standalone:true,friend:true,originalTrial:true};
  const paths = prepareReviewPaths(root,flags);
  const created = prepareOriginalTrial({sourceDirectory:source,profileDirectory:paths.profile});
  assert.equal(created.roleId,original.fish);
  assert.equal(created.conversationId,original.conversationId);
  assert.equal(created.storyId,original.storyId);
  assert.equal(created.draftCount,1);
  assert.notEqual(preflightOriginalTrial(paths.profile).libraryId,original.oldLibraryId);
  assert.throws(()=>prepareOriginalTrial({sourceDirectory:source,profileDirectory:paths.profile}),{code:'ORIGINAL_TRIAL_OCCUPIED'});
  const scope = {roleId:original.fish,room:'desktop',conversationId:original.conversationId};
  const text = '接着写第二稿。';
  function open() {
    const profile = openOriginalTrialProfile(paths);
    profile.studio.coreLife = createCoreLife(profile.studio,null);
    return {...profile, invoke:createReviewDispatcher({studio:profile.studio,...flags,originalBinding:profile.binding})};
  }
  let trial = open();
  try {
    assert.equal(trial.studio.db.setting('secret:synthetic-retired-key'),null);
    assert.equal(trial.studio.db.withdrawals.status().state,'unmanaged');
    assert.equal(trial.studio.db.memory.memoryAvailable(original.fish,'desktop',original.memoryId),true);
    const base = trial.studio.story.view({roleId:original.fish});
    assert.equal(base.usable,true);
    assert.equal(value(await trial.invoke('snapshot',{})).integration.originalTrial.storyId,original.storyId);
    const draft = value(await trial.invoke('story.draft',{roleId:scope.roleId,storyId:original.storyId,taskId:base.drafts[0].taskId}));
    assert(draft.usable && draft.body.includes(oldText));
    for (const [action, args] of [
      ['review.turn.submit',{...scope, roleId:original.other,submissionId:randomUUID(),text}],
      ['model.save',{roleId:original.fish,...offlineSettings}], ['model.list',{roleId:original.fish}],
      ['account.connect',{id:randomUUID()}], ['story.start',{roleId:original.fish}], ['chat.send',{...scope,content:text}],
      ['story.control',{...scope,storyId:original.storyId,expectedVersion:base.work.version,allowMemory:true}],
    ]) assert.equal((await trial.invoke(action,args)).code,'ORIGINAL_TRIAL_COMMAND',action);
    value(await trial.invoke('private.draft.put',{...scope,text}));
    const memory = value(await trial.invoke('life.memory.configure',{roleId:scope.roleId,mode:'review'}));
    assert.equal(memory.mode,'review');
  } finally {trial.close();}
  trial = open();
  try {
    const pending = value(await trial.invoke('private.draft.get',scope));
    assert.equal(pending.text,text);
    const sent = value(await trial.invoke('review.turn.submit',{...scope,text,draftRevision:pending.revision,submissionId:randomUUID()}));
    await trial.studio.runner.pending.get(sent.turnId);
    const viewed = value(await trial.invoke('review.turn.read',{...scope,turnId:sent.turnId}));
    assert.equal(viewed.state,'completed');
    assert.equal(viewed.draft.version,2);
    assert(viewed.draft.text.includes(oldText));
    assert.equal(value(await trial.invoke('private.draft.get',scope)).text,'');
    assert.equal(trial.studio.story.view({roleId:scope.roleId}).work.id,original.storyId);
  } finally {trial.close();}
  trial = open();
  try {
    assert.equal(trial.studio.story.view({roleId:scope.roleId}).work.draftCount,2);
    const memoryVersion=trial.studio.db.db.prepare(`SELECT v.source_ids_json FROM memory_heads h
      JOIN memory_versions v ON v.id=h.version_id WHERE h.memory_id=?`).get(original.memoryId);
    const [source] = JSON.parse(memoryVersion.source_ids_json);
    assert(source?.id);
    value(await trial.invoke('memory.source.retract',{roleId:scope.roleId,room:scope.room,id:source.id}));
    assert.equal(trial.studio.db.memory.memoryAvailable(scope.roleId,scope.room,original.memoryId),false);
    const recap = value(await trial.invoke('private.history.recap',scope));
    assert(!recap.days.flatMap(day=>day.items).some(item=>item.sourceId===source.id));
  } finally {trial.close();}
  assert.equal(hash(file),before);
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

test('original trial rejects pending source turns, and a copied prepared profile cannot acquire the binding', async t=>{
  const root = temp(t);
  const source = path.join(root,'pending');
  await makeOriginal(source,{pending:true});
  const attempted = path.join(root,'attempt');
  assert.throws(()=>prepareOriginalTrial({sourceDirectory:source,profileDirectory:attempted}),{code:'ORIGINAL_TRIAL_SOURCE_BUSY'});
  assert.equal(fs.existsSync(path.join(attempted,'library','original-trial-ready.json')),false);
  const clean = path.join(root,'clean');
  await makeOriginal(clean);
  const destination = path.join(root,'prepared');
  prepareOriginalTrial({sourceDirectory:clean,profileDirectory:destination});
  const another = path.join(root,'other');
  const library = path.join(another,'library');
  fs.mkdirSync(library,{recursive:true});
  for (const name of ['life.sqlite','original-trial-ready.json']) {
    fs.copyFileSync(path.join(destination,'library',name),path.join(library,name),fs.constants.COPYFILE_EXCL);
  }
  assert.throws(()=>preflightOriginalTrial(another),{code:'ORIGINAL_TRIAL_BINDING'});
});
