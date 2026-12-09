import {randomUUID} from 'node:crypto';
import {transaction} from './role-models.mjs';
import {fingerprint} from './runtime-state.mjs';
import {preferences, inWindow, localTime, nextLocalDay, quotaPeriod} from './contact-time.mjs';
import {assertContactRequest, DEFAULT_CONTACT_RULES, validContactPolicy} from './contact-policy.mjs';
import {contactAnswer} from './contact-answer.mjs';
import {MANUAL_RESOURCE_POLICY} from './budget.mjs';
import {waitModelResult} from './model-outcome.mjs';

const prefix = {policy: 'contact.policy.v1:', clock: 'contact.clock.v1:', event: 'contact.event.v1:'};
const pending = new Set(['queued', 'preparing']);
const error = (code, message) => Object.assign(new Error(message), {code});
const trigger = policy => policy?.trigger ?? 'allowed_interval';

function matchesEventInput(input, event) {
  const record = input.contactEvent;
  if (input.action !== 'contact_proposal' || record?.id !== event.id || record.origin !== event.origin) return false;
  if (event.origin === 'allowed_interval') return !record.activity && !event.activity;
  return (
    event.origin === 'home_activity' &&
    !!record.activity &&
    !!event.activity &&
    fingerprint(record.activity) === fingerprint(event.activity)
  );
}

function eventStillAuthorized(event, policy, at) {
  return (
    event.policyVersion === policy.version &&
    event.configId === policy.configId &&
    event.budgetId === policy.budgetId &&
    event.profile === policy.profile &&
    event.origin === trigger(policy) &&
    at >= event.created &&
    at < event.period.end
  );
}

