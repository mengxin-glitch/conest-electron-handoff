import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {MANUAL_RESOURCE_POLICY} from '../core/budget.mjs';
import {ContactNotifications} from '../desktop/contact-notifications.mjs';
import {friendDemoSettings, localDemoComplete} from '../desktop/friend-model.mjs';
import {EventEmitter} from 'node:events';
import {createCommandDispatcher} from '../desktop/commands.mjs';
const stage = makeTestTempDir('conest-proactive-contact-');
const rules = {timeZone: 'Asia/Shanghai', start: '10:00', end: '21:00', minIntervalMinutes: 30, dailyLimit: 2};
function fixture(model) {
  let now = Date.parse('2026-11-07T02:00:00Z');
  const calls = [],
    directory = fs.mkdtempSync(path.join(stage, 'core-')),
    vault = fakeVault();
  const studio = new Studio({
    directory,
    vault,
    now: () => now,
    autoEnrollNewWithdrawals: true,
    model: async args => {
      calls.push(args);
      return model
        ? model(args)
        : {
            answer: '{"decision":"offer","text":"今天想聊一会儿吗？"}',
            usage: {prompt_tokens: 20, completion_tokens: 20},
          };
    },
  });
  vault.bind(studio.db);
  return {
    studio,
    calls,
    directory,
    advance: ms => {
      now += ms;
    },
    close: () => {
      studio.shutdown();
      const lock = studio.db.executionLock;
      studio.db.close();
      lock.close();
    },
  };
}
async function ready(f) {
  const s = f.studio,
    r = s.saveRole({name: '合成伙伴', persona: '仅使用已提供资料', dailyLimit: 100000});
  await s.saveModel({roleId: r.id, baseUrl: 'http://127.0.0.1:9/v1', model: 'synthetic-only', authMode: 'none'});
  const policy = structuredClone(MANUAL_RESOURCE_POLICY);
  policy.limits.role.tokens = 1000000;
  s.saveBudget(policy);
  s.contacts.configure({
    roleId: r.id,
    expectedVersion: 0,
    expectedConfigId: s.db.publicModelConfig(r.id).id,
    expectedBudgetId: s.db.runtime.budget.current().id,
    enabled: true,
    rules,
  });
  s.contacts.start();
  return r;
}
test('contact defaults closed and missing model/budget cannot grant execution', async () => {
  const f = fixture();
  try {
    const r = f.studio.saveRole({name: '未配置'});
    f.studio.contacts.start();
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 0);
    const initial = f.studio.contacts.status(r.id);
    assert.equal(initial.policy.enabled, false);
    assert.throws(() => f.studio.contacts.configure({roleId: r.id, expectedVersion: 0, enabled: true, rules}), /模型/);
    assert.equal(f.studio.db.db.prepare('SELECT COUNT(*) n FROM runtime_tasks').get().n, 0);

    const budgetRole = f.studio.saveRole({name: '运行限额边界角色', dailyLimit: 100000});
    await f.studio.saveModel({
      roleId: budgetRole.id,
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'synthetic-only',
      authMode: 'none',
    });
    const before = f.studio.contacts.status(budgetRole.id);
    assert.equal(before.budgetId, null);
    const configured = f.studio.contacts.configureManualBudget({
      roleId: budgetRole.id,
      expectedBudgetId: null,
    });
    assert.ok(configured.budgetId);
    assert.equal(configured.policy.enabled, false);
    assert.equal(f.studio.db.runtime.budget.current().config.automatic, false);

    assert.throws(
      () =>
        f.studio.contacts.configureManualBudget({
          roleId: budgetRole.id,
          expectedBudgetId: null,
        }),
      {code: 'CONTACT_BUDGET_EXISTS'}
    );
    assert.equal(f.studio.contacts.status(r.id).policy.enabled, false);
    assert.equal(f.studio.contacts.status(budgetRole.id).policy.enabled, false);
    assert.equal(f.studio.db.db.prepare('SELECT COUNT(*) n FROM runtime_tasks').get().n, 0);
  } finally {
    f.close();
  }
});
test('authorized contact uses real event and no invented user message', async () => {
  const f = fixture();
  try {
    const r = await ready(f);
    f.studio.db.addMessage(r.id, 'desktop', 'user', '今天读了一页书。');
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 1);
    const e = f.studio.contacts.events(r.id)[0];
    assert.equal(e.state, 'ready');
    assert.equal(e.origin, 'allowed_interval');
    const messages = f.studio.db.history(r.id);
    assert.equal(messages.filter(m => m.speaker === 'user').length, 1);
    assert.equal(messages.at(-1).source, 'contact-proposal');
    assert.match(messages.at(-1).content, /主动联系/);
    assert(
      f.calls[0].messages.some(m => typeof m.content === 'string' && m.content.includes('不是爸爸或其他人的新来信'))
    );
    assert.equal(f.studio.db.db.prepare('SELECT COUNT(*) n FROM memories').get().n, 0);
    const task = f.studio.db.runtime.task(e.taskId);
    assert.equal(task.input_id, null);
    assert.equal(JSON.parse(task.input_json).maintenance, true);
    assert.equal(task.root_id, e.rootId);
    const notice = f.studio.contacts.takeNotification(e.id);
    assert.deepEqual(Object.keys(notice).sort(), ['id', 'name', 'roleId']);
    assert.equal(f.studio.contacts.takeNotification(e.id), null);
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 1);
  } finally {
    f.close();
  }
});
test('role can skip and one opportunity still counts', async () => {
  const f = fixture(async () => ({answer: '{"decision":"skip"}', usage: {prompt_tokens: 10, completion_tokens: 5}}));
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 1);
    const e = f.studio.contacts.events(r.id)[0];
    assert.equal(e.state, 'declined');
    assert.equal(e.messageId, null);
    assert.equal(f.studio.db.history(r.id).length, 0);
    assert.equal(f.studio.contacts.status(r.id).used, 1);
    assert.equal(f.studio.contacts.takeNotification(e.id), null);
  } finally {
    f.close();
  }
});

