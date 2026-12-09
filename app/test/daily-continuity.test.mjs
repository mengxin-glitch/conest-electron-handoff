import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {Studio} from '../core/service.mjs';
import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {createBackup, restoreBackup} from '../core/backup.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {openRegisteredReviewRestore, registerReviewRestore} from '../desktop/review-recovery.mjs';
import {fakeVault} from './fake-vault.mjs';

const DAY = 86_400_000;
const reply = answer => ({answer, usage:{prompt_tokens:2, completion_tokens:3}});
const rolestring = name => ({name, persona:'合成验收角色。', dailyLimit:400000});
function fixture(t, {model, dialog} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-daily-continuity-'));
  const calls = [];
  const vault = fakeVault();
  const studio = new Studio({directory:path.join(root, 'library'), vault, autoEnrollNewWithdrawals:true,
    now:() => Date.now()+60_000,
    async model(args) {
      assert.equal(args.beforeSubmit(), true);
      calls.push(args.requestContext.taskId);
      return model ? model(args) : reply('合成的普通回复。');
    },
    connectorFactory() { assert.fail('Unexpected QQ connector'); },
  });
  vault.bind(studio.db);
  t.after(() => {
    studio.shutdown();
    studio.db.close();
    studio.db.executionLock.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  const params = {studio,dialog,integration:{view:() => ({}),appearance:() => ({whale:false})},friend:true,standalone:true};
  const dispatch = createReviewDispatcher({...params,daily:true});
  const old = createReviewDispatcher(params);
  const store = studio.db;
  const {db} = store;
  function bind(roleId, room = 'desktop') {
    return {roleId,room,conversationId:store.memory.conversation(roleId,room).id};
  }
  function sourceId(id) { return db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(id).id; }
  const finish = async id => { await studio.runner.pending.get(id); };
  const add = (scope,text,speaker = 'user',source = 'desktop') =>
    store.addMessage(scope.roleId,scope.room,speaker,text,source);
  const changes = () => db.prepare('SELECT total_changes() n').get().n;
  return {root,studio,store,db,dispatch,old,bind,sourceId,finish,add,calls,changes};
}

async function value(dispatch, action, args = {}) {
  const response = await dispatch(action,args);
  assert.equal(response.ok,true,JSON.stringify(response));
  return response.value;
}
async function denied(dispatch, action, args, code) {
  const response = await dispatch(action,args);
  assert.equal(response.ok,false,JSON.stringify(response));
  if (code) assert.equal(response.code,code,JSON.stringify(response));
}
async function configured(studio, name = '模拟伙伴') {
  const {id} = studio.saveRole(rolestring(name));
  await studio.saveModel({roleId:id,baseUrl:'https://synthetic.invalid/v1',model:'synthetic',authMode:'none'});
  return id;
}

const page = 'private.history.page', search = 'private.history.search', around = 'private.history.around', recap = 'private.history.recap';
const get = 'private.draft.get', put = 'private.draft.put', submit = 'review.turn.submit';

test('paging, search and anchor verify role, room, source conversation, scene and owner audience', async t => {
  const f = fixture(t), a = f.studio.saveRole(rolestring('合成甲')).id, b = f.studio.saveRole(rolestring('合成乙')).id;
  const normal = f.bind(a), other = f.bind(b), thread = f.bind(a,f.store.memory.createLocal(a,{name:'另一私聊'}).room);
  const ids = Array.from({length:63}, (_,index) => f.add(normal, `共同关键词${index}：%_鱼`));
  const foreign = f.add(thread,'共同关键词只在另一私聊：%_鱼');
  f.add(other,'共同关键词只在另一角色：%_鱼');
  const snap = await value(f.dispatch,'snapshot');
  assert.equal(snap.integration.daily,true);
  assert.equal('webp' in snap.portraits,false);
  assert.equal((await value(f.old,'snapshot')).integration.daily,undefined);
  for (const action of [recap, 'portraits.read']) await denied(f.old,action,normal,'REVIEW_COMMAND');
  assert.deepEqual(await value(f.old,get,normal),{text:'',revision:null,editable:true});
  const first = await value(f.dispatch,page,normal);
  const older = await value(f.dispatch,page,{...normal,before:first.older});
  assert.deepEqual([...older.messages,...first.messages].map(m=>m.id),ids);
  const matches = await value(f.dispatch,search,{...normal,query:'%_鱼'});
  const further = await value(f.dispatch,search,{...normal,query:'%_鱼',before:matches.older});
  assert.equal(matches.results.length,24);
  assert.equal(further.results.length,24);
  assert(matches.results.every(item=>item.snippet.includes('%_鱼')&&ids.includes(item.id)));
  const located = await value(f.dispatch,around,{...normal,messageId:ids[31]});
  assert.deepEqual(located.messages.map(m=>m.id),ids.slice(11,52));
  assert.equal(located.newer,ids[51]);
  await denied(f.dispatch,around,{...normal,messageId:foreign},'PRIVATE_HISTORY_CURSOR');
  await denied(f.dispatch,page,{...normal,conversationId:thread.conversationId},'PRIVATE_SCOPE');
  await denied(f.dispatch,get,{...normal,roleId:b},'PRIVATE_SCOPE');
  // In schema 12, the source registry is the exact message-to-conversation link.
  const src = f.sourceId(ids[31]);
  f.db.prepare('UPDATE content_sources SET conversation_id=? WHERE id=?').run(thread.conversationId,src);
  await denied(f.dispatch,around,{...normal,messageId:ids[31]},'PRIVATE_HISTORY_CURSOR');
  assert.equal((await value(f.dispatch,search,{...thread,query:'共同关键词31'})).results.length,0);
  f.store.memory.updateScene(a,f.store.memory.scope(a,thread.room).sceneId,{members:['role:'+a]});
  await denied(f.dispatch,page,thread,'PRIVATE_SCOPE');
  const mainScene = f.store.memory.scope(a).sceneId;
  f.db.prepare('UPDATE conversations SET audience_json=? WHERE id=?').run(JSON.stringify(['role:'+a]),normal.conversationId);
  await denied(f.dispatch,page,normal,'PRIVATE_SCOPE');
  f.db.prepare('UPDATE conversations SET audience_json=? WHERE id=?').run(JSON.stringify(['human:local-owner','role:'+a]),normal.conversationId);
  f.db.prepare("UPDATE scenes SET state='pending' WHERE id=?").run(mainScene);
  await denied(f.dispatch,page,normal,'PRIVATE_SCOPE');
  assert.equal(f.calls.length,0);
});

test('recap groups exact checked quotes by day and recomputes after source changes', async t => {
  const f = fixture(t), scope = f.bind(await configured(f.studio));
  const topic = f.bind(scope.roleId,f.store.memory.createLocal(scope.roleId,{name:'另一段'}).room);
  const fiction = f.bind(scope.roleId,f.store.memory.createLocal(scope.roleId,{kind:'fiction',name:'虚构区'}).room);
  f.add(topic,'别处的原话');
  f.add(fiction,'故事世界里的原话');
  f.add(scope,'未核对的导入回复','assistant');
  f.add(scope,'虚构旧稿正文','assistant','story-draft');
  const old = f.add(scope,'昨日的原话');
  const omitted = Array.from({length:7},(_,i)=>f.add(scope,`昨天原话 ${i}`));
  for (const id of [old,...omitted]) f.db.prepare('UPDATE messages SET created=? WHERE id=?').run(f.store.now()-DAY,id);
  assert.equal(await f.studio.chat({roleId:scope.roleId,content:'今天的合成原话。'}),'合成的普通回复。');
  const before = f.changes();
  const recapped = await value(f.dispatch,recap,scope);
  assert.equal(f.changes(),before);
  assert.equal(recapped.days.length,2);
  assert(recapped.days[0].date > recapped.days[1].date);
  assert.equal(recapped.days[1].omitted,2);
  assert.deepEqual(recapped.days[0].items.map(({text,speaker})=>[text,speaker]),[['今天的合成原话。','user'],['合成的普通回复。','assistant']]);
  assert(recapped.days.every(day=>day.items.every(item=>item.sourceId===f.sourceId(item.messageId))));
  const [input, output] = recapped.days[0].items;
  await denied(f.dispatch,recap,{...scope,days:15},'PRIVATE_HISTORY_DAYS');
  assert.deepEqual(await value(f.dispatch,recap,fiction),{days:[]});
  f.store.memory.replaceMessage(input.messageId,'经更正的今日原话。');
  const changed = await value(f.dispatch,recap,{...scope,days:1});
  assert.deepEqual(changed.days[0].items.map(item=>item.text),['经更正的今日原话。']);
  assert.notEqual(changed.days[0].items[0].messageId,output.messageId);
  f.store.memory.retractSource(scope.roleId,scope.room,input.sourceId);
  assert.deepEqual(await value(f.dispatch,recap,{...scope,days:1}),{days:[]});
  assert.equal((await value(f.dispatch,around,{...scope,messageId:input.messageId})).messages.find(row=>row.id===input.messageId).recallState,'unavailable');
  assert.equal(f.calls.length,1);
});

test('numbered submission rolls back draft and receipt together; replay ignores newer drafts', async t => {
  const f = fixture(t), scope = f.bind(await configured(f.studio));
  const draft = await value(f.dispatch,put,{...scope,text:'  同一份待发送草稿。  '});
  const send = {...scope,submissionId:'synthetic-submission',text:draft.text,draftRevision:draft.revision};
  await denied(f.dispatch,submit,{...send,text:draft.text.trim()},'DRAFT_CHANGED');
  f.db.exec(`CREATE TRIGGER reject_test_receipt BEFORE INSERT ON settings
    WHEN instr(NEW.key,':submission:')>0 BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END`);
  await denied(f.dispatch,submit,send,'TURN_SUBMIT_FAILED');
  assert.deepEqual(await value(f.dispatch,get,scope),draft);
  assert.equal((await value(f.dispatch,page,scope)).messages.length,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM runtime_tasks').get().n,0);
  f.db.exec('DROP TRIGGER reject_test_receipt');
  const first = await value(f.dispatch,submit,send);
  assert.equal(first.reused,false);
  assert.deepEqual(await value(f.dispatch,get,scope),{text:'',revision:null,editable:true});
  const newer = await value(f.dispatch,put,{...scope,text:draft.text});
  assert.notEqual(newer.revision,draft.revision);
  const duplicate = await value(f.dispatch,submit,{...send,draftRevision:newer.revision});
  assert.equal(duplicate.reused,true);
  assert.equal(duplicate.turnId,first.turnId);
  assert.deepEqual(await value(f.dispatch,get,scope),newer);
  assert.throws(() => createCoreTurnApi(f.studio,{roleId:scope.roleId,conversationId:scope.conversationId})
    .submit({submissionId:'external-try',text:draft.text,draftRevision:newer.revision}),{code:'TURN_ARGUMENTS'});
  await denied(f.old,submit,{...send,submissionId:'legacy-try'},'TURN_ARGUMENTS');
  await f.finish(first.turnId);
  assert.deepEqual(f.calls,[first.turnId]);
  assert.equal((await value(f.dispatch,'review.turn.status',{...scope,submissionId:send.submissionId})).state,'completed');
});

test('ordinary candidate path preserves role-choice and consumes only after durable input', async t => {
  let rejectModel = false;
  const f = fixture(t,{model:()=>{
    if (rejectModel) throw Error('合成模型结果未确认');
    return reply(JSON.stringify({format:'conest-memory-chat-v2',answer:'我想继续读原来的书。',candidate:{reason:'这是自己的选择。'}}));
  }});
  const scope = f.bind(await configured(f.studio));
  const draft = await value(f.dispatch,put,{...scope,text:'合成带候选输入。'});
  const send = {roleId:scope.roleId,room:scope.room,content:draft.text,draftConversationId:scope.conversationId,draftRevision:draft.revision,memoryCandidate:'role-choice'};
  await denied(f.dispatch,'chat.send',{...send,draftConversationId:'missing'});
  f.db.exec(`CREATE TRIGGER reject_test_delete BEFORE DELETE ON settings
    WHEN OLD.key LIKE 'conest.draft.v1:%' BEGIN SELECT RAISE(ABORT,'synthetic draft delete failure'); END`);
  await denied(f.dispatch,'chat.send',send);
  assert.deepEqual(await value(f.dispatch,get,scope),draft);
  assert.equal((await value(f.dispatch,page,scope)).messages.length,0);
  assert.equal(f.calls.length,0);
  f.db.exec('DROP TRIGGER reject_test_delete');
  assert.equal(await value(f.dispatch,'chat.send',send),'我想继续读原来的书。');
  assert.equal((await value(f.dispatch,get,scope)).revision,null);
  const candidates = f.db.prepare("SELECT value FROM settings WHERE key LIKE 'memory.candidate.v2:%'").all().map(row=>JSON.parse(row.value));
  assert.equal(candidates.length,1);
  assert.equal(candidates[0].status,'pending');
  assert.equal(f.db.prepare('SELECT count(*) n FROM memories').get().n,0);
  // An external uncertainty after acceptance does not put a committed user
  // message back into the composer. Retrying the old draft neither sends nor writes.
  rejectModel = true;
  const after = await value(f.dispatch,put,{...scope,text:'模型失败前已受理的输入。'});
  const uncertain = {...send,content:after.text,draftRevision:after.revision,memoryCandidate:false};
  await denied(f.dispatch,'chat.send',uncertain);
  assert.equal((await value(f.dispatch,get,scope)).text,'');
  await denied(f.dispatch,'chat.send',uncertain);
  assert.equal((await value(f.dispatch,search,{...scope,query:after.text})).results.length,1);
  assert.equal(f.calls.length,2);
});

test('image send uses the same scoped draft acceptance without consuming on an invalid attachment', async t => {
  let filename, sawImage = false;
  const f = fixture(t,{dialog:{async showOpenDialog(){ return {canceled:false,filePaths:[filename]}; }},
    model:args => {
      sawImage = args.messages.at(-1).content.some(part => part.type === 'image_url');
      return reply('已收到这张合成图。');
    }});
  const scope = f.bind(await configured(f.studio));
  filename = path.join(f.root,'synthetic-attachment.png');
  await sharp({create:{width:24,height:24,channels:3,background:'#345678'}}).png().toFile(filename);
  const [picked] = await value(f.dispatch,'image.choose',{roleId:scope.roleId,room:scope.room});
  const draft = await value(f.dispatch,put,{...scope,text:'这张合成图随草稿一起发送。'});
  const send = {roleId:scope.roleId,room:scope.room,content:draft.text,draftConversationId:scope.conversationId,draftRevision:draft.revision};
  await denied(f.dispatch,'chat.send',{...send,attachments:['missing-image']});
  assert.deepEqual(await value(f.dispatch,get,scope),draft);
  assert.equal(await value(f.dispatch,'chat.send',{...send,attachments:[picked.id]}),'已收到这张合成图。');
  assert(sawImage);
  assert.equal((await value(f.dispatch,get,scope)).revision,null);
  assert.equal((await value(f.dispatch,page,scope)).messages[0].content,draft.text+'\n[本轮附图 1 张]');
  assert.equal(f.calls.length,1);
});

test('safe mode and actual restored copy keep scoped drafts and portraits read-only', async t => {
  let picture = '', picks = 0;
  const f = fixture(t,{dialog:{async showOpenDialog(){ picks++; return {canceled:false,filePaths:[picture]}; }}});
  const scope = f.bind(f.studio.saveRole(rolestring('头像测试伙伴')).id);
  const msg = f.add(scope,'合成恢复原话。');
  const draft = await value(f.dispatch,put,{...scope,text:'不发送的本地草稿。'});
  picture = path.join(f.root,'synthetic.png');
  await sharp({create:{width:24,height:24,channels:3,background:'#345678'}}).png().toFile(picture);
  const avatar = {kind:'role',roleId:scope.roleId};
  const preview = await value(f.dispatch,'portraits.pick',avatar);
  const portrait = await value(f.dispatch,'portraits.save',{...avatar,ticket:preview.ticket});
  assert.deepEqual((await value(f.dispatch,'snapshot')).portraits.roles,[{roleId:scope.roleId,revision:portrait.revision}]);
  await value(f.dispatch,'safe.enter');
  const before = f.changes();
  assert.deepEqual(await value(f.dispatch,get,scope),{...draft,editable:false});
  assert.equal((await value(f.dispatch,search,{...scope,query:'恢复原话'})).results[0].id,msg);
  assert.equal((await value(f.dispatch,recap,scope)).days[0].items[0].messageId,msg);
  assert.deepEqual(await value(f.dispatch,'portraits.read',{...avatar,revision:portrait.revision}),portrait);
  assert.equal((await value(f.dispatch,'snapshot')).portraits.readOnly,true);
  await denied(f.dispatch,put,{...scope,text:'覆盖'},'SAFE_MODE');
  await denied(f.dispatch,'portraits.pick',avatar,'SAFE_MODE');
  await denied(f.dispatch,submit,{...scope,submissionId:'safe-block',text:draft.text,draftRevision:draft.revision},'SAFE_MODE');
  assert.equal(f.changes(),before);
  assert.equal(picks,1);
  await value(f.dispatch,'safe.exit');
  const backup = await createBackup(f.store.directory,path.join(f.root,'backup'));
  const copy = await restoreBackup(backup.directory,path.join(f.root,'copy'),{withdrawalAuthority:f.store.withdrawals.safeReplayCapability()});
  registerReviewRestore(f.studio,copy.directory);
  const file = path.join(copy.directory,'life.sqlite');
  const hash = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const unchanged = hash();
  const active = openRegisteredReviewRestore(f.studio,file,{daily:true});
  const legacy = openRegisteredReviewRestore(f.studio,file);
  try {
    assert.deepEqual(await value(active.invoke,get,scope),{...draft,editable:false});
    assert.equal((await value(active.invoke,page,scope)).messages[0].recallState,'unavailable');
    assert.equal((await value(active.invoke,search,{...scope,query:'恢复原话'})).results[0].id,msg);
    assert.equal((await value(active.invoke,around,{...scope,messageId:msg})).messages[0].id,msg);
    assert.deepEqual(await value(active.invoke,recap,scope),{days:[]});
    assert.equal((await value(active.invoke,'recovery.conversations',{roleId:scope.roleId}))[0].room,scope.room);
    await denied(active.invoke,put,{...scope,text:'覆盖恢复草稿'},'REVIEW_RECOVERY_ACTION');
    await denied(legacy.invoke,get,scope,'REVIEW_RECOVERY_ACTION');
  } finally { active.close(); legacy.close(); }
  assert.equal(hash(),unchanged);
  assert(!fs.existsSync(file+'-wal'));
  assert.deepEqual(await value(f.dispatch,get,scope),draft);
  assert.equal(f.calls.length,0);
});
