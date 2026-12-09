import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {setImmediate as nextTick} from 'node:timers/promises';
import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {Studio} from '../core/service.mjs';
import {MANUAL_RESOURCE_POLICY} from '../core/budget.mjs';
import {ModelCallError} from '../core/model-outcome.mjs';
import {storyReceipt} from '../core/story-evidence.mjs';
import {fakeVault} from './fake-vault.mjs';

const result = answer => ({answer,usage:{prompt_tokens:10,completion_tokens:12}});
const response = '合成模型回复';
const ids = (studio,roleId,room='desktop') => ({roleId,conversationId:studio.db.db.prepare(
  'SELECT id FROM conversations WHERE role_id=? AND room=?').get(roleId,room).id});
const apiFor = (studio,roleId,room) => createCoreTurnApi(studio,ids(studio,roleId,room));
const sourceFor = (studio,messageId) => studio.db.db.prepare(
  "SELECT id,status FROM content_sources WHERE kind='message' AND ref_id=?").get(messageId);
const settings = studio => studio.db.db.prepare("SELECT * FROM settings WHERE key LIKE 'core.turn.v1:%' ORDER BY key").all();
const none = {status:'none'};

function fixture(t,{model,now=Date.now}={}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(),'conest-core-turn-'));
  const directory = path.join(parent,'library');
  const calls = [];
  let studio;
  const close = () => {
    if (!studio || studio.closed) return;
    studio.shutdown();
    studio.db.close();
  };
  const open = (adapter=model) => {
    const vault = fakeVault();
    studio = new Studio({directory,vault,now,autoEnrollNewWithdrawals:true,
      model:async input => {
        assert.equal(input.beforeSubmit(),true);
        calls.push(input.requestContext.taskId);
        return adapter ? adapter(input,studio) : result(response);
      },
      connectorFactory() { assert.fail('synthetic test attempted to connect to QQ'); }});
    vault.bind(studio.db);
    return studio;
  };
  t.after(() => { close(); fs.rmSync(parent,{recursive:true,force:true}); });
  return {studio:open(),calls,directory,close,open};
}

async function role(studio,name='合成角色') {
  const {id} = studio.saveRole({name,persona:'只使用合成资料。',dailyLimit:1000000});
  await studio.saveModel({roleId:id,baseUrl:'https://example.invalid/v1',model:'synthetic',authMode:'none'});
  return id;
}

async function finish(studio,turnId) {
  await studio.runner.pending.get(turnId);
}

function onlyReads(studio, fn) {
  const originalSchedule = studio.runner.schedule, originalModelConfig = studio.db.modelConfig;
  studio.runner.schedule = () => assert.fail('a replay scheduled work');
  studio.db.modelConfig = () => assert.fail('a replay fetched model configuration');
  const changes = () => studio.db.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  try { return fn(); }
  finally {
    studio.runner.schedule = originalSchedule;
    studio.db.modelConfig = originalModelConfig;
    assert.equal(changes(),before,'a replay or lookup wrote to the database');
  }
}

test('same submission across concurrent handles is acknowledged once and replays read only',async t => {
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  const {studio,calls} = fixture(t,{model:() => {started.resolve();return answer.promise;}});
  const id = await role(studio), api = apiFor(studio,id), anotherHandle = apiFor(studio,id);
  const request = {submissionId:'same-id',text:'  一段合成用户输入。  '};
  assert.equal(api.status({}),null);
  assert.equal(api.read({turnId:'missing'}),null);
  let first;
  try {
    const [accepted,repeated] = await Promise.all([api,anotherHandle].map(client =>
      Promise.resolve().then(() => client.submit(request))));
    first = accepted;
    assert.deepEqual(first,{turnId:first.turnId,submissionId:'same-id',state:'queued',reused:false});
    assert.deepEqual(repeated,{...first,reused:true});
    await started.promise;
    assert.deepEqual(api.read({turnId:first.turnId}),{turnId:first.turnId,state:'running',reply:none,draft:none});
    onlyReads(studio,() => {
      assert.deepEqual(anotherHandle.submit(request),{...first,state:'running',reused:true});
      assert.throws(() => api.submit({...request,text:request.text.trim()}),{code:'SUBMISSION_CONFLICT'});
      assert.throws(() => api.submit({...request,text:'另一条'}),{code:'SUBMISSION_CONFLICT'});
    });
  } finally { answer.resolve(result(response)); }
  await finish(studio,first.turnId);
  const finished = {turnId:first.turnId,submissionId:'same-id',state:'completed'};
  assert.deepEqual(api.status({turnId:first.turnId}),finished);
  assert.deepEqual(api.status({submissionId:'same-id'}),finished);
  assert.deepEqual(api.status({}),finished);
  const messages = studio.db.history(id);
  assert.deepEqual(messages.map(m => [m.speaker,m.content]),[['user',request.text.trim()],['assistant',response]]);
  assert.deepEqual(api.read({turnId:first.turnId}),{turnId:first.turnId,state:'completed',
    reply:{status:'available',messageId:messages[1].id,text:response},draft:none});
  assert.deepEqual(calls,[first.turnId]);
  assert.equal(studio.db.db.prepare('PRAGMA user_version').get().user_version,12);
  assert.equal(settings(studio).length,2);
  assert.ok(settings(studio).every(row => !row.value.includes(request.text.trim())));
});

