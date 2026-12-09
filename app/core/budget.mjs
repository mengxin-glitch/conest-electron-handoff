import {randomUUID} from 'node:crypto';
import {transaction} from './role-models.mjs';
const error = (code, message) => Object.assign(new Error(message), {code});
const manualQq = new WeakMap();
export const FRIEND_QQ_REPLY_ACTION = 'friend_qq_reply';
const manualQqError = () => error('MANUAL_QQ_AUTH', '本次手动 QQ 回复的连接或授权已结束。');

// A persisted marker can identify an old manual task, never authorize it.
// Only the trusted desktop host may attach a live, task-scoped check.
export function authorizeManualQqTask(runtime, taskId, check) {
  const task = runtime.assertTask(taskId),
    input = JSON.parse(task.input_json),
    route = JSON.parse(task.route_json);
  if (
    typeof check !== 'function' ||
    task.source !== 'qq' ||
    task.state !== 'queued' ||
    !task.event_id ||
    route.kind !== 'qq-private' ||
    input.action !== FRIEND_QQ_REPLY_ACTION ||
    input.maintenance !== true
  )
    throw manualQqError();
  let jobs = manualQq.get(runtime);
  if (!jobs) manualQq.set(runtime, (jobs = new Map()));
  if (jobs.has(taskId)) throw manualQqError();
  jobs.set(taskId, check);
  return () => jobs.get(taskId) === check && jobs.delete(taskId);
}

function assertQqPermission(runtime, task, selected, policy, message) {
  if (task.source !== 'qq') return;
  const manual = JSON.parse(task.input_json).action === FRIEND_QQ_REPLY_ACTION;
  if (manual) {
    const check = manualQq.get(runtime)?.get(task.id);
    if (!check || check(task) !== true) throw manualQqError();
  } else if (!selected || !policy.automatic) throw error('AUTO_BUDGET_DISABLED', message);
}

const metrics = ['requests', 'tokens', 'images', 'tools', 'costMicros'],
  levels = ['request', 'root', 'role', 'scene', 'global'];
