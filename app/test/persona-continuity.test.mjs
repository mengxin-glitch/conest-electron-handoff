import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {createBackup, restoreBackup, verifyBackup} from '../core/backup.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const oldBody = '合成旧设定：讲话慢一点。\n在窗边坐一会儿。';
const newBody = '合成新设定：先听完，再答。\n仍然爱坐在窗边。';
const granted = (store, roleId, sceneId) => ({...store.db.prepare('SELECT * FROM persona_permissions WHERE role_id=? AND scene_id=?').get(roleId, sceneId)});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-persona-'));
  const directory = path.join(root, 'library');
  let store = new Store(directory, {autoEnrollNewWithdrawals: true});
  function close() {
    if (!store) return;
    store.close();
    store = null;
  }
  t.after(() => {
    close();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
  });
  return {get store() { return store; }, root, close, reopen() { close(); store = new Store(directory); return store; }};
}

function approved(store, role, body, name = role.name) {
  const ticket = store.memory.personaInfo(role.id).desktopApproval;
  assert.ok(ticket);
  return {personaApproval: {...ticket, name, body}};
}

function nextTurn(store, roleId, room = 'desktop', input = '合成本轮输入。') {
  const inputId = store.addMessage(roleId, room, 'user', input);
  return store.memory.buildContext(roleId, room, {inputId});
}

function sourceConsent(store, roleId) {
  const {id, version, body} = store.memory.personaInfo(roleId);
  return {sourceId:id, sourceVersion:version, body};
}

test('a confirmed edit advances only the existing owner desktop grant and leaves other audiences unchanged', t => {
  const {store} = fixture(t);
  const role = store.saveRole({name: '合成角色', persona: oldBody});
  const desktop = store.memory.conversation(role.id, 'desktop');
  const topic = store.memory.createLocal(role.id, {name: '另一段私聊', includePersona: true, personaApproval: sourceConsent(store, role.id)});
  const qq = store.memory.bindQq(role.id, 'qq:fixture', {kind:'qq-private', room:'qq:fixture', accountId:'synthetic-account', selfId:'12345', userId:'67890'});
  store.memory.setPersonaPermission(role.id, qq.scene_id, true, sourceConsent(store, role.id));
  const qqBefore = granted(store, role.id, qq.scene_id), topicBefore = granted(store, role.id, topic.scene_id);
  const desktopBefore = granted(store, role.id, desktop.scene_id);
  assert.equal(nextTurn(store, role.id, topic.room).persona, oldBody);
  store.saveRole({...role, persona:newBody},approved(store, role, newBody));
  assert.equal(store.memory.conversation(role.id, 'desktop').id,desktop.id);
  assert.deepEqual(granted(store, role.id, desktop.scene_id), {...desktopBefore, source_version:2, version:desktopBefore.version+1});
  assert.deepEqual(granted(store, role.id, qq.scene_id), qqBefore);
  assert.deepEqual(granted(store, role.id, topic.scene_id), topicBefore);
  assert.equal(nextTurn(store, role.id).persona, newBody);
  assert.equal(nextTurn(store, role.id, topic.room).persona, '');
  assert.equal(store.personaRevision(role.id, 1).body, oldBody);
});

test('a confirmation field inside role data grants nothing; a new explicit confirmation can renew an enabled stale version', t => {
  const {store} = fixture(t);
  const role = store.saveRole({name:'信任边界', persona:oldBody});
  const option = approved(store, role, newBody);
  const next = store.saveRole({...role,persona:newBody,...option});
  assert.equal(store.identity(role.id).personaVersion,2);
  assert.equal(nextTurn(store,role.id).persona,'');
  store.saveRole(next,approved(store,next,newBody));
  assert.equal(store.identity(role.id).personaVersion,2);
  assert.equal(nextTurn(store,role.id).persona,newBody);
  assert.deepEqual(store.memory.personaInfo(role.id).revisions.map(row=>row.version),[2,1]);
});

