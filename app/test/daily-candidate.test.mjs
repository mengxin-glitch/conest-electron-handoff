import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Studio} from '../core/service.mjs';
import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {createHomeAway} from '../core/home-away.mjs';
import {createBackup, restoreBackup, verifyBackup} from '../core/backup.mjs';
import {enterSafeMode, exitSafeMode} from '../core/safe-mode.mjs';
import {candidateAuthority, candidateVault, preflightDailyCandidate, prepareDailyCandidate} from '../desktop/daily-candidate.mjs';
import {IntegrationState, projectWhaleDisplay} from '../desktop/integration-state.mjs';
import {allowsCommand} from '../desktop/integration-profile.mjs';

function fixture(t) {
  const parent=fs.realpathSync.native(os.tmpdir());
  const root=fs.mkdtempSync(path.join(parent,'conest-daily-candidate-'));
  const library=path.join(root,'daily-candidate','library');
  fs.mkdirSync(library,{recursive:true});
  let live;
  function close(){if(!live)return;const {studio,lock}=live;live=null;try{studio.shutdown();studio.db.close();}finally{lock.close();}}
  function open(now){
    close();const before=preflightDailyCandidate(library),lock=acquireExecutionLock(library);
    let studio;
    try {
      assert.deepEqual(preflightDailyCandidate(library),before);
      studio=new Studio({directory:library,executionLock:lock,vault:candidateVault,autoEnrollNewWithdrawals:true,
        privateCandidate:candidateAuthority(library,before),now,connectorFactory(){throw Error('Should remain offline');}});
      live={studio,lock};
      const marker=prepareDailyCandidate(studio),fish=marker.members.find(m=>m.key==='fish');
      return {studio,marker,fish,turn:createCoreTurnApi(studio,{roleId:fish.roleId,conversationId:fish.conversationId}),
        integration:new IntegrationState(studio,{coreHome:true})};
    } catch(e) {if(live)close();else lock.close();throw e;}
  }
  t.after(()=>{close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3});});
  return {root,library,open,close};
}

async function send({studio,turn},submissionId,text,expectedDraft=null) {
  const accepted=turn.submit({submissionId,text});
  await studio.runner.pending.get(accepted.turnId);
  const read=turn.read({turnId:accepted.turnId});
  assert.equal(read.state,'completed');
  assert.equal(read.reply.status,'available');
  if(expectedDraft!==null)assert.equal(read.draft.version,expectedDraft);
  return {accepted,read};
}

test('private candidate shares one role, house, chat, memory and manuscript after reopen',async t=>{
  const f=fixture(t);
  const first=f.open(),{roleId,conversationId}=first.fish;
  assert.equal(first.studio.snapshot().offline.active,true);
  const initial=first.integration.view().revision;
  first.integration.move({roleId,location:'卧室',revision:initial});
  assert.equal(first.studio.home.read(roleId).actor.room,'bedroom');
  assert.equal(projectWhaleDisplay(first.studio,first.integration,roleId).location,'卧室');
  assert.throws(()=>first.integration.move({roleId,location:'厨房',revision:initial}),/已变化/);
  const firstTurn=await send(first,'greet-1','散步时要带哪一个保温杯？');
  assert.match(firstTurn.read.reply.text,/蓝色保温杯/);
  const story=first.studio.story.start({roleId,allowMemory:false,expectedStoryId:null,expectedVersion:0}).work;
  await send(first,'story-1','写一段窗边的纸鲸鱼。',1);
  const again=f.open();
  assert.deepEqual(again.marker,first.marker);
  assert.equal(again.fish.conversationId,conversationId);
  assert.equal(again.integration.view().residents.find(m=>m.roleId===roleId).location,'卧室');
  assert.equal(again.studio.story.homeResume({}).storyId,story.id);
  assert.deepEqual(again.turn.submit({submissionId:'greet-1',text:'散步时要带哪一个保温杯？'}),
    {...firstTurn.accepted,state:'completed',reused:true});
  const next=await send(again,'story-2','接着原稿继续写。',2);
  assert.equal(next.read.draft.storyId,story.id);
  const room=again.studio.db.memory.scope(roleId,'desktop').conversation;
  assert.equal(room.id,conversationId);
  assert.equal(again.studio.story.view({roleId}).work.draftCount,2);
  await assert.rejects(again.studio.listModels({roleId}),{code:'OFFLINE_PROFILE_LOCKED'});
  assert.equal(allowsCommand({candidate:true},'account.connect',{}),false);
  assert.equal(allowsCommand({candidate:true},'chat.send',{room:'local:other'}),false);
  assert.equal(Object.getOwnPropertyDescriptor(again.studio,'model').writable,false);
});

