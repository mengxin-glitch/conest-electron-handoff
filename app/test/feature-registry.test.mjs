import assert from 'node:assert/strict';
import test from 'node:test';
import {FeatureRegistry, TURN_HOOK_NAMES, validateFeatureModule} from '../core/kernel/feature-registry.mjs';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {makeTestTempDir} from './test-temp.mjs';

test('validateFeatureModule and FeatureRegistry enforce strict module contracts', () => {
  assert.throws(() => validateFeatureModule(null), /必须是对象/);
  assert.throws(() => validateFeatureModule({id: 'Bad_Id'}), /id 无效/);
  assert.throws(() => validateFeatureModule({id: 'ok', enabledByDefault: 'yes'}), /布尔值/);
  assert.throws(() => validateFeatureModule({id: 'ok', migrations: {}}), /必须是数组/);
  assert.throws(() => validateFeatureModule({id: 'ok', turnHooks: {unknownHook: () => {}}}), /未知回合钩子/);
  assert.throws(() => validateFeatureModule({id: 'ok', turnHooks: {beforeTurn: 'nope'}}), /必须是函数/);

  const registry = new FeatureRegistry();
  registry.register({id: 'alpha', property: 'alphaSvc', createService: () => ({name: 'alpha'})});
  assert.throws(() => registry.register({id: 'alpha'}), /重复注册/);

  registry.register({
    id: 'beta',
    enabledByDefault: false,
    migrations: [{version: 2, sql: 'SELECT 2'}],
    backupTables: ['beta_a', 'shared'],
    createService: () => ({name: 'beta'}),
  });
  registry.register({
    id: 'gamma',
    migrations: [{version: 1, sql: 'SELECT 1'}],
    backupTables: ['shared', 'gamma_a'],
    onRestoreSanitize: ctx => ctx.sanitized.push('gamma'),
    taskHandlers: () => ({'gamma.job': () => 'ok'}),
    commands: svc => ({'gamma.ping': () => svc.pong}),
    createService: () => ({pong: true}),
  });

  const target = {};
  registry.mount({studio: target}, {target});
  assert.equal(registry.mounted, true);
  assert.throws(() => registry.mount({studio: target}), /不可重复挂载/);
  assert.throws(() => registry.register({id: 'late'}), /已完成挂载/);

  assert.equal(registry.isEnabled('alpha'), true);
  assert.equal(registry.isEnabled('beta'), false);
  assert.equal(registry.isEnabled('gamma'), true);
  assert.deepEqual(registry.capabilities(), {alpha: true, beta: false, gamma: true});
  assert.equal(target.alphaSvc.name, 'alpha');
  assert.equal(registry.service('beta'), null);
  assert.equal(registry.getTaskHandler('gamma.job')(), 'ok');
  assert.deepEqual(
    registry.collectMigrations().map(m => m.version),
    [1, 2]
  );
  assert.deepEqual(registry.collectBackupTables(), ['beta_a', 'shared', 'gamma_a']);
  assert.equal(registry.collectCommands()['gamma.ping'](), true);

  const restoreCtx = {sanitized: []};
  registry.runBackupRestoreHooks(restoreCtx);
  assert.deepEqual(restoreCtx.sanitized, ['gamma']);
});

test('FeatureRegistry enforces sync hook safety, conflict checks, and LIFO shutdown isolation', () => {
  const conflictTarget = {};
  const conflict = new FeatureRegistry([
    {id: 'one', property: 'dup', createService: () => 1},
    {id: 'two', property: 'dup', createService: () => 2},
  ]);
  assert.throws(() => conflict.mount({studio: conflictTarget}, {target: conflictTarget}), /兼容属性 dup/);

  const order = [];
  const registry = new FeatureRegistry([
    {
      id: 'first',
      turnHooks: {
        commitTurn: async () => {},
      },
      onShutdown: () => {
        order.push('first');
      },
    },
    {
      id: 'second',
      onShutdown: () => {
        order.push('second');
        throw new Error('cleanup boom');
      },
    },
    {
      id: 'third',
      onShutdown: () => {
        order.push('third');
      },
    },
  ]);
  registry.mount({});

  assert.throws(() => registry.runTurnHookSync('commitTurn', {}), /不允许返回 Promise/);
  const errors = registry.runShutdown();
  assert.deepEqual(order, ['third', 'second', 'first']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].featureId, 'second');
  assert.equal(TURN_HOOK_NAMES.includes('commitTurn'), true);
});