test('mismatched body and stale confirmations roll back both role edits and the archive', t => {
  const {store} = fixture(t);
  const role = store.saveRole({name:'并发校验', persona:oldBody, aliases:['旧别名']});
  const captured = approved(store, role, newBody);
  assert.throws(()=>store.saveRole({...role,persona:'未确认内容',aliases:['应回滚']},captured),{code:'PERSONA_APPROVAL_STALE'});
  assert.equal(store.role(role.id).persona,oldBody);
  assert.deepEqual(store.aliases(role.id),['旧别名']);
  assert.equal(store.db.prepare("SELECT count(*) n FROM settings WHERE key LIKE 'persona.history.v1:%'").get().n,0);
  const next=store.saveRole({...role,persona:'主人在另一个窗口保存的全文。'});
  assert.throws(()=>store.saveRole({...next,persona:newBody},captured),{code:'PERSONA_APPROVAL_STALE'});
  assert.equal(store.role(role.id).persona,next.persona);
  assert.equal(store.identity(role.id).personaVersion,2);
});

test('revoked desktop permission stays off even after a new edit', t => {
  const {store} = fixture(t);
  const role = store.saveRole({name:'停止使用', persona:oldBody});
  const desktop = store.memory.conversation(role.id, 'desktop');
  const captured = approved(store,role,newBody);
  store.memory.setPersonaPermission(role.id,desktop.scene_id,false);
  const disabled = granted(store,role.id,desktop.scene_id);
  assert.equal(store.memory.personaInfo(role.id).desktopApproval,null);
  assert.throws(()=>store.saveRole({...role,persona:newBody},captured),{code:'PERSONA_APPROVAL_STALE'});
  assert.deepEqual(granted(store,role.id,desktop.scene_id),disabled);
  store.saveRole({...role,persona:newBody});
  assert.deepEqual(granted(store,role.id,desktop.scene_id),disabled);
  assert.equal(nextTurn(store,role.id).persona,'');
});

test('confirmation cannot renew a different room, a deleted grant or changed membership', t => {
  const {store} = fixture(t);
  const role = store.saveRole({name:'严格限定受众', persona:oldBody});
  const desktop = store.memory.conversation(role.id, 'desktop');
  const topic = store.memory.createLocal(role.id, {name:'别的主题'});
  const captured = approved(store,role,newBody);
  assert.throws(()=>store.saveRole({...role,persona:newBody},{personaApproval:{...captured.personaApproval,conversationId:topic.id}}),{code:'PERSONA_APPROVAL_STALE'});
  store.memory.updateScene(role.id,desktop.scene_id,{members:['human:local-owner','role:'+role.id,'test-human:fixture-guest']});
  assert.equal(store.memory.personaInfo(role.id).desktopApproval,null);
  assert.throws(()=>store.saveRole({...role,persona:newBody},captured),{code:'PERSONA_APPROVAL_STALE'});
  store.db.prepare('DELETE FROM persona_permissions WHERE role_id=? AND scene_id=?').run(role.id,desktop.scene_id);
  assert.throws(()=>store.saveRole({...role,persona:newBody},captured),{code:'PERSONA_APPROVAL_STALE'});
  assert.equal(store.identity(role.id).personaVersion,1);
});

test('old assistant replies remain in owner history while recursive proofs keep them out of new prompts', t => {
  const f = fixture(t);
  let store = f.store;
  const role = store.saveRole({name:'旧回复核对', persona:oldBody});
  const first = nextTurn(store,role.id,'desktop','我想留着原来的来信。');
  const firstReply = store.addMessage(role.id,'desktop','assistant','按旧设定答复，原文要保留。','desktop',null,first.id);
  const second = nextTurn(store,role.id);
  assert.ok(second.history.some(row=>row.content==='按旧设定答复，原文要保留。'));
  const secondReply = store.addMessage(role.id,'desktop','assistant','这是递归依赖上次答复的旧文本。','desktop',null,second.id);
  assert.equal(store.history(role.id).find(row=>row.id===secondReply).recallState,'available');
  store.saveRole({...role,persona:newBody},approved(store,role,newBody));
  store=f.reopen();
  const visible=store.history(role.id);
  for (const id of [firstReply,secondReply]) {
    const row=visible.find(message=>message.id===id);
    assert.ok(row?.content);
    assert.equal(row.recallState,'unavailable');
    assert.equal(row.recallReason,'persona_changed');
  }
  for (const id of [first.id,second.id]) assert.throws(()=>store.memory.assertContext(id),{code:'CONTEXT_INVALIDATED'});
  const next=nextTurn(store,role.id);
  assert.equal(next.persona,newBody);
  assert.ok(next.history.some(row=>row.content==='我想留着原来的来信。'));
  assert.ok(!next.history.some(row=>row.role==='assistant'));
});

