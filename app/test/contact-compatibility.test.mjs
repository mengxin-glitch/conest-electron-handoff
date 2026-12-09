import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {createBackup,restoreBackup} from '../core/backup.mjs';
import {createBackup as createOldBackup,restoreBackup as restoreOldBackup} from '../reports/pets-20261107/candidate-beta1/source/core/backup.mjs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {withdrawalFileIdentity} from '../core/withdrawal-ledger.mjs';
const stage=path.resolve('reports/contact-20261107');fs.mkdirSync(stage,{recursive:true});
// Electron treats .asar as a virtual directory; hashes need the archive's raw bytes.
const rawFs=process.versions.electron?createRequire(import.meta.url)('original-fs'):fs;
const sha=file=>createHash('sha256').update(rawFs.readFileSync(file)).digest('hex');
assert.equal(sha('reports/pets-20261107/candidate-beta1/app.asar'),'20d5037c261aeacc71d0f8c8533a6ced24b3dcd7900a6718586965e26f2092dc');
function run(directory,phase,version){
  const result=spawnSync(process.execPath,['test/contact-compat-worker.mjs'],{cwd:process.cwd(),env:{...process.env,CONTACT_PROFILE:directory,CONTACT_PHASE:phase,CONTACT_RUNTIME:version},encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(result.status,0,result.error?.message||result.stderr);
  return JSON.parse(fs.readFileSync(path.join(directory,version+'-'+phase+'.json')));
}
for(const phase of ['queued','prepared','submitted','unknown','ready','requested'])test('actual contact '+phase+' survives current → frozen 0.18 → current without replay',()=>{
  const directory=fs.mkdtempSync(path.join(stage,'roundtrip-'+phase+'-'));
  const before=run(directory,phase,'current');assert.equal(before.events.length,1);assert.equal(before.userMessages,0);
  const old=run(directory,'reopen','legacy');assert.equal(old.calls,0);assert.equal(old.notices,0);assert.equal(old.userMessages,0);assert.equal(old.events.length,1);
  const after=run(directory,'reopen','current');assert.equal(after.calls,0);assert.equal(after.notices,0);assert.equal(after.userMessages,0);assert.equal(after.events.length,1);
  assert.equal(after.events[0].id,before.events[0].id);assert.deepEqual(after.events[0].period,before.events[0].period);
  assert.equal(after.policies[0].enabled,true,'same physical original keeps an existing explicit grant; reopening must not silently lose it');
  if(['submitted','unknown'].includes(phase)){assert.equal(after.events[0].state,'unknown');assert.equal(after.requests,1);}
  if(['queued','prepared'].includes(phase))assert.equal(after.events[0].state,'cancelled');
  if(phase==='ready')assert.equal(after.events[0].notification,'skipped');
  if(phase==='requested')assert.equal(after.events[0].notification,'requested');
});

for(const legacy of [false,true])test((legacy?'frozen 0.18':'current')+' backup restore persistently disables copied contact authority and preserves the bundle',async()=>{
  const home=fs.mkdtempSync(path.join(stage,'restore-')),original=path.join(home,'original');fs.mkdirSync(original);
  const initial=run(original,'ready','current');
  const b=await (legacy?createOldBackup:createBackup)(original,path.join(home,'backup'));
  const originalHash=sha(path.join(b.directory,'life.sqlite'));
  const restored=await (legacy?restoreOldBackup:restoreBackup)(b.directory,path.join(home,'copy'));
  const vault=fakeVault(),s=new Studio({directory:restored.directory,vault,autoEnrollNewWithdrawals:true,model:()=>{throw Error('A restored copy cannot call a model');}});vault.bind(s.db);
  try{
    const roleId=s.db.roles()[0].id;assert.equal(s.contacts.policy(roleId).enabled,false);assert.equal(s.contacts.events(roleId)[0].notification,'skipped');
    assert.equal(s.contacts.events(roleId)[0].id,initial.events[0].id);assert.notEqual(s.contacts.identity(),initial.policies[0].profile);
    s.contacts.start();await s.contacts.tick();assert.equal(s.contacts.events(roleId).length,1);
    assert.equal(sha(path.join(b.directory,'life.sqlite')),originalHash);
  }finally{s.shutdown();const lock=s.db.executionLock;s.db.close();lock.close();}
});

test('physical identity changes at the same textual path and copied grants stay disabled',()=>{
  const home=fs.mkdtempSync(path.join(stage,'identity-')),target=path.join(home,'profile'),oldPath=path.join(home,'original-entity');fs.mkdirSync(target);
  const seeded=run(target,'ready','current'),previous=seeded.policies[0].profile,oldIdentity=withdrawalFileIdentity(target,{directory:true});
  const originalHash=sha(path.join(target,'life.sqlite'));
  // Both verified targets are freshly created test paths under this exact home.
  assert.equal(path.dirname(fs.realpathSync(target)),fs.realpathSync(home));assert.equal(path.dirname(path.resolve(oldPath)),fs.realpathSync(home));assert(!fs.existsSync(oldPath));
  fs.renameSync(target,oldPath);fs.mkdirSync(target);
  assert.notEqual(withdrawalFileIdentity(target,{directory:true}),oldIdentity);
  assert.throws(()=>new Studio({directory:target,vault:fakeVault()}),{code:'WITHDRAWAL_SOURCE_MISSING'});
  fs.copyFileSync(path.join(oldPath,'life.sqlite'),path.join(target,'life.sqlite'),fs.constants.COPYFILE_EXCL);
  const nextVault=fakeVault(),second=new Studio({directory:target,vault:nextVault,autoEnrollNewWithdrawals:true});nextVault.bind(second.db);
  try{
    assert.notEqual(second.contacts.identity(),previous);
    const role=second.db.roles()[0];assert.equal(second.contacts.policy(role.id).enabled,false);
    assert.equal(sha(path.join(oldPath,'life.sqlite')),originalHash);
  }finally{second.shutdown();const lock=second.db.executionLock;second.db.close();lock.close();}
});
