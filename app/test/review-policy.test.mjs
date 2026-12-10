import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {createBackup} from '../core/backup.mjs';
import {createCoreLife, createLifeReads} from '../core/life-service.mjs';
import {resolveHostProfile} from '../desktop/host-profile.mjs';
import {prepareReviewPaths, openReviewProfile} from '../desktop/review-profile.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {openRegisteredReviewRestore, registerReviewRestore} from '../desktop/review-recovery.mjs';
import {IntegrationState} from '../desktop/integration-state.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const fixtureKey = 'local-synthetic-review-key';
const storage = {
  async isAsyncEncryptionAvailable() {
    return true;
  },
  async encryptStringAsync(value) {
    assert.equal(value, fixtureKey);
    return Buffer.from('synthetic sealed credential');
  },
  async decryptStringAsync(bytes) {
    assert.equal(bytes.toString(), 'synthetic sealed credential');
    return {result: fixtureKey};
  },
};

function fixture(t) {
  const sandbox = makeTestTempDir('conest-review-policy-');
  const local = openReviewProfile(prepareReviewPaths(sandbox), {
    storage,
    async model({messages}) {
      assert.ok(messages.some(message => message.role === 'user'));
      return {answer: '独立测试的合成回执。', usage: {prompt_tokens: 10, completion_tokens: 8}};
    },
  });
  t.after(() => local.close());
  const {studio} = local;
  const invoke = createReviewDispatcher({studio, integration: new IntegrationState(studio)});
  const roleId = studio.family.record().members.find(member => member.key === 'fish').id;
  const model = {roleId, model: 'synthetic-review', authMode: 'bearer', provider: 'review-test'};
  return {studio, invoke, roleId, model, sandbox};
}

function success(response) {
  assert.equal(response.ok, true, response.error);
  return response.value;
}

test('standalone can page, search and locate its own private history alongside scoped drafts', async t => {
  const {studio, roleId} = fixture(t);
  const desktop = {roleId, room: 'desktop'};
  const {conversation} = studio.db.memory.scope(roleId, desktop.room);
  const scope = {...desktop, conversationId: conversation.id};
  const options = {studio, integration: new IntegrationState(studio), standalone: true, friend: true};
  const invoke = createReviewDispatcher(options);
  const text = '重开前编辑的合成草稿。';
  const saved = success(await invoke('private.draft.put', {...scope, text}));
  assert.equal(saved.text, text);
  assert.ok(saved.revision);

  const reopened = createReviewDispatcher(options);
  assert.deepEqual(success(await reopened('private.draft.get', scope)), saved);
  assert.equal((await reopened('private.draft.get', {...scope, roleId: 'wrong-role'})).code, 'PRIVATE_SCOPE');
  const firstText = '合成原话：蓝铜书签在北门寄存柜里。';
  const firstId = studio.db.addMessage(roleId, 'desktop', 'user', firstText);
  const foreign = studio.db.memory.createLocal(roleId, {name: '另一个私聊'});
  const otherId = studio.db.addMessage(roleId, foreign.room, 'user', '另一个私聊的蓝铜书签。');
  for (let index = 0; index < 65; index++) studio.db.addMessage(roleId, 'desktop', 'user', `近况 ${index}`);
  const page = success(await reopened('private.history.page', scope));
  assert.equal(page.messages.length, 60);
  const older = success(await reopened('private.history.page', {...scope, before: page.older}));
  assert.equal(older.messages[0].id, firstId);
  assert.equal(older.older, null);
  const found = success(await reopened('private.history.search', {...scope, query: '蓝铜书签'}));
  assert.deepEqual(
    found.results.map(row => row.id),
    [firstId]
  );
  const located = success(await reopened('private.history.around', {...scope, messageId: firstId}));
  assert.equal(located.messages[0].content, firstText);
  assert.equal((await reopened('private.history.page', {...scope, before: otherId})).code, 'PRIVATE_HISTORY_CURSOR');
  assert.equal((await reopened('private.history.recap', scope)).code, 'REVIEW_COMMAND');
  await reopened('safe.enter', {reason: '合成草稿回归'});
  assert.equal((await reopened('private.draft.put', {...scope, text: '安全模式阻止的写入'})).code, 'SAFE_MODE');
  assert.equal(success(await reopened('private.draft.get', scope)).text, text);
  assert.equal(success(await reopened('private.history.search', {...scope, query: '蓝铜书签'})).results.length, 1);
});

