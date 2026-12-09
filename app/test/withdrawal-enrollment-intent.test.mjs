import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Studio} from '../core/service.mjs';
import {enrollmentSetting,withdrawalPaths} from '../core/withdrawal-ledger.mjs';
import {fakeVault} from './fake-vault.mjs';
import {enableSyntheticAutomatic} from './runtime-fixture.mjs';
import {root} from './withdrawal-fixture.mjs';

const project = fileURLToPath(new URL('../',import.meta.url));
const samples = [];
const fresh = () => path.join(fs.mkdtempSync(path.join(root,'enrollment-intent-')), 'library');
const freshCounts = () => ({model:0, connections:0, sends:0});

function open(directory, counts, auto = true) {
  const vault = fakeVault();
  const studio = new Studio({directory, vault, autoEnrollNewWithdrawals:auto,
    model:async input => {
      input.beforeSubmit();
      counts.model++;
      return {answer:'SYNTHETIC',usage:{prompt_tokens:1,completion_tokens:1}};
    },
    connectorFactory:() => { counts.connections++; throw Error('unexpected connector'); }
  });
  vault.bind(studio.db);
  return studio;
}
function close(studio) { studio.shutdown(); studio.db.close(); }
function denyFirstWrite(directory, fn) {
  const original = fs.openSync;
  const witness = withdrawalPaths(directory).witness;
  let attempts = 0;
  try {
    fs.openSync = function(file, flags, ...rest) {
      if (flags === 'wx' && path.dirname(path.resolve(String(file))) === path.dirname(witness) && path.basename(String(file)).startsWith(path.basename(witness) + '.prepare-')) {
        attempts++;
        throw Object.assign(Error('simulated parent directory write denial'), {code:'EACCES'});
      }
      return original.call(fs,file,flags,...rest);
    };
    return fn();
  } finally {
    fs.openSync = original;
    assert.equal(attempts,1);
  }
}
async function setup(studio) {
  const role = studio.saveRole({name:'Synthetic role'});
  const memory = studio.saveMemory({roleId:role.id,content:'A visible local note',kind:'inference'});
  await studio.saveModel({roleId:role.id,baseUrl:'https://example.invalid/v1',model:'mock',authMode:'none'});
  enableSyntheticAutomatic(studio);
  const configuration = {roleId:role.id,selfId:'55555',wsUrl:'ws://127.0.0.1:1',owners:'12345'};
  assert.throws(() => studio.db.saveAccount({...configuration,replyEnabled:true}), /登记/);
  const account = studio.db.saveAccount({...configuration,replyEnabled:false});
  // Simulate an already enabled or restored switch to test the execution gate itself.
  studio.db.db.prepare('UPDATE accounts SET reply_enabled=1 WHERE id=?').run(account);
  return {role:role.id,memory,account};
}
async function deliver(studio, ids, counts, messageId) {
  const conn = {status:'connected',generation:1,verifiedGeneration:1,
    login:{id:'55555',generation:1},stop(){},async call(action,_params,_timeout,options) {
      options.beforeSend();
      assert.equal(action,'send_private_msg');
      counts.sends++;
      return {message_id:messageId};
    }};
  studio.connections.set(ids.account,conn);
  const account = studio.db.accounts().find(a => a.id === ids.account);
  return studio.incoming(account,conn,{message_type:'private',self_id:55555,user_id:12345,message_id:messageId,
    message:[{type:'text',data:{text:'synthetic message'}}]});
}
async function proveClosed(studio, ids, counts, messageId) {
  const status = studio.db.withdrawals.status();
  assert.equal(status.managed,true);
  assert.equal(status.blocked,true);
  assert.equal(status.canEnroll,true);
  assert.equal(status.code,'WITHDRAWAL_ENROLLMENT');
  assert.equal(studio.db.withdrawals.safeReplayCapability(),null);
  assert.equal(studio.db.memory.memoryAvailable(ids.role,'desktop',ids.memory),false);
  assert.throws(() => studio.db.memory.exportMemories(ids.role,'desktop'), /登记/);
  await assert.rejects(studio.chat({roleId:ids.role,content:'blocked'}), /登记/);
  await assert.rejects(studio.connect(ids.account), /登记/);
  await deliver(studio,ids,counts,messageId);
  assert.deepEqual(counts,freshCounts());
  return status;
}

