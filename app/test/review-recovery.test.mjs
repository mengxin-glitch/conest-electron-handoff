import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {Studio} from '../core/service.mjs';
import {createBackup, restoreBackup, verifyBackup, recheckIsolatedWithdrawals} from '../core/backup.mjs';
import {registerReviewRestore, openRegisteredReviewRestore} from '../desktop/review-recovery.mjs';

const dbPath = directory => path.join(directory, 'life.sqlite');
const reportPath = directory => path.join(directory, 'restore-report.json');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprints = directory => Object.fromEntries(fs.readdirSync(directory).sort().map(name => [name, sha(fs.readFileSync(path.join(directory,name)))]));
const registryKey = 'review.restores.v1';
const proposal = {
  format:'conest-story-v1', reply:'我把写下的第一段留在这里。', decision:'continue', reason:'保留原稿再修改。',
  plan:{title:'灯塔与纸船',steps:['画一艘纸船','把船留在窗台']}, draft:'旧稿原文：纸船在窗台上接住一线夕阳。', remember:false
};

function fixture(t) {
  const home = fs.mkdtempSync(fileURLToPath(new URL('.review-recovery-', import.meta.url)));
  const closers = [];
  t.after(() => {
    for (const close of closers.reverse()) close();
    fs.rmSync(home, {recursive:true,force:true});
  });
  function start(name, model = () => { throw Error('No model call expected'); }) {
    const studio = new Studio({directory:path.join(home,name), vault:{async get(){return '';}}, model,
      autoEnrollNewWithdrawals:true, connectorFactory:() => { throw Error('No connection expected'); }});
    const lock = studio.db.executionLock;
    const close = () => { studio.shutdown(); studio.db.close(); lock.close(); };
    closers.push(close);
    return {studio, close() { closers.splice(closers.indexOf(close),1); close(); }};
  }
  async function makeBackup(studio, name = 'backup') {
    const backup = await createBackup(studio.db.directory,path.join(home,name));
    assert.equal(verifyBackup(backup.directory).manifest.backupId, backup.manifest.backupId);
    return backup;
  }
  async function restore(backup, name, source = null) {
    const result = await restoreBackup(backup.directory,path.join(home,name),{
      withdrawalAuthority:source?.db.withdrawals.safeReplayCapability() ?? null
    });
    assert(result.report.isolation.isolated);
    assert(Object.values(result.report.comparison).every(table => table.equal));
    return result;
  }
  function open(studio, directory) {
    const view = openRegisteredReviewRestore(studio,dbPath(directory));
    closers.push(view.close);
    return view;
  }
  return {home,start,makeBackup,restore,open};
}
function invoke(view, action, args) {
  const result = view.invoke('recovery.' + action,args);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}
const failed = (view, action, args, code) => {
  const reply = view.invoke(action,args);
  assert.equal(reply.ok,false);
  if (code) assert.equal(reply.code,code);
  assert.equal(typeof reply.error,'string');
  assert(!Object.hasOwn(reply,'value'));
};