test('the standalone startup preference persists only a verified active private scope', async t => {
  const {studio, roleId} = fixture(t);
  const options = {studio, integration: new IntegrationState(studio), standalone: true, friend: true};
  const invoke = createReviewDispatcher(options);
  const topic = studio.db.memory.createLocal(roleId, {name: '合成私聊'});
  const scope = {roleId, room: topic.room, conversationId: topic.id};
  assert.equal(success(await invoke('private.resume.get', {})), null);
  assert.deepEqual(success(await invoke('private.resume.put', {scope})), {scope});
  const reopened = createReviewDispatcher(options);
  assert.deepEqual(success(await reopened('private.resume.get', {})), {scope});
  assert.equal((await reopened('private.resume.put', {scope: {...scope, room: 'desktop'}})).code, 'PRIVATE_SCOPE');
  assert.equal(
    (await reopened('private.resume.put', {scope: {...scope, text: '此处只接受会话范围'}})).code,
    'PRIVATE_SCOPE'
  );
  const fiction = studio.db.memory.createLocal(roleId, {name: '虚构记录', kind: 'fiction'});
  assert.equal(
    (await reopened('private.resume.put', {scope: {roleId, room: fiction.room, conversationId: fiction.id}})).code,
    'PRIVATE_SCOPE'
  );
  assert.deepEqual(success(await reopened('private.resume.get', {})), {scope});

  const limited = createReviewDispatcher({...options, originalBinding: {roleId, conversationId: topic.id}});
  assert.equal((await limited('private.resume.get', {})).code, 'ORIGINAL_TRIAL_COMMAND');
  assert.deepEqual(success(await reopened('private.resume.put', {scope: null})), {scope: null});
  assert.deepEqual(success(await reopened('private.resume.get', {})), {scope: null});
  success(await reopened('private.resume.put', {scope}));
  success(await reopened('safe.enter', {reason: '核对启动位置安全模式'}));
  assert.deepEqual(success(await reopened('private.resume.get', {})), {scope: null});
  assert.equal((await reopened('private.resume.put', {scope: null})).code, 'SAFE_MODE');
  success(await reopened('safe.exit', {}));
  assert.deepEqual(success(await reopened('private.resume.get', {})), {scope});
  success(await reopened('conversation.update', {roleId, sceneId: topic.scene_id, state: 'closed'}));
  assert.deepEqual(success(await reopened('private.resume.get', {})), {scope: null});
});

test('the review facade keeps a saved key at its configured model endpoint', async t => {
  const {studio, invoke, roleId, model} = fixture(t);
  const first = success(
    await invoke('model.save', {...model, baseUrl: 'https://first.review.invalid/v1', key: fixtureKey})
  );
  assert.equal(first.hasCredential, true);
  assert.equal(Object.hasOwn(first, 'credentialRef'), false);
  const firstRef = studio.db.modelConfig(roleId).credentialRef;
  assert.ok(firstRef);
  const same = success(
    await invoke('model.save', {
      ...model,
      baseUrl: 'https://first.review.invalid/v1/chat/completions',
      model: 'other-review-model',
    })
  );
  assert.equal(same.hasCredential, true);
  assert.equal(studio.db.modelConfig(roleId).credentialRef, firstRef);
  const changed = success(await invoke('model.save', {...model, baseUrl: 'https://second.review.invalid/v1'}));
  assert.equal(changed.status, 'needs_credentials');
  assert.equal(changed.hasCredential, false);
  assert.equal(studio.db.modelConfig(roleId).credentialRef, null);
  const explicit = success(
    await invoke('model.save', {...model, baseUrl: 'https://third.review.invalid/v1', key: fixtureKey})
  );
  assert.equal(explicit.hasCredential, true);
  assert.notEqual(studio.db.modelConfig(roleId).credentialRef, firstRef);
  assert.equal(JSON.stringify(await invoke('snapshot', {})).includes(fixtureKey), false);
});