test('the built-in desktop demo can offer an authorized greeting', async () => {
  const f = fixture(localDemoComplete);
  try {
    const role = f.studio.saveRole({name: '本机示例伙伴'});
    f.studio.db.publishModel({roleId: role.id, settings: friendDemoSettings(role.id), clearCredential: true});
    const initial = f.studio.contacts.configureManualBudget({roleId: role.id, expectedBudgetId: null});
    f.studio.contacts.configure({
      roleId: role.id,
      expectedVersion: 0,
      expectedConfigId: initial.modelId,
      expectedBudgetId: initial.budgetId,
      enabled: true,
      rules,
    });
    f.studio.contacts.start();
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    const [event] = f.studio.contacts.status(role.id).events;
    assert.equal(event.state, 'ready');
    assert.equal(event.usable, true);
    assert.match(event.body, /来小屋坐坐/u);
  } finally {
    f.close();
  }
});

test('real manual conversation takes priority even when contact provider ignores abort', async () => {
  let f, lateResolve;
  f = fixture(args => {
    const task = f.studio.db.runtime.task(args.requestContext.taskId);
    if (JSON.parse(task.input_json).action === 'contact_proposal')
      return new Promise(resolve => {
        lateResolve = resolve;
      });
    return {answer: '这是对真实来信的回复。', usage: {prompt_tokens: 10, completion_tokens: 10}};
  });
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    const ticking = f.studio.contacts.tick();
    for (let n = 0; n < 100 && !lateResolve; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert(lateResolve);
    assert.equal(f.studio.snapshot().busy.includes(r.id + '|desktop'), false);
    const manual = f.studio.chat({roleId: r.id, content: '现在我们一起构思故事吧。'});
    let timer;
    try {
      assert.match(
        await Promise.race([
          manual,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('manual conversation waited behind stale contact')), 1500);
          }),
        ]),
        /真实来信/
      );
    } finally {
      clearTimeout(timer);
    }
    await ticking;
    const e = f.studio.contacts.events(r.id)[0];
    assert.equal(e.state, 'unknown');
    assert.equal(e.notification, 'skipped');
    assert.equal(f.studio.contacts.status(r.id).used, 1);
    lateResolve({
      answer: '{"decision":"offer","text":"迟到的联系不应该出现。"}',
      usage: {prompt_tokens: 1, completion_tokens: 1},
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.studio.db.history(r.id).filter(m => m.source === 'contact-proposal').length, 0);
    assert.equal(f.studio.db.history(r.id).filter(m => m.speaker === 'user').length, 1);
    assert.equal(f.studio.db.runtime.budget.snapshot(r.id).global.requests, 2);
  } finally {
    f.close();
  }
});