test('official restore keeps byte-identical private replies, version-bound sources and older story drafts accessible', async t => {
  const f = fixture(t);
  let modelCalls = 0, answer = '这是备份时保存的完整原回复。\n这行也保留。';
  const {studio} = f.start('front', async args => {
    args.beforeSubmit();
    modelCalls++;
    return {answer,usage:{prompt_tokens:20,completion_tokens:30}};
  });
  const role = studio.saveRole({name:'合成角色甲',persona:'不属于恢复页角色清单的内部设定'});
  const other = studio.saveRole({name:'合成角色乙'});
  const scope = {roleId:role.id,conversationId:studio.db.memory.scope(role.id).conversation.id};
  const otherScope = {roleId:other.id,conversationId:studio.db.memory.scope(other.id).conversation.id};
  await studio.saveModel({roleId:role.id,baseUrl:'https://synthetic.invalid/v1',model:'synthetic-model',authMode:'none'});
  await studio.chat({roleId:role.id,content:'仅用合成的私聊输入。'});
  const reply = studio.db.history(role.id).find(row => row.speaker === 'assistant');
  const memoryId = studio.saveMemory({roleId:role.id,sourceId:reply.id,kind:'observation',content:'完整原回复'});
  const v1 = studio.db.memories(role.id).find(memory => memory.id === memoryId);
  studio.reviseMemory({roleId:role.id,id:memoryId,expectedVersionId:v1.version_id,kind:'inference',content:'第二版是所有者后续修正。'});
  const v2 = studio.db.memories(role.id).find(memory => memory.id === memoryId);
  const local = studio.db.memory.createLocal(role.id,{name:'另一段合成私聊'});
  for (let i=0;i<32;i++) studio.db.addMessage(role.id,local.room,'user',`分页原文 ${i}`);
  const otherMemory = studio.saveMemory({roleId:role.id,room:local.room,content:'属于另一段私聊的本地笔记'});
  const group = studio.db.groups.create({name:'仅合成群组',roleIds:[role.id,other.id]});
  const groupConversation = studio.db.db.prepare('SELECT id FROM conversations WHERE scene_id=? AND role_id=?').get(group.scene_id,role.id);
  studio.story.start({roleId:role.id,allowMemory:false,expectedStoryId:null,expectedVersion:0});
  answer = JSON.stringify(proposal);
  await studio.chat({roleId:role.id,content:'先写第一稿。'});
  const story = studio.story.view({roleId:role.id}).work;
  answer = JSON.stringify({...proposal,decision:'revise',
    plan:{title:'灯塔与纸船',steps:['让纸船继续航行']},draft:'新稿原文：海面浮着两盏灯。'});
  await studio.chat({roleId:role.id,content:'再保存另一稿。'});
  assert.equal(modelCalls,3);
  const backup = await f.makeBackup(studio);
  const copy = await f.restore(backup,'isolated',studio);
  const before = fingerprints(copy.directory);
  assert.deepEqual(registerReviewRestore(studio,copy.directory),{directory:copy.directory,restoreId:copy.report.isolation.restoreId});
  registerReviewRestore(studio,copy.directory);
  assert.equal(studio.db.setting(registryKey).entries.length,1);
  const view = f.open(studio,copy.directory);
  assert(Object.isFrozen(view));
  assert.deepEqual(Object.keys(view),['invoke','close']);
  const status = invoke(view,'status');
  assert.equal(status.verified,true);
  assert.equal(status.readOnly,true);
  assert.equal(status.isolated,true);
  assert.equal(status.revocationHistoryVerified,false);
  assert.equal(status.restoreId,copy.report.isolation.restoreId);
  assert.deepEqual(invoke(view,'roles'),[role,other].map(({id,name}) => ({id,name})));
  const conversations = invoke(view,'conversations',{roleId:role.id});
  assert.deepEqual(conversations.map(c => c.id),[scope.conversationId,local.id]);
  assert(conversations.every(c => !('room' in c || 'route' in c || 'audience' in c)));
  failed(view,'recovery.history',{roleId:role.id,conversationId:groupConversation.id},'REVIEW_RECOVERY_SCOPE');
  failed(view,'recovery.history',{roleId:other.id,conversationId:scope.conversationId},'REVIEW_RECOVERY_SCOPE');
  const history = invoke(view,'history',scope);
  assert.equal(history.items.find(item => item.id === reply.id).body, reply.content);
  assert(history.items.every(item => item.usable === false && !('source' in item || 'externalId' in item || 'contextId' in item)));
  assert(history.items.some(item => item.body?.includes(proposal.reply)));
  assert(!history.items.some(item => item.body?.includes(proposal.draft)));
  const later = invoke(view,'history',{roleId:role.id,conversationId:local.id});
  const earlier = invoke(view,'history',{roleId:role.id,conversationId:local.id,before:later.nextCursor});
  assert.equal(later.items.length,30);
  assert.equal(earlier.items.length,2);
  assert.equal(earlier.nextCursor,null);
  assert.equal(new Set([...later.items,...earlier.items].map(item => item.id)).size,32);

  const versions = invoke(view,'memories',scope).items;
  assert.deepEqual(versions.map(item => item.versionId),[v2.version_id,v1.version_id]);
  const previous = versions.find(item => !item.current);
  assert.equal(previous.state,'withdrawn');
  assert.equal(previous.body,'完整原回复');
  assert.equal(previous.usable,false);
  const srcArgs = {...scope,memoryId,versionId:v1.version_id,sourceId:previous.sources[0].id};
  const original = invoke(view,'source',srcArgs);
  assert.equal(original.body,reply.content);
  assert.equal(original.messageId,reply.id);
  assert.equal(original.state,'withdrawn');
  assert.equal(original.usable,false);
  assert(!('metadata' in original || 'hash' in original));
  const otherThread = invoke(view,'memories',{roleId:role.id,conversationId:local.id}).items[0];
  assert.equal(otherThread.memoryId,otherMemory);
  failed(view,'recovery.source',{...srcArgs,sourceId:otherThread.sources[0].id},'REVIEW_RECOVERY_SCOPE');
  failed(view,'recovery.source',{...srcArgs,versionId:otherThread.versionId},'REVIEW_RECOVERY_SCOPE');
  failed(view,'recovery.source',{...srcArgs,...otherScope},'REVIEW_RECOVERY_SCOPE');

  const drafts = invoke(view,'stories',scope).items;
  assert.deepEqual(drafts.map(item => item.number),[2,1]);
  assert(drafts.every(item => item.usable === false && !Object.hasOwn(item,'body')));
  const draftArgs = {...scope,storyId:story.id,taskId:story.latestDraftTaskId};
  const old = invoke(view,'draft',draftArgs);
  assert.equal(old.number,1);
  assert(old.body.endsWith(proposal.draft));
  assert.equal(old.usable,false);
  failed(view,'recovery.draft',{...draftArgs,storyId:other.id},'REVIEW_RECOVERY_SCOPE');
  failed(view,'recovery.draft',{...draftArgs,...otherScope},'REVIEW_RECOVERY_SCOPE');
  failed(view,'recovery.draft',{...draftArgs,conversationId:local.id},'REVIEW_RECOVERY_SCOPE');
  failed(view,'recovery.roles',{sql:'SELECT * FROM settings'},'REVIEW_RECOVERY_ARGUMENTS');
  failed(view,'recovery.history',{...scope,before:'30'},'REVIEW_RECOVERY_ARGUMENTS');
  for (const action of ['snapshot','chat.send','runtime.resume','maintenance.restore','recovery.write','constructor']) {
    failed(view,action,{},'REVIEW_RECOVERY_ACTION');
  }
  view.close();
  view.close();
  failed(view,'recovery.status',{},'REVIEW_RECOVERY_CLOSED');
  assert.equal(modelCalls,3);
  assert.deepEqual(fingerprints(copy.directory),before);
  assert.equal(verifyBackup(backup.directory).manifest.backupId,backup.manifest.backupId);
});

