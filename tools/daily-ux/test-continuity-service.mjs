import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createContinuityService} from './continuity-service.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE scenes(id TEXT PRIMARY KEY, state TEXT, kind TEXT);
    CREATE TABLE conversations(id TEXT PRIMARY KEY, role_id TEXT, room TEXT, scene_id TEXT, channel TEXT, audience_verified INTEGER, route_json TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY, role_id TEXT, room TEXT, speaker TEXT, content TEXT, source TEXT, created INTEGER);
    CREATE TABLE content_sources(id TEXT PRIMARY KEY, kind TEXT, ref_id TEXT, role_id TEXT, conversation_id TEXT, status TEXT);
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO scenes VALUES ('s1','active','private'),('s2','active','private'),('s3','active','fiction'),('s4','active','private');
    CREATE INDEX messages_scope ON messages(role_id,room,created);
  `);
  const original = {roleId:'fish',room:'desktop',conversationId:'original'};
  const other = {roleId:'other',room:'desktop',conversationId:'other-id'};
  const alt = {roleId:'fish',room:'local:story',conversationId:'alt-id'};
  const qq = {roleId:'fish',room:'8:private:12345',conversationId:'qq-id'};
  const addScope = db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,1,?)');
  for (const [i, scope] of [original, other, alt, qq].entries()) {
    const local = scope !== qq;
    addScope.run(scope.conversationId, scope.roleId, scope.room, 's'+(i+1), local?'desktop':'qq-private',
      JSON.stringify({kind:local?'desktop':'qq-private',room:scope.room,owner:local?'human:local-owner':'human:qq:12345'}));
  }
  const insert = db.prepare("INSERT INTO messages VALUES (?,?,?,'user',?,?,?)");
  const add = (scope, id, content, date = 1000, source = 'desktop') => insert.run(id,scope.roleId,scope.room,content,source,date);
  for (let i=0; i<137; i++) {
    add(original, `m-${i}`, i < 36 ? `窗台信封 ABC%_ 第${i}条` : `庭院第${i}条`, i<130?1000:1001);
  }
  add(original,'internal','窗台信封 ABC%_ 原内部候选',1000,'memory-proposal');
  add(other,'other-turn','窗台信封 ABC%_ 另一角色',1001);
  add(alt,'alt-turn','窗台信封 ABC%_ 另一会话',1001);
  add(qq,'qq-turn','窗台信封 ABC%_ QQ 私聊',1001,'qq');
  db.exec("INSERT INTO content_sources VALUES ('source-1','message','m-1','fish','original','active'),('source-2','message','m-2','fish','original','needs_review')");
  let isolation = false, lockCalls = 0;
  const store = {
    db,
    now:()=>1200,
    setting(key, fallback = null) { const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row ? JSON.parse(row.value) : fallback; },
    setSetting(key, value) { db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); },
    memory: {readSourceForContext(role,room,id) { if (id !== 'source-1' || role !== 'fish' || room !== 'desktop') throw new Error('不可召回'); }},
    recoveryStatus:()=>({isolated:isolation}),
    executionLock:{assert(){lockCalls++;}},
  };
  return {db, original, other, alt, qq, store, add,
    service:createContinuityService({db:store}), isolate:()=>{isolation=true;}, lockCalls:()=>lockCalls};
}

test('同一时间戳的三个分页按插入顺序完整回看', t => {
  const {service, original}=fixture(t);
  const latest=service.page(original);
  const middle=service.page({...original,before:latest.older});
  const earliest=service.page({...original,before:middle.older});
  assert.deepEqual([earliest.messages.length,middle.messages.length,latest.messages.length],[17,60,60]);
  assert.equal(earliest.older,null);
  assert.deepEqual([...earliest.messages,...middle.messages,...latest.messages].map(m=>m.id), Array.from({length:137},(_,i)=>`m-${i}`));
  assert.equal(earliest.messages[1].recallState,'available');
  assert.equal(earliest.messages[2].recallState,'needs_review');
});

test('搜索按字面匹配，分页不会混入别的角色或会话，命中可定位上下文', t => {
  const {service,original,alt}=fixture(t);
  const result=service.search({...original,query:'abc%_'});
  const next=service.search({...original,query:'abc%_',before:result.older});
  assert.equal(result.results.length,24);
  assert.equal(next.results.length,12);
  assert.equal(next.older,null);
  assert.deepEqual([...result.results,...next.results].map(m=>m.id),Array.from({length:36},(_,i)=>`m-${35-i}`));
  assert.equal(service.search({...original,query:'%' }).results[0].id,'m-35');
  assert.match(result.results[0].snippet,/ABC%_/);
  assert.equal(service.search({...alt,query:'abc%_'}).results[0].id,'alt-turn');
  const around=service.around({...original,messageId:'m-26'});
  assert.equal(around.messages.length,41);
  assert.equal(around.messages[20].id,'m-26');
  assert.equal(around.older,'m-6');
  assert.equal(around.newer,'m-46');
});

test('明确的会话和房间范围，拒绝外来游标和内部提议 ID', t => {
  const {service,original,other,qq}=fixture(t);
  assert.throws(()=>service.page({...original,conversationId:other.conversationId}),/不属于/);
  assert.throws(()=>service.page({...original,before:'other-turn'}),/没有找到/);
  assert.throws(()=>service.search({...original,query:'窗台',before:'alt-turn'}),/没有找到/);
  assert.throws(()=>service.around({...original,messageId:'internal'}),/没有找到/);
  assert.throws(()=>service.page(qq),/不属于/);
  assert.throws(()=>service.search({...original,query:' ' }),/100/);
  assert.throws(()=>service.search({...original,query:'窗台',source:'desktop'}),/重新打开/);
});

test('草稿按实际会话 ID 保存、读取和清空，恢复副本只能读取', t => {
  const {service,store,original,other,alt,isolate,lockCalls}=fixture(t);
  assert.deepEqual(service.getDraft(original),{text:'',revision:null,editable:true});
  const main=service.putDraft({...original,text:'晚上再写一段\n这句还没发。'});
  assert.equal(service.putDraft({...original,text:main.text}).revision,main.revision);
  const side=service.putDraft({...alt,text:'另一个会话的字'});
  assert.notEqual(side.revision,main.revision);
  assert.equal(service.getDraft(other).text,'');
  assert.equal(createContinuityService({db:store}).getDraft(original).text,main.text);
  assert.throws(()=>service.putDraft({...original,text:'x'.repeat(10001)}),/10000/);
  assert.equal(service.putDraft({...alt,text:''}).revision,null);
  assert.equal(service.getDraft(original).revision,main.revision);
  isolate();
  assert.deepEqual(service.getDraft(original),{...main,editable:false});
  assert.throws(()=>service.putDraft({...original,text:'不会保存'}),/只供查看/);
  assert.equal(lockCalls(),4);
});

test('草稿与来信在同一事务消费，回滚与较新输入不会丢失', t => {
  const {db,service,original,alt,add}=fixture(t);
  const draft=service.putDraft({...original,text:'普通未发送消息'});
  const args={roleId:original.roleId,content:draft.text,draftRevision:draft.revision,draftConversationId:original.conversationId};
  const accepted={id:original.conversationId,room:original.room,role_id:original.roleId};
  assert.equal(service.prepareDraftConsumption({roleId:original.roleId},original.room),undefined);
  assert.throws(()=>service.prepareDraftConsumption({...args,content:'不是当前文字'},original.room),/已经变化/);
  assert.throws(()=>service.prepareDraftConsumption({...args,draftConversationId:alt.conversationId},original.room),/不属于/);
  const afterRegister=service.prepareDraftConsumption(args,original.room);
  assert.throws(()=>afterRegister(accepted),/不匹配/);
  db.exec('BEGIN IMMEDIATE');
  add(original,'after-send',draft.text);
  afterRegister(accepted);
  assert.equal(service.getDraft(original).revision,null);
  db.exec('ROLLBACK');
  assert.equal(service.getDraft(original).revision,draft.revision);
  assert.equal(db.prepare("SELECT 1 FROM messages WHERE id='after-send'").get(),undefined);
  const newlyTyped=service.putDraft({...original,text:'发送后另起一行'});
  db.exec('BEGIN IMMEDIATE');
  afterRegister(accepted);
  db.exec('COMMIT');
  assert.equal(service.getDraft(original).revision,newlyTyped.revision);
  const newArgs={...args,content:newlyTyped.text,draftRevision:newlyTyped.revision};
  const commit=service.prepareDraftConsumption(newArgs,original.room);
  db.exec('BEGIN IMMEDIATE');
  add(original,'after-send',newlyTyped.text);
  commit(accepted);
  db.exec('COMMIT');
  assert.equal(service.getDraft(original).text,'');
  assert.equal(db.prepare("SELECT content FROM messages WHERE id='after-send'").get().content,newlyTyped.text);
});