test('standalone can discover a local keyless model before replacing the demonstration', async t => {
  const {studio, roleId} = fixture(t);
  const integration = new IntegrationState(studio);
  const invoke = createReviewDispatcher({studio, integration, friend: true, standalone: true});
  const demo = success(await invoke('friend.demo.enable', {roleId}));
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({data: [{id: 'synthetic-local-model'}]})
  );
  const baseUrl = 'http://127.0.0.1:38471/v1';
  const args = {roleId, baseUrl, authMode: 'none'};

  assert.deepEqual(success(await invoke('model.list', args)), {models: ['synthetic-local-model']});
  assert.equal(studio.db.modelConfig(roleId).id, demo.id);
  assert.equal(request.mock.calls[0].arguments[0], baseUrl + '/models');
  assert.equal(request.mock.calls[0].arguments[1].headers.Authorization, undefined);
  assert.equal(request.mock.calls[0].arguments[1].redirect, 'error');

  for (const blocked of [
    {...args, baseUrl: 'https://unsaved.example.invalid/v1'},
    {...args, baseUrl: 'http://127.0.0.1:38471/unrelated'},
    {...args, baseUrl: 'http://127.0.0.1:9/v1'},
    {...args, authMode: 'bearer', key: fixtureKey},
    {...args, key: fixtureKey},
  ]) {
    assert.equal((await invoke('model.list', blocked)).ok, false);
  }
  const originalBinding = {roleId, conversationId: 'original-private-room', storyId: 'original-story'};
  const original = createReviewDispatcher({studio, integration, friend: true, standalone: true, originalBinding});
  assert.equal((await original('model.list', args)).code, 'ORIGINAL_TRIAL_COMMAND');
  assert.equal(success(await invoke('safe.enter', {reason: '合成测试'})).active, true);
  assert.equal((await invoke('model.list', args)).code, 'SAFE_MODE');
  assert.equal(request.mock.callCount(), 1);
});

test('the review facade routes text turns only through their verified personal conversation', async t => {
  const {studio, invoke, roleId, model} = fixture(t);
  success(await invoke('model.save', {...model, baseUrl: 'http://127.0.0.1:38471/v1', authMode: 'none'}));
  const room = 'desktop';
  const first = success(await invoke('history', {roleId, room}));
  const scope = {roleId, room, conversationId: first.conversation.id};
  assert.equal(first.messages.length, 0);
  assert.equal(first.conversation.kind, 'private');
  assert.equal(first.conversation.verifiedAudience, true);
  const input = {...scope, submissionId: 'review-text-once', text: '这封测试来信只保存一次。'};
  assert.equal(
    (await invoke('review.turn.submit', {...input, conversationId: 'other-private-chat'})).code,
    'TURN_SCOPE'
  );
  const a = success(await invoke('review.turn.submit', input));
  const b = success(await invoke('review.turn.submit', input));
  assert.equal(a.turnId, b.turnId);
  assert.equal(b.reused, true);
  assert.equal((await invoke('review.turn.submit', {...input, text: '另一个正文'})).code, 'SUBMISSION_CONFLICT');
  await studio.runner.pending.get(a.turnId);
  const result = success(await invoke('review.turn.read', {...scope, turnId: a.turnId}));
  assert.equal(result.state, 'completed');
  assert.equal(result.reply.text, '独立测试的合成回执。');
  assert.equal(success(await invoke('history', {roleId, room})).messages.length, 2);
  assert.equal(studio.db.db.prepare('SELECT count(*) n FROM model_requests').get().n, 1);
  assert.equal((await invoke('family.mode', {mode: 'preview'})).code, 'REVIEW_COMMAND');
  assert.equal(success(await invoke('family.view', {mode: 'preview'})).mode, 'model');
  assert.equal((await invoke('account.connect', {})).code, 'REVIEW_COMMAND');
  assert.equal((await invoke('runtime.budget', {policy: {automatic: true}})).code, 'REVIEW_ARGUMENTS');
});