const limits = (requests, tokens, images, tools, costMicros = 0) => ({requests, tokens, images, tools, costMicros});
function familyRequestGrant(requested, selected) {
  if (!Number.isSafeInteger(requested) || requested < 2 || requested > 3) return 0;
  return !selected || requested <= selected.config.familyDefaultRequests ? requested : 0;
}
const freeze = value => {
  for (const child of Object.values(value)) if (child && typeof child === 'object') freeze(child);
  return Object.freeze(value);
};
export const MANUAL_RESOURCE_POLICY = freeze({
  mode: 'limited',
  automatic: false,
  currency: '',
  limits: {
    request: limits(1, 130000, 3, 1),
    root: limits(1, 130000, 3, 12),
    role: limits(100, 2000000, 100, 400),
    scene: limits(100, 2000000, 100, 400),
    global: limits(300, 6000000, 300, 1000),
  },
  maxDurationMs: 300000,
  quotes: {},
});
const integer = (value, label, max = 1e12) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > max)
    throw error('BUDGET_VALUE', label + '需要有效的非负整数');
  return value;
};
const amount = input => Object.fromEntries(metrics.map(k => [k, integer(input?.[k] ?? 0, k)]));
function normalizeBudgetPolicy(input) {
  if (!input || !['limited', 'amount'].includes(input.mode) || typeof input.automatic !== 'boolean')
    throw error('BUDGET_MODE', '请选择限量或金额预留模式，并明确是否开启自动回复');
  const mode = input.mode,
    currency = mode === 'amount' ? input.currency : '';
  if (mode === 'amount' && !/^[A-Z]{3}$/.test(currency || '')) throw error('BUDGET_CURRENCY', '请填写三个字母的币种');
  const caps = {};
  for (const level of levels) {
    if (!input.limits?.[level]) throw error('BUDGET_LIMITS', '请设置五层运行限额');
    caps[level] = amount(input.limits[level]);
    if (mode === 'limited') caps[level].costMicros = 0;
  }
  const maxDurationMs = integer(input.maxDurationMs ?? 300000, '触发时长', 300000);
  if (maxDurationMs < 1000) throw error('BUDGET_DURATION', '触发时长至少为一秒');
  const quotes = {};
  if (mode === 'amount') {
    if (!input.quotes || typeof input.quotes !== 'object' || Array.isArray(input.quotes))
      throw error('BUDGET_QUOTE', '请先核对当前模型的单次费用上界');
    for (const [id, q] of Object.entries(input.quotes)) {
      const upper = integer(q?.maxCostMicros, '单次费用预留');
      if (
        !upper ||
        typeof q.source !== 'string' ||
        !q.source.trim() ||
        q.source.length > 500 ||
        !/^\d{4}-\d{2}-\d{2}$/.test(q.checkedAt || '')
      )
        throw error('BUDGET_QUOTE', '费用上界需要出处和核对日期');
      quotes[id] = {maxCostMicros: upper, source: q.source.trim(), checkedAt: q.checkedAt};
    }
  }
  return {mode, automatic: input.automatic, currency, limits: caps, maxDurationMs, quotes};
}
export class BudgetLedger {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
    this.db = runtime.db;
  }
  current() {
    const row = this.db
      .prepare('SELECT p.* FROM budget_head h JOIN budget_policies p ON p.id=h.policy_id WHERE h.singleton=1')
      .get();
    return row ? {...row, config: JSON.parse(row.config_json)} : null;
  }
  policy() {
    return this.current()?.config || structuredClone(MANUAL_RESOURCE_POLICY);
  }
  rootSnapshot(familyLimit = 1) {
    const choice = this.current(),
      p = choice?.config || structuredClone(MANUAL_RESOURCE_POLICY),
      grant = familyRequestGrant(familyLimit, choice);
    return {
      mode: p.mode,
      currency: p.currency,
      limits: {...p.limits.root, ...(grant ? {requests: grant} : {})},
      maxDurationMs: p.maxDurationMs,
      ...(grant ? {familyDefaultRequests: grant} : {}),
    };
  }
  save(input, {familyDefaultRequests = 0} = {}) {
    const config = normalizeBudgetPolicy(input);
    if (familyDefaultRequests !== 0) {
      if (!Number.isSafeInteger(familyDefaultRequests) || familyDefaultRequests < 2 || familyDefaultRequests > 3)
        throw error('BUDGET_FAMILY_DEFAULT', '小屋默认接话人数须为两至三位伙伴。');
      config.familyDefaultRequests = familyDefaultRequests;
    }
    for (const id of Object.keys(config.quotes))
      if (!this.db.prepare('SELECT id FROM model_configs WHERE id=?').get(id))
        throw error('BUDGET_QUOTE', '计价引用的模型版本不存在');
    return transaction(this.db, () => {
      this.runtime.assertOwner();
      const id = randomUUID(),
        version = this.db.prepare('SELECT COALESCE(MAX(version),0)+1 n FROM budget_policies').get().n;
      this.db
        .prepare('INSERT INTO budget_policies VALUES(?,?,?,?)')
        .run(id, version, JSON.stringify(config), this.runtime.now());
      const changed = this.db.prepare('UPDATE budget_head SET policy_id=? WHERE singleton=1').run(id);
      if (!changed.changes) this.db.prepare('INSERT INTO budget_head VALUES(1,?)').run(id);
      return {id, version, config};
    });
  }
  day(now = this.runtime.now()) {
    return new Date(now + 28800000).toISOString().slice(0, 10);
  }
  total(type, id, bucket, currency = '') {
    const row = this.db
      .prepare(
        'SELECT COALESCE(SUM(a.requests),0) requests,COALESCE(SUM(a.tokens),0) tokens,COALESCE(SUM(a.images),0) images,COALESCE(SUM(a.tools),0) tools,COALESCE(SUM(CASE WHEN r.currency=? THEN a.cost_micros ELSE 0 END),0) costMicros FROM budget_allocations a JOIN budget_reservations r ON r.id=a.reservation_id WHERE a.scope_type=? AND a.scope_id=? AND a.bucket=?'
      )
      .get(currency, type, id, bucket);
    return amount(row);
  }
  reserve(attemptId, estimate) {
    return transaction(this.db, () => {
      const attempt = this.runtime.attempt(attemptId),
        task = this.runtime.assertTask(attempt.task_id);
      if (attempt.state !== 'prepared') throw error('BUDGET_ATTEMPT', '只能为尚未提交的操作预留');
      if (this.db.prepare('SELECT id FROM budget_reservations WHERE attempt_id=?').get(attemptId))
        throw error('BUDGET_DUPLICATE', '本次尝试已有预留');
      const selected = this.current(),
        policy = selected?.config || structuredClone(MANUAL_RESOURCE_POLICY);
      assertQqPermission(this.runtime, task, selected, policy, '自动回复尚未开启，请先明确选择运行限额');
      const root = this.db.prepare('SELECT * FROM task_roots WHERE id=?').get(task.root_id),
        frozen = JSON.parse(root.budget_json);
      if (task.source === 'observe' && attempt.kind === 'model') throw error('OBSERVE_ONLY', '观察模式不能调用模型');
      const reserved = amount(estimate),
        isModel = attempt.kind === 'model';
      reserved.requests = isModel ? 1 : 0;
      reserved.tools = isModel ? 0 : 1;
      reserved.costMicros = 0;
      let currency = '',
        pricing = {mode: 'limited', costEvidence: 'not_measured'};
      if (isModel && policy.mode === 'amount') {
        const quote = policy.quotes[task.config_id];
        if (!quote) throw error('BUDGET_QUOTE', '当前模型版本缺少已配置的单次费用上界');
        if (frozen.mode !== 'amount' || frozen.currency !== policy.currency)
          throw error('ROOT_BUDGET_CHANGED', '原触发的计费模式已变化，请建立明确的新提问');
        reserved.costMicros = quote.maxCostMicros;
        currency = policy.currency;
        pricing = {mode: 'amount', ...quote, costEvidence: 'configured_upper_bound'};
      } else if (isModel && frozen.mode !== policy.mode) throw error('ROOT_BUDGET_CHANGED', '原触发的计费模式已变化');
      if (reserved.images > 3 || reserved.tokens > 130000)
        throw error('REQUEST_RESOURCE_LIMIT', '单次输入超出本版范围');
      const day = this.day(),
        scopes = [
          ['request', attempt.id, 'all'],
          ['root', task.root_id, 'all'],
          ['role', task.role_id, day],
          ['scene', task.scene_id, day],
          ['global', 'all', day],
        ];
      for (const [type, id, bucket] of scopes) {
        const totals = this.total(type, id, bucket, currency),
          cap = {...policy.limits[type]};
        if (type === 'root') {
          cap.requests = Math.max(cap.requests, familyRequestGrant(frozen.familyDefaultRequests, selected));
          for (const k of metrics) cap[k] = Math.min(cap[k], frozen.limits[k]);
        }
        for (const k of metrics) {
          if (k === 'costMicros' && !currency) continue;
          if (totals[k] + reserved[k] > cap[k])
            throw error(
              'BUDGET_EXCEEDED',
              {request: '单次请求', root: '本次触发', role: '角色今天', scene: '场景今天', global: '今天全局'}[type] +
                '的' +
                {requests: '请求次数', tokens: '用量', images: '图片数量', tools: '工具次数', costMicros: '费用预留'}[
                  k
                ] +
                '已达限额'
            );
        }
      }
      let usageId = null;
      if (isModel) {
        const role = this.store.role(task.role_id);
        if (this.store.usage(task.role_id).charged + reserved.tokens > role.daily_limit)
          throw error('ROLE_BUDGET_EXCEEDED', '这个角色今天的额度已用完');
        usageId = randomUUID();
        this.db
          .prepare("INSERT INTO usage VALUES(?,?,?,?,NULL,NULL,'reserved',?)")
          .run(usageId, task.role_id, day, reserved.tokens, this.runtime.now());
      }
      if (usageId && attempt.request_id)
        this.db
          .prepare(
            "UPDATE model_requests SET usage_id=? WHERE id=? AND role_id=? AND config_id=? AND status='preparing'"
          )
          .run(usageId, attempt.request_id, task.role_id, task.config_id);
      const id = randomUUID();
      this.db
        .prepare("INSERT INTO budget_reservations VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,'reserved',?,NULL)")
        .run(
          id,
          attempt.id,
          usageId,
          task.root_id,
          task.role_id,
          task.scene_id,
          selected?.id || null,
          day,
          currency,
          JSON.stringify(pricing),
          JSON.stringify(reserved),
          this.runtime.now()
        );
      for (const [type, scopeId, bucket] of scopes)
        this.db
          .prepare('INSERT INTO budget_allocations VALUES(?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            type,
            scopeId,
            bucket,
            reserved.requests,
            reserved.tokens,
            reserved.images,
            reserved.tools,
            reserved.costMicros
          );
      return {id, usageId, reserved, day, currency};
    });
  }
  reservationForAttempt(id) {
    return this.db.prepare('SELECT * FROM budget_reservations WHERE attempt_id=?').get(id) || null;
  }
  assertSubmission(attemptId) {
    const r = this.reservationForAttempt(attemptId),
      attempt = this.runtime.attempt(attemptId),
      task = this.runtime.assertTask(attempt.task_id);
    if (!r || r.state !== 'reserved') throw error('BUDGET_NOT_RESERVED', '提交前没有有效预算预留');
    const selected = this.current(),
      policy = selected?.config || structuredClone(MANUAL_RESOURCE_POLICY),
      root = this.db.prepare('SELECT budget_json FROM task_roots WHERE id=?').get(task.root_id),
      frozen = JSON.parse(root.budget_json);
    assertQqPermission(this.runtime, task, selected, policy, '自动回复已关闭');
    const originalMode = r.policy_id
      ? JSON.parse(this.db.prepare('SELECT config_json FROM budget_policies WHERE id=?').get(r.policy_id).config_json)
          .mode
      : 'limited';
    if (originalMode !== policy.mode) throw error('BUDGET_MODE_CHANGED', '工具准备期间计量模式已变化');
    if (attempt.kind === 'model') {
      if (JSON.parse(r.pricing_json).mode !== policy.mode || r.currency !== policy.currency)
        throw error('BUDGET_MODE_CHANGED', '计费模式已变化，旧预留不能继续提交');
      if (
        policy.mode === 'amount' &&
        (!policy.quotes[task.config_id] ||
          policy.quotes[task.config_id].maxCostMicros > JSON.parse(r.estimated_json).costMicros)
      )
        throw error('BUDGET_QUOTE_CHANGED', '当前费用上界高于已预留额度');
    }
    for (const a of this.db.prepare('SELECT * FROM budget_allocations WHERE reservation_id=?').all(r.id)) {
      const total = this.total(a.scope_type, a.scope_id, a.bucket, r.currency),
        cap = {...policy.limits[a.scope_type]};
      if (a.scope_type === 'root') {
        cap.requests = Math.max(cap.requests, familyRequestGrant(frozen.familyDefaultRequests, selected));
        for (const k of metrics) cap[k] = Math.min(cap[k], frozen.limits[k]);
      }
      for (const k of metrics) {
        if (k === 'costMicros' && !r.currency) continue;
        if (total[k] > cap[k]) throw error('BUDGET_EXCEEDED', '已调整的运行限额不允许提交这次操作');
      }
    }
    return true;
  }
  settle(id, {usage = null, notSubmitted = false, unknown = false} = {}) {
    return transaction(this.db, () => {
      const r = this.db.prepare('SELECT * FROM budget_reservations WHERE id=?').get(id);
      if (!r) throw error('BUDGET_MISSING', '没有这笔预算预留');
      if (['released', 'settled'].includes(r.state)) return r;
      const estimate = JSON.parse(r.estimated_json),
        attempt = this.runtime.attempt(r.attempt_id),
        isModel = attempt.kind === 'model';
      if (notSubmitted && r.state !== 'reserved') throw error('BUDGET_UNKNOWN', '未知请求的预留不能凭本地重试被释放');
      const input = usage?.prompt_tokens,
        output = usage?.completion_tokens,
        known =
          Number.isSafeInteger(input) &&
          input >= 0 &&
          Number.isSafeInteger(output) &&
          output >= 0 &&
          Number.isSafeInteger(input + output) &&
          input + output <= 1e12;
      const uncertain = unknown || (isModel && !known && !notSubmitted);
      const actual = notSubmitted ? amount({}) : {...estimate, ...(isModel && known ? {tokens: input + output} : {})};
      const state = notSubmitted ? 'released' : uncertain ? 'unknown' : 'settled';
      if (r.state === 'unknown' && state === 'unknown') return r;
      // Money stays at the configured ceiling: token usage is not a supplier bill.
      this.db
        .prepare('UPDATE budget_reservations SET actual_json=?,state=?,settled=? WHERE id=?')
        .run(
          uncertain ? null : JSON.stringify({...actual, costEvidence: JSON.parse(r.pricing_json).costEvidence}),
          state,
          this.runtime.now(),
          id
        );
      if (!uncertain)
        this.db
          .prepare(
            'UPDATE budget_allocations SET requests=?,tokens=?,images=?,tools=?,cost_micros=? WHERE reservation_id=?'
          )
          .run(actual.requests, actual.tokens, actual.images, actual.tools, actual.costMicros, id);
      if (r.usage_id)
        this.db
          .prepare('UPDATE usage SET input=?,output=?,status=? WHERE id=?')
          .run(
            notSubmitted ? 0 : known && !unknown ? input : null,
            notSubmitted ? 0 : known && !unknown ? output : null,
            notSubmitted ? 'not_submitted' : uncertain ? 'usage_unknown' : 'complete',
            r.usage_id
          );
      if (known && actual.tokens > estimate.tokens)
        this.runtime.setPaused({type: 'platform', id: 'all'}, true, 'USAGE_EXCEEDED_ESTIMATE');
      return {...r, state, actual};
    });
  }
  recover() {
    for (const r of this.db
      .prepare(
        "SELECT r.*,a.state AS attempt_state FROM budget_reservations r JOIN task_attempts a ON a.id=r.attempt_id WHERE r.state='reserved'"
      )
      .all()) {
      if (r.attempt_state === 'prepared') {
        this.settle(r.id, {notSubmitted: true});
        if (r.usage_id)
          this.db
            .prepare("UPDATE model_requests SET status='failed',error_code='LOCAL_NOT_SUBMITTED' WHERE usage_id=?")
            .run(r.usage_id);
      } else this.settle(r.id, {unknown: true});
    }
  }
  snapshot(roleId = null, sceneId = null) {
    const current = this.current(),
      policy = current?.config || structuredClone(MANUAL_RESOURCE_POLICY),
      day = this.day(),
      currencies = this.db
        .prepare("SELECT DISTINCT currency FROM budget_reservations WHERE day=? AND currency<>''")
        .all(day)
        .map(r => r.currency);
    if (policy.currency && !currencies.includes(policy.currency)) currencies.push(policy.currency);
    return {
      configured: !!current,
      version: current?.version || 0,
      policy,
      timeZone: 'Asia/Shanghai',
      day,
      global: this.total('global', 'all', day),
      role: roleId ? this.total('role', roleId, day) : null,
      scene: sceneId ? this.total('scene', sceneId, day) : null,
      money: currencies.map(currency => ({
        currency,
        global: this.total('global', 'all', day, currency).costMicros,
        kind: 'configured_upper_bound',
      })),
      unknownReservations: this.db
        .prepare("SELECT COUNT(*) n FROM budget_reservations WHERE state IN ('reserved','unknown')")
        .get().n,
    };
  }
}