test('the registry stays bound to one foreground profile and one physical restored database', async t => {
  const f = fixture(t);
  let {studio, close} = f.start('front');
  studio.saveRole({name:'合成角色'});
  const backup = await f.makeBackup(studio);
  const copy = await f.restore(backup,'copy');
  const sibling = await f.restore(backup,'another-copy');
  const foreign = f.start('foreign').studio;
  assert.throws(() => registerReviewRestore(studio,studio.db.directory));
  assert.throws(() => registerReviewRestore(studio,backup.directory));
  assert.throws(() => openRegisteredReviewRestore(studio,dbPath(copy.directory)),{code:'REVIEW_RESTORE_UNREGISTERED'});
  registerReviewRestore(studio,copy.directory);
  const registry = studio.db.setting(registryKey);
  const stat = fs.lstatSync(dbPath(copy.directory),{bigint:true});
  assert.equal(registry.entries[0].databaseIdentity,`${stat.dev}:${stat.ino}`);
  assert.equal(registry.entries[0].restoreId,copy.report.isolation.restoreId);
  for (const dir of [studio.db.directory,backup.directory,sibling.directory,foreign.db.directory]) {
    assert.throws(() => openRegisteredReviewRestore(studio,dbPath(dir)),{code:'REVIEW_RESTORE_UNREGISTERED'});
  }
  foreign.db.setSetting(registryKey,registry);
  assert.throws(() => openRegisteredReviewRestore(foreign,dbPath(copy.directory)),{code:'REVIEW_RESTORE_UNREGISTERED'});
  assert.throws(() => openRegisteredReviewRestore(studio,reportPath(copy.directory)),{code:'REVIEW_RESTORE_PATH'});
  const moved = path.join(f.home,'moved');
  fs.renameSync(copy.directory,moved);
  assert.throws(() => openRegisteredReviewRestore(studio,dbPath(moved)),{code:'REVIEW_RESTORE_UNREGISTERED'});
  assert.throws(() => registerReviewRestore(studio,moved),{code:'REVIEW_RESTORE_CHANGED'});
  fs.renameSync(moved,copy.directory);
  const elsewhere = path.join(f.home,'copied');
  fs.mkdirSync(elsewhere);
  for (const name of fs.readdirSync(copy.directory)) {
    fs.copyFileSync(path.join(copy.directory,name),path.join(elsewhere,name),fs.constants.COPYFILE_EXCL);
  }
  assert.throws(() => openRegisteredReviewRestore(studio,dbPath(elsewhere)),{code:'REVIEW_RESTORE_UNREGISTERED'});
  assert.throws(() => registerReviewRestore(studio,elsewhere),{code:'REVIEW_RESTORE_CHANGED'});
  const link = path.join(f.home,'hardlink.sqlite');
  fs.linkSync(dbPath(copy.directory),link);
  assert.throws(() => openRegisteredReviewRestore(studio,dbPath(copy.directory)),{code:'REVIEW_RESTORE_CHANGED'});
  fs.unlinkSync(link);
  const alias = path.join(f.home,'alias');
  fs.symlinkSync(copy.directory,alias,process.platform==='win32' ? 'junction' : 'dir');
  assert.throws(() => openRegisteredReviewRestore(studio,dbPath(alias)),{code:'REVIEW_RESTORE_UNREGISTERED'});
  assert.throws(() => registerReviewRestore(studio,alias));
  const registeredFile = dbPath(copy.directory), heldFile = path.join(copy.directory,'original.sqlite');
  fs.renameSync(registeredFile,heldFile);
  fs.copyFileSync(heldFile,registeredFile);
  assert.throws(() => openRegisteredReviewRestore(studio,registeredFile),{code:'REVIEW_RESTORE_CHANGED'});
  fs.unlinkSync(registeredFile);
  fs.renameSync(heldFile,registeredFile);
  const originalReport = fs.readFileSync(reportPath(copy.directory));
  fs.appendFileSync(reportPath(copy.directory),'\n');
  assert.throws(() => openRegisteredReviewRestore(studio,registeredFile),{code:'REVIEW_RESTORE_CHANGED'});
  fs.writeFileSync(reportPath(copy.directory),originalReport);
  for(const marker of ['RESTORE_INCOMPLETE.json','INCOMPLETE.json','life.sqlite-wal','life.sqlite-shm','life.sqlite-journal']) {
    const file = path.join(copy.directory,marker);
    fs.writeFileSync(file,'synthetic');
    assert.throws(() => openRegisteredReviewRestore(studio,registeredFile),{code:'REVIEW_RESTORE_PATH'});
    fs.unlinkSync(file);
  }
  const writer = new DatabaseSync(registeredFile);
  try { writer.exec('PRAGMA journal_mode=WAL'); } finally { writer.close(); }
  assert.throws(() => openRegisteredReviewRestore(studio,registeredFile),{code:'REVIEW_RESTORE_UNVERIFIED'});
  const reset = new DatabaseSync(registeredFile);
  try { reset.exec('PRAGMA journal_mode=DELETE'); } finally { reset.close(); }
  close();
  ({studio,close} = f.start('front'));
  const view = f.open(studio,copy.directory);
  assert.equal(invoke(view,'status').restoreId,copy.report.isolation.restoreId);
  const marker = path.join(copy.directory,'RESTORE_INCOMPLETE.json');
  fs.writeFileSync(marker,'synthetic');
  failed(view,'recovery.roles',{},'REVIEW_RESTORE_PATH');
  fs.unlinkSync(marker);
});