test('the standalone workspace advertises only features its command policy exposes', async t => {
  const {studio, roleId} = fixture(t);
  const integration = new IntegrationState(studio);
  const invoke = createReviewDispatcher({studio, integration, friend: true, standalone: true});
  const snapshot = success(await invoke('snapshot', {}));
  assert.equal(snapshot.capabilities.bili, true);
  const available = snapshot.integration.workspaceCapabilities;
  for (const feature of ['bili', 'web-study', 'qq-onebot']) {
    assert.equal(available[feature], false, feature);
  }
  assert.equal(available['proactive-contact'], true);
  for (const feature of ['groups', 'group-edit', 'family-chat', 'model-config', 'local-model-demo']) {
    assert.equal(available[feature], true, feature);
  }
  assert.equal((await invoke('bili.status', {roleId})).code, 'REVIEW_COMMAND');
  assert.equal((await invoke('web.list', {roleId, room: 'desktop'})).code, 'REVIEW_COMMAND');
  assert.equal(success(await invoke('contact.status', {roleId})).policy.enabled, false);
  assert.equal((await invoke('contact.review', {roleId, id: 'missing', decision: 'ignored'})).code, 'CONTACT_MISSING');
  const rehearsal = createReviewDispatcher({studio, integration});
  assert.equal((await rehearsal('contact.status', {roleId})).code, 'REVIEW_COMMAND');
  assert.equal((await invoke('contact.status', {roleId, room: 'private:another'})).code, 'CONTACT_ARGUMENTS');

  const daily = createReviewDispatcher({studio, integration, friend: true, standalone: true, daily: true});
  const dailyContact = success(await daily('contact.status', {roleId}));
  assert.equal(dailyContact.policy.enabled, false);
  assert.equal(success(await daily('snapshot', {})).integration.workspaceCapabilities['proactive-contact'], true);
  assert.equal((await daily('contact.budget', {roleId, expectedBudgetId: null})).ok, true);
  assert.equal(studio.db.runtime.budget.current().config.automatic, false);

  const roleBefore = snapshot.roles.find(role => role.id === roleId);
  const demo = success(await invoke('friend.demo.enable', {roleId}));
  assert.equal(demo.hasCredential, false);
  const roleAfter = success(await invoke('snapshot', {})).roles.find(role => role.id === roleId);
  assert.equal(roleAfter.id, roleBefore.id);
  assert.equal(roleAfter.persona, roleBefore.persona);
  assert.equal(roleAfter.modelConfig.localDemo, true);

  const originalBinding = {roleId, conversationId: 'bound-conversation', storyId: 'bound-story', draftCount: 1};
  const origin = createReviewDispatcher({studio, integration, friend: true, standalone: true, originalBinding});
  const original = success(await origin('snapshot', {})).integration.workspaceCapabilities;
  assert.equal(original.groups, true);
  assert.equal(original['group-edit'], false);
  assert.equal(original['family-chat'], false);
  assert.equal(original['model-config'], false);
  assert.equal(original['local-model-demo'], false);
  assert.equal(original['proactive-contact'], false);
  assert.equal((await origin('contact.status', {roleId})).code, 'ORIGINAL_TRIAL_COMMAND');
  assert.equal(
    (await origin('contact.review', {roleId, id: 'out-of-scope', decision: 'seen'})).code,
    'ORIGINAL_TRIAL_COMMAND'
  );

  const dailyOrigin = createReviewDispatcher({studio, integration, friend: true, standalone: true, daily: true});
  const contact = success(await dailyOrigin('contact.status', {roleId}));
  assert.equal(contact.policy.enabled, false);
  assert.equal(success(await dailyOrigin('snapshot', {})).integration.workspaceCapabilities['proactive-contact'], true);
  assert.equal((await dailyOrigin('contact.budget', {roleId, expectedBudgetId: null})).code, 'CONTACT_BUDGET_EXISTS');
  assert.equal(studio.db.runtime.budget.current().config.automatic, false);
});

