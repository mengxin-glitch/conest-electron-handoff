import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {driver} from './verify-review-window.mjs';

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const greeting = '有空的话，来小屋坐坐？';
const minute = 60_000;
const notices = [];

class ContactNotice extends EventEmitter {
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

export function fixtureContactNotification() {
  return ContactNotice;
}

export function fixtureAwayClock() {
  if (process.env.CONEST_VERIFY_CONTACT_SCENARIO !== 'activity') return undefined;
  let wall = Date.parse('2026-12-09T14:29:45+08:00');
  let mono = 0;
  return Object.freeze({
    now: () => wall,
    monotonic: () => mono,
    advance(delta) {
      wall += delta;
      mono += delta;
    },
  });
}

function checkRoot(root, studio) {
  assert.equal(process.defaultApp, true);
  assert.equal(process.env.CONEST_REVIEW_VERIFY, '1');
  assert.equal(process.platform, 'win32');
  assert.equal(path.dirname(root), path.join(workspace, 'profiles', 'verify-review'));
  assert.match(path.basename(root), /^test-[a-zA-Z0-9_-]{6,40}$/u);
  assert.equal(path.resolve(process.env.LOCALAPPDATA ?? ''), root);
  assert.equal(fs.realpathSync.native(root), root);
  assert.equal(studio.db.directory, path.join(root, 'CoNest', 'profile', 'library'));
  assert.ok(
    studio.db.roles().every(role => studio.db.publicModelConfig(role.id)?.settings.model === 'conest-local-demo')
  );
  assert.equal(studio.db.accounts().length, 0);
}

function modelResult(text) {
  return {
    answer: JSON.stringify({decision: 'offer', text}),
    usage: {prompt_tokens: 5, completion_tokens: 8},
  };
}

const partner = name => `.companion-orb-row[title=${JSON.stringify(name)}]`;
const contactCard = id => `[data-contact-id=${JSON.stringify(id)}]`;
async function openRole(ui, role) {
  await ui.click(partner(role.name));
  await ui.wait(() => ui.visible(partner(role.name) + '.active'), '选择' + role.name);
}
const openContacts = async ui => {
  if (!(await ui.visible('.right-wing'))) await ui.click('[aria-label="模型与安全控制台"]');
  await ui.clickButton('.right-wing', '联系');
  await ui.wait(() => ui.visible('#contact-start'), '问候设置加载');
};

async function enableGreetings(ui, trigger = 'allowed_interval') {
  await ui.fill('#contact-start', '09:00');
  await ui.fill('#contact-end', '21:00');
  await ui.fill('#contact-interval', '30');
  if (await ui.visible('#contact-trigger')) await ui.fill('#contact-trigger', trigger);
  await ui.click('.right-wing [role="switch"]');
  await ui.clickButton('.right-wing', '保存策略');
}

function clockFor(studio) {
  let now = Date.parse('2026-12-09T10:00:00+08:00');
  studio.db.now = studio.db.runtime.now = () => now;
  return {
    advance: async minutes => {
      now += minutes * minute;
      await studio.contacts.tick();
    },
    moveTo: value => {
      now = Date.parse(value);
    },
  };
}

async function verifyIntervalWindow({window, studio}) {
  const ui = driver(window);
  const [other, role, interrupted] = studio.db.roles();
  const clock = clockFor(studio);
  const contactCalls = [];
  let finishLate;
  studio.model = request => {
    const task = studio.db.runtime.task(request.requestContext.taskId);
    assert.equal(JSON.parse(task.input_json).action, 'contact_proposal');
    contactCalls.push(task.role_id);
    return task.role_id === interrupted.id
      ? new Promise(resolve => {
          finishLate = resolve;
        })
      : Promise.resolve(modelResult(greeting));
  };
  studio.contacts.start();
  clearInterval(studio.contacts.timer);
  try {
    window.showInactive();
    assert(window.isVisible());
    assert(window.getNativeWindowHandle().some(byte => byte !== 0));
    await openRole(ui, role);
    await openContacts(ui);
    assert.equal(
      await ui.run(() => document.querySelector('.right-wing [role="switch"]').getAttribute('aria-checked')),
      'false'
    );
    await clock.advance(31);
    assert.deepEqual(contactCalls, []);
    await ui.clickButton('.right-wing', '设定受限运行限额');
    await ui.wait(() => studio.db.runtime.budget.current(), '写入默认限额');
    assert.equal(studio.db.runtime.budget.current().config.automatic, false);
    await enableGreetings(ui);
    await ui.wait(() => studio.contacts.policy(role.id)?.enabled, '这位伙伴的授权');
    await ui.wait(() => ui.visible('#contact-start'), '重新加载问候设置');
    await clock.advance(29);
    assert.deepEqual(contactCalls, []);

    await ui.fill('#contact-start', '11:15');
    await clock.advance(2);
    assert.deepEqual(contactCalls, [role.id]);
    const event = studio.contacts.events(role.id)[0];
    assert.equal(event.state, 'ready');
    assert.equal(event.origin, 'allowed_interval');
    const card = contactCard(event.id);
    const receipt = studio.contacts.publicEvent(event);
    assert.equal(receipt.usable, true);
    assert.match(receipt.body, new RegExp(greeting.slice(0, -1), 'u'));
    await ui.wait(() => ui.hasText(card, greeting), '打开的面板接收问候');
    assert.equal(await ui.field('#contact-start'), '11:15');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].shown, true);
    assert.match(notices[0].options.body, /待你查看/u);
    assert.doesNotMatch(JSON.stringify(notices[0].options), /来小屋坐坐/u);

