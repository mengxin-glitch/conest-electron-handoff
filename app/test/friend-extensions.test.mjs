import assert from 'node:assert/strict';
import test from 'node:test';
import {prepareReviewPaths, openReviewProfile} from '../desktop/review-profile.mjs';
import {friendComplete, friendDemoSettings} from '../desktop/friend-model.mjs';
import {createFriendExtensions} from '../desktop/friend-extensions.mjs';
import {createPrivateVoice} from '../desktop/private-voice.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {IntegrationState} from '../desktop/integration-state.mjs';
import {connectCoreShare} from '../local-ipc/core-share.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const demoLine = '合成语音只留在输入框。';
const recognised = {text: demoLine, confidence: 0.93};
const countTurns = studio => studio.db.db.prepare('SELECT count(*) AS n FROM runtime_tasks').get().n;
const ok = result => { assert.equal(result.ok, true, result.error); return result.value; };

function fixture(t, {holdListening = false} = {}) {
  const root = makeTestTempDir('conest-extension-test-');
  const profile = openReviewProfile(prepareReviewPaths(root, {friend:true}), {
    friend:true, model:friendComplete, initialModel:friendDemoSettings,
  });
  const {studio} = profile;
  const calls = [];
  let lastListening;
  const extensions = createFriendExtensions({studio, voiceFactory({onChange}) {
    let current = {state:'idle', recognition:'unchecked', synthesis:'unchecked'};
    return {
      status: () => current,
      async probe() {
        calls.push('probe');
        current = {state:'idle', recognition:'available', synthesis:'available'};
        onChange();return current;
      },
      async listen() {
        calls.push('listen');
        if (!holdListening) return recognised;
        current = {...current, state:'listening'};
        const request = new Promise((resolve, reject) => { lastListening = {resolve, reject}; });
        onChange();return request;
      },
      async speak({text}) { calls.push({text});return current; },
      async stop() {
        calls.push('stop');
        current = {...current, state:'idle'};
        lastListening?.reject(Object.assign(Error('语音已停止'), {code:'VOICE_STOPPED'}));
        lastListening=null;
        onChange();return current;
      },
      async close() { calls.push('close'); },
    };
  }});
  const integration = new IntegrationState(studio,{coreHome:true});
  const invoke = createReviewDispatcher({studio, friend:true, integration, extensions});
  const base = createReviewDispatcher({studio, friend:true, integration});
  const {roleId, conversationId} = extensions.state().shareScope;
  const scope={roleId, conversationId};
  t.after(async () => {
    try { await extensions.close(); }
    finally { profile.close(); }
  });
  return {studio, invoke, base, extensions, calls, scope};
}

test('ordinary builds expose none of the extension commands, full voice starts idle and never auto submits', async t => {
  const {base,invoke,scope,studio,calls} = fixture(t);
  const ordinary = ok(await base('snapshot', {})).integration;
  assert(!Object.hasOwn(ordinary, 'extensions'));
  assert.equal(ordinary.workspaceCapabilities['voice-playback'], false);
  for (const action of ['friend.voice.enable','friend.voice.listen','core.share.open','private.voice.stop']) {
    assert.equal((await base(action,{})).code,'REVIEW_COMMAND');
  }
  const initial = ok(await invoke('snapshot',{})).integration.extensions;
  assert.equal(initial.voice.enabled,false);
  assert.equal(initial.share.active,false);
  assert(!Object.hasOwn(initial.share,'pairing'));
  assert.equal((await invoke('friend.voice.listen',scope)).code,'VOICE_DISABLED');
  assert.equal(ok(await invoke('friend.voice.enable',{})).enabled,true);
  assert.deepEqual(calls,['probe']);
  assert.equal((await invoke('friend.voice.listen',{roleId:scope.roleId,conversationId:scope.roleId})).code,'VOICE_SCOPE');
  assert.deepEqual(ok(await invoke('friend.voice.listen',scope)),recognised);
  assert.deepEqual(calls,['probe','listen']);
  assert.equal(countTurns(studio),0);
  assert.equal(ok(await invoke('friend.voice.disable',{})).enabled,false);
});

test('shared reply and speech use the same allowed original sources', async t => {
  const {invoke,scope,studio,calls} = fixture(t);
  assert.equal((await invoke('core.share.open',scope)).code,'EXTENSION_ARGUMENTS');
  const granted = ok(await invoke('core.share.open',{}));
  const client = await connectCoreShare(granted.pairing);
  t.after(() => client.close());
  const receipt = ok(await client.call('turn.submit',{submissionId:'friend-extensions-one',text: demoLine}));
  await studio.runner.pending.get(receipt.turnId);
  const persisted = ok(await invoke('review.turn.read',{...scope,room:'desktop',turnId:receipt.turnId}));
  assert.equal(persisted.state,'completed');assert.equal(persisted.reply.status,'available');
  ok(await invoke('friend.voice.enable',{}));
  const request = {...scope,messageId:persisted.reply.messageId};
  assert.equal((await invoke('friend.voice.speak',{...request,text:'未保存的正文'})).code,'EXTENSION_ARGUMENTS');
  ok(await invoke('friend.voice.speak',request));
  assert.equal(calls.at(-1).text,persisted.reply.text);
  const source = studio.db.db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(request.messageId);
  studio.db.memory.retractSource(scope.roleId,'desktop',source.id);
  const before = calls.length;
  assert.equal((await invoke('friend.voice.speak',request)).ok,false);
  assert.equal(calls.length,before);
  ok(await invoke('core.share.stop',{}));
  await assert.rejects(client.call('turn.status',{}),{code:'SHARE_DISCONNECTED'});
  assert.equal(countTurns(studio),1);
});

