import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareReviewPaths, openReviewProfile} from '../desktop/review-profile.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {friendComplete, friendDemoSettings, FRIEND_DEMO_BASE, FRIEND_DEMO_ID} from '../desktop/friend-model.mjs';
import {IntegrationState} from '../desktop/integration-state.mjs';
import {RecallLab} from '../core/recall-lab.mjs';

const ok = value => {
  assert.equal(value.ok, true, value.error);
  return value.value;
};
const testKey = 'synthetic-key-for-friends';
const storage = {
  async isAsyncEncryptionAvailable() { return true; },
  async encryptStringAsync(value) { assert.equal(value, testKey); return Buffer.from('synthetic sealed'); },
  async decryptStringAsync(value) { assert.equal(value.toString(), 'synthetic sealed'); return {result: testKey}; },
};
const address = 'http://127.0.0.1:18671/v1';
const headers = {'Content-Type': 'application/json'};

function fixture(t, edition = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'conest-friends-test-'));
  const profileOptions = {friend: true, ...edition};
  const paths = prepareReviewPaths(base, profileOptions);
  const options = {storage, ...profileOptions, model:friendComplete, initialModel:friendDemoSettings};
  let current;
  const close = () => { current?.close(); current = null; };
  t.after(() => { close(); fs.rmSync(base, {recursive:true, force:true, maxRetries:3}); });
  const open = () => {
    close();
    current = openReviewProfile(paths, options);
    const {studio} = current;
    studio.recallLab = new RecallLab(studio.db);
    const invoke = createReviewDispatcher({studio, ...profileOptions, integration:new IntegrationState(studio,{coreHome:true})});
    const roleId = studio.family.record().members.find(member => member.key === 'fish').id;
    const room = 'desktop';
    const conversationId = studio.db.memory.scope(roleId, room).conversation.id;
    return {studio,invoke,roleId,scope:{roleId,conversationId,room}};
  };
  return {paths,base,open,close};
}

async function send(f, submissionId, text) {
  const accepted = ok(await f.invoke('review.turn.submit', {...f.scope, submissionId, text}));
  await f.studio.runner.pending.get(accepted.turnId);
  const result = ok(await f.invoke('review.turn.read', {...f.scope, turnId:accepted.turnId}));
  assert.equal(result.state, 'completed');
  assert.equal(result.reply.status, 'available');
  return result;
}

test('friends use a separate profile, reply offline, and retain the same story at restart', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('the demo should never use HTTP'));
  const f = fixture(t);
  assert.match(f.paths.library, /CoNestFriendTest[\\/]profile[\\/]library$/);
  const ordinary = prepareReviewPaths(f.base);
  assert.notEqual(f.paths.library, ordinary.library);
  assert.throws(() => openReviewProfile(f.paths,{storage}));
  const a = f.open();
  assert.equal(ok(await a.invoke('snapshot',{})).integration.friend,true);
  assert(a.studio.db.roles().every(role => a.studio.db.modelConfig(role.id).settings.model === FRIEND_DEMO_ID));
  assert.match((await send(a,'first-demo','你好。')).reply.text,/本机示例/);
  const work = ok(await a.invoke('story.start',{roleId:a.roleId,expectedStoryId:null,expectedVersion:0,allowMemory:false})).work;
  const first = await send(a,'first-draft','请写第一稿。');
  assert.equal(first.draft.version,1);
  const b = f.open();
  assert.deepEqual(a.scope,b.scope);
  assert.equal(b.studio.story.homeResume({}).storyId,work.id);
  assert.equal((await send(b,'second-draft','接着写。')).draft.version,2);
  const list = await b.invoke('model.list',{roleId:b.roleId,baseUrl:FRIEND_DEMO_BASE});
  assert.equal(list.code,'FRIEND_MODEL_LOCAL');
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

