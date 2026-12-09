import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Studio} from '../core/service.mjs';
import {enrollmentSetting,withdrawalPaths} from '../core/withdrawal-ledger.mjs';
import {createCommandDispatcher} from '../desktop/commands.mjs';
import {fakeVault} from './fake-vault.mjs';
import {root} from './withdrawal-fixture.mjs';

const project = fileURLToPath(new URL('../',import.meta.url));
const results = [];
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const createHome = () => fs.mkdtempSync(path.join(root,'first-publication-'));
function close(studio) { studio.shutdown(); studio.db.close(); }
function open(directory,counters) {
  const vault = fakeVault();
  const studio = new Studio({directory,vault,autoEnrollNewWithdrawals:true,model:async x=>{
    x.beforeSubmit();counters.model++;return {answer:'synthetic',usage:{prompt_tokens:1,completion_tokens:1}};
  },connectorFactory:()=>{counters.connections++;throw Error('unexpected external connector');}});
  vault.bind(studio.db);
  return studio;
}
function crash(home, phase) {
  const directory = path.join(home,'library');
  const child = spawnSync(process.execPath,['test/withdrawal-crash-worker.mjs',directory,phase,'new-library'],
    {cwd:project,env:process.env,windowsHide:true,encoding:'utf8',timeout:30000});
  assert.equal(child.status,77,child.error?.message||child.stderr);
  const raw = new DatabaseSync(path.join(directory,'life.sqlite'),{readOnly:true});
  try {
    const request=JSON.parse(raw.prepare('SELECT value FROM settings WHERE key=?').get(enrollmentSetting).value);
    assert.equal(request.state,'pending');
    return {directory,request,witness:withdrawalPaths(directory).witness};
  } finally {raw.close();}
}

for (const phase of ['after-first-witness-allocation','before-first-witness-commit',
  'after-first-witness-commit','after-first-witness-link','after-first-witness-publication']) {
  test('normal operator can resume original enrollment after a real process exit '+phase,async()=>{
    const home=createHome(),{directory,request,witness}=crash(home,phase);
    const officialExists=fs.existsSync(witness);
    assert.equal(officialExists,['after-first-witness-link','after-first-witness-publication'].includes(phase));
    const linkCount=officialExists?fs.statSync(witness).nlink:0;
    if(officialExists) {
      const db=new DatabaseSync(witness,{readOnly:true});
      try {
        const {payload}=db.prepare('SELECT payload FROM witness WHERE id=1').get();
        assert.equal(JSON.parse(payload).anchorId,request.anchorId);
        assert.equal(JSON.parse(payload).state,'enrolling');
      } finally {db.close();}
    }
    const privateFiles=fs.readdirSync(home).filter(n=>n.startsWith(path.basename(witness)+'.prepare-'));
    const unpublished=officialExists?[]:privateFiles.map(n=>[n,digest(path.join(home,n))]);
    const counts={model:0,connections:0},studio=open(directory,counts);
    try {
      const command=createCommandDispatcher({studio,dialog:{},window:null});
      const blocked=(await command('maintenance.withdrawals.status',{})).value;
      assert.equal(blocked.blocked,true);
      assert.equal(blocked.canEnroll,true);
      const role=studio.saveRole({name:'Synthetic first-witness probe'});
      await studio.saveModel({roleId:role.id,baseUrl:'https://example.invalid/v1',model:'mock',authMode:'none'});
      const memory=studio.saveMemory({roleId:role.id,content:'LOCAL_ONLY',kind:'inference'});
      assert.throws(()=>studio.db.memory.exportMemories(role.id,'desktop'));
      await assert.rejects(studio.chat({roleId:role.id,content:'blocked'}));
      assert.deepEqual(counts,{model:0,connections:0});
      const completed=await command('maintenance.withdrawals.enable',{});
      assert.ok(completed.ok,completed.error);
      assert.equal(completed.value.state,'active');
      assert.equal(completed.value.anchorId,request.anchorId);
      assert.equal(completed.value.verifiedSequence,1);
      assert.equal(fs.statSync(witness).nlink,1);
      for(const [name,hash] of unpublished)assert.equal(digest(path.join(home,name)),hash);
      assert.deepEqual(studio.db.memory.exportMemories(role.id,'desktop').records.map(x=>x.id),[memory]);
      await studio.chat({roleId:role.id,content:'permitted'});
      assert.deepEqual(counts,{model:1,connections:0});
      results.push({phase,home,exit:77,anchorId:request.anchorId,officialExistsAtExit:officialExists,
        officialLinksAtExit:linkCount,blockedBeforeRetry:blocked.blocked,canRetry:blocked.canEnroll,
        result:completed.value.state,completedAnchor:completed.value.anchorId,modelCallsAfterRetry:counts.model});
    } finally {close(studio);}
  });
}