test('binding is checked before lookup and no legacy, foreign, or respecified scope is used',async t => {
  const {studio,calls} = fixture(t);
  const a = await role(studio,'合成甲'), b = await role(studio,'合成乙');
  const aScope = ids(studio,a), aApi = apiFor(studio,a), bApi = apiFor(studio,b);
  const privateTopic = studio.db.memory.createLocal(a,{name:'合成私人主题'});
  const topicApi = apiFor(studio,a,privateTopic.room);
  const fiction = studio.db.memory.createLocal(a,{name:'合成虚构主题',kind:'fiction'});
  const qq = studio.db.memory.bindQq(a,'mock:private',{kind:'qq-private',room:'mock:private',accountId:'mock',selfId:'12345',userId:'12346'});
  const conversationCount = () => studio.db.db.prepare('SELECT count(*) AS n FROM conversations').get().n;
  const before = conversationCount();
  for (const scope of [{...aScope,roleId:b},{...aScope,roleId:'missing-role'},
    {...aScope,conversationId:'missing-conversation'}, {...aScope,principal:'human:qq:12346'},
    {...aScope,conversationId:fiction.id},{...aScope,conversationId:qq.id}]) {
    assert.throws(() => createCoreTurnApi(studio,scope),{code:'TURN_SCOPE'});
  }
  assert.equal(conversationCount(),before);
  const request = {submissionId:'scoped-id',text:'同编号的合成正文。'};
  assert.throws(() => aApi.submit({...request,images:[]}),{code:'TURN_ARGUMENTS'});
  assert.throws(() => aApi.submit({...request,roleId:b}),{code:'TURN_ARGUMENTS'});
  assert.throws(() => aApi.submit({...request,memoryCandidate:true}),{code:'TURN_ARGUMENTS'});
  assert.throws(() => aApi.status({turnId:'foreign',submissionId:'ambiguous'}),{code:'TURN_ARGUMENTS'});
  assert.throws(() => aApi.status({principal:'human:local-owner'}),{code:'TURN_ARGUMENTS'});
  assert.throws(() => aApi.read({turnId:'foreign',room:'desktop'}),{code:'TURN_ARGUMENTS'});
  assert.equal(await studio.chat({roleId:a,content:'原有聊天入口。'}),response);
  assert.equal(aApi.status({turnId:calls[0]}),null);
  assert.equal(aApi.read({turnId:calls[0]}),null);
  assert.equal(aApi.status({}),null);
  const at = aApi.submit(request);
  await finish(studio,at.turnId);
  for (const other of [bApi,topicApi]) {
    assert.equal(other.status({turnId:at.turnId}),null);
    assert.equal(other.status({submissionId:request.submissionId}),null);
    assert.equal(other.read({turnId:at.turnId}),null);
    const ownTurn = other.submit({...request,text:'此范围可独立使用此编号。'});
    assert.notEqual(ownTurn.turnId,at.turnId);
    await finish(studio,ownTurn.turnId);
  }
  assert.equal(aApi.status({}).turnId,at.turnId);
  studio.db.memory.updateScene(a,privateTopic.scene_id,{members:['role:'+a]});
  assert.throws(() => topicApi.status({}),{code:'TURN_SCOPE'});
  assert.equal(conversationCount(),before);
});