test('safe mode protects direct review facade operations and retains bounded reads', async t => {
  const {studio, roleId, model} = fixture(t);
  const integration = new IntegrationState(studio);
  const direct = [];
  const invoke = createReviewDispatcher({
    studio,
    integration,
    homeAway: {
      status: () => ({revision: 8}),
      invoke(action) {
        direct.push(action);
        return {records: []};
      },
    },
    pets: {
      status: () => ({open: false}),
      close() {
        direct.push('pets.close');
        return {open: false};
      },
    },
    dialog: {showOpenDialog: async () => ({canceled: true})},
  });
  await invoke('model.save', {...model, baseUrl: 'https://review.invalid/v1', authMode: 'none'});
  const scope = {roleId, room: 'desktop', conversationId: success(await invoke('history', {roleId})).conversation.id};
  const turn = success(
    await invoke('review.turn.submit', {...scope, submissionId: 'before-safe-mode', text: '合成来信'})
  );
  await studio.runner.pending.get(turn.turnId);
  assert.equal(success(await invoke('safe.enter', {reason: '合成测试'})).active, true);
  for (const [action, args] of [
    ['integration.move', {roleId, location: '女儿房'}],
    ['integration.appearance', {whale: true}],
    ['home.away.leave', {}],
    ['home.away.return', {}],
    ['pets.open', {}],
    ['review.turn.submit', {...scope, submissionId: 'blocked-safe-mode', text: '不应提交'}],
    ['group.intro.preview', {}],
    ['maintenance.restore', {}],
  ])
    assert.equal((await invoke(action, args)).code, 'SAFE_MODE', action);
  assert.deepEqual(direct, []);
  assert.equal(success(await invoke('integration.view', {})).revision, 0);
  assert.equal(success(await invoke('snapshot', {})).safe.active, true);
  assert.equal(success(await invoke('review.turn.status', {...scope, turnId: turn.turnId})).state, 'completed');
  assert.equal(success(await invoke('review.turn.read', {...scope, turnId: turn.turnId})).reply.status, 'available');
  assert.deepEqual(success(await invoke('home.away.read', {})), {records: []});
  assert.equal(success(await invoke('pets.close', {})).open, false);
  assert.deepEqual(success(await invoke('review.backup.open', {})), {cancelled: true});
  assert.deepEqual(direct, ['home.away.read', 'pets.close']);
  assert.equal(studio.db.db.prepare('SELECT count(*) n FROM model_requests').get().n, 1);
  assert.equal(success(await invoke('safe.exit', {})).active, false);
  assert.equal(success(await invoke('integration.move', {roleId, location: '女儿房'})).revision, 1);
});