test('contact context uses durable turn boundary and rejects forged or cross-role evidence', async () => {
  const f = fixture();
  try {
    const r = await ready(f),
      other = f.studio.saveRole({name: '另一个合成角色'});
    f.studio.db.addMessage(r.id, 'desktop', 'user', 'OLDER_INPUT_ALLOWED');
    f.advance(31 * 60000);
    const task = f.studio.contacts.claim(r.id);
    f.studio.db.runtime.claim(task.id);
    f.studio.contacts.preparing(task);
    f.studio.db.addMessage(r.id, 'desktop', 'user', 'FUTURE_INPUT_NOT_ALLOWED');
    const context = f.studio.db.memory.buildContext(r.id, 'desktop', {inputId: null, taskId: task.id});
    assert.match(JSON.stringify(context.history), /OLDER_INPUT_ALLOWED/);
    assert.doesNotMatch(JSON.stringify(context.history), /FUTURE_INPUT_NOT_ALLOWED/);
    assert.throws(() => f.studio.db.memory.buildContext(other.id, 'desktop', {inputId: null, taskId: task.id}));
    assert.throws(() => f.studio.db.memory.buildContext(r.id, 'desktop', {inputId: null}));
    const e = f.studio.contacts.events(r.id)[0];
    try {
      f.studio.db.setSetting('contact.event.v1:' + e.id, {...e, rootId: 'forged-root'});
      assert.throws(() => f.studio.db.memory.buildContext(r.id, 'desktop', {inputId: null, taskId: task.id}));
    } finally {
      f.studio.db.setSetting('contact.event.v1:' + e.id, e);
    }
  } finally {
    f.close();
  }
});

test('DND, interval, quota, rollback and concurrent ticks cannot multiply opportunities', async () => {
  const f = fixture(async () => ({answer: '{"decision":"skip"}', usage: {prompt_tokens: 1, completion_tokens: 1}}));
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    const status = f.studio.contacts.status(r.id);
    f.studio.contacts.dnd({roleId: r.id, expectedVersion: status.policy.version, until: status.now + 60000});
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 0);
    f.advance(60001);
    await Promise.all([f.studio.contacts.tick(), f.studio.contacts.tick(), f.studio.contacts.tick()]);
    assert.equal(f.calls.length, 1);
    f.advance(-60001);
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 1);
    f.advance(32 * 60000);
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 2);
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 2);
    assert.match(f.studio.contacts.status(r.id).reason, /次数/);
  } finally {
    f.close();
  }
});

test('changing model while preparing discards the late proposal', async () => {
  let finish;
  const f = fixture(
    () =>
      new Promise(resolve => {
        finish = resolve;
      })
  );
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    const ticking = f.studio.contacts.tick();
    for (let n = 0; n < 100 && !finish; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert(finish);
    await f.studio.saveModel({roleId: r.id, baseUrl: 'http://127.0.0.1:9/v1', model: 'replacement', authMode: 'none'});
    finish({
      answer: '{"decision":"offer","text":"旧模型结果不能采纳。"}',
      usage: {prompt_tokens: 1, completion_tokens: 1},
    });
    await ticking;
    assert.equal(f.studio.db.history(r.id).length, 0);
    assert.equal(f.studio.contacts.events(r.id)[0].notification, 'skipped');
    assert.match(f.studio.contacts.status(r.id).reason, /已变化/);
  } finally {
    f.close();
  }
});