test('a settings write failure rolls back the message, source, task, and both references',async t => {
  const {studio,calls} = fixture(t);
  const id = await role(studio), api = apiFor(studio,id), {db} = studio.db;
  const first = api.submit({submissionId:'existing',text:'一条已保存的输入。'});
  await finish(studio,first.turnId);
  const count = () => ['messages','content_sources','runtime_tasks','task_roots','task_messages','runtime_order','settings']
    .map(name => db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n);
  const before = count(), beforeSettings = settings(studio);
  db.exec(`CREATE TEMP TRIGGER fail_latest BEFORE INSERT ON settings
    WHEN NEW.key LIKE 'core.turn.v1:%:latest'
    BEGIN SELECT RAISE(ABORT,'synthetic settings write failure'); END`);
  const next = {submissionId:'try-again',text:'本轮在写入失败后可重试。'};
  assert.throws(() => api.submit(next),{code:'TURN_SUBMIT_FAILED'});
  assert.deepEqual(count(),before);
  assert.deepEqual(settings(studio),beforeSettings);
  assert.equal(api.status({submissionId:next.submissionId}),null);
  assert.equal(api.status({}).turnId,first.turnId);
  assert.deepEqual(calls,[first.turnId]);
  db.exec('DROP TRIGGER fail_latest');
  const schedule = studio.runner.schedule.bind(studio.runner);
  let outOfTransaction = false;
  studio.runner.schedule = task => {
    assert.equal(db.isTransaction,false);
    assert.equal(api.status({submissionId:next.submissionId}).turnId,task.id);
    outOfTransaction = true;
    return schedule(task);
  };
  const second = api.submit(next);
  assert.equal(outOfTransaction,true);
  assert.equal(second.reused,false);
  await finish(studio,second.turnId);
  assert.deepEqual(calls,[first.turnId,second.turnId]);
  assert.equal(api.submit({submissionId:'existing',text:'一条已保存的输入。'}).reused,true);
  assert.equal(api.status({}).turnId,second.turnId);
});

test('durable task/index disagreement fails closed without another model or user message',async t => {
  const {studio,calls} = fixture(t);
  const id = await role(studio), api = apiFor(studio,id), {db} = studio.db;
  const request = {submissionId:'broken-index',text:'合成记录。'};
  const turn = api.submit(request);
  await finish(studio,turn.turnId);
  const entry = settings(studio).find(row => row.key.includes(':submission:'));
  db.prepare('DELETE FROM settings WHERE key=?').run(entry.key);
  assert.throws(() => api.submit(request),{code:'TURN_RECORD_INVALID'});
  assert.throws(() => api.status({}),{code:'TURN_RECORD_INVALID'});
  assert.throws(() => api.read({turnId:turn.turnId}),{code:'TURN_RECORD_INVALID'});
  assert.equal(studio.db.history(id).filter(m => m.speaker==='user').length,1);
  assert.deepEqual(calls,[turn.turnId]);
});

test('ordinary reply rechecks both withdrawal authority and corrected input dependencies',async t => {
  const {studio} = fixture(t);
  const id = await role(studio), api = apiFor(studio,id);
  const first = api.submit({submissionId:'direct-retirement',text:'将撤回生成回复。'});
  await finish(studio,first.turnId);
  const firstRead = api.read({turnId:first.turnId});
  const responseSource = sourceFor(studio,firstRead.reply.messageId);
  assert.equal(firstRead.reply.status,'available');
  studio.db.withdrawals.retire('source',responseSource.id,'source_withdrawal');
  assert.equal(sourceFor(studio,firstRead.reply.messageId).status,'active');
  assert.deepEqual(api.read({turnId:first.turnId}).reply,{status:'withheld',messageId:firstRead.reply.messageId});
  const next = {submissionId:'corrected-input',text:'原输入正文。'};
  const second = api.submit(next);
  await finish(studio,second.turnId);
  const secondReply = api.read({turnId:second.turnId}).reply;
  assert.equal(secondReply.status,'available');
  studio.db.memory.replaceMessage(studio.db.runtime.task(second.turnId).input_id,'更正的输入正文。');
  assert.deepEqual(api.read({turnId:second.turnId}).reply,{status:'withheld',messageId:secondReply.messageId});
  assert.equal(api.submit(next).reused,true);
  assert.throws(() => api.submit({...next,text:'更正的输入正文。'}),{code:'SUBMISSION_CONFLICT'});
});

