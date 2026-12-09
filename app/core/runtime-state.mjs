import {randomUUID, createHash} from 'node:crypto';
import {transaction, roleModelVersion} from './role-models.mjs';
import {BudgetLedger} from './budget.mjs';
import {recoverySnapshot, planRuntimeRecovery, applyRuntimeRecovery} from './runtime-recovery.mjs';
import {recordTaskOrder} from './turn-order.mjs';
export const runtimeError = (code, message) => Object.assign(new Error(message), {code});
export const fingerprint = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
const parse = value => JSON.parse(value);
const finalTasks = new Set(['completed', 'failed', 'unknown', 'cancelled', 'expired']);
const terminalAttempts = new Set(['succeeded', 'rejected', 'unknown', 'not_submitted', 'cancelled']);
export function reliableEventId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? String(value) : null;
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.trim() !== value ||
    value.length > 160 ||
    /[\u0000-\u001f]/.test(value)
  )
    return null;
  return value;
}
export class RuntimeState {
  constructor(store, {now = Date.now} = {}) {
    this.store = store;
    this.db = store.db;
    this.now = now;
    this.budget = new BudgetLedger(this);
  }
  assertOwner() {
    this.store.executionLock.assert();
  }
  control(type, id) {
    return (
      this.db.prepare('SELECT * FROM execution_controls WHERE scope_type=? AND scope_id=?').get(type, id) || {
        scope_type: type,
        scope_id: id,
        epoch: 0,
        paused: 0,
      }
    );
  }
  scopes(roleId, sceneId) {
    return [
      {type: 'platform', id: 'all'},
      ...(roleId ? [{type: 'role', id: roleId}] : []),
      ...(sceneId ? [{type: 'scene', id: sceneId}] : []),
    ];
  }
  gate(roleId, sceneId) {
    this.assertOwner();
    return this.scopes(roleId, sceneId).map(scope => ({...scope, epoch: this.control(scope.type, scope.id).epoch}));
  }
  assertGate(roleId, sceneId, recorded = null) {
    this.assertOwner();
    this.store.assertExternalAllowed();
    for (const scope of this.scopes(roleId, sceneId)) {
      const current = this.control(scope.type, scope.id),
        old = recorded?.find(x => x.type === scope.type && x.id === scope.id);
      if (current.paused || (recorded && (!old || old.epoch !== current.epoch)))
        throw runtimeError('RUNTIME_STOPPED', '这个运行范围已停止，旧任务不会自动恢复');
    }
  }
  setPaused({type, id}, paused, reason = 'owner_control') {
    if (
      !['platform', 'role', 'scene'].includes(type) ||
      typeof id !== 'string' ||
      !id ||
      (type === 'platform' && id !== 'all')
    )
      throw runtimeError('BAD_SCOPE', '停止范围无效');
    if (type === 'role') this.store.role(id);
    if (type === 'scene' && !this.db.prepare('SELECT id FROM scenes WHERE id=?').get(id))
      throw runtimeError('BAD_SCOPE', '场景不存在');
    return transaction(this.db, () => {
      this.assertOwner();
      const old = this.control(type, id);
      if (!!old.paused === paused) return {type, id, paused, epoch: old.epoch, changed: false};
      const epoch = old.epoch + 1,
        changed = this.db
          .prepare(
            'UPDATE execution_controls SET epoch=?,paused=?,reason=?,changed=? WHERE scope_type=? AND scope_id=?'
          )
          .run(epoch, paused ? 1 : 0, reason, this.now(), type, id);
      if (!changed.changes)
        this.db
          .prepare('INSERT INTO execution_controls VALUES(?,?,?,?,?,?)')
          .run(type, id, epoch, paused ? 1 : 0, reason, this.now());
      if (paused) {
        const filter = type === 'platform' ? '1' : type === 'role' ? 'role_id=?' : 'scene_id=?';
        this.db
          .prepare(
            "UPDATE runtime_tasks SET state='cancelled',reason=? WHERE state IN ('queued','running','ready') AND " +
              filter
          )
          .run(reason, ...(type === 'platform' ? [] : [id]));
        this.db.exec(
          "UPDATE outbox_parts SET state='cancelled' WHERE state='ready' AND task_id IN (SELECT id FROM runtime_tasks WHERE state='cancelled')"
        );
      }
      return {type, id, paused, epoch, changed: true, acknowledgedBy: this.store.executionLock.id};
    });
  }
  registerBinding(accountId, selfId) {
    const account = this.store.accounts().find(x => x.id === accountId);
    if (!account || !/^[1-9]\d{4,14}$/.test(selfId) || (account.self_id && account.self_id !== selfId))
      throw runtimeError('ACCOUNT_IDENTITY', '接入身份尚未核对');
    return transaction(this.db, () => {
      let binding = this.db.prepare('SELECT * FROM channel_bindings WHERE self_id=?').get(selfId);
      if (!binding) {
        const id = this.db.prepare('SELECT id FROM channel_bindings WHERE id=?').get(accountId)
          ? randomUUID()
          : accountId;
        this.db
          .prepare("INSERT INTO channel_bindings VALUES(?,'onebot',?,?,?,1,'active',?)")
          .run(id, selfId, account.role_id, accountId, this.now());
        binding = this.binding(id);
      } else if (binding.role_id !== account.role_id && binding.state !== 'conflict') {
        this.db.prepare("UPDATE channel_bindings SET state='conflict',version=version+1 WHERE id=?").run(binding.id);
        this.store.memory.invalidateKey('A:' + binding.id, 'account_role_conflict');
        this.cancelBindingTasks(binding.id, 'ACCOUNT_ROLE_CONFLICT');
        binding = this.binding(binding.id);
      }
      return binding;
    });
  }
  binding(id) {
    return this.db.prepare('SELECT * FROM channel_bindings WHERE id=?').get(id) || null;
  }
  selectBinding(bindingId, accountId, selfId) {
    const binding = this.binding(bindingId),
      account = this.store.accounts().find(x => x.id === accountId);
    if (!binding || binding.self_id !== selfId || !account || (account.self_id && account.self_id !== selfId))
      throw runtimeError('ACCOUNT_IDENTITY', '必须先核对所选QQ连接');
    return transaction(this.db, () => {
      this.db
        .prepare(
          "UPDATE channel_bindings SET role_id=?,active_account_id=?,state='active',version=version+1 WHERE id=?"
        )
        .run(account.role_id, accountId, bindingId);
      this.store.memory.invalidateKey('A:' + bindingId, 'primary_connection_changed');
      this.cancelBindingTasks(bindingId, 'PRIMARY_CONNECTION_CHANGED');
      return this.binding(bindingId);
    });
  }
  cancelBindingTasks(id, reason) {
    for (const task of this.db
      .prepare("SELECT id,route_json FROM runtime_tasks WHERE state IN ('queued','running','ready')")
      .all())
      if (parse(task.route_json).accountId === id) this.cancelTask(task.id, reason);
  }
  accountChanged(id) {
    return transaction(this.db, () => {
      for (const b of this.db.prepare('SELECT * FROM channel_bindings WHERE active_account_id=? OR id=?').all(id, id)) {
        const account = this.store.accounts().find(a => a.id === b.active_account_id);
        const state = !account || account.role_id !== b.role_id ? 'conflict' : b.state;
        this.db.prepare('UPDATE channel_bindings SET state=?,version=version+1 WHERE id=?').run(state, b.id);
        this.store.memory.invalidateKey('A:' + b.id, 'account_configuration_changed');
        this.cancelBindingTasks(b.id, 'ACCOUNT_CONFIGURATION_CHANGED');
      }
    });
  }
  receive({selfId, kind, peerId, senderId, eventId, payloadHash, accountId, generation}) {
    if (
      !/^[1-9]\d{4,14}$/.test(selfId) ||
      !/^[1-9]\d{4,14}$/.test(peerId) ||
      !/^[1-9]\d{4,14}$/.test(senderId) ||
      !['private', 'group'].includes(kind)
    )
      throw runtimeError('BAD_EVENT', 'QQ事件范围无效');
    const external = reliableEventId(eventId),
      key = external === null ? null : JSON.stringify(['onebot', selfId, kind, peerId, external]);
    return transaction(this.db, () => {
      this.assertOwner();
      let row = key ? this.db.prepare('SELECT * FROM inbox_events WHERE event_key=?').get(key) : null;
      const duplicate = !!row;
      if (!row) {
        const id = randomUUID();
        this.db
          .prepare('INSERT INTO inbox_events VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            key,
            selfId,
            kind,
            peerId,
            external,
            senderId,
            payloadHash,
            external === null ? 'blocked' : 'received',
            external === null ? 'NO_RELIABLE_EVENT_ID' : null,
            this.now()
          );
        row = this.db.prepare('SELECT * FROM inbox_events WHERE id=?').get(id);
      } else if (row.payload_hash !== payloadHash) {
        this.db
          .prepare("UPDATE inbox_events SET state='conflict',reason='EVENT_CONTENT_CHANGED' WHERE id=?")
          .run(row.id);
        for (const task of this.db.prepare('SELECT id FROM runtime_tasks WHERE event_id=?').all(row.id))
          this.cancelTask(task.id, 'EVENT_CONTENT_CHANGED');
        row = {...row, state: 'conflict'};
      }
      if (this.db.prepare('SELECT COUNT(*) n FROM inbox_receipts WHERE event_id=?').get(row.id).n < 20)
        this.db
          .prepare('INSERT INTO inbox_receipts VALUES(?,?,?,?,?)')
          .run(randomUUID(), row.id, accountId, generation, this.now());
      return {...row, duplicate};
    });
  }
  markInput(id, state, reason = null) {
    this.db.prepare('UPDATE inbox_events SET state=?,reason=? WHERE id=?').run(state, reason, id);
  }
  task(id) {
    const row = this.db.prepare('SELECT * FROM runtime_tasks WHERE id=?').get(id);
    if (!row) throw runtimeError('TASK_MISSING', '任务不存在');
    return row;
  }
  managementTask(roleId, input) {
    return transaction(this.db, () => {
      const room = 'local:connection-management:' + roleId,
        c = this.store.memory.conversation(roleId, room, {name: '连接核对', binding: {kind: 'desktop', room}});
      if (c.channel !== 'management')
        this.db.prepare("UPDATE conversations SET channel='management' WHERE id=?").run(c.id);
      return this.createTask({
        roleId,
        room,
        source: 'observe',
        transport: {generationOnly: true},
        input: {...input, maintenance: true},
      });
    });
  }
  createTask({
    roleId,
    room = 'desktop',
    source = 'desktop',
    eventId = null,
    input,
    route = null,
    transport = {},
    rootId = null,
    parentId = null,
    configId = null,
    deadlineMs = 300000,
    familyLimit = 1,
  }) {
    return transaction(this.db, () => {
      this.assertOwner();
      this.store.assertExternalAllowed();
      const c = this.store.memory.conversation(roleId, room),
        scope = this.store.memory.scope(roleId, room);
      this.assertGate(roleId, c.scene_id);
      if (scope.sceneState !== 'active') throw runtimeError('SCENE_CLOSED', '会话受众或成员不可用（场景已关闭）');
      const existing = eventId && this.db.prepare('SELECT * FROM runtime_tasks WHERE event_id=?').get(eventId);
      if (existing) return existing;
      if (
        this.db
          .prepare("SELECT COUNT(*) n FROM runtime_tasks WHERE state IN ('queued','running','ready','sending')")
          .get().n >= 200 ||
        this.db
          .prepare(
            "SELECT COUNT(*) n FROM runtime_tasks WHERE role_id=? AND room=? AND state IN ('queued','running','ready','sending')"
          )
          .get(roleId, room).n >= 20
      )
        throw runtimeError('QUEUE_FULL', '等待中的消息太多，本条未加入自动处理');
      const config = configId ? roleModelVersion(this.db, roleId, configId) : this.store.modelConfig(roleId);
      if (!config) throw runtimeError('MODEL_CONFIGURATION', '角色没有有效的模型配置');
      const now = this.now();
      let root;
      if (rootId) {
        root = this.db.prepare('SELECT * FROM task_roots WHERE id=?').get(rootId);
        if (!root || root.deadline <= now) throw runtimeError('ROOT_EXPIRED', '原触发已经过期');
        if (this.db.prepare('SELECT COUNT(*) n FROM runtime_tasks WHERE root_id=?').get(rootId).n >= 3)
          throw runtimeError('ROOT_ATTEMPTS', '原触发的尝试次数已达上限');
      } else {
        const budget = this.budget.rootSnapshot(
          input.action === 'family_reply' &&
            c.channel === 'desktop-group' &&
            source === 'desktop' &&
            input.family?.limit === familyLimit
            ? familyLimit
            : 1
        );
        root = {id: randomUUID(), deadline: now + Math.min(budget.maxDurationMs, 300000, Math.max(1000, deadlineMs))};
        this.db
          .prepare('INSERT INTO task_roots VALUES(?,?,?,?,?,?)')
          .run(
            root.id,
            eventId,
            source === 'retry_send' ? 'operator' : source,
            JSON.stringify(budget),
            now,
            root.deadline
          );
      }
      const id = randomUUID(),
        binding = route || scope.route;
      this.db
        .prepare('INSERT INTO runtime_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          id,
          root.id,
          parentId,
          eventId,
          roleId,
          c.id,
          c.scene_id,
          room,
          source,
          config.id,
          JSON.stringify(binding),
          JSON.stringify(this.gate(roleId, c.scene_id)),
          JSON.stringify(transport),
          JSON.stringify(input),
          input.messageId || null,
          null,
          'queued',
          source === 'retry_send' || source === 'observe' ? 'not_requested' : 'pending',
          source === 'qq' || source === 'retry_send' ? 'pending' : 'not_requested',
          null,
          now,
          root.deadline
        );
      recordTaskOrder(this.db, id, input.messageId || null);
      if (eventId) this.markInput(eventId, 'queued');
      return this.task(id);
    });
  }
  assertTask(id) {
    const task = this.task(id);
    this.store.groups?.assertTask(task);
    this.assertGate(task.role_id, task.scene_id, parse(task.gate_json));
    if (task.deadline <= this.now()) throw runtimeError('TASK_EXPIRED', '等待太久，本次任务已经过期');
    if (finalTasks.has(task.state)) throw runtimeError('TASK_FINAL', '任务已经结束，不会自动重新执行');
    const scope = this.store.memory.scope(task.role_id, task.room);
    if (
      scope.conversation.id !== task.conversation_id ||
      scope.sceneId !== task.scene_id ||
      scope.sceneState !== 'active' ||
      !scope.verifiedAudience
    )
      throw runtimeError('SCENE_CLOSED', '场景或受众已变化');
    if (!roleModelVersion(this.db, task.role_id, task.config_id))
      throw runtimeError('MODEL_CONFIGURATION', '任务的模型版本不属于该角色');
    if (JSON.stringify(scope.route) !== task.route_json) throw runtimeError('ROUTE_CHANGED', '实际会话目标已变化');
    return task;
  }
  claim(id) {
    return transaction(this.db, () => {
      const task = this.assertTask(id);
      if (task.state !== 'queued') throw runtimeError('TASK_BUSY', '任务已被处理');
      this.db
        .prepare(
          "UPDATE runtime_tasks SET state='running',model_state=CASE WHEN model_state='pending' THEN 'preparing' ELSE model_state END WHERE id=?"
        )
        .run(id);
      return this.task(id);
    });
  }
  cancelTask(id, reason = 'CANCELLED') {
    const t = this.task(id);
    if (['queued', 'running', 'ready'].includes(t.state)) {
      this.db
        .prepare('UPDATE runtime_tasks SET state=?,reason=? WHERE id=?')
        .run(reason === 'TASK_EXPIRED' ? 'expired' : 'cancelled', reason, id);
      this.db.prepare("UPDATE outbox_parts SET state='cancelled' WHERE task_id=? AND state='ready'").run(id);
    }
    return this.task(id);
  }
  finishTask(id, state, reason = null, {modelState, sendState, contextId} = {}) {
    const old = this.task(id);
    this.db
      .prepare('UPDATE runtime_tasks SET state=?,reason=?,model_state=?,send_state=?,context_id=? WHERE id=?')
      .run(
        finalTasks.has(old.state) ? old.state : state,
        reason || old.reason,
        modelState || old.model_state,
        sendState || old.send_state,
        contextId || old.context_id,
        id
      );
    return this.task(id);
  }
  prepareAttempt(taskId, kind, {requestId = null, contextId = null, payloadHash, transport = {}} = {}) {
    return transaction(this.db, () => {
      this.assertTask(taskId);
      const ordinal = this.db
        .prepare('SELECT COALESCE(MAX(ordinal),0)+1 n FROM task_attempts WHERE task_id=?')
        .get(taskId).n;
      if (ordinal > 12) throw runtimeError('TOOL_LIMIT', '本轮操作次数已达上限');
      const id = randomUUID();
      this.db
        .prepare("INSERT INTO task_attempts VALUES(?,?,?,?,?,?,?,?,?,'prepared',NULL,?,NULL)")
        .run(
          id,
          taskId,
          ordinal,
          kind,
          requestId,
          contextId,
          payloadHash || fingerprint(''),
          this.store.executionLock.id,
          JSON.stringify(transport),
          this.now()
        );
      return this.attempt(id);
    });
  }
  attempt(id) {
    const a = this.db.prepare('SELECT * FROM task_attempts WHERE id=?').get(id);
    if (!a) throw runtimeError('ATTEMPT_MISSING', '操作尝试不存在');
    return a;
  }
  submitAttempt(id, validate = () => true) {
    return transaction(this.db, () => {
      const a = this.attempt(id),
        task = this.assertTask(a.task_id);
      if (a.state !== 'prepared' || a.executor_id !== this.store.executionLock.id)
        throw runtimeError('ATTEMPT_OWNER', '本次操作没有有效执行权');
      this.budget.assertSubmission(id);
      if (validate(task, a) !== true) throw runtimeError('FINAL_CHECK', '提交前核对未通过');
      this.assertTask(task.id);
      this.db.prepare("UPDATE task_attempts SET state='submitted' WHERE id=?").run(id);
      if (a.kind === 'model')
        this.db.prepare("UPDATE runtime_tasks SET model_state='submitted' WHERE id=?").run(task.id);
      return this.attempt(id);
    });
  }
  finishAttempt(id, state, evidence = {}) {
    const a = this.attempt(id);
    if (terminalAttempts.has(a.state)) return a;
    this.db
      .prepare('UPDATE task_attempts SET state=?,evidence_json=?,ended=? WHERE id=?')
      .run(state, JSON.stringify(evidence), this.now(), id);
    return this.attempt(id);
  }
  createParts(taskId, contextId, parts) {
    return transaction(this.db, () => {
      const task = this.assertTask(taskId);
      this.store.memory.assertContext(contextId, {
        roleId: task.role_id,
        room: task.room,
        route: parse(task.route_json),
      });
      if (!Array.isArray(parts) || !parts.length || parts.length > 4)
        throw runtimeError('PART_LIMIT', '发送内容超出本轮范围');
      if (this.db.prepare('SELECT id FROM outbox_parts WHERE task_id=?').get(taskId))
        throw runtimeError('PART_EXISTS', '已冻结的回复不能被覆盖');
      parts.forEach((part, ordinal) => {
        if (!['text', 'image'].includes(part.kind) || typeof part.payload !== 'object')
          throw runtimeError('BAD_PART', '发送部分无效');
        const payload = JSON.stringify(part.payload);
        this.db
          .prepare("INSERT INTO outbox_parts VALUES(?,?,?,?,?,?,?,'ready',NULL,NULL,?)")
          .run(randomUUID(), taskId, ordinal, part.kind, payload, fingerprint(payload), contextId, this.now());
      });
      this.finishTask(taskId, 'ready', null, {
        contextId,
        modelState: task.model_state === 'not_requested' ? 'not_requested' : 'completed',
        sendState: 'ready',
      });
      return this.parts(taskId);
    });
  }
  parts(taskId) {
    return this.db.prepare('SELECT * FROM outbox_parts WHERE task_id=? ORDER BY ordinal').all(taskId);
  }
  markPartSubmitted(id, attemptId) {
    this.db
      .prepare("UPDATE outbox_parts SET state='submitted',attempt_id=? WHERE id=? AND state='ready'")
      .run(attemptId, id);
  }
  finishPart(id, state, receipt = null) {
    this.db
      .prepare("UPDATE outbox_parts SET state=?,receipt=? WHERE id=? AND state='submitted'")
      .run(state, receipt, id);
  }
  review({taskId, partId = null, outcome, note}) {
    const t = this.task(taskId);
    if (
      !['unknown', 'failed', 'completed', 'cancelled', 'expired'].includes(t.state) ||
      !['verified_sent', 'verified_not_sent', 'still_unknown', 'abandoned'].includes(outcome) ||
      typeof note !== 'string' ||
      !note.trim() ||
      note.length > 1500
    )
      throw runtimeError('BAD_REVIEW', '请填写具体核对结果和依据');
    if (partId && !this.parts(taskId).some(p => p.id === partId))
      throw runtimeError('BAD_REVIEW', '核对部分不属于本任务');
    return transaction(this.db, () => {
      const id = randomUUID(),
        number = this.db
          .prepare('SELECT COALESCE(MAX(number),0)+1 n FROM operation_reviews WHERE task_id=?')
          .get(taskId).n;
      this.db
        .prepare("INSERT INTO operation_reviews VALUES(?,?,?,?,?,?,'human:local-owner',?)")
        .run(id, taskId, number, partId, outcome, note.trim(), this.now());
      return {id, outcome, evidenceType: 'human_observation'};
    });
  }
  circuit(key) {
    return this.db.prepare('SELECT * FROM runtime_circuits WHERE circuit_key=?').get(key) || {failures: 0, paused: 0};
  }
  circuitResult(key, success) {
    const old = this.circuit(key),
      failures = success ? 0 : old.failures + 1,
      paused = old.paused || failures >= 3 ? 1 : 0,
      reason = paused ? 'CONSECUTIVE_FAILURES' : null;
    const r = this.db
      .prepare('UPDATE runtime_circuits SET failures=?,paused=?,reason=?,changed=? WHERE circuit_key=?')
      .run(failures, paused, reason, this.now(), key);
    if (!r.changes)
      this.db.prepare('INSERT INTO runtime_circuits VALUES(?,?,?,?,?)').run(key, failures, paused, reason, this.now());
  }
  resetCircuit(key) {
    this.assertOwner();
    if (
      typeof key !== 'string' ||
      !this.db.prepare('SELECT circuit_key FROM runtime_circuits WHERE circuit_key=?').get(key)
    )
      throw runtimeError('BAD_CIRCUIT', '暂停项不存在');
    this.db
      .prepare('UPDATE runtime_circuits SET failures=0,paused=0,reason=NULL,changed=? WHERE circuit_key=?')
      .run(this.now(), key);
  }
  recover() {
    return transaction(this.db, () =>
      applyRuntimeRecovery(this.db, planRuntimeRecovery(recoverySnapshot(this.db), {now: this.now()}))
    );
  }

  list(roleId = null) {
    return this.db
      .prepare(
        'SELECT t.*,o.sequence AS queue_sequence,o.kind AS order_kind FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id WHERE (? IS NULL OR t.role_id=?) ORDER BY o.sequence DESC LIMIT 100'
      )
      .all(roleId, roleId)
      .map(row => ({
        ...row,
        route: parse(row.route_json),
        input: parse(row.input_json),
        parts: this.parts(row.id),
        attempts: this.db.prepare('SELECT * FROM task_attempts WHERE task_id=? ORDER BY ordinal').all(row.id),
        reviews: this.db.prepare('SELECT * FROM operation_reviews WHERE task_id=? ORDER BY number').all(row.id),
      }));
  }
}
