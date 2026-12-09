import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {createBackup,restoreBackup} from '../core/backup.mjs';
import {createBackup as createOldBackup,restoreBackup as restoreOldBackup} from '../reports/contact-20261107/candidate-beta2/source/core/backup.mjs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
const stage=path.resolve('reports/story-20261107');fs.mkdirSync(stage,{recursive:true});
const rawFs=process.versions.electron?createRequire(import.meta.url)('original-fs'):fs;
const sha=file=>createHash('sha256').update(rawFs.readFileSync(file)).digest('hex');
assert.equal(sha('reports/contact-20261107/candidate-beta2/app.asar'),'65c17751a66f23abe6d556d5c1a90be3bcfba15beeab7718e33d35349336f2ed');
function run(directory,phase,version){const result=spawnSync(process.execPath,['test/story-compat-worker.mjs'],{cwd:process.cwd(),env:{...process.env,STORY_PROFILE:directory,STORY_PHASE:phase,STORY_RUNTIME:version},encoding:'utf8',windowsHide:true,timeout:30000});assert.equal(result.status,0,result.error?.message||result.stderr);return JSON.parse(fs.readFileSync(path.join(directory,version+'-'+phase+'.json')));}
test('20 role memory and a dependent context survive actual 19 private chat and return to 20',()=>{
  const directory=fs.mkdtempSync(path.join(stage,'legacy-chat-')),before=run(directory,'ready','current');
  assert.equal(before.work.draftCount,2);assert(before.memories.every(m=>m.available));assert.equal(before.lastContextValid,true);
  const old=run(directory,'chat','legacy');assert.equal(old.calls,1);assert.equal(old.lastContextValid,false);assert(old.memories.every(m=>m.available===false));assert.deepEqual(old.work,before.work);assert.deepEqual(old.storySources,before.storySources);assert(!old.lastPrompt.includes('虚构第二稿'));assert(!old.lastPrompt.includes('共同写作中表达'));
  const after=run(directory,'reopen','current');assert.equal(after.calls,0);assert.equal(after.lastContextValid,true);assert(after.memories.every(m=>m.available));assert.deepEqual(after.work,before.work);assert.deepEqual(after.storySources,before.storySources);assert.deepEqual(after.memories,before.memories);
  const continued=run(directory,'continue','current');assert.equal(continued.calls,1);assert.equal(continued.work.draftCount,3);assert(continued.lastPrompt.includes('虚构第二稿'));assert(continued.lastPrompt.includes('纸灯照见小鸟翅膀上银色的雨'));
});
for(const phase of ['queued','prepared','submitted','unknown'])test('incomplete story '+phase+' is not replayed by current → 19 → current',()=>{
  const directory=fs.mkdtempSync(path.join(stage,'roundtrip-'+phase+'-')),before=run(directory,phase,'current'),old=run(directory,'reopen','legacy'),after=run(directory,'reopen','current');assert.equal(old.calls+after.calls,0);assert.equal(before.work.id,after.work.id);assert.equal(after.work.draftCount,0);assert.equal(after.memories.length,0);assert.deepEqual(old.work,after.work);assert.equal(after.messages.filter(m=>m.speaker==='assistant').length,0);assert(!after.tasks.some(t=>['queued','running'].includes(t.state)));
});
for(const legacy of [false,true])test((legacy?'19':'20')+' backup restore preserves story originals and disables copied active authority',async()=>{
  const home=fs.mkdtempSync(path.join(stage,'restore-')),original=path.join(home,'original');fs.mkdirSync(original);const before=run(original,'ready','current');
  const b=await (legacy?createOldBackup:createBackup)(original,path.join(home,'backup')),backupHash=sha(path.join(b.directory,'life.sqlite')),restored=await (legacy?restoreOldBackup:restoreBackup)(b.directory,path.join(home,'copy'));
  const vault=fakeVault(),studio=new Studio({directory:restored.directory,vault,autoEnrollNewWithdrawals:true,model:()=>{throw Error('Restored profile cannot call model');}});vault.bind(studio.db);
  try{const view=studio.story.view({roleId:before.roleId});assert.equal(view.work.id,before.work.id);assert.equal(view.work.draftCount,2);assert.equal(view.work.userPaused,true);assert.equal(view.work.allowMemory,false);assert.equal(view.work.systemHold,true);assert.equal(view.usable,false);assert.equal(view.drafts.length,2);assert.deepEqual(studio.db.memory.listMemories(before.roleId).map(m=>m.claim.createdBy),before.memories.map(m=>m.claim.createdBy));await assert.rejects(studio.chat({roleId:before.roleId,content:'不能自动续写'}));assert.equal(sha(path.join(b.directory,'life.sqlite')),backupHash);
  }finally{studio.shutdown();const lock=studio.db.executionLock;studio.db.close();lock.close();}
});