test('the safety panel can reopen the latest registered recovery without a picker', async t => {
  const {studio, sandbox, roleId} = fixture(t);
  const backups = path.join(sandbox, 'backups');
  const restores = path.join(sandbox, 'restores');
  fs.mkdirSync(restores);
  studio.db.addMessage(roleId, 'desktop', 'user', '仅用于查阅的合成原话。');
  await createBackup(studio.db.directory, backups);
  const opened = [];
  let pickerCalls = 0;
  const options = {
    studio,
    integration: new IntegrationState(studio),
    registerRestore: directory => registerReviewRestore(studio, directory),
    openRestore(file) {
      const view = openRegisteredReviewRestore(studio, file);
      try {
        opened.push(success(view.invoke('recovery.status')));
        assert.equal(view.invoke('chat.send', {roleId, content: '不应写入。'}).code, 'REVIEW_RECOVERY_ACTION');
        for (const action of ['life.today.view', 'life.journey.view'])
          assert.equal(view.invoke(action, {roleId}).code, 'REVIEW_RECOVERY_ACTION', action);
      } finally {
        view.close();
      }
    },
    dialog: {
      async showOpenDialog(_window, choice) {
        pickerCalls++;
        if (choice.properties.includes('openDirectory')) return {filePaths: [restores]};
        return {filePaths: [path.join(backups, 'manifest.json')]};
      },
    },
  };
  const invoke = createReviewDispatcher(options);
  assert.equal(success(await invoke('maintenance.status', {})).latestRestore, null);
  const earlier = success(await invoke('maintenance.restore', {}));
  const first = success(await invoke('maintenance.status', {})).latestRestore;
  const later = success(await invoke('maintenance.restore', {}));
  assert.notEqual(earlier.directory, later.directory);

  const reopened = createReviewDispatcher(options);
  const latest = success(await reopened('maintenance.status', {})).latestRestore;
  const report = JSON.parse(fs.readFileSync(path.join(later.directory, 'restore-report.json'), 'utf8'));
  assert.deepEqual(latest, {restoreId: report.isolation.restoreId, restoredAt: report.restoredAt});
  assert.notEqual(latest.restoreId, first.restoreId);
  assert.deepEqual(success(await reopened('review.backup.open', {restoreId: latest.restoreId})), {opened: true});
  assert.equal(opened[0].restoreId, latest.restoreId);
  assert.equal(opened[0].readOnly, true);
  assert.equal((await reopened('review.backup.open', {restoreId: randomUUID()})).code, 'REVIEW_RESTORE_UNREGISTERED');
  assert.equal(
    (await reopened('review.backup.open', {restoreId: latest.restoreId, file: later.directory})).code,
    'REVIEW_ARGUMENTS'
  );
  assert.equal(
    (await reopened('review.backup.open', {restoreId: later.directory})).code,
    'REVIEW_RESTORE_UNREGISTERED'
  );
  assert.equal(pickerCalls, 4);
  const original = createReviewDispatcher({
    ...options,
    originalBinding: {roleId, conversationId: 'original-private-room', storyId: 'original-story'},
  });
  assert.equal(success(await original('maintenance.status', {})).latestRestore, undefined);
  assert.equal((await original('review.backup.open', {restoreId: latest.restoreId})).code, 'ORIGINAL_TRIAL_COMMAND');
  assert.equal(success(await reopened('safe.enter', {reason: '合成测试'})).active, true);
  assert.deepEqual(success(await reopened('review.backup.open', {restoreId: latest.restoreId})), {opened: true});
  fs.appendFileSync(path.join(later.directory, 'restore-report.json'), '\n');
  assert.equal((await reopened('review.backup.open', {restoreId: latest.restoreId})).code, 'REVIEW_RESTORE_CHANGED');
  assert.equal(opened.length, 2);
});

const lifeEditions = ['conest-standalone', 'conest-daily-candidate', 'conest-core-initial'];

