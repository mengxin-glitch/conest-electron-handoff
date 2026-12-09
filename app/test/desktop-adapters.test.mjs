import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createAdapterRegistry, createUnavailableAdapter} from '../desktop/adapters/index.mjs';
import {createMediaAdapter} from '../desktop/adapters/media-adapter.mjs';
import {createRecallAdapter} from '../desktop/adapters/recall-adapter.mjs';
import {createVoiceAdapter} from '../desktop/adapters/voice-adapter.mjs';
import {createWorldAdapter} from '../desktop/adapters/world-adapter.mjs';
import {createQqAdapter} from '../desktop/adapters/qq-adapter.mjs';
import {Studio} from '../core/service.mjs';
import {enterSafeMode} from '../core/safe-mode.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {fakeVault} from './fake-vault.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const fixturesDir = fileURLToPath(new URL('./fixtures/media-cards/', import.meta.url));

test('createAdapterRegistry aggregates adapter health safely and isolates throwing adapters', async () => {
  const closed = [];
  const registry = createAdapterRegistry([
    createMediaAdapter(),
    createUnavailableAdapter('world', '未安装小屋世界'),
    {
      id: 'recall',
      health: () => ({available: false, status: 'degraded', detail: '已降级为概念召回'}),
      probe: async () => {},
      close: async () => {
        closed.push('recall');
      },
    },
    {
      id: 'broken',
      health() {
        throw new Error('health boom');
      },
      close: async () => {
        closed.push('broken');
      },
    },
  ]);

  const summary = registry.health();
  assert.deepEqual(summary.available, ['media']);
  assert.deepEqual(summary.degraded, ['recall']);
  assert.deepEqual(summary.unavailable, ['world', 'broken']);
  assert.equal(summary.adapters.broken.available, false);
  assert.match(summary.adapters.broken.detail, /health boom/);

  await registry.closeAll();
  assert.deepEqual(closed.sort(), ['broken', 'recall']);
});

test('media adapter decodes GIF storyboards via built-in sharp with zero external FFmpeg', async () => {
  const media = createMediaAdapter();
  const probed = await media.probe();
  assert.equal(probed.available, true);
  assert.equal(probed.status, 'available');
  assert.equal(probed.capabilities.gifStoryboard, 'builtin-sharp');
  assert.equal(probed.capabilities.ffmpegRequired, false);

  const gif = fs.readFileSync(path.join(fixturesDir, 'four-even.gif'));
  const prepared = await media.prepareImage(gif);
  assert.ok(prepared.url.startsWith('data:image/png;base64,'));
  assert.match(prepared.note, /全部4帧/);
});

test('recall, world, qq, and voice adapters degrade gracefully without external dependencies', async () => {
  const emptyDir = makeTestTempDir('conest-adapters-empty-');

  const recall = createRecallAdapter(emptyDir);
  assert.equal(recall.available, false);
  assert.equal(recall.health().status, 'degraded');
  assert.equal(recall.health().capabilities.conceptFallback, true);
  assert.equal((await recall.score('测试', [{id: '1', version: 1, content: '测试'}])).size, 0);
  await recall.close();

  const world = createWorldAdapter(null, {resourcesPath: emptyDir, profileDirectory: emptyDir});
  assert.equal(world.available, false);
  assert.equal(world.health().status, 'unavailable');
  assert.deepEqual(world.status(), {available: false, running: false});
  await assert.rejects(world.start(), {code: 'WORLD_UNAVAILABLE'});
  await world.close();

  const qq = createQqAdapter(null, {
    qqFactory: () => {
      throw new Error('no studio');
    },
  });
  assert.equal(qq.available, false);
  assert.equal(qq.health().status, 'unavailable');
  await assert.rejects(qq.connect(), {code: 'FRIEND_QQ_UNCONFIGURED'});
  await qq.close();

  const offlineVoice = createVoiceAdapter({platform: 'linux'});
  assert.equal(offlineVoice.available, false);
  assert.equal(offlineVoice.health().status, 'unavailable');
  await assert.rejects(offlineVoice.listen(), {code: 'VOICE_UNAVAILABLE'});
  await offlineVoice.close();
});

test('voice adapter coalesces concurrent probe calls into a single worker invocation', async () => {
  let probeCalls = 0;
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const voice = createVoiceAdapter({
    voiceFactory: () => ({
      status: () => ({
        state: 'idle',
        recognition: probeCalls > 0 ? 'available' : 'unchecked',
        synthesis: probeCalls > 0 ? 'available' : 'unchecked',
        recognitionLocale: probeCalls > 0 ? 'zh-CN' : null,
        synthesisLocale: probeCalls > 0 ? 'zh-CN' : null,
      }),
      async probe() {
        probeCalls++;
        await gate;
        return {
          state: 'idle',
          recognition: 'available',
          synthesis: 'available',
          recognitionLocale: 'zh-CN',
          synthesisLocale: 'zh-CN',
        };
      },
      listen: async () => ({text: 'ok', confidence: 0.9}),
      speak: async () => ({}),
      stop: async () => ({}),
      close: async () => ({}),
    }),
  });

  assert.equal(voice.health().status, 'unchecked');
  const p1 = voice.probe();
  const p2 = voice.probe();
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(probeCalls, 1);
  assert.deepEqual(r1, r2);
  assert.equal(voice.health().status, 'available');
  assert.equal(voice.available, true);
});

test('review dispatcher exposes adapters.health in snapshot and allows read-only query in safe mode', async t => {
  const dir = makeTestTempDir('conest-adapters-ipc-');
  const vault = fakeVault();
  const studio = new Studio({
    directory: path.join(dir, 'library'),
    vault,
    autoEnrollNewWithdrawals: true,
    connectorFactory() {
      assert.fail('no QQ in synthetic test');
    },
  });
  vault.bind(studio.db);
  t.after(() => {
    studio.shutdown();
    studio.db.close();
    studio.db.executionLock.close();
  });

  const adapters = createAdapterRegistry([
    createMediaAdapter(),
    createRecallAdapter(dir),
    createWorldAdapter(studio, {resourcesPath: dir, profileDirectory: dir}),
  ]);
  const dispatch = createReviewDispatcher({
    studio,
    window: null,
    dialog: null,
    integration: {view: () => ({}), appearance: () => ({whale: false})},
    adapters,
  });

  const snap = await dispatch('snapshot', {});
  assert.equal(snap.ok, true, JSON.stringify(snap));
  assert.deepEqual(snap.value.integration.adapters.available, ['media']);
  assert.deepEqual(snap.value.integration.adapters.degraded, ['recall']);
  assert.deepEqual(snap.value.integration.adapters.unavailable, ['world']);

  enterSafeMode(studio.db, '适配器健康只读测试');
  const health = await dispatch('adapters.health', {});
  assert.equal(health.ok, true, JSON.stringify(health));
  assert.equal(health.value.adapters.media.available, true);
});