export class ProactiveContact {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.runtime = this.store.runtime;
    this.activitySource = null;
    this.armed = false;
    this.timer = null;
    this.store.memory.assertContactTask = (taskId, roleId, room) => this.assertContextTask(taskId, roleId, room);
    this.recover();
  }
  identity() {
    return fingerprint({
      physical: this.store.withdrawals.journal.sourceIdentity(),
      libraryId: this.store.withdrawals.libraryId,
      restoreId: this.store.recoveryStatus()?.restoreId ?? null,
    });
  }
  ordinary() {
    return (
      !this.studio.closed && !this.store.setting('offline.profile', null) && !this.store.recoveryStatus()?.isolated
    );
  }
  policy(roleId) {
    this.store.role(roleId);
    const p = this.store.setting(prefix.policy + roleId, null);
    if (p && !validContactPolicy(p)) throw error('CONTACT_FORMAT', '联系授权格式需要重新核对。');
    return p;
  }
  clock(roleId) {
    return this.store.setting(prefix.clock + roleId, {observedAt: 0, eligibleAfter: 0, lastEventAt: 0, period: null});
  }
  events(roleId) {
    return this.db
      .prepare(
        "SELECT value FROM settings WHERE key LIKE 'contact.event.v1:%' AND json_extract(value,'$.roleId')=? ORDER BY json_extract(value,'$.created') DESC,key DESC"
      )
      .all(roleId)
      .map(r => JSON.parse(r.value));
  }
  event(id) {
    const e = this.store.setting(prefix.event + id);
    if (!e || e.id !== id) throw error('CONTACT_MISSING', '联系事件不存在。');
    return e;
  }
  writeEvent(e) {
    this.store.setSetting(prefix.event + e.id, e);
    return e;
  }
  scope(roleId) {
    const scope = this.store.memory.scope(roleId, 'desktop');
    if (
      scope.conversation.channel !== 'desktop' ||
      scope.scene.kind !== 'private' ||
      !scope.verifiedAudience ||
      scope.sceneState !== 'active'
    )
      throw error('CONTACT_SCOPE', '请先核对这位伙伴的个人桌面对话。');
    return scope;
  }
  modelAndBudget(roleId) {
    const config = this.store.publicModelConfig(roleId),
      budget = this.runtime.budget.current();
    if (config?.status !== 'configured') return {reason: '角色模型尚未配置。'};
    if (!budget) return {reason: '请先明确设置运行限额。'};
    const minimum = (config.settings?.maxOutputTokens || 1024) + 400;
    const quote = budget.config.quotes?.[config.id];
    if (budget.config.mode === 'amount' && !quote) return {reason: '当前模型缺少单次费用上界。'};
    for (const level of ['request', 'root', 'role', 'scene', 'global']) {
      const cap = budget.config.limits[level];
      if (
        cap.requests < 1 ||
        cap.tokens < minimum ||
        (budget.config.mode === 'amount' && cap.costMicros < quote.maxCostMicros)
      )
        return {reason: '运行限额不足以安排一次联系。'};
    }
    return {config, budget, minimum};
  }
  authorizationMatches(p, scope, configId, budgetId) {
    return (
      !!p?.enabled &&
      p.profile === this.identity() &&
      p.configId === configId &&
      p.budgetId === budgetId &&
      p.sceneId === scope.sceneId &&
      p.sceneVersion === scope.scene.version &&
      (trigger(p) !== 'home_activity' || this.activitySource?.supports(scope.roleId) === true)
    );
  }
  reason(roleId, {requireEnabled = true, at = this.runtime.now(), event = null} = {}) {
    if (!this.ordinary()) return '这份资料不能自动联系。';
    const p = this.policy(roleId);
    if (requireEnabled && !p?.enabled) return '主动联系已关闭。';
    try {
      this.store.assertExternalAllowed();
    } catch {
      return '当前资料需要先完成核对。';
    }
    const ready = this.modelAndBudget(roleId);
    if (ready.reason) return ready.reason;
    let scope;
    try {
      scope = this.scope(roleId);
      this.runtime.assertGate(roleId, scope.sceneId);
    } catch {
      return '当前角色或个人对话已暂停或关闭。';
    }
    if (this.runtime.circuit('model:' + roleId + ':' + ready.config.id).paused) return '当前模型调用已暂停，请先核对。';
    if (!requireEnabled) return null;
    if (!this.authorizationMatches(p, scope, ready.config.id, ready.budget.id))
      return '模型、限额或资料范围已变化，请重新核对启用。';
    const clock = this.clock(roleId);
    if (at < clock.observedAt || at < clock.lastEventAt) return '本机时间回退，暂不安排联系。';
    if (at < p.dndUntil) return '当前处于勿扰时间。';
    if (!inWindow(at, p)) return '当前不在允许联系时段。';
    if (event) {
      if (!eventStillAuthorized(event, p, at)) return '本次联系的授权或时段已变化。';
    } else {
      if (at < clock.eligibleAfter || at < clock.lastEventAt + p.minIntervalMinutes * 60000)
        return '距离下一次联系机会还有一段时间。';
      if (
        this.events(roleId).some(
          e => pending.has(e.state) || (['ready', 'unknown'].includes(e.state) && e.decision === 'pending')
        )
      )
        return '还有一条联系或未知结果待处理，不重复催促。';
      if (
        clock.period &&
        at < clock.period.end &&
        this.events(roleId).filter(e => e.period.id === clock.period.id).length >= p.dailyLimit
      )
        return '本周期的联系次数已用完。';
      if ([...this.studio.jobs.values()].some(c => c.roleId === roleId)) return '这位伙伴正在处理对话。';
    }
    const day = this.runtime.budget.day(at);
    for (const [level, id] of [
      ['role', roleId],
      ['scene', scope.sceneId],
      ['global', 'all'],
    ]) {
      const used = this.runtime.budget.total(level, id, day, ready.budget.config.currency),
        cap = ready.budget.config.limits[level];
      // An already admitted event owns its reservation; submission checks the full ledger.
      if (
        !event &&
        (used.requests + 1 > cap.requests ||
          used.tokens + ready.minimum > cap.tokens ||
          (ready.budget.config.mode === 'amount' &&
            used.costMicros + ready.budget.config.quotes[p.configId].maxCostMicros > cap.costMicros))
      )
        return '等待可用运行额度。';
    }
    if (!event && this.store.usage(roleId).charged + ready.minimum > this.store.role(roleId).daily_limit)
      return '这位伙伴今天的用量额度不足。';
    return null;
  }
  status(roleId) {
    const p = this.policy(roleId),
      clock = this.clock(roleId),
      now = this.runtime.now();
    const rules = p || {...DEFAULT_CONTACT_RULES, version: 0, enabled: false, dndUntil: 0};
    const model = this.store.publicModelConfig(roleId),
      budgetId = this.runtime.budget.current()?.id ?? null;
    let authorizationCurrent = false;
    try {
      authorizationCurrent = this.authorizationMatches(p, this.scope(roleId), model?.id, budgetId);
    } catch {}
    const events = this.events(roleId)
      .slice(0, 30)
      .map(e => this.publicEvent(e));
    return {
      roleId,
      policy: rules,
      now,
      day: localTime(now, rules.timeZone).day,
      clock,
      used:
        clock.period && now < clock.period.end
          ? this.events(roleId).filter(e => e.period.id === clock.period.id).length
          : 0,
      reason: this.reason(roleId),
      authorizationCurrent,
      warning: this.store.setting('contact.invalid.v1:' + roleId, null),
      enableReason: this.reason(roleId, {requireEnabled: false}),
      model,
      modelId: model?.id ?? null,
      budgetId,
      supportsHomeActivity: !!this.activitySource?.supports(roleId),
      events,
    };
  }
  configureManualBudget(args) {
    assertContactRequest('budget', args);
    if (!this.ordinary()) throw error('CONTACT_PROFILE', '请在普通原资料中设定运行限额。');
    this.runtime.assertOwner();
    if (args.expectedBudgetId !== null) throw error('CONTACT_CHANGED', '工作区运行限额已变化，请重新查看。');
    if (this.runtime.budget.current())
      throw error('CONTACT_BUDGET_EXISTS', '工作区已有运行限额，为保护所有伙伴，不会覆盖现有配置。');
    this.store.role(args.roleId);
    this.runtime.budget.save(MANUAL_RESOURCE_POLICY, {familyDefaultRequests: 3});
    this.studio.update();
    return this.status(args.roleId);
  }
  configure(args) {
    assertContactRequest('save', args);
    const {roleId, expectedVersion, expectedConfigId, expectedBudgetId, enabled, rules} = args;
    if (typeof enabled !== 'boolean' || !this.ordinary())
      throw error('CONTACT_CONFIG', '请在普通原资料中管理主动联系。');
    const normalized = preferences(rules),
      now = this.runtime.now();
    if (enabled && normalized.trigger === 'home_activity' && !this.activitySource?.supports(roleId))
      throw error('CONTACT_ACTIVITY_SCOPE', '这位伙伴没有可核对的小屋活动入口。');
    this.runtime.assertOwner();
    transaction(this.db, () => {
      const old = this.policy(roleId);
      if (expectedVersion !== (old?.version || 0)) throw error('CONTACT_CHANGED', '联系设置已变化，请重新核对。');
      const ready = this.modelAndBudget(roleId);
      let scope = null;
      if (enabled) {
        const reason = this.reason(roleId, {requireEnabled: false});
        if (reason) throw error('CONTACT_NOT_READY', reason);
        scope = this.scope(roleId);
        if (expectedConfigId !== ready.config.id || expectedBudgetId !== ready.budget.id)
          throw error('CONTACT_CHANGED', '模型或限额已变化，请重新核对。');
      }
      this.store.setSetting(prefix.policy + roleId, {
        ...normalized,
        format: 1,
        authority: 'scheduled-contact-v1',
        version: (old?.version || 0) + 1,
        enabled,
        dndUntil: old?.dndUntil || 0,
        configId: enabled ? ready.config.id : null,
        budgetId: enabled ? ready.budget.id : null,
        sceneId: scope?.sceneId || null,
        sceneVersion: scope?.scene.version || null,
        profile: this.identity(),
        grantedAt: enabled ? now : null,
      });
      this.store.setSetting('contact.invalid.v1:' + roleId, null);
      const clock = this.clock(roleId);
      this.store.setSetting(prefix.clock + roleId, {
        ...clock,
        observedAt: Math.max(clock.observedAt, now),
        eligibleAfter: Math.max(
          clock.eligibleAfter,
          trigger(normalized) === 'home_activity' ? now : now + normalized.minIntervalMinutes * 60000
        ),
      });
    });
    this.cancelRole(roleId, 'CONTACT_CHANGED');
    this.studio.update();
    return this.status(roleId);
  }
  dnd(args) {
    assertContactRequest('dnd', args);
    const {roleId, expectedVersion, until = null, today = false} = args;
    if (!this.ordinary()) throw error('CONTACT_PROFILE', '请在普通原资料中设置勿扰。');
    const p = this.policy(roleId),
      now = this.runtime.now();
    if (!p || p.version !== expectedVersion) throw error('CONTACT_CHANGED', '联系设置已变化。');
    const end = today ? nextLocalDay(now, p.timeZone) : until;
    if (!Number.isSafeInteger(end) || end < 0 || end > now + 30 * 86400000 || (end !== 0 && end <= now))
      throw error('CONTACT_DND', '请设置有效的勿扰截止时间。');
    this.store.setSetting(prefix.policy + roleId, {...p, version: p.version + 1, dndUntil: end});
    this.cancelRole(roleId, 'CONTACT_DND');
    this.studio.update();
    return this.status(roleId);
  }
  cancelRole(roleId, reason) {
    for (const e of this.events(roleId))
      if (pending.has(e.state)) {
        this.runtime.cancelTask(e.taskId, reason);
        this.writeEvent({...e, reason, notification: 'skipped'});
        this.reconcile(e.id);
      }
    for (const c of this.studio.jobs.values())
      if (c.roleId === roleId && c.contactEventId) c.abort(error(reason, '本次主动联系已停止。'));
  }
  userActivity(roleId) {
    this.store.role(roleId);
    this.cancelRole(roleId, 'CONTACT_USER_ACTIVITY');
    this.fence({type: 'role', id: roleId}, {discardActivity: true});
  }
  ownerControl(roleId) {
    this.store.role(roleId);
    this.cancelRole(roleId, 'CONTACT_OWNER_CONTROL');
    this.fence({type: 'role', id: roleId});
  }
  waitResult(result, signal) {
    return waitModelResult(result, signal);
  }
  fence(scope = null, {discardActivity = false, startup = false} = {}) {
    const now = this.runtime.now();
    for (const role of this.store.roles()) {
      if (scope?.type === 'role' && scope.id !== role.id) continue;
      const p = this.policy(role.id);
      if (!p) continue;
      const c = this.clock(role.id);
      const waitUntil = startup && trigger(p) === 'home_activity' ? now : now + p.minIntervalMinutes * 60000;
      this.store.setSetting(prefix.clock + role.id, {
        ...c,
        observedAt: Math.max(c.observedAt, now),
        eligibleAfter: Math.max(c.eligibleAfter, waitUntil),
        ...(discardActivity ? {activityAfter: Math.max(c.activityAfter ?? 0, now)} : {}),
      });
      for (const e of this.events(role.id))
        if (e.notification === 'pending') this.writeEvent({...e, notification: 'skipped'});
    }
  }
  start() {
    if (this.armed || !this.ordinary()) return;
    this.fence(null, {startup: true});
    this.armed = true;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, 5000);
    this.timer.unref?.();
  }
  stop() {
    this.armed = false;
    clearInterval(this.timer);
    this.timer = null;
    for (const r of this.store.roles()) this.cancelRole(r.id, 'CONTACT_STOPPED');
  }
  activityReceipt(e) {
    if (e.origin !== 'home_activity') return null;
    const receipt = this.activitySource?.read(this.scope(e.roleId), e.activity);
    if (!receipt) throw error('CONTACT_ACTIVITY_CHANGED', '这条问候的小屋活动已无法核对。');
    return receipt;
  }
  claimOrigin(p, c, scope, now) {
    if (trigger(p) === 'allowed_interval') return {origin: 'allowed_interval'};
    const activity = this.activitySource?.latest(scope, {
      at: now,
      after: Math.max(p.grantedAt, p.dndUntil, c.activityAfter ?? 0),
      previousId: c.lastActivityId,
    });
    if (!activity) return null;
    return {origin: 'home_activity', activity};
  }
  claim(roleId) {
    return transaction(this.db, () => {
      if (!this.armed || this.reason(roleId)) return null;
      const p = this.policy(roleId),
        now = this.runtime.now(),
        c = this.clock(roleId),
        scope = this.scope(roleId);
      const origin = this.claimOrigin(p, c, scope, now);
      if (!origin) return null;
      let period = quotaPeriod(now, p.timeZone, c.period);
      if (!period.id) period = {...period, id: randomUUID()};
      const id = randomUUID(),
        task = this.runtime.createTask({
          roleId,
          room: 'desktop',
          source: 'desktop',
          configId: p.configId,
          deadlineMs: 60000,
          transport: {generationOnly: true},
          input: {
            maintenance: true,
            action: 'contact_proposal',
            storyId: null,
            text: '共栖主动联系规则事件，不是用户来信。',
            contactEvent: {id, ...origin},
          },
        });
      const e = {
        id,
        roleId,
        taskId: task.id,
        rootId: task.root_id,
        taskHash: fingerprint(task.input_json),
        conversationId: scope.conversation.id,
        sceneId: scope.sceneId,
        policyVersion: p.version,
        configId: p.configId,
        budgetId: p.budgetId,
        profile: p.profile,
        period,
        created: now,
        ...origin,
        state: 'queued',
        decision: 'pending',
        notification: 'pending',
        messageId: null,
        contextId: null,
      };
      this.writeEvent(e);
      this.store.setSetting(prefix.clock + roleId, {
        ...c,
        period,
        observedAt: Math.max(now, c.observedAt),
        lastEventAt: now,
        eligibleAfter: now + p.minIntervalMinutes * 60000,
        ...(origin.activity ? {lastActivityId: origin.activity.id} : {}),
      });
      return task;
    });
  }
  guard(task) {
    const input = JSON.parse(task.input_json),
      e = this.event(input.contactEvent?.id);
    if (
      !this.armed ||
      !this.ordinary() ||
      !matchesEventInput(input, e) ||
      input.maintenance !== true ||
      task.input_id !== null ||
      task.source !== 'desktop' ||
      task.room !== 'desktop' ||
      !JSON.parse(task.transport_json).generationOnly ||
      e.taskId !== task.id ||
      e.rootId !== task.root_id ||
      e.roleId !== task.role_id ||
      e.configId !== task.config_id ||
      e.conversationId !== task.conversation_id ||
      e.sceneId !== task.scene_id ||
      e.taskHash !== fingerprint(task.input_json) ||
      !pending.has(e.state)
    )
      throw error('CONTACT_AUTHORITY', '联系事件与当前任务不匹配。');
    const reason = this.reason(task.role_id, {event: e});
    if (reason) throw error('CONTACT_CHANGED', reason);
    this.runtime.assertTask(task.id);
    this.activityReceipt(e);
    return e;
  }
  assertContextTask(taskId, roleId, room) {
    const task = this.runtime.task(taskId);
    if (task.role_id !== roleId || task.room !== room) throw error('CONTACT_SCOPE', '联系上下文范围不匹配。');
    this.guard(task);
    return true;
  }
  preparing(task) {
    const e = this.guard(task);
    this.writeEvent({...e, state: 'preparing'});
    return e;
  }
  adopt(task, contextId, answer) {
    const e = this.guard(task),
      result = contactAnswer(answer, this.activityReceipt(e)?.greeting ?? null);
    this.store.memory.assertContext(contextId, {roleId: task.role_id, room: 'desktop'});
    const messageId =
      result.decision === 'offer'
        ? this.store.addMessage(
            task.role_id,
            'desktop',
            'assistant',
            '（主动联系）\n' + result.text,
            'contact-proposal',
            null,
            contextId,
            task.id
          )
        : null;
    this.writeEvent({
      ...e,
      state: messageId ? 'ready' : 'declined',
      messageId,
      contextId,
      notification: messageId ? 'pending' : 'skipped',
      ended: this.runtime.now(),
    });
    return result;
  }
  reconcile(id) {
    const e = this.event(id),
      task = this.runtime.task(e.taskId);
    if (pending.has(e.state) && task.state === 'completed') {
      this.writeEvent({...e, state: 'unknown', reason: 'CONTACT_RECORD_MISMATCH', notification: 'skipped'});
      return;
    }
    if (pending.has(e.state) && ['failed', 'unknown', 'cancelled', 'expired'].includes(task.state)) {
      const uncertain = this.db
        .prepare(
          "SELECT 1 FROM task_attempts a LEFT JOIN budget_reservations r ON r.attempt_id=a.id WHERE a.task_id=? AND a.kind='model' AND (a.state='submitted' OR r.state='unknown')"
        )
        .get(task.id);
      this.writeEvent({
        ...e,
        state: uncertain ? 'unknown' : task.state,
        reason: task.reason,
        notification: 'skipped',
        ended: this.runtime.now(),
      });
    }
  }
  publicEvent(e) {
    let body = null,
      activity = null,
      usable = false;
    if (e.state === 'ready' && e.messageId && e.contextId) {
      try {
        const task = this.runtime.task(e.taskId),
          input = JSON.parse(task.input_json);
        if (
          task.state !== 'completed' ||
          task.model_state !== 'completed' ||
          task.context_id !== e.contextId ||
          task.root_id !== e.rootId ||
          task.role_id !== e.roleId ||
          task.conversation_id !== e.conversationId ||
          task.scene_id !== e.sceneId ||
          task.config_id !== e.configId ||
          !matchesEventInput(input, e) ||
          fingerprint(task.input_json) !== e.taskHash
        )
          throw Error('contact receipt mismatch');
        const linked = this.db
          .prepare(
            "SELECT 1 FROM messages m JOIN message_derivations d ON d.message_id=m.id JOIN task_messages t ON t.message_id=m.id WHERE m.id=? AND m.role_id=? AND m.room='desktop' AND m.speaker='assistant' AND m.source='contact-proposal' AND d.context_id=? AND d.role_id=? AND t.task_id=? AND t.phase='output'"
          )
          .get(e.messageId, e.roleId, e.contextId, e.roleId, e.taskId);
        if (!linked) throw Error('contact output receipt missing');
        this.store.memory.assertContext(e.contextId, {roleId: e.roleId, room: 'desktop'});
        const receipt = this.activityReceipt(e);
        const source = this.db
          .prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?")
          .get(e.messageId);
        body = this.store.memory.readSourceForContext(e.roleId, 'desktop', source.id).body;
        if (receipt) {
          const {visitId, title, room, text, at} = receipt;
          activity = {visitId, title, room, text, at};
        }
        usable = true;
      } catch {}
    }
    return {
      id: e.id,
      roleId: e.roleId,
      state: e.state,
      decision: e.decision,
      notification: e.notification,
      origin: e.origin,
      created: e.created,
      reason: e.reason || null,
      usable,
      body,
      ...(e.origin === 'home_activity' ? {activity} : {}),
    };
  }
  takeNotification(id) {
    return transaction(this.db, () => {
      const e = this.event(id);
      if (
        !this.armed ||
        !this.ordinary() ||
        e.state !== 'ready' ||
        e.decision !== 'pending' ||
        e.notification !== 'pending'
      )
        return null;
      if (this.reason(e.roleId, {event: e}) || !this.publicEvent(e).usable) {
        this.writeEvent({...e, notification: 'skipped'});
        return null;
      }
      this.writeEvent({...e, notification: 'requested', notifiedAt: this.runtime.now()});
      return {id: e.id, roleId: e.roleId, name: this.store.role(e.roleId).name};
    });
  }
  review(args) {
    assertContactRequest('review', args);
    const {roleId, id, decision, note = ''} = args;
    if (!this.ordinary() || !['seen', 'ignored', 'abandoned'].includes(decision))
      throw error('CONTACT_REVIEW', '联系处理请求无效。');
    const e = this.event(id);
    if (
      e.roleId !== roleId ||
      !['ready', 'unknown'].includes(e.state) ||
      (e.state === 'unknown' && decision !== 'abandoned') ||
      (e.state === 'ready' && decision === 'abandoned')
    )
      throw error('CONTACT_REVIEW', '联系不属于当前角色或处理方式无效。');
    if (decision === 'seen' && !this.publicEvent(e).usable)
      throw error('CONTACT_UNAVAILABLE', '来源或范围已变化，当前无法查看这条联系。');
    if (decision === 'abandoned') this.runtime.review({taskId: e.taskId, outcome: 'abandoned', note});
    if (e.decision === 'pending') {
      this.writeEvent({
        ...e,
        decision,
        notification: e.notification === 'pending' ? 'skipped' : e.notification,
        reviewedAt: this.runtime.now(),
      });
      this.fence({type: 'role', id: roleId});
    }
    this.studio.update();
    return this.publicEvent(this.event(id));
  }
  recover() {
    for (const r of this.store.roles()) {
      let p = this.store.setting(prefix.policy + r.id, null);
      if (p && !validContactPolicy(p)) {
        p = {
          ...DEFAULT_CONTACT_RULES,
          format: 1,
          authority: 'scheduled-contact-v1',
          version:
            Number.isSafeInteger(p?.version) && p.version >= 0 && p.version < Number.MAX_SAFE_INTEGER
              ? p.version + 1
              : 1,
          enabled: false,
          dndUntil: 0,
          configId: null,
          budgetId: null,
          sceneId: null,
          sceneVersion: null,
          profile: this.identity(),
          grantedAt: null,
        };
        this.store.setSetting(prefix.policy + r.id, p);
        this.store.setSetting('contact.invalid.v1:' + r.id, '旧的或未知的联系授权格式已关闭，请重新核对设置。');
      }
      if (p?.enabled && (!this.ordinary() || p.profile !== this.identity()))
        this.store.setSetting(prefix.policy + r.id, {...p, enabled: false, version: p.version + 1});
      for (const e of this.events(r.id)) {
        if (pending.has(e.state) && this.runtime.task(e.taskId).state === 'queued')
          this.runtime.cancelTask(e.taskId, 'CONTACT_RESTARTED');
        this.reconcile(e.id);
        const current = this.event(e.id);
        if (current.notification === 'pending') this.writeEvent({...current, notification: 'skipped'});
      }
    }
  }
  async tick() {
    if (!this.armed || !this.ordinary()) return;
    this.runtime.assertOwner();
    const jobs = [];
    for (const r of this.store.roles()) {
      const p = this.policy(r.id);
      if (!p?.enabled) continue;
      const task = this.claim(r.id);
      const c = this.clock(r.id),
        now = this.runtime.now();
      if (now > c.observedAt) this.store.setSetting(prefix.clock + r.id, {...c, observedAt: now});
      if (task)
        jobs.push(
          this.studio.runner
            .schedule(task)
            .then(() => {
              if (!this.studio.closed)
                this.studio.emit('contact-ready', {id: JSON.parse(task.input_json).contactEvent.id});
            })
            .catch(() => {
              if (!this.studio.closed) this.reconcile(JSON.parse(task.input_json).contactEvent.id);
            })
        );
    }
    await Promise.all(jobs);
    if (jobs.length) this.studio.update();
  }
}