test('three roles keep their own histories and memories in separate contact requests', async () => {
  const f = fixture();
  try {
    const roles = [];
    for (let i = 0; i < 3; i++) {
      const r = f.studio.saveRole({name: '角色' + i, persona: 'PERSONA_ONLY_' + i, dailyLimit: 100000});
      roles.push(r);
      await f.studio.saveModel({
        roleId: r.id,
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'synthetic-' + i,
        authMode: 'none',
      });
      const msg = f.studio.db.addMessage(r.id, 'desktop', 'user', 'PRIVATE_HISTORY_' + i);
      f.studio.saveMemory({roleId: r.id, room: 'desktop', sourceId: msg, content: 'PRIVATE_MEMORY_' + i});
    }
    f.studio.saveBudget(structuredClone(MANUAL_RESOURCE_POLICY));
    for (const r of roles)
      f.studio.contacts.configure({
        roleId: r.id,
        expectedVersion: 0,
        expectedConfigId: f.studio.db.publicModelConfig(r.id).id,
        expectedBudgetId: f.studio.db.runtime.budget.current().id,
        enabled: true,
        rules,
      });
    f.studio.contacts.start();
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 3);
    for (let i = 0; i < 3; i++) {
      const call = f.calls.find(c => c.requestContext.roleId === roles[i].id),
        payload = JSON.stringify(call.messages);
      assert.match(payload, new RegExp('PRIVATE_HISTORY_' + i));
      for (let j = 0; j < 3; j++)
        if (j !== i) assert.doesNotMatch(payload, new RegExp('(PRIVATE_HISTORY_|PRIVATE_MEMORY_|PERSONA_ONLY_)' + j));
    }
  } finally {
    f.close();
  }
});

test('notification adapter emits only minimal text once and respects revocation before click', async () => {
  const notices = [],
    navigations = [];
  class Notice extends EventEmitter {
    static isSupported() {
      return true;
    }
    constructor(options) {
      super();
      this.options = options;
      notices.push(this);
    }
    show() {
      this.shown = true;
    }
    close() {
      this.closed = true;
      this.emit('close');
    }
  }
  const f = fixture(async () => ({
    answer: '{"decision":"offer","text":"PRIVATE_CONTACT_BODY"}',
    usage: {prompt_tokens: 10, completion_tokens: 10},
  }));
  let notifications;
  try {
    const r = await ready(f);
    notifications = new ContactNotifications(
      f.studio,
      {
        isDestroyed: () => false,
        isMinimized: () => false,
        show() {},
        focus() {},
        webContents: {send: (channel, payload) => navigations.push({channel, payload})},
      },
      Notice
    );
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    assert.equal(notices.length, 1);
    assert.doesNotMatch(JSON.stringify(notices[0].options), /PRIVATE_CONTACT_BODY|persona|baseUrl/);
    const e = f.studio.contacts.events(r.id)[0];
    f.studio.emit('contact-ready', {id: e.id});
    assert.equal(notices.length, 1);
    notices[0].emit('click');
    assert.deepEqual(navigations[0], {
      channel: 'studio:navigate',
      payload: {page: 'contacts', roleId: r.id, room: 'desktop', contactEventId: e.id},
    });
    const p = f.studio.contacts.policy(r.id);
    f.studio.contacts.dnd({roleId: r.id, expectedVersion: p.version, today: true});
    assert(notices[0].closed);
    notices[0].emit('click');
    assert.equal(navigations.length, 1);
    notifications.dispose();
    f.studio.emit('contact-ready', {id: e.id});
    assert.equal(notices.length, 1);
  } finally {
    notifications?.dispose();
    f.close();
  }
});