test('atomic first publication refuses a foreign file that occupies the official name just before link',async()=>{
  const home=createHome(),directory=path.join(home,'library'),witness=withdrawalPaths(directory).witness;
  const original=fs.linkSync,counters={model:0,connections:0};
  let studio;
  try {
    fs.linkSync=function(from,to){
      if(to===witness)fs.writeFileSync(witness,'foreign occupant',{flag:'wx'});
      return original.call(fs,from,to);
    };
    studio=open(directory,counters);
  } finally {fs.linkSync=original;}
  try {
    assert.equal(fs.readFileSync(witness,'utf8'),'foreign occupant');
    assert.equal(studio.db.withdrawals.status().blocked,true);
    assert.equal(studio.db.withdrawals.status().canEnroll,false);
    const command=createCommandDispatcher({studio,dialog:{},window:null});
    assert.equal((await command('maintenance.withdrawals.enable',{})).ok,false);
    assert.equal(fs.readFileSync(witness,'utf8'),'foreign occupant');
    assert.deepEqual(counters,{model:0,connections:0});
  } finally {close(studio);}
});
test('an empty official witness of unknown provenance is preserved',async()=>{
  const home=createHome(),{directory,witness}=crash(home,'after-first-witness-allocation');
  fs.closeSync(fs.openSync(witness,'wx'));
  const before=fs.statSync(witness,{bigint:true}),studio=open(directory,{model:0,connections:0});
  try {
    const state=studio.db.withdrawals.status();
    assert.equal(state.blocked,true);
    assert.equal(state.canEnroll,false);
    const command=createCommandDispatcher({studio,dialog:{},window:null});
    assert.equal((await command('maintenance.withdrawals.enable',{})).ok,false);
    const after=fs.statSync(witness,{bigint:true});
    assert.equal(after.ino,before.ino);
    assert.equal(after.size,0n);
  } finally {close(studio);}
});
test('an unexpected alias of a valid initial witness cannot be removed or completed',async()=>{
  const home=createHome(),{directory,witness}=crash(home,'after-first-witness-link');
  const alias=fs.readdirSync(home).find(name=>name.startsWith(path.basename(witness)+'.prepare-'));
  const original=path.join(home,alias),other=path.join(home,'unrelated-name.sqlite');
  assert.equal(fs.realpathSync(path.dirname(original)),fs.realpathSync(home));
  assert.equal(fs.realpathSync(path.dirname(other)),fs.realpathSync(home));
  fs.renameSync(original,other);
  const before=digest(other),studio=open(directory,{model:0,connections:0});
  try {
    assert.equal(studio.db.withdrawals.status().blocked,true);
    const command=createCommandDispatcher({studio,dialog:{},window:null});
    assert.equal((await command('maintenance.withdrawals.enable',{})).ok,false);
    assert.equal(digest(other),before);
    assert.equal(digest(witness),before);
    assert.equal(fs.statSync(witness).nlink,2);
  } finally {close(studio);}
});

test.after(()=>{
  if(results.length!==5)return;
  const runtime=process.versions.electron?'electron':'node';
  fs.writeFileSync(path.join(root,'first-witness-'+runtime+'-verification.json'),JSON.stringify({runtime,results},null,2));
});