test('restore a full saved persona as a new version without reviving a historical grant', t => {
  const {store}=fixture(t);
  const role=store.saveRole({name:'最初的名字',persona:oldBody});
  const original=nextTurn(store,role.id);
  const second=store.saveRole({...role,name:'新名字',persona:newBody},approved(store,role,newBody,'新名字'));
  const restored=store.personaRevision(role.id,1);
  assert.equal(restored.name,'最初的名字');
  assert.equal(restored.body,oldBody);
  store.saveRole({...second,name:restored.name,persona:restored.body},approved(store,second,restored.body,restored.name));
  const info=store.memory.personaInfo(role.id);
  assert.equal(info.version,3);
  assert.deepEqual(info.revisions.map(row=>[row.version,row.name]),[[3,'最初的名字'],[2,'新名字'],[1,'最初的名字']]);
  assert.ok(info.revisions.every(row=>!Object.hasOwn(row,'body')));
  assert.equal(store.personaRevision(role.id,2).body,newBody);
  assert.throws(()=>store.memory.assertContext(original.id),{code:'CONTEXT_INVALIDATED'});
  assert.equal(nextTurn(store,role.id).persona,oldBody);
});

test('existing schema12 libraries archive the first readable version without inventing missing earlier text', t => {
  const {store}=fixture(t);
  const role=store.saveRole({name:'已有资料版本',persona:oldBody});
  const info=store.memory.personaInfo(role.id);
  // Model a schema12 role saved twice by the previous binary, without an archive.
  store.db.prepare('UPDATE content_sources SET version=? WHERE id=?').run(3,info.id);
  store.db.prepare('UPDATE persona_permissions SET source_version=? WHERE role_id=? AND source_id=?').run(3,role.id,info.id);
  store.saveRole({...role,persona:newBody},approved(store,role,newBody));
  assert.equal(store.personaRevision(role.id,1),null);
  assert.equal(store.personaRevision(role.id,2),null);
  assert.deepEqual(store.personaRevision(role.id,3),{version:3,name:role.name,body:oldBody,at:null});
  assert.equal(nextTurn(store,role.id).persona,newBody);
});

test('schema12 backup and isolated restore preserve complete versions without offering renewed authority', async t => {
  const f=fixture(t);
  const {store}=f;
  const role=store.saveRole({name:'备份核对',persona:oldBody});
  store.saveRole({...role,persona:newBody},approved(store,role,newBody));
  const backup=await createBackup(store.directory,path.join(f.root,'backup'));
  const verified=verifyBackup(backup.directory);
  assert.equal(verified.manifest.schemaVersion,12);
  assert.ok(verified.rows.settings.some(row=>row.key.startsWith('persona.history.v1:')));
  const restored=await restoreBackup(backup.directory,path.join(f.root,'restore'),{withdrawalAuthority:store.withdrawals.safeReplayCapability()});
  const copy=new Store(restored.directory);
  try {
    assert.equal(copy.recoveryStatus().isolated,true);
    assert.equal(copy.personaRevision(role.id,1).body,oldBody);
    assert.equal(copy.personaRevision(role.id,2).body,newBody);
    assert.equal(copy.memory.personaInfo(role.id).desktopApproval,null);
    assert.equal(copy.personaRevision(role.id,100),null);
  } finally { copy.close(); }
});