test('a late output from an older task is beyond the contact message boundary', async () => {
  const f = fixture(async () => ({answer: 'LATE_OLDER_OUTPUT', usage: {prompt_tokens: 1, completion_tokens: 1}}));
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    const messageId = f.studio.db.addMessage(r.id, 'desktop', 'user', 'OLDER_QUESTION');
    const older = f.studio.db.runtime.createTask({
      roleId: r.id,
      room: 'desktop',
      source: 'desktop',
      transport: {generationOnly: true},
      input: {text: 'OLDER_QUESTION', messageId, sourceProof: f.studio.runner.sourceProof(messageId)},
    });
    const contact = f.studio.contacts.claim(r.id);
    assert(contact);
    await f.studio.runner.schedule(older);
    assert.match(JSON.stringify(f.studio.db.history(r.id)), /LATE_OLDER_OUTPUT/);
    f.studio.db.runtime.claim(contact.id);
    f.studio.contacts.preparing(contact);
    const context = f.studio.db.memory.buildContext(r.id, 'desktop', {inputId: null, taskId: contact.id});
    assert.match(JSON.stringify(context.history), /OLDER_QUESTION/);
    assert.doesNotMatch(JSON.stringify(context.history), /LATE_OLDER_OUTPUT/);
  } finally {
    f.close();
  }
});

test('explicit budget is required and malformed policy cannot become an executable grant', async () => {
  const f = fixture();
  try {
    const s = f.studio,
      r = s.saveRole({name: '预算边界角色', dailyLimit: 100000});
    await s.saveModel({roleId: r.id, baseUrl: 'http://127.0.0.1:9/v1', model: 'synthetic', authMode: 'none'});
    const grant = {
      roleId: r.id,
      expectedVersion: 0,
      expectedConfigId: s.db.publicModelConfig(r.id).id,
      enabled: true,
      rules,
    };
    assert.throws(() => s.contacts.configure(grant), /限额/);
    assert.equal(s.contacts.policy(r.id), null);
    const zero = structuredClone(MANUAL_RESOURCE_POLICY);
    zero.limits.request.requests = 0;
    s.saveBudget(zero);
    assert.throws(() => s.contacts.configure({...grant, expectedBudgetId: s.db.runtime.budget.current().id}), /不足/);
    assert.equal(s.contacts.policy(r.id), null);
    s.saveBudget(structuredClone(MANUAL_RESOURCE_POLICY));
    s.contacts.configure({...grant, expectedBudgetId: s.db.runtime.budget.current().id});
    const p = s.contacts.policy(r.id);
    s.db.setSetting('contact.policy.v1:' + r.id, {...p, authority: 'future-unbounded-agent'});
    assert.throws(() => s.contacts.policy(r.id), /格式/);
    s.contacts.recover();
    assert.equal(s.contacts.policy(r.id).enabled, false);
    s.contacts.start();
    f.advance(31 * 60000);
    await s.contacts.tick();
    assert.equal(f.calls.length, 0);
  } finally {
    f.close();
  }
});

test('completed contact remains valid personal history after future contact is disabled', async () => {
  let f;
  f = fixture(args => ({
    answer:
      JSON.parse(f.studio.db.runtime.task(args.requestContext.taskId).input_json).action === 'contact_proposal'
        ? '{"decision":"offer","text":"EARLIER_CONTACT_CONTENT"}'
        : '正常回复',
    usage: {prompt_tokens: 1, completion_tokens: 1},
  }));
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    const p = f.studio.contacts.policy(r.id);
    f.studio.contacts.configure({roleId: r.id, expectedVersion: p.version, enabled: false, rules});
    await f.studio.chat({roleId: r.id, content: '我们继续刚才的话题。'});
    assert.match(JSON.stringify(f.calls.at(-1).messages), /EARLIER_CONTACT_CONTENT/);
    assert.equal(f.studio.contacts.policy(r.id).enabled, false);
  } finally {
    f.close();
  }
});