    await openRole(ui, other);
    await ui.wait(() => ui.hasText('.right-wing', `${other.name}的问候`), '切换伙伴');
    assert.equal(await ui.visible(card), false);
    notices[0].emit('click');
    await ui.wait(() => ui.hasText('.right-wing', `${role.name}的问候`), '通知返回对应伙伴');
    await ui.wait(() => ui.hasText(card, greeting), '从通知读到原提议');
    await ui.clickButton(card, '查看');
    await ui.wait(() => ui.hasText(card, '已读'), '显示已读');
    assert.equal(studio.contacts.event(event.id).decision, 'seen');

    await clock.advance(31);
    assert.deepEqual(contactCalls, [role.id]);
    clock.moveTo('2026-12-10T10:00:00+08:00');
    await ui.clickButton('.right-wing', '今日勿扰');
    await ui.wait(() => ui.hasText('.right-wing', '勿扰中'), '显示勿扰期限');
    assert.equal(studio.contacts.policy(role.id).dndUntil, Date.parse('2026-12-11T00:00:00+08:00'));
    await clock.advance(31);
    assert.deepEqual(contactCalls, [role.id]);

    await openRole(ui, interrupted);
    await ui.wait(() => ui.hasText('.right-wing', `${interrupted.name}的问候`), '切换到另一位已配置伙伴');
    await enableGreetings(ui);
    await ui.wait(() => studio.contacts.policy(interrupted.id)?.enabled, '另一位伙伴的授权');
    const ticking = clock.advance(31);
    await ui.wait(() => !!finishLate, '模拟较慢的问候生成');
    assert.equal(
      (await ui.call('snapshot')).busy.includes(interrupted.id + '|desktop'),
      false,
      '候选问候占住了私聊输入'
    );
    await ui.fill('.omnibar-input', '我先说两句。先让我说完吧。');
    await ui.click('[aria-label="发送消息"]');
    await ui.wait(() => ui.hasText('.spatial-turn.is-agent .spatial-text', '好，我在听。'), '用户先开口的私聊回执');
    await ticking;
    finishLate(modelResult('这条迟到的问候不能出现。'));
    await new Promise(resolve => setImmediate(resolve));
    const userFirst = studio.contacts.events(interrupted.id)[0];
    assert.equal(userFirst.notification, 'skipped');
    assert.equal(userFirst.messageId, null);
    assert.equal(notices.length, 1);