test('story replies and exact saved draft numbers are readable only while their sources are usable',async t => {
  const story = {format:'conest-story-v1',reply:'合成故事的回复。',decision:'continue',reason:'写一个片段。',
    plan:{title:'一盏灯',steps:['记下一幕']},draft:'合成第一稿：木屋窗边亮着灯。',remember:false};
  let next = story;
  const f = fixture(t,{model:() => result(JSON.stringify(next))});
  const studio = f.studio, roleId = await role(studio), api = apiFor(studio,roleId);
  studio.story.start({roleId,allowMemory:false,expectedStoryId:null,expectedVersion:0});
  const first = api.submit({submissionId:'story-1',text:'我们写第一稿。'});
  await finish(studio,first.turnId);
  const firstRead = api.read({turnId:first.turnId});
  assert.equal(firstRead.reply.status,'available');
  assert.match(firstRead.reply.text,/合成故事的回复/);
  const {storyId} = firstRead.draft;
  assert.deepEqual(firstRead.draft,{status:'available',storyId,version:1,text:'《一盏灯》 · 第1稿（虚构作品）\n\n'+story.draft});

  next = {...story,plan:null,draft:'合成第二稿：山坡上也亮起一盏灯。'};
  const second = api.submit({submissionId:'story-2',text:'请保存第二稿。'});
  await finish(studio,second.turnId);
  assert.deepEqual(api.read({turnId:second.turnId}).draft,
    {status:'available',storyId,version:2,text:'《一盏灯》 · 第2稿（虚构作品）\n\n'+next.draft});
  assert.deepEqual(api.read({turnId:first.turnId}),firstRead);

  next = {...story,decision:'unchanged',plan:null,draft:null};
  const third = api.submit({submissionId:'story-3',text:'只讨论，不新增稿件。'});
  await finish(studio,third.turnId);
  assert.deepEqual(api.read({turnId:third.turnId}).draft,none);
  assert.equal(api.read({turnId:third.turnId}).reply.status,'available');

  const draftSource = storyReceipt(studio.db.db,second.turnId).event.draft.sourceId;
  studio.db.memory.retractSource(roleId,'desktop',draftSource);
  const audit = studio.story.draft({roleId,storyId,taskId:second.turnId});
  assert.equal(audit.usable,false);
  assert.match(audit.body,/合成第二稿/);
  assert.deepEqual(api.read({turnId:second.turnId}).draft,{status:'withheld',storyId,version:2});
  assert.equal(api.read({turnId:second.turnId}).reply.status,'available');
  assert.deepEqual(api.read({turnId:first.turnId}),firstRead);

  f.close();
  const reopened = f.open();
  const reopenedApi = apiFor(reopened,roleId);
  assert.deepEqual(reopenedApi.status({}),{turnId:third.turnId,submissionId:'story-3',state:'completed'});
  assert.deepEqual(reopenedApi.read({turnId:second.turnId}).draft,{status:'withheld',storyId,version:2});
  assert.deepEqual(reopenedApi.read({turnId:first.turnId}),firstRead);
  assert.deepEqual(f.calls,[first.turnId,second.turnId,third.turnId]);
});

test('real child-process exit after model submission recovers unknown without replay',async t=>{
  const f=fixture(t),roleId=await role(f.studio),scope=ids(f.studio,roleId),submissionId='crash-after-submit';
  f.close();
  const worker=fileURLToPath(new URL('./core-turn-crash-worker.mjs',import.meta.url));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    !['NODE_OPTIONS','NODE_PATH','COHABIT_DATA_DIR','ELECTRON_RUN_AS_NODE'].includes(key.toUpperCase())));
  if(process.versions.electron)env.ELECTRON_RUN_AS_NODE='1';
  const markerPath=path.join(path.dirname(f.directory),'provider-submitted.json');
  const child=spawn(process.execPath,['--no-warnings',worker,f.directory,roleId,scope.conversationId,submissionId,markerPath],
    {cwd:f.directory,env,windowsHide:true,stdio:['ignore','ignore','pipe']});
  let errors='';child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{errors+=chunk;});
  const exited=new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve({code,signal}));
  });
  let exit;
  try{exit=await Promise.race([exited,new Promise((_,reject)=>setTimeout(()=>reject(Error('worker did not reach model submit')),12000))]);}
  catch(error){if(child.exitCode===null)child.kill('SIGKILL');await exited;throw Error(error.message+' stderr='+errors);}
  const crash=JSON.parse(fs.readFileSync(markerPath,'utf8'));
  assert.equal(crash.pid,child.pid);
  assert.equal(crash.phase,'provider-submitted');
  assert.deepEqual(exit,{code:77,signal:null});

  const recovered=f.open(()=>{f.calls.push('unexpected replay');return result(response);});
  const api=apiFor(recovered,roleId);
  const status=api.status({submissionId});
  assert.deepEqual(status,{turnId:crash.taskId,submissionId,state:'unknown'});
  assert.deepEqual(api.read({turnId:crash.taskId}),{turnId:crash.taskId,state:'unknown',reply:none,draft:none});
  assert.equal(api.submit({submissionId,text:'合成崩溃后应保持待核对的回合。'}).reused,true);
  assert.deepEqual(f.calls,[]);
  assert.equal(recovered.db.db.prepare('SELECT count(*) n FROM messages WHERE role_id=? AND speaker=\'user\'').get(roleId).n,1);
  const interrupted=recovered.db.db.prepare('SELECT status,error_code FROM model_requests').get();
  assert.equal(interrupted.status,'interrupted');
  t.diagnostic(JSON.stringify({crashExitCode:exit.code,modelRequest:interrupted,turn:status,
    replyStatus:api.read({turnId:crash.taskId}).reply.status,userMessageCount:recovered.db.db.prepare("SELECT count(*) n FROM messages WHERE role_id=? AND speaker='user'").get(roleId).n,
    modelCallsAfterRestart:f.calls.length}));
});