for (const entry of ['automatic-new','explicit-existing']) {
  test('required enrollment survives first external EACCES: '+entry, async () => {
    const directory = fresh(), counts = freshCounts();
    let studio;
    try {
      if (entry === 'automatic-new') studio = denyFirstWrite(directory, () => open(directory,counts));
      else {
        studio = open(directory,counts,false);
        assert.equal(studio.db.withdrawals.status().managed,false);
        denyFirstWrite(directory, () => assert.throws(() => studio.db.withdrawals.enroll(), /denial|登记/));
      }
      const ids = await setup(studio);
      const first = await proveClosed(studio,ids,counts,1);
      const before = studio.db.setting(enrollmentSetting);
      assert.equal(before.state,'pending');
      assert.equal(fs.existsSync(withdrawalPaths(directory).witness),false);
      close(studio);
      studio = open(directory,counts,entry === 'automatic-new');
      const reopened = await proveClosed(studio,ids,counts,2);
      const blockedCounts = {...counts};
      const completed = studio.db.withdrawals.enroll();
      assert.equal(completed.state,'active');
      assert.equal(completed.anchorId,before.anchorId);
      assert.equal(studio.db.setting(enrollmentSetting).state,'bound');
      assert.deepEqual(studio.db.memory.exportMemories(ids.role,'desktop').records.map(r=>r.id),[ids.memory]);
      await deliver(studio,ids,counts,3);
      assert.deepEqual(counts,{model:1, connections:0, sends:1});
      samples.push({entry,directory,first:first.state,reopened:reopened.state,blockedCounts,
        completed:completed.state,anchorId:completed.anchorId,positiveControl:{...counts}});
    } finally { if (studio) close(studio); }
  });
}
test('actual process exit after the creation commit leaves durable enrollment intent before any external registration', async () => {
  const directory = fresh();
  const child = spawnSync(process.execPath,['test/withdrawal-crash-worker.mjs',directory,
    'after-new-withdrawal-intent-commit','new-library'],
    {cwd:project,env:process.env,windowsHide:true,encoding:'utf8',timeout:25000});
  assert.equal(child.status,77,child.error?.message || child.stderr);
  assert.equal(fs.existsSync(withdrawalPaths(directory).witness),false);
  const db = new DatabaseSync(path.join(directory,'life.sqlite'),{readOnly:true});
  const stored = JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(enrollmentSetting).value);
  db.close();
  const counts = freshCounts(), studio = open(directory,counts,false);
  try {
    const ids = await setup(studio);
    await proveClosed(studio,ids,counts,1);
    assert.equal(studio.db.withdrawals.enroll().anchorId,stored.anchorId);
    samples.push({entry:'post-commit-exit',directory,exit:child.status,blockedCounts:{...counts},anchorId:stored.anchorId});
  } finally { close(studio); }
});
test('pre-registration copy cannot finish another physical library’s pending enrollment', () => {
  const directory = fresh(), counts = freshCounts();
  const original = denyFirstWrite(directory,() => open(directory,counts));
  close(original);
  const copy = fresh();
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(directory,'life.sqlite'),path.join(copy,'life.sqlite'));
  const studio = open(copy,counts);
  try {
    assert.equal(studio.db.withdrawals.status().blocked,true);
    assert.throws(() => studio.db.withdrawals.enroll(), e => e.code==='WITHDRAWAL_SOURCE_CHANGED');
    assert.equal(fs.existsSync(withdrawalPaths(copy).witness),false);
  } finally { close(studio); }
});
test('opening an existing optional library through the desktop creation policy preserves its enrollment choice', () => {
  const directory=fresh(), counts=freshCounts();
  close(open(directory,counts,false));
  const studio=open(directory,counts,true);
  try {
    assert.equal(studio.db.withdrawals.status().managed,false);
    assert.equal(studio.db.setting(enrollmentSetting,null),null);
  } finally { close(studio); }
});
test.after(() => {
  if(samples.length!==3) return;
  const runtime=process.versions.electron?'electron':'node';
  fs.writeFileSync(path.join(root,'enrollment-intent-'+runtime+'-verification.json'),JSON.stringify({runtime,samples},null,2));
});