test('leaving, safe mode and reopen do not duplicate or invent household progress',async t=>{
  const f=fixture(t);let clock=Date.parse('2026-11-27T08:00:00+08:00');
  let opened=f.open(()=>clock),domain=createHomeAway(opened.studio);
  const first=domain.leave({expectedRevision:domain.status().revision});
  clock+=40*60000;domain.tick();
  assert.equal(domain.read({visitId:first.active.id}).events.length,1);
  enterSafeMode(opened.studio.db,'合成只读');
  const saved=opened.studio.db.setting('home.away.v1');
  clock+=16*3600000;domain.tick();
  assert.deepEqual(opened.studio.db.setting('home.away.v1'),saved);
  assert.throws(()=>domain.returnHome({visitId:first.active.id}),{code:'SAFE_MODE'});
  opened=f.open(()=>clock);domain=createHomeAway(opened.studio);
  assert.deepEqual(opened.studio.db.setting('home.away.v1'),saved);
  exitSafeMode(opened.studio.db);domain.tick();
  assert.equal(domain.read({visitId:first.active.id}).events.length,1);
  clock+=10*3600000;domain.tick();
  assert.equal(domain.read({visitId:first.active.id}).events.length,2);
  domain.tick();
  assert.equal(domain.read({visitId:first.active.id}).events.length,2);
  const home=domain.returnHome({visitId:first.active.id});assert.equal(home.recent[0].roleId,opened.fish.roleId);
});

test('candidate backup preserves established identities and work, but never rearms restored execution',async t=>{
  const f=fixture(t),x=f.open(),{roleId,conversationId}=x.fish;
  x.studio.story.start({roleId,allowMemory:false,expectedStoryId:null,expectedVersion:0});
  await send(x,'archived-story-1','写一段窗边的纸鲸鱼。',1);
  const verified=await createBackup(f.library,path.join(f.root,'backup'));
  assert.equal(verifyBackup(verified.directory).manifest.backupId,verified.manifest.backupId);
  const target=path.join(f.root,'daily-candidate-verify-abcdef123456','library');
  await restoreBackup(verified.directory,target,{withdrawalAuthority:x.studio.db.withdrawals.safeReplayCapability()});
  assert.throws(()=>preflightDailyCandidate(target),{code:'DAILY_CANDIDATE_PROFILE'});
  const copy=new Studio({directory:target,vault:candidateVault,model(){throw Error('Restore should remain isolated');}});
  try {
    assert.equal(copy.db.recoveryStatus().isolated,true);
    assert.equal(copy.db.memory.scope(roleId,'desktop').conversation.id,conversationId);
    assert.equal(copy.story.view({roleId}).work.draftCount,1);
    await assert.rejects(copy.chat({roleId,content:'隔离档不可继续发言。'}));
  } finally {copy.shutdown();copy.db.close();}
});

test('candidate preflight rejects unrelated or physically copied libraries before writable open',t=>{
  const f=fixture(t);f.open();f.close();
  const target=path.join(f.root,'daily-candidate-verify-123456abcdef','library');
  fs.mkdirSync(target,{recursive:true});
  fs.copyFileSync(path.join(f.library,'life.sqlite'),path.join(target,'life.sqlite'));
  assert.throws(()=>preflightDailyCandidate(target),{code:'DAILY_CANDIDATE_PROFILE'});
  const ordinary=path.join(f.root,'daily-candidate-verify-abcdef123456','library');
  const studio=new Studio({directory:ordinary,vault:candidateVault});studio.saveRole({name:'不属于候选'});studio.shutdown();studio.db.close();
  const before=fs.readFileSync(path.join(ordinary,'life.sqlite'));
  assert.throws(()=>preflightDailyCandidate(ordinary),{code:'DAILY_CANDIDATE_PROFILE'});
  assert.deepEqual(fs.readFileSync(path.join(ordinary,'life.sqlite')),before);
});