    const qqTasks = studio.db.db.prepare("SELECT COUNT(*) n FROM runtime_tasks WHERE source='qq'").get().n;
    assert.equal(qqTasks, 0);
    const report = {
      ok: true,
      mode: 'standard-source-window',
      electron: process.versions.electron,
      defaultDisabled: true,
      householdBudgetPreserved: studio.db.runtime.budget.current().config.familyDefaultRequests === 3,
      authorizedGreetingCount: studio.contacts.events(role.id).length,
      noticeCount: notices.length,
      notificationText: notices[0].options.body,
      correctPartnerFromNotification: true,
      draftPreservedOnUpdate: true,
      proposalMarkedRead: true,
      dndUntil: new Date(studio.contacts.policy(role.id).dndUntil).toISOString(),
      userFirst: {state: userFirst.state, postedGreeting: !!userFirst.messageId, notification: userFirst.notification},
      modelRequests: contactCalls.length,
      qqTasks,
    };
    return report;
  } finally {
    finishLate?.(modelResult('结束测试'));
  }
}

async function makeVisit(ui, homeAway, clock, {live = true} = {}) {
  await ui.clickButton('.stage-topbar', '家庭客厅');
  await ui.click('[data-home-away-toggle]');
  const visit = await ui.wait(() => homeAway.status()?.active, '开始离家');
  clock.advance(30_000);
  if (live) {
    homeAway.tick();
    assert.equal(homeAway.status().active.liveCount, 1);
  }
  await ui.wait(() => ui.hasText('[data-home-away-toggle]', '我回来了'), '回家按钮');
  await ui.click('[data-home-away-toggle]');
  await ui.wait(() => homeAway.status()?.recent[0]?.id === visit.id, '回家并结束离家记录');
  const diary = await ui.call('home.away.read', {visitId: visit.id});
  assert.equal(diary.events.length, 1);
  assert.equal(diary.events[0].source, live ? 'live' : 'catchup');
  return diary;
}