test('entering safe mode stops speech work and still allows owner stop actions', async t => {
  const {invoke,scope,studio,calls} = fixture(t,{holdListening:true});
  ok(await invoke('friend.voice.enable',{}));
  const incoming = invoke('friend.voice.listen',scope);
  ok(await invoke('safe.enter',{reason:'合成接入验收'}));
  assert.equal((await incoming).code,'VOICE_STOPPED');
  assert(calls.includes('stop'));
  assert.equal((await invoke('friend.voice.listen',scope)).code,'SAFE_MODE');
  assert.equal((await invoke('core.share.open',{})).code,'SAFE_MODE');
  ok(await invoke('friend.voice.stop',{}));
  assert.equal(ok(await invoke('friend.voice.disable',{})).enabled,false);
  assert.equal(countTurns(studio),0);
});

test('standard private playback stops for a new numbered turn and reads the saved reply', async t => {
  const {studio, scope} = fixture(t);
  let last, stops = 0;
  const spoken = [];
  const playback = createPrivateVoice({
    studio, playbackOnly: true,
    voiceFactory() {
      return {
        status: () => ({state: last ? 'speaking' : 'idle', recognition: 'unchecked', synthesis: 'available'}),
        speak({text}) {
          spoken.push(text);
          return new Promise((_resolve, reject) => { last = reject; });
        },
        async stop() {
          if (!last) return;
          stops++;
          last(Object.assign(Error('已停止'), {code: 'VOICE_STOPPED'}));
          last = null;
        },
        async close() { assert.equal(last, null); },
      };
    },
  });
  t.after(async () => {
    await playback.stopActive();
    await playback.close();
  });
  const invoke = createReviewDispatcher({
    studio,
    friend: true,
    standalone: true,
    privateVoice: playback,
  });
  assert.equal(ok(await invoke('snapshot', {})).integration.workspaceCapabilities['voice-playback'], true);
  const fullScope = {...scope, room: 'desktop'};
  const read = async (turn, scopeToRead = fullScope) => {
    await studio.runner.pending.get(turn.turnId);
    const result = ok(await invoke('turn.read', {...scopeToRead, turnId: turn.turnId}));
    assert.equal(result.state, 'completed');
    assert.equal(result.reply.status, 'available');
    return result.reply;
  };
  const input = {...fullScope, submissionId: 'scoped-voice-one', text: '陪我坐一会儿就好。', storyId: null};
  const turn = ok(await invoke('turn.submit', input));
  const reply = await read(turn);
  const request = {...scope, messageId: reply.messageId};
  assert.equal((await invoke('private.voice.speak', {...request, text: '外来的内容'})).code, 'EXTENSION_ARGUMENTS');
  const speaking = invoke('private.voice.speak', request);
  assert.deepEqual(spoken, [reply.text]);
  assert.equal((await invoke('private.voice.speak', request)).code, 'VOICE_BUSY');
  const otherRole = studio.family.record().members.find(member => member.id !== scope.roleId);
  const other = {
    roleId: otherRole.id,
    room: 'desktop',
    conversationId: studio.db.memory.scope(otherRole.id, 'desktop').conversation.id,
  };
  const otherTurn = ok(await invoke('turn.submit', {...input, ...other, submissionId: 'scoped-voice-other'}));
  assert.equal((await read(otherTurn, other)).text, '好，我在。');
  const reused = ok(await invoke('turn.submit', input));
  assert.equal(reused.reused, true);
  assert.equal(reused.turnId, turn.turnId);
  assert.equal(stops, 0);

  const accepted = ok(await invoke('turn.submit', {...input, submissionId: 'scoped-voice-two', text: '晚安，我先睡啦。'}));
  assert.equal(stops, 1);
  assert.equal((await speaking).code, 'VOICE_STOPPED');
  const next = await read(accepted);
  assert.equal(next.text, '晚安。');
  const nextRequest = {...scope, messageId: next.messageId};
  const replay = invoke('private.voice.speak', nextRequest);
  ok(await invoke('private.voice.stop', {}));
  assert.equal((await replay).code, 'VOICE_STOPPED');
  assert.equal(stops, 2);

  const interrupted = invoke('private.voice.speak', nextRequest);
  ok(await invoke('safe.enter', {reason: '合成朗读验收'}));
  assert.equal((await interrupted).code, 'VOICE_STOPPED');
  assert.equal((await invoke('private.voice.speak', nextRequest)).code, 'SAFE_MODE');
  ok(await invoke('private.voice.stop', {}));
  assert.equal(stops, 3);
  assert.deepEqual(spoken, [reply.text, next.text, next.text]);
  assert.equal(countTurns(studio), 3);
});

test('private playback is advertised only when its commands are mounted', async t => {
  const {studio, scope} = fixture(t);
  const options = {studio, friend: true, standalone: true};
  const unmounted = createReviewDispatcher(options);
  assert.equal(ok(await unmounted('snapshot', {})).integration.workspaceCapabilities['voice-playback'], false);
  assert.equal((await unmounted('private.voice.stop', {})).code, 'REVIEW_COMMAND');

  const privateVoice = createPrivateVoice({studio, playbackOnly: true});
  t.after(() => privateVoice.close());
  const mounted = createReviewDispatcher({...options, privateVoice});
  assert.equal(ok(await mounted('snapshot', {})).integration.workspaceCapabilities['voice-playback'], true);
  assert.equal((await mounted('friend.voice.listen', scope)).code, 'REVIEW_COMMAND');
  assert.equal((await mounted('friend.voice.stop', {})).code, 'REVIEW_COMMAND');
});