test('三档宿主共用同一份只读生活视图，今天不被每类 6 条截断，写服务仍只在核心档', async t => {
  const {studio, roleId} = fixture(t);
  const integration = new IntegrationState(studio);
  const dayTexts = Array.from({length: 8}, (_unused, index) => `今天在原私聊里的第 ${index + 1} 句。`);
  for (const text of dayTexts) studio.db.addMessage(roleId, 'desktop', 'user', text);
  const homeAway = {
    status: () => ({active: null, recent: []}),
    recentActivity: () => null,
    invoke: () => {
      throw Error('只读视图不应操作离家访问。');
    },
  };
  // 与 standard-host 相同的挂载规则：可写生活服务只留在核心档，其余档位只挂共享只读视图。
  function host(packageName, extra = {}) {
    const {capabilities} = resolveHostProfile({packageName});
    if (capabilities.coreEdition) studio.coreLife = createCoreLife(studio, homeAway);
    else if (capabilities.lifeViews) studio.lifeReads = createLifeReads(studio, homeAway);
    return createReviewDispatcher({
      studio,
      integration,
      homeAway,
      friend: capabilities.friend,
      standalone: capabilities.standalone,
      daily: capabilities.daily,
      coreEdition: capabilities.coreEdition,
      ...extra,
    });
  }
  const texts = items => items.map(item => item.text).sort();

  for (const packageName of lifeEditions) {
    const invoke = host(packageName);
    assert.equal(
      success(await invoke('snapshot', {})).integration.workspaceCapabilities['life-overview'],
      true,
      packageName
    );
    const today = success(await invoke('life.today.view', {roleId}));
    assert.equal(today.reason, null, packageName);
    assert.equal(today.items.length, 8, packageName);
    assert.deepEqual(texts(today.items), [...dayTexts].sort(), packageName);
    assert.equal(today.whereabouts.inside, true, packageName);
    const week = success(await invoke('life.days.view', {roleId, period: 'week'}));
    assert.equal(week.reason, null, packageName);
    assert.equal(week.items.length, 6, packageName);
    const journey = success(await invoke('life.journey.view', {roleId}));
    assert.equal(journey.countLimit, 6, packageName);
    assert.equal(journey.years[0].counts.chat, 6, packageName);
    assert(
      journey.years[0].highlights.some(line => line.includes('原私聊')),
      packageName
    );
    const state = await invoke('life.state.view', {roleId});
    if (packageName === 'conest-core-initial') assert.equal(state.ok, true, packageName);
    else assert.equal(state.code, 'REVIEW_COMMAND', packageName);
  }

  const standard = host('conest-standalone');
  success(await standard('safe.enter', {reason: '合成只读边界'}));
  for (const [action, args] of [
    ['life.days.view', {roleId, period: 'month'}],
    ['life.journey.view', {roleId}],
    ['life.today.view', {roleId}],
  ]) {
    const allowed = success(await standard(action, args));
    assert.equal(allowed.reason, null, action);
  }
  assert.equal(success(await standard('safe.exit', {})).active, false);

  const scope = studio.db.memory.scope(roleId, 'desktop');
  const trial = host('conest-origin-trial', {
    originalBinding: {roleId, conversationId: scope.conversation.id, storyId: 'original-story', draftCount: 0},
  });
  assert.equal(success(await trial('snapshot', {})).integration.workspaceCapabilities['life-overview'], false);
  for (const [action, args] of [
    ['life.today.view', {roleId}],
    ['life.journey.view', {roleId}],
  ])
    assert.equal((await trial(action, args)).code, 'ORIGINAL_TRIAL_COMMAND', action);
  const kept = success(await trial('life.days.view', {roleId, period: 'week'}));
  assert.equal(kept.items.length, 6);
  assert(kept.items.every(item => dayTexts.includes(item.text)));

  const fortyYears = Date.now() - 40 * 366 * 86_400_000;
  studio.db.db.prepare('UPDATE roles SET created=? WHERE id=?').run(fortyYears, roleId);
  const capped = success(await standard('life.journey.view', {roleId}));
  assert.equal(capped.years.length, 30);
  assert.equal(capped.hasEarlier, true);
  assert.equal(capped.years[0].year, new Date(Date.now() + 8 * 3_600_000).getUTCFullYear());
  assert.equal((await standard('life.days.view', {roleId, period: 'year', offset: 31})).code, 'LIFE_DAYS_ARGUMENTS');
});
test('原档试接只读绑定角色的回顾，其他角色一律拒绝', async t => {
  const {studio, roleId} = fixture(t);
  const integration = new IntegrationState(studio);
  const otherRoleId = studio.saveRole({name: '另一位伙伴', persona: '合成验收。'}).id;
  studio.db.addMessage(roleId, 'desktop', 'user', '绑定角色在私聊里说过的一句。');
  studio.db.addMessage(otherRoleId, 'desktop', 'user', '其他伙伴不该被原档试接读到的一句。');
  const homeAway = {
    status: () => ({active: null, recent: []}),
    recentActivity: () => null,
    invoke: () => {
      throw Error('只读视图不应操作离家访问。');
    },
  };
  studio.coreLife = createCoreLife(studio, homeAway);
  const scope = studio.db.memory.scope(roleId, 'desktop');
  const invoke = createReviewDispatcher({
    studio,
    integration,
    homeAway,
    friend: true,
    standalone: true,
    daily: true,
    coreEdition: true,
    originalBinding: {roleId, conversationId: scope.conversation.id, storyId: 'original-story', draftCount: 0},
  });

  const bound = success(await invoke('life.days.view', {roleId, period: 'week'}));
  assert.deepEqual(
    bound.items.map(item => item.text),
    ['绑定角色在私聊里说过的一句。']
  );
  const foreign = await invoke('life.days.view', {roleId: otherRoleId, period: 'week'});
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, 'ORIGINAL_TRIAL_COMMAND');
  for (const action of ['life.today.view', 'life.journey.view']) {
    assert.equal((await invoke(action, {roleId})).code, 'ORIGINAL_TRIAL_COMMAND', action);
    assert.equal((await invoke(action, {roleId: otherRoleId})).code, 'ORIGINAL_TRIAL_COMMAND', action);
  }
});