test('owner can abandon an expired unknown contact without releasing its reserved usage', async () => {
  let f;
  f = fixture(() => {
    f.advance(60001);
    throw Object.assign(Error('synthetic request timed out'), {code: 'TASK_EXPIRED'});
  });
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    const e = f.studio.contacts.events(r.id)[0];
    assert.equal(e.state, 'unknown');
    assert.equal(f.studio.db.runtime.task(e.taskId).state, 'expired');
    f.studio.contacts.review({
      roleId: r.id,
      id: e.id,
      decision: 'abandoned',
      note: '本地核对结果仍未知，放弃本次，不重新请求。',
    });
    assert.equal(f.studio.contacts.event(e.id).decision, 'abandoned');
    assert.equal(f.studio.db.runtime.budget.snapshot(r.id).global.requests, 1);
    assert.equal(f.calls.length, 1);
  } finally {
    f.close();
  }
});

test('ignoring an old proposal never immediately triggers a fresh reminder', async () => {
  const f = fixture();
  try {
    const r = await ready(f);
    f.advance(31 * 60000);
    await f.studio.contacts.tick();
    const e = f.studio.contacts.events(r.id)[0];
    f.advance(2 * 3600000);
    f.studio.contacts.review({roleId: r.id, id: e.id, decision: 'ignored'});
    await f.studio.contacts.tick();
    assert.equal(f.calls.length, 1);
    assert(f.studio.contacts.clock(r.id).eligibleAfter > f.studio.db.runtime.now());
    assert.equal(f.studio.contacts.status(r.id).used, 1);
  } finally {
    f.close();
  }
});

test('unsupported contact scopes and malformed DND parameters are rejected without changes', async () => {
  const f = fixture();
  try {
    const r = await ready(f),
      s = f.studio,
      dispatch = createCommandDispatcher({studio: s}),
      p = s.contacts.policy(r.id),
      before = JSON.stringify(p),
      beforeClock = JSON.stringify(s.contacts.clock(r.id)),
      beforeEvents = JSON.stringify(s.contacts.events(r.id));
    const save = {
      roleId: r.id,
      expectedVersion: p.version,
      expectedConfigId: p.configId,
      expectedBudgetId: p.budgetId,
      enabled: false,
      rules,
      room: 'unsupported-room',
    };
    assert.throws(() => s.contacts.configure(save), /不支持/);
    assert.equal((await dispatch('contact.save', save)).ok, false);
    assert.equal((await dispatch('contact.status', {roleId: r.id, room: 'qq:foreign'})).ok, false);
    for (const args of [{today: 'yes'}, {today: true, until: 0}, {today: true, room: 'other'}]) {
      assert.throws(() => s.contacts.dnd({roleId: r.id, expectedVersion: p.version, ...args}));
      assert.equal((await dispatch('contact.dnd', {roleId: r.id, expectedVersion: p.version, ...args})).ok, false);
    }
    assert.equal(JSON.stringify(s.contacts.policy(r.id)), before);
    assert.equal(JSON.stringify(s.contacts.clock(r.id)), beforeClock);
    assert.equal(JSON.stringify(s.contacts.events(r.id)), beforeEvents);
    assert.equal(s.db.db.prepare('SELECT COUNT(*) n FROM runtime_tasks').get().n, 0);
    assert.equal(f.calls.length, 0);
    f.advance(31 * 60000);
    await s.contacts.tick();
    const e = s.contacts.events(r.id)[0];
    const review = {roleId: r.id, id: e.id, decision: 'seen', room: 'other'};
    assert.throws(() => s.contacts.review(review));
    assert.equal((await dispatch('contact.review', review)).ok, false);
    assert.equal(s.contacts.event(e.id).decision, 'pending');
  } finally {
    f.close();
  }
});