test('unknown completion remains unknown across restart and never triggers another model request',async t=>{
  const f = fixture(t,{model:() => { throw new ModelCallError('MODEL_TRANSPORT_UNKNOWN','合成未知结果'); }});
  const id = await role(f.studio), api = apiFor(f.studio,id);
  const request = {submissionId:'unknown',text:'合成的未知结果。'};
  const ack = api.submit(request);
  await assert.rejects(f.studio.runner.pending.get(ack.turnId),{code:'MODEL_TRANSPORT_UNKNOWN'});
  assert.equal(api.status({}).state,'unknown');
  f.close();
  const reopened = f.open(() => assert.fail('unknown task was resubmitted'));
  const reopenedApi = apiFor(reopened,id);
  onlyReads(reopened,() => {
    assert.deepEqual(reopenedApi.submit(request),{...ack,state:'unknown',reused:true});
    assert.throws(() => reopenedApi.submit({...request,text:'不一样'}),{code:'SUBMISSION_CONFLICT'});
    assert.deepEqual(reopenedApi.read({turnId:ack.turnId}),{turnId:ack.turnId,state:'unknown',reply:none,draft:none});
  });
  await nextTick();
  assert.deepEqual(f.calls,[ack.turnId]);
});

test('unfinished local queue resumes through the existing startup path, not replay',async t => {
  const f = fixture(t), id = await role(f.studio), api = apiFor(f.studio,id);
  const request = {submissionId:'queued-before-close',text:'模拟受理后、调度前退出。'};
  f.studio.runner.schedule = () => { throw Error('synthetic scheduling interruption'); };
  const ack = api.submit(request);
  assert.equal(ack.state,'queued');
  assert.equal(f.calls.length,0);
  f.close();
  const reopened = f.open();
  const reopenedApi = apiFor(reopened,id);
  onlyReads(reopened,() => assert.deepEqual(reopenedApi.submit(request),{...ack,reused:true}));
  await nextTick();
  await finish(reopened,ack.turnId);
  assert.equal(reopenedApi.status({}).state,'completed');
  assert.deepEqual(f.calls,[ack.turnId]);
  assert.equal(reopened.db.history(id).filter(m => m.speaker==='user').length,1);
});

test('fresh desktop input takes priority over an in-flight contact and replay does not touch contact activity',async t => {
  let time = Date.parse('2026-11-07T02:00:00Z');
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  const {studio,calls} = fixture(t,{now:() => time,model:(input,s) => {
    const t = s.db.runtime.task(input.requestContext.taskId);
    if (JSON.parse(t.input_json).action !== 'contact_proposal') return result(response);
    started.resolve(t.id);
    return late.promise;
  }});
  const roleId = await role(studio), api = apiFor(studio,roleId);
  studio.saveBudget(MANUAL_RESOURCE_POLICY);
  studio.contacts.configure({roleId,expectedVersion:0,expectedConfigId:studio.db.publicModelConfig(roleId).id,
    expectedBudgetId:studio.db.runtime.budget.current().id,enabled:true,
    rules:{timeZone:'Asia/Shanghai',start:'10:00',end:'21:00',minIntervalMinutes:30,dailyLimit:2}});
  studio.contacts.start();
  time += 31*60000;
  const contact = studio.contacts.tick();
  try {
    const contactId = await started.promise;
    assert.equal(api.status({turnId:contactId}),null);
    const request = {submissionId:'real-user-input',text:'现在有一条合成用户消息。'};
    const manual = api.submit(request);
    await finish(studio,manual.turnId);
    await contact;
    const activity = studio.contacts.clock(roleId);
    time += 500;
    assert.equal(api.submit(request).reused,true);
    assert.deepEqual(studio.contacts.clock(roleId),activity);
    assert.equal(studio.contacts.events(roleId)[0].notification,'skipped');
    assert.equal(api.read({turnId:manual.turnId}).reply.text,response);
    assert.deepEqual(calls,[contactId,manual.turnId]);
  } finally {
    late.resolve(result('{"decision":"offer","text":"迟到的合成联系。"}'));
  }
  await nextTick();
  assert.equal(studio.db.history(roleId).filter(m => m.source==='contact-proposal').length,0);
});