test('standalone opens its own library and reopens the original private conversation', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('the demo should never use HTTP'));
  const standalone = {standalone: true};
  const f = fixture(t, standalone);
  const sibling = prepareReviewPaths(f.base, {friend: true});
  assert.match(f.paths.library, /CoNest[\\/]profile[\\/]library$/);
  assert.notEqual(f.paths.library, sibling.library);
  assert.throws(() => openReviewProfile(sibling, {
    storage, friend: true, standalone: true, model: friendComplete, initialModel: friendDemoSettings,
  }), {code: 'REVIEW_PROFILE'});
  const first = f.open();
  const snapshot = ok(await first.invoke('snapshot', {}));
  assert.equal(snapshot.integration.standalone, true);
  const line = '出门的时候记得拿蓝色的伞。';
  const turn = await send(first, 'standalone-first', line);
  const source = first.studio.db.history(first.roleId).find(message => message.content === line);
  assert(source?.id);
  first.studio.saveMemory({roleId: first.roleId, room: 'desktop', sourceId: source.id, content: line});
  const second = f.open();
  assert.deepEqual(second.scope, first.scope);
  assert.equal(ok(await second.invoke('review.turn.read', {...second.scope, turnId: turn.turnId})).state, 'completed');
  const memory = second.studio.db.memories(second.roleId).find(item => item.content === line);
  assert(memory?.source_id);
  assert(second.studio.db.history(second.roleId).some(message => message.id === source.id && message.content === line));
  assert.equal(fs.existsSync(sibling.library), false);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('friend model saving and listing use only the configured address and bound key', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, args) => {
    assert(url.startsWith(address + '/'));
    assert.equal(args.headers.Authorization,'Bearer '+testKey);
    requests.push({url, body: args.body});
    return new Response(JSON.stringify(url.endsWith('/models') ? {data:[{id:'test-model'}]} : {
      choices:[{message:{content:'测试模型的回复。'}}],usage:{prompt_tokens:13,completion_tokens:6},model:'test-model',
    }),{headers});
  });
  const f = fixture(t), a = f.open();
  const old = await send(a,'demo-prior','这是合成历史。');
  const saved = ok(await a.invoke('model.save',{roleId:a.roleId,baseUrl:address,model:'test-model',key:testKey}));
  assert.equal(saved.hasCredential,true);
  assert.equal((await a.invoke('model.list',{roleId:a.roleId,baseUrl:'http://127.0.0.1:2/v1'})).code,'FRIEND_MODEL_ADDRESS');
  assert.equal((await a.invoke('model.save',{roleId:a.roleId,baseUrl:FRIEND_DEMO_BASE,model:'test-model'})).code,'FRIEND_MODEL_LOCAL');
  assert.deepEqual(ok(await a.invoke('model.list',{roleId:a.roleId,baseUrl:address})),{models:['test-model']});
  assert.equal((await send(a,'real-fixture','仍然在原私聊。')).reply.text,'测试模型的回复。');
  assert.equal(requests.length,2);
  assert.equal(requests[0].url,address+'/models');
  assert.equal(requests[1].url,address+'/chat/completions');
  assert.match(requests[1].body,/这是合成历史/);
  const reopened=f.open();
  assert.deepEqual(a.scope,reopened.scope);
  assert.equal(reopened.studio.db.modelConfig(a.roleId).settings.baseUrl,address);
  assert.match(ok(await reopened.invoke('review.turn.read',{...reopened.scope,turnId:old.turnId})).reply.text,/本机示例/);
  const reset=ok(await reopened.invoke('friend.demo.enable',{roleId:a.roleId}));
  assert.equal(reset.settings.model,FRIEND_DEMO_ID);
  assert.equal(reset.hasCredential,false);
  assert.match((await send(reopened,'demo-reset','回到本机。')).reply.text,/本机示例/);
  assert.equal(requests.length,2);
});

test('friend edition leaves the unused plugin and external channel commands closed', async t => {
  const f = fixture(t), a = f.open();
  for (const action of ['plugins.run','account.connect','web.fetch','bili.open','simulation.start']) {
    assert.equal((await a.invoke(action,{roleId:a.roleId})).code,'REVIEW_COMMAND');
  }
  ok(await a.invoke('safe.enter',{reason:'合成验证'}));
  const denied=await a.invoke('friend.demo.enable',{roleId:a.roleId});
  assert.equal(denied.code,'SAFE_MODE');
});
