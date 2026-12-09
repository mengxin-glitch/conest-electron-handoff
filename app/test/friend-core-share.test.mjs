import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareReviewPaths, openReviewProfile} from '../desktop/review-profile.mjs';
import {friendComplete, friendDemoSettings} from '../desktop/friend-model.mjs';
import {createFriendCoreShare} from '../desktop/friend-core-share.mjs';
import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {enterSafeMode, exitSafeMode} from '../core/safe-mode.mjs';
import {connectCoreShare} from '../local-ipc/core-share.mjs';
import {createCoreShareControl} from '../local-ipc/core-share-control.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'conest-friend-share-'));
  const profile = openReviewProfile(prepareReviewPaths(root, {friend: true}), {
    friend: true, model: friendComplete, initialModel: friendDemoSettings,
    storage: {get() { assert.fail('The demo never reads a real credential'); }},
  });
  const share = createFriendCoreShare(profile.studio);
  t.after(async () => {
    try { await share.close(); }
    finally { profile.close(); fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}); }
  });
  return {studio: profile.studio, share};
}

const inactive = {active: false, expiresAt: null};

test('friend share submits into the very same conversation as desktop, with one durable turn', async t => {
  const {studio, share} = fixture(t);
  assert.deepEqual(share.state(), inactive);
  assert.equal(share.scope.roleId, studio.family.record().members.find(m => m.key === 'fish').id);
  const privateId = studio.db.memory.scope(share.scope.roleId, 'desktop').conversation.id;
  assert.equal(privateId, share.scope.conversationId);
  const pairing = await share.open();
  const session = await connectCoreShare(pairing.pairing);
  t.after(() => session.close());
  assert.equal(share.state().active, true);
  assert.equal(Object.hasOwn(share.state(), 'pairing'), false);
  const text = '这条完全合成的来信只保存一次。';
  const request = {submissionId: 'friend-share-workspace-1', text};
  const accepted = await session.call('turn.submit', request);
  assert.equal(accepted.ok, true, accepted.error?.message);
  await studio.runner.pending.get(accepted.value.turnId);
  const desktop = createCoreTurnApi(studio, share.scope);
  const replay = desktop.submit(request);
  assert.equal(replay.reused, true);
  assert.equal(replay.turnId, accepted.value.turnId);
  const read = desktop.read({turnId: replay.turnId});
  assert.equal(read.state, 'completed');
  assert.match(read.reply.text, /^（本机示例）/);
  assert.equal(studio.db.history(share.scope.roleId, 'desktop').filter(item => item.content === text).length, 1);
  assert.equal(studio.db.db.prepare('SELECT count(*) AS n FROM model_requests').get().n, 1);
});

test('safe mode revokes connected clients and requires a fresh pairing when it ends', async t => {
  const {studio, share} = fixture(t);
  const prior = await share.open();
  const session = await connectCoreShare(prior.pairing);
  t.after(() => session.close());
  enterSafeMode(studio.db, '合成验收');
  studio.update();
  assert.deepEqual(share.state(), inactive);
  await assert.rejects(session.call('turn.status', {}), {code: 'SHARE_DISCONNECTED'});
  await assert.rejects(share.open(), {code: 'SAFE_MODE'});
  exitSafeMode(studio.db);
  studio.update();
  assert.deepEqual(share.state(), inactive);
  const reopened = await share.open();
  assert.notEqual(reopened.pairing, prior.pairing);
});

test('stop cancels a queued open without a pairing; newer opens can proceed', async t => {
  const control = createCoreShareControl({submit(){ assert.fail(); }, status(){return null;}, read(){return null;}});
  t.after(() => control.close());
  const justStarted = control.open();
  const rejected = assert.rejects(justStarted, {code: 'CORE_SHARE_CANCELLED'});
  assert.deepEqual(await control.stop(), inactive);
  await rejected;
  const accepted = await control.open();
  assert.equal(accepted.active, true);
  assert.match(accepted.pairing, /^v1\./);
});