async function verifyActivityWindow({window, studio, homeAway, awayClock}) {
  const ui = driver(window);
  const id = studio.family.record().members.find(member => member.key === 'fish').id;
  const role = studio.db.role(id);
  studio.db.now = studio.db.runtime.now = awayClock.now;
  const localModel = studio.model;
  const modelCalls = [];
  let waitForUser = false;
  let release;
  studio.model = request => {
    assert.equal(request.responseFormat?.json_schema.name, 'conest_contact_activity');
    assert.equal(request.requestContext.roleId, role.id);
    modelCalls.push(request.messages);
    if (waitForUser) {
      return new Promise(resolve => {
        release = () => resolve({answer: '{"decision":"offer"}', usage: {prompt_tokens: 0, completion_tokens: 0}});
      });
    }
    return localModel(request);
  };
  studio.contacts.start();
  clearInterval(studio.contacts.timer);
  window.showInactive();
  assert(window.isVisible());
  assert(window.getNativeWindowHandle().some(byte => byte !== 0));
  try {
    const beforeGrant = await makeVisit(ui, homeAway, awayClock);
    await studio.contacts.tick();
    assert.equal(notices.length, 0);
    assert.equal(modelCalls.length, 0);

    await openRole(ui, role);
    await openContacts(ui);
    assert.equal(await ui.field('#contact-trigger'), 'home_activity');
    await ui.clickButton('.right-wing', '设定受限运行限额');
    await ui.wait(() => studio.db.runtime.budget.current(), '默认额度');
    await enableGreetings(ui, 'home_activity');
    await ui.wait(() => studio.contacts.policy(role.id)?.enabled, '授权小屋问候');
    await studio.contacts.tick();
    assert.equal(studio.contacts.events(role.id).length, 0);
    assert.equal(studio.db.db.prepare('SELECT 1 FROM content_sources WHERE id=?').get(beforeGrant.id), undefined);

    awayClock.advance(24 * 60 * minute - 30_000);
    await ui.clickButton('.right-wing', '今日勿扰');
    await ui.wait(() => ui.hasText('.right-wing', '勿扰中'), '今日勿扰');
    const quietVisit = await makeVisit(ui, homeAway, awayClock);
    await studio.contacts.tick();
    assert.equal(modelCalls.length, 0);
    awayClock.advance(24 * 60 * minute - 30_000);
    await studio.contacts.tick();
    assert.equal(studio.contacts.events(role.id).length, 0);
    assert.equal(studio.db.db.prepare('SELECT 1 FROM content_sources WHERE id=?').get(quietVisit.id), undefined);

    const visit = await makeVisit(ui, homeAway, awayClock);
    await Promise.all([studio.contacts.tick(), studio.contacts.tick(), studio.contacts.tick()]);
    assert.equal(modelCalls.length, 1);
    assert.equal(notices.length, 1);
    assert.doesNotMatch(JSON.stringify(notices[0].options), /窗边小事|书签/u);
    const [proposal] = studio.contacts.status(role.id).events;
    const card = contactCard(proposal.id);
    assert.equal(proposal.activity.visitId, visit.id);
    assert.equal(proposal.activity.text, visit.events[0].text);
    assert.equal(proposal.activity.at, Date.parse(visit.events[0].at));
    notices[0].emit('click');
    await ui.wait(() => ui.hasText(card, visit.events[0].text), '原活动出现在问候里');
    await ui.click(card + ' summary');
    await ui.wait(() => ui.hasText(card + ' details[open]', visit.events[0].title), '实窗展开活动时间和原记录');
    await ui.clickButton(card, '查看');
    await ui.wait(() => ui.hasText(card, '已读'), '标记已读');
    awayClock.advance(31 * minute);
    await studio.contacts.tick();
    assert.equal(modelCalls.length, 1);

    await ui.call('memory.source.retract', {roleId: role.id, room: 'desktop', id: visit.id});
    await ui.wait(() => ui.hasText(card, '提议的依据已变化'), '撤回后隐藏问候');
    assert.equal(await ui.visible(card + ' summary'), false);
    assert.deepEqual(await ui.call('home.away.read', {visitId: visit.id}), visit);

    awayClock.advance((24 * 60 - 31) * minute - 30_000);
    const filled = await makeVisit(ui, homeAway, awayClock, {live: false});
    await studio.contacts.tick();
    assert.equal(modelCalls.length, 1);
    assert.equal(studio.db.db.prepare('SELECT 1 FROM content_sources WHERE id=?').get(filled.id), undefined);

    awayClock.advance(24 * 60 * minute - 30_000);
    const finalVisit = await makeVisit(ui, homeAway, awayClock);
    waitForUser = true;
    const ticking = studio.contacts.tick();
    await ui.wait(() => !!release, '等待后台问候开始生成');
    await openRole(ui, role);
    await ui.fill('.omnibar-input', '我想先说两句。先让我说完吧。');
    await ui.click('[aria-label="发送消息"]');
    await ui.wait(() => ui.hasText('.spatial-turn.is-agent .spatial-text', '好，我在听。'), '用户先开口');
    await ticking;
    release();
    await new Promise(resolve => setImmediate(resolve));
    const [interrupted] = studio.contacts.events(role.id);
    assert.equal(interrupted.activity.visitId, finalVisit.id);
    assert.equal(interrupted.messageId, null);
    assert.equal(interrupted.notification, 'skipped');
    assert.equal(modelCalls.length, 2);
    assert.equal(notices.length, 1);
    const qqTasks = studio.db.db.prepare("SELECT COUNT(*) n FROM runtime_tasks WHERE source='qq'").get().n;
    assert.equal(qqTasks, 0);
    return {
      ok: true,
      mode: 'standard-home-activity',
      electron: process.versions.electron,
      beforeGrant: 0,
      duringDnd: 0,
      catchupOnly: 0,
      sameActivityNotified: notices.length,
      verifiedActivity: {title: proposal.activity.title, text: proposal.activity.text, source: visit.events[0].source},
      withdrawnProposalHidden: true,
      originalActivityStillReadable: true,
      userFirst: {postedGreeting: !!interrupted.messageId, notification: interrupted.notification},
      modelCalls: modelCalls.length,
      qqTasks,
    };
  } finally {
    release?.();
  }
}

export async function verifyReviewWindow(args) {
  const {verifyRoot, studio, awayClock} = args;
  checkRoot(verifyRoot, studio);
  const report = awayClock ? await verifyActivityWindow(args) : await verifyIntervalWindow(args);
  fs.writeFileSync(path.join(verifyRoot, 'contact-verification.json'), JSON.stringify(report, null, 2) + '\n', {
    flag: 'wx',
  });
  process.stdout.write(`CONEST_CONTACT_WINDOW ${JSON.stringify(report)}\n`);
}