test('Studio mounts FeatureModule compatibility bindings and invokes turn lifecycle hooks end-to-end', async t => {
  const dir = makeTestTempDir('conest-feature-studio-');
  const vault = fakeVault();
  const seenPrompts = [];
  const trace = [];
  let shutdownCalled = false;

  const sampleFeature = {
    id: 'sample-slice',
    property: 'sampleSlice',
    createService(kernel, opts) {
      assert.ok(kernel.studio);
      assert.ok(kernel.db);
      return {tag: opts?.tag || 'default', seenActivity: 0};
    },
    turnHooks(service) {
      return {
        onUserActivity() {
          service.seenActivity++;
          trace.push('onUserActivity');
        },
        beforeTurn(ctx) {
          trace.push('beforeTurn');
          ctx.customTag = service.tag;
        },
        buildContext(ctx) {
          trace.push('buildContext');
          ctx.messages[0].content += `\n[slice:${ctx.customTag}]`;
        },
        beforeSubmit() {
          trace.push('beforeSubmit');
        },
        validateResponse(ctx) {
          trace.push('validateResponse');
          ctx.result.answer = `${ctx.result.answer} [${ctx.customTag}]`;
        },
        commitTurn() {
          trace.push('commitTurn');
        },
        afterTurn() {
          trace.push('afterTurn');
        },
      };
    },
    onSnapshot(service, snapshot) {
      snapshot.sampleSlice = {tag: service.tag, seenActivity: service.seenActivity};
    },
    onShutdown() {
      shutdownCalled = true;
    },
  };

  const studio = new Studio({
    directory: dir,
    vault,
    features: [sampleFeature],
    featureOptions: {'sample-slice': {tag: 'v1'}},
    model: async request => {
      seenPrompts.push(request.messages[0].content);
      return {answer: '你好世界', usage: {prompt_tokens: 10, completion_tokens: 5}};
    },
  });
  vault.bind(studio.db);
  t.after(() => {
    studio.shutdown();
    studio.db.close();
  });

  assert.equal(studio.sampleSlice.tag, 'v1');
  assert.equal(studio.features.isEnabled('sample-slice'), true);

  const role = studio.saveRole({name: '小鲸鱼'});
  await studio.saveModel({roleId: role.id, baseUrl: 'https://api.example.invalid/v1', model: 'mock', authMode: 'none'});
  const reply = await studio.chat({roleId: role.id, content: '测试回合钩子'});

  assert.equal(reply, '你好世界 [v1]');
  assert.match(seenPrompts[0], /\[slice:v1\]/);
  assert.deepEqual(trace, [
    'onUserActivity',
    'beforeTurn',
    'buildContext',
    'beforeSubmit',
    'validateResponse',
    'commitTurn',
    'afterTurn',
  ]);
  assert.deepEqual(studio.snapshot().sampleSlice, {tag: 'v1', seenActivity: 1});

  studio.shutdown();
  assert.equal(shutdownCalled, true);
});

test('failing beforeTurn hook aborts turn before invoking model adapter', async t => {
  const dir = makeTestTempDir('conest-feature-guard-');
  const vault = fakeVault();
  let modelCalls = 0;

  const guardFeature = {
    id: 'turn-guard',
    turnHooks: {
      beforeTurn() {
        throw Object.assign(new Error('自定义前置守卫拦截'), {code: 'FEATURE_GUARD_BLOCKED'});
      },
    },
  };

  const studio = new Studio({
    directory: dir,
    vault,
    features: [guardFeature],
    model: async () => {
      modelCalls++;
      return {answer: 'must not run', usage: {prompt_tokens: 1, completion_tokens: 1}};
    },
  });
  vault.bind(studio.db);
  t.after(() => {
    studio.shutdown();
    studio.db.close();
  });

  const role = studio.saveRole({name: '守卫角色'});
  await studio.saveModel({roleId: role.id, baseUrl: 'https://api.example.invalid/v1', model: 'mock', authMode: 'none'});

  await assert.rejects(
    studio.chat({roleId: role.id, content: '会被拦截'}),
    err => err.code === 'FEATURE_GUARD_BLOCKED' && err.message.includes('自定义前置守卫拦截')
  );
  assert.equal(modelCalls, 0);
});
