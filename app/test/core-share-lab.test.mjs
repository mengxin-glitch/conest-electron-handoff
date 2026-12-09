import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {Studio} from '../core/service.mjs';
import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {CORE_TURN_LAB_MARKER,bindCoreTurnLab,describeCoreTurnLab,prepareCoreTurnLab} from '../desktop/integration-core-turn.mjs';
import {CORE_SHARE_LAB_MARKER,createCoreShareControl,preflightCoreShareLibrary,prepareCoreShareLab} from '../desktop/integration-core-share.mjs';
import {rehearsalModel} from '../desktop/integration-profile.mjs';
import {connectCoreShare} from '../local-ipc/core-share.mjs';

const work=fileURLToPath(new URL('../../profiles/verify',import.meta.url));
const syntheticOptions={
  vault:Object.freeze({async get(){return '';}}),model:rehearsalModel,
  autoEnrollNewWithdrawals:true,connectorFactory(){assert.fail('The synthetic fixture never connects to QQ');},
};
const counts=studio=>studio.db.db.prepare('SELECT count(*) n FROM model_requests').get().n;
const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function fixture(t) {
  fs.mkdirSync(work,{recursive:true});
  const parent=fs.mkdtempSync(path.join(work,'core-share-lab-'));
  const directory=path.join(parent,'library');
  fs.mkdirSync(directory);
  let studio,lock;
  const close=()=>{
    if(studio){studio.shutdown();studio.db.close();studio=null;}
    if(lock){lock.close();lock=null;}
  };
  const open=()=>{
    lock=acquireExecutionLock(directory);
    studio=new Studio({directory,executionLock:lock,...syntheticOptions});
    return studio;
  };
  t.after(()=>{close();fs.rmSync(parent,{recursive:true,force:true});});
  return {parent,directory,file:path.join(directory,'life.sqlite'),open,close};
}

test('the new shared library preflight allows only fresh synthetic initialization and preserves the binding on reopen',async t=>{
  const files=fixture(t);
  assert.equal(preflightCoreShareLibrary(files.directory),null);
  const lock=acquireExecutionLock(files.directory);
  try{assert.equal(preflightCoreShareLibrary(files.directory),null);}
  finally{lock.close();}
  const first=files.open();
  await prepareCoreShareLab(first,{fresh:true});
  assert.equal(first.db.setting(CORE_SHARE_LAB_MARKER),true);
  assert.equal(first.db.setting(CORE_TURN_LAB_MARKER),true);
  const scope=describeCoreTurnLab(first),requests=counts(first);
  files.close();
  assert.match(preflightCoreShareLibrary(files.directory),/^\d+:\d+$/u);
  const reopened=files.open();
  await prepareCoreShareLab(reopened,{fresh:false});
  assert.deepEqual(describeCoreTurnLab(reopened),scope);
  assert.equal(counts(reopened),requests);
  assert.equal(bindCoreTurnLab(reopened).status({}),null);
});

test('a marked legacy core-api fixture cannot be opened as a shared lab',async t=>{
  const files=fixture(t),studio=files.open();
  await prepareCoreTurnLab(studio);
  assert.equal(studio.db.setting(CORE_TURN_LAB_MARKER),true);
  files.close();
  const before=digest(files.file);
  assert.throws(()=>preflightCoreShareLibrary(files.directory),{code:'CORE_SHARE_PROFILE'});
  assert.equal(digest(files.file),before);
});

test('profile preflight rejects unrelated files and hard-linked database identities',t=>{
  const files=fixture(t),dummy=path.join(files.directory,'not-a-library.txt');
  fs.writeFileSync(dummy,'synthetic');
  assert.throws(()=>preflightCoreShareLibrary(files.directory),{code:'CORE_SHARE_PROFILE'});
  fs.linkSync(dummy,files.file);
  assert.throws(()=>preflightCoreShareLibrary(files.directory),{code:'CORE_SHARE_PATH'});
  assert.equal(fs.readFileSync(dummy,'utf8'),'synthetic');
});

test('the desktop control starts closed, exposes the pairing only on open, rotates and revokes connections',async t=>{
  const api={submit(){assert.fail('unexpected write');},status(){return null;},read(){return null;}};
  const control=createCoreShareControl(api);
  t.after(()=>control.close());
  assert.deepEqual(control.state(),{active:false,expiresAt:null});
  const first=await control.open();
  const channel=await connectCoreShare(first.pairing);
  t.after(()=>channel.close());
  assert.deepEqual(control.state(),{active:true,expiresAt:first.expiresAt});
  assert.equal((await channel.call('turn.status',{})).value,null);
  const second=await control.open();
  assert.ok(second.pairing!==first.pairing,'rotation must use a fresh pairing');
  await assert.rejects(channel.call('turn.status',{}),{code:'SHARE_DISCONNECTED'});
  const current=await connectCoreShare(second.pairing);
  t.after(()=>current.close());
  assert.deepEqual(await control.stop(),{active:false,expiresAt:null});
  await assert.rejects(current.call('turn.status',{}),{code:'SHARE_DISCONNECTED'});
  await control.close();
  await assert.rejects(control.open(),{code:'CORE_SHARE_CLOSED'});
});