test('a changed source version has no substitute body and a recorded withdrawal stays retired after official recheck', async t => {
  const f = fixture(t);
  const {studio} = f.start('front');
  const role = studio.saveRole({name:'合成出处核对'});
  const scope = {roleId:role.id,conversationId:studio.db.memory.scope(role.id).conversation.id};
  const first = studio.db.addMessage(role.id,'desktop','user','备份前的合成原话');
  const firstMemory = studio.saveMemory({roleId:role.id,sourceId:first,content:'备份前的合成原话'});
  studio.db.memory.replaceMessage(first,'更新后的不同原话');
  const second = studio.db.addMessage(role.id,'desktop','user','这段只保留为停用记录');
  const secondMemory = studio.saveMemory({roleId:role.id,sourceId:second,content:'这段只保留为停用记录'});
  const backup = await f.makeBackup(studio);
  const copy = await f.restore(backup,'after',studio);
  registerReviewRestore(studio,copy.directory);
  const before = f.open(studio,copy.directory);
  const items = invoke(before,'memories',scope).items;
  const sourceArgs = memoryId => {
    const row = items.find(item => item.memoryId === memoryId);
    return {...scope,memoryId,versionId:row.versionId,sourceId:row.sources[0].id};
  };
  const noSubstitution = invoke(before,'source',sourceArgs(firstMemory));
  assert.equal(noSubstitution.state,'changed');
  assert.equal(noSubstitution.body,null);
  const binding = sourceArgs(secondMemory);
  assert.equal(invoke(before,'source',binding).state,'archived');
  studio.db.memory.retractSource(role.id,'desktop',binding.sourceId);
  const recheck = recheckIsolatedWithdrawals(copy.directory,studio.db.withdrawals.replayCapability());
  assert.equal(recheck.withdrawals.applied,true);
  assert.equal(invoke(before,'source',binding).state,'withdrawn');
  before.close();
  const sameBytes = fingerprints(copy.directory);
  const after = f.open(studio,copy.directory);
  const archived = invoke(after,'source',binding);
  assert.equal(archived.state,'withdrawn');
  assert.equal(archived.usable,false);
  assert.equal(archived.body,'这段只保留为停用记录');
  after.close();
  assert.deepEqual(fingerprints(copy.directory),sameBytes);
});
