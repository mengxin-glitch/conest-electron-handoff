import {EventEmitter} from 'node:events';
import {Store, uid, text} from './database.mjs';
import {beginBoot, finishBoot, autoSafeModeIfNeeded, safeModeStatus} from './safe-mode.mjs';
import {bindPrivateCandidate, isPrivateCandidate} from './offline-environment.mjs';
import {complete, listModels as listModelIds, modelBase, modelPayload} from './model.mjs';
import {buildTurnMessages} from './turn-messages.mjs';
import {ModelCallError, outcomeForCode, waitModelResult} from './model-outcome.mjs';
import {roleModelVersion, modelCredentialRef, transaction} from './role-models.mjs';
import {TaskRunner, EXECUTION_TASK} from './task-runner.mjs';
import {fingerprint} from './runtime-state.mjs';
import {FeatureRegistry, createBuiltinFeatures, getDefaultFeatures, getTaskAdapter} from './kernel/index.mjs';

export class Studio extends EventEmitter {
  constructor({
    directory,
    vault,
    model = complete,
    executionLock,
    now,
    offlineEnvironment,
    privateCandidate,
    autoEnrollNewWithdrawals = false,
    connectorFactory = null,
    trackBoot = false,
    features = [],
    enabledFeatures = null,
    disabledFeatures = [],
    featureOptions = {},
  }) {
    super();
    this.db = new Store(directory, {executionLock, now, autoEnrollNewWithdrawals});
    this.db.withdrawals.ownerActive = () => !this.closed;
    this.vault = vault;
    this.trackBoot = trackBoot === true;
    if (this.trackBoot) {
      beginBoot(this.db);
      this.safe = autoSafeModeIfNeeded(this.db);
    } else {
      this.safe = safeModeStatus(this.db);
    }
    this.model = model;
    if (privateCandidate) {
      try {
        if (offlineEnvironment) throw Error('不同离线环境须分别启动。');
        bindPrivateCandidate(privateCandidate, this);
      } catch (error) {
        this.closed = true;
        this.db.close();
        throw error;
      }
    }
    this.connectorFactory =
      connectorFactory ||
      (options => {
        const adapter = this.features?.getTaskHandler('onebot') || getTaskAdapter('onebot');
        if (!adapter) throw new Error('QQ OneBot 接入模块未启用');
        return adapter.createConnector(options);
      });
    this.connections = new Map();
    this.jobs = new Map();
    this.runner = new TaskRunner(this);
    try {
      this.features = this._initFeatures({
        features,
        enabledFeatures,
        disabledFeatures,
        featureOptions,
        offlineEnvironment,
      });
      this.simulation ??= null;
      if (offlineEnvironment && !this.features.isEnabled('groups')) {
        throw new Error('离线群演练需要启用 groups 功能模块。');
      }
    } catch (error) {
      this.closed = true;
      this.db.close();
      throw error;
    }
    queueMicrotask(() => {
      if (!this.closed) this.runner.kick();
    });
  }

  _initFeatures({features, enabledFeatures, disabledFeatures, featureOptions, offlineEnvironment}) {
    if (features instanceof FeatureRegistry) {
      if (!features.mounted) {
        features.mount(
          {
            studio: this,
            db: this.db,
            vault: this.vault,
            runner: this.runner,
            events: this,
            options: {offlineEnvironment},
          },
          {target: this, enabled: enabledFeatures, disabled: disabledFeatures, featureOptions}
        );
      }
      return features;
    }
    const registry = new FeatureRegistry();
    const customIds = new Set(features.map(f => f?.id).filter(Boolean));
    for (const builtin of createBuiltinFeatures()) {
      if (!customIds.has(builtin.id)) registry.register(builtin);
    }
    for (const optional of getDefaultFeatures()) {
      if (!customIds.has(optional.id)) registry.register(optional);
    }
    for (const custom of features) registry.register(custom);
    registry.mount(
      {studio: this, db: this.db, vault: this.vault, runner: this.runner, events: this, options: {offlineEnvironment}},
      {target: this, enabled: enabledFeatures, disabled: disabledFeatures, featureOptions}
    );
    return registry;
  }

  snapshot() {
    const template = this.db.setting('model', {});
    const pausedScopes = this.db.db
      .prepare(
        'SELECT scope_type AS type,scope_id AS id FROM execution_controls WHERE paused=1 ORDER BY scope_type,scope_id'
      )
      .all()
      .map(({type, id}) => ({type, id}));
    return this.features.applySnapshot({
      withdrawals: this.db.withdrawals.status(),
      offline: {
        profile: !!this.db.setting('offline.profile', null),
        active: isPrivateCandidate(this.db),
      },
      groups: this.db.groups.list(),
      roles: this.db.roles().map(r => ({
        ...r,
        aliases: this.db.aliases(r.id),
        personaInfo: this.db.memory.personaInfo(r.id),
        modelConfig: this.db.publicModelConfig(r.id),
        usage: this.db.usage(r.id),
      })),
      accounts: this.db.accounts().map(a => ({
        ...a,
        status: this.connections.get(a.id)?.status || 'disconnected',
        login: this.connections.get(a.id)?.login || null,
      })),
      model: {},
      hasModelTemplate: !!template.baseUrl && !!template.model,
      events: this.db.events(),
      plugins: this.plugins.list(),
      safe: safeModeStatus(this.db),
      busy: [...this.jobs].filter(([, job]) => job.blocksComposer !== false).map(([key]) => key),
      recovery: this.db.recoveryStatus(),
      integrity: this.db.turnOrderStatus(),
      capabilities: this.features.capabilities(),
      runtime: {
        paused: pausedScopes.some(scope => scope.type === 'platform' && scope.id === 'all'),
        pausedScopes,
        automatic: !!this.db.runtime.budget.current()?.config.automatic,
      },
    });
  }
  update() {
    if (!this.closed) this.emit('change');
  }
  cancelInvalidated() {
    for (const controller of this.jobs.values()) {
      try {
        if (controller.contextId) this.db.memory.assertContext(controller.contextId);
        else if (controller.taskId)
          this.runner.assertInput(this.db.runtime.task(controller.taskId), controller.inputProof);
        if (controller.taskId) this.db.runtime.assertTask(controller.taskId);
        this.db.runtime.assertGate(controller.roleId, controller.sceneId);
      } catch {
        controller.abort(Object.assign(new Error('来源或授权已变化'), {code: 'CONTEXT_INVALIDATED'}));
      }
    }
  }
  saveRole(data, {personaApproval} = {}) {
    this.db.assertWritable('保存角色设定');
    const role = this.db.saveRole(data, {personaApproval});
    this.cancelInvalidated();
    this.update();
    return role;
  }
  saveMemory(data) {
    this.db.assertWritable('保存记忆');
    const id = this.db.saveMemory(data);
    this.update();
    return id;
  }
  reviseMemory(data) {
    this.db.assertWritable('更正或撤回记忆');
    const result = this.db.reviseMemory(data);
    this.cancelInvalidated();
    this.update();
    return result;
  }
  updateScene(data) {
    this.db.memory.updateScene(data.roleId, data.sceneId, data);
    this.cancelInvalidated();
    this.update();
    return true;
  }
  async saveModel(data) {
    if (typeof data.roleId !== 'string' || !data.roleId) throw new Error('请指定要修改模型设置的角色');
    const before = this.db.modelConfig(data.roleId),
      expectedConfigId = data.expectedConfigId === undefined ? before?.id || null : data.expectedConfigId;
    const key = String(data.key || '').trim();
    if (key.length > 8000 || /[\r\n]/.test(key)) throw new Error('密钥格式无效');
    if (key && (data.settings?.authMode || data.authMode) === 'none') throw new Error('无需密钥模式请留空密钥输入框');
    let sealedCredential;
    if (key) {
      if (typeof this.vault.encrypt !== 'function') throw new Error('凭证保护接口不可用，设置未保存');
      try {
        sealedCredential = await this.vault.encrypt(key);
      } catch {
        throw new Error('凭证保护失败，模型设置没有保存');
      }
    }
    this.db.assertWritable('保存模型设置');
    const result = this.db.publishModel({
      roleId: data.roleId,
      settings: data.settings || data,
      sealedCredential,
      expectedConfigId,
      clearCredential: data.clearCredential === true,
    });
    this.db.log(data.roleId, 'model-config', '已保存当前角色模型配置 v' + result.version);
    this.update();
    return this.db.publicModelConfig(data.roleId);
  }
  async saveAccount(data) {
    const id = data.id || uid(),
      revision = this.db.accountRevision(id),
      token = String(data.token || '').trim();
    if (token.length > 8000 || /[\r\n]/.test(token)) throw new Error('接入令牌格式无效');
    let sealedCredential;
    if (token) {
      if (typeof this.vault.encrypt !== 'function') throw new Error('凭证保护接口不可用，接入未保存');
      try {
        sealedCredential = await this.vault.encrypt(token);
      } catch {
        throw new Error('凭证保护失败，接入未保存');
      }
    }
    this.db.assertWritable('保存接入配置');
    const saved = this.db.saveAccount({
      id: data.id ? data.id : undefined,
      newId: id,
      roleId: data.roleId,
      name: data.name,
      wsUrl: data.wsUrl,
      selfId: data.selfId,
      owners: data.owners,
      replyEnabled: data.replyEnabled,
      sealedCredential,
      expectedRevision: revision.version,
    });
    this.disconnect(saved);
    this.cancelInvalidated();
    this.update();
    return saved;
  }
  async checkCredential(roleId) {
    const binding = this.db.modelConfig(roleId);
    if (!binding || binding.status === 'unconfigured') throw new Error('先保存当前角色的模型配置');
    if (binding.settings.authMode === 'none')
      return {roleId, configVersion: binding.version, authMode: 'none', readable: null};
    const ref = modelCredentialRef(this.db.db, binding);
    if (!ref) throw new Error('请为当前角色的模型地址设置凭证');
    let value;
    try {
      value = await this.vault.get(ref);
    } catch {
      throw new Error('当前角色的本机凭证无法读取，请重新设置');
    }
    if (typeof value !== 'string' || !value) throw new Error('当前角色的本机凭证缺失');
    return {roleId, configVersion: binding.version, authMode: 'bearer', readable: true};
  }
  async listModels({roleId, baseUrl, key, authMode} = {}) {
    const guard = () => {
      if (this.closed) throw new Error('程序已经关闭');
      if (this.db.setting('offline.profile', null))
        throw Object.assign(new Error('离线演练不读取真实模型列表。'), {code: 'OFFLINE_PROFILE_LOCKED'});
      this.db.assertExternalAllowed();
    };
    guard();
    const binding = roleId ? this.db.modelConfig(roleId) : null;
    const requested = String(baseUrl ?? binding?.settings?.baseUrl ?? '').trim();
    if (!requested) throw new Error('请先填写接口地址');
    modelBase(requested);
    const mode = authMode ?? binding?.settings?.authMode ?? 'bearer';
    if (!['bearer', 'none'].includes(mode)) throw new Error('模型认证方式无效');
    let credential = String(key ?? '').trim();
    if (credential.length > 8000 || /[\r\n]/.test(credential)) throw new Error('密钥格式无效');
    if (mode === 'none' && credential) throw new Error('无需密钥模式请留空密钥输入框');
    if (mode === 'bearer' && !credential) {
      const ref = modelCredentialRef(this.db.db, binding, requested);
      if (!ref)
        throw Object.assign(new Error('请填写此接口地址的 API 密钥；已保存的密钥仅用于原地址。'), {
          code: 'MODEL_CREDENTIAL_REQUIRED',
        });
      try {
        credential = await this.vault.get(ref);
      } catch {
        throw new Error('当前角色的本机凭证无法读取，请重新设置');
      }
      guard();
      if (this.db.modelConfig(roleId)?.id !== binding.id) throw new Error('当前角色的模型配置已变化，请重新读取列表');
      if (typeof credential !== 'string' || !credential) throw new Error('当前角色的本机凭证缺失，请重新设置');
    }
    return {models: await listModelIds({baseUrl: requested, key: credential})};
  }
  stop(roleId, room = 'desktop') {
    const controller = this.jobs.get(roleId + '|' + room);
    controller?.abort();
    if (controller?.taskId) {
      const task = this.db.runtime.task(controller.taskId);
      if (task.state === 'sending')
        this.db.db.prepare("UPDATE runtime_tasks SET reason='STOP_REQUESTED' WHERE id=?").run(task.id);
      else this.db.runtime.cancelTask(task.id, 'STOP_REQUESTED');
    }
    this.update();
  }
  stopScope(scope) {
    this.emit('scope:before-change');
    const result = this.db.runtime.setPaused(scope, true);
    this.emit('scope:changed');
    this.features.runScopeChange(scope);
    for (const c of this.jobs.values())
      if (
        scope.type === 'platform' ||
        (scope.type === 'role' && c.roleId === scope.id) ||
        (scope.type === 'scene' && c.sceneId === scope.id)
      )
        c.abort();
    if (scope.type === 'platform' || scope.type === 'role')
      for (const account of this.db.accounts())
        if (scope.type === 'platform' || account.role_id === scope.id) this.disconnect(account.id);
    this.update();
    return result;
  }
  resumeScope(scope) {
    this.emit('scope:before-change');
    const result = this.db.runtime.setPaused(scope, false);
    this.emit('scope:changed');
    this.features.runScopeChange(scope);
    this.update();
    this.runner.kick();
    return result;
  }
  runtimeStatus(roleId = null) {
    if (roleId) this.db.role(roleId);
    return {
      tasks: this.db.runtime.list(roleId),
      controls: this.db.db.prepare('SELECT * FROM execution_controls').all(),
      bindings: this.db.db.prepare('SELECT * FROM channel_bindings').all(),
      circuits: this.db.db.prepare('SELECT * FROM runtime_circuits').all(),
      budget: this.db.runtime.budget.snapshot(roleId),
      now: this.db.now(),
      integrity: this.db.turnOrderStatus(),
    };
  }
  saveBudget(policy) {
    const result = this.db.runtime.budget.save(policy);
    if (!result.config.automatic) {
      for (const task of this.db.db
        .prepare("SELECT id FROM runtime_tasks WHERE source='qq' AND state IN ('queued','running','ready')")
        .all())
        this.db.runtime.cancelTask(task.id, 'AUTO_DISABLED');
      for (const c of this.jobs.values()) if (c.taskId && this.db.runtime.task(c.taskId).source === 'qq') c.abort();
    }
    this.update();
    return result;
  }
  selectPrimary({bindingId, accountId}) {
    const conn = this.connections.get(accountId),
      identity = conn && this.connectionIdentity(accountId, conn);
    if (!identity) throw new Error('先连接并核对所选QQ账号');
    const result = this.db.runtime.selectBinding(bindingId, accountId, identity.selfId);
    for (const [id, other] of this.connections)
      if (
        id !== accountId &&
        other.login?.id === identity.selfId &&
        this.db.accounts().find(a => a.id === id)?.role_id !== result.role_id
      )
        this.disconnect(id);
    this.cancelInvalidated();
    this.update();
    this.runner.kick();
    return result;
  }
  connectionIdentity(accountId, conn) {
    if (
      this.connections.get(accountId) !== conn ||
      conn.status !== 'connected' ||
      !Number.isSafeInteger(conn.generation) ||
      conn.generation < 1 ||
      conn.verifiedGeneration !== conn.generation ||
      conn.login?.generation !== conn.generation ||
      !/^[1-9]\d{4,14}$/.test(conn.login?.id || '')
    )
      return null;
    return {generation: conn.generation, selfId: conn.login.id};
  }
  sameConnectionIdentity(accountId, conn, identity) {
    const current = this.connectionIdentity(accountId, conn);
    return !!current && current.generation === identity.generation && current.selfId === identity.selfId;
  }
  async verifyConnectionLogin(id, conn, generation) {
    let check;
    try {
      if (
        this.closed ||
        this.connections.get(id) !== conn ||
        conn.status !== 'connected' ||
        conn.generation !== generation
      )
        return;
      const original = this.db.accounts().find(a => a.id === id);
      if (!original) return;
      check = await this.runner.connectionInfo(original, conn, generation);
      if (this.closed) return;
      const user = check.user;
      if (this.connections.get(id) !== conn || conn.status !== 'connected' || conn.generation !== generation) {
        this.db.runtime.finishTask(check.taskId, 'cancelled', 'STALE_LOGIN_RESPONSE');
        return;
      }
      const account = this.db.accounts().find(a => a.id === id),
        selfId = String(user?.user_id || '');
      if (
        !account ||
        account.role_id !== original.role_id ||
        !/^[1-9]\d{4,14}$/.test(selfId) ||
        (account.self_id && account.self_id !== selfId)
      ) {
        this.db.runtime.finishTask(check.taskId, 'failed', 'ACCOUNT_IDENTITY');
        conn.stop();
        this.db.log(account?.role_id, 'error', '连接到的QQ账号与配置不一致');
        return;
      }
      this.db.runtime.assertTask(check.taskId);
      conn.login = Object.freeze({id: selfId, name: String(user.nickname || ''), generation});
      conn.verifiedGeneration = generation;
      this.db.runtime.registerBinding(id, selfId);
      this.db.runtime.finishTask(check.taskId, 'completed');
      this.cancelInvalidated();
      this.runner.kick();
    } catch {
      if (this.closed) return;
      if (check) this.db.runtime.finishTask(check.taskId, 'failed', 'LOGIN_NOT_ADOPTED');
      if (this.connections.get(id) === conn && conn.generation === generation) {
        conn.login = null;
        conn.verifiedGeneration = null;
        conn.stop();
        this.db.log(this.db.accounts().find(a => a.id === id)?.role_id, 'connection', 'QQ登录核对未完成，连接已停止');
      }
    } finally {
      this.update();
    }
  }

  async chat(args) {
    return args[EXECUTION_TASK] ? this.generate(args) : this.turns.send(args);
  }
  async _resolveTurnCredential(binding) {
    if (binding.settings.authMode !== 'bearer') return '';
    const ref = modelCredentialRef(this.db.db, binding);
    if (!ref) throw new Error('请为当前角色的模型地址设置密钥');
    let credential;
    try {
      credential = await this.vault.get(ref);
    } catch {
      throw new Error('当前角色的凭证无法读取，请重新设置');
    }
    if (typeof credential !== 'string' || !credential) throw new Error('当前角色的凭证缺失，请重新设置');
    return credential;
  }

  _savePrivateReply({task, roleId, room, source, context, answer, modelState}) {
    const messageId = this.db.addMessage(roleId, room, 'assistant', answer, source, null, context.id, task.id);
    if (!messageId) throw new Error('本地回复未保存。');
    this.recallLab?.record({roleId, room, messageId, context});
    this.db.runtime.finishTask(task.id, 'completed', null, {modelState, contextId: context.id});
    return messageId;
  }

  _commitLocalReply({turnState, context, answer, checkLifeCue}) {
    const {task, roleId, room, source, route, controller} = turnState;
    transaction(this.db.db, () => {
      controller.signal.throwIfAborted();
      this.db.runtime.assertTask(task.id);
      this.db.memory.assertContext(context.id, {roleId, room, route});
      checkLifeCue();
      this._savePrivateReply({task, roleId, room, source, context, answer, modelState: 'not_requested'});
    });
  }

  _turnResult({answer, context, roleId, room, returnEnvelope}, stream = null, messageId = null) {
    if (stream && !this.closed) {
      this.emit('turn:event', {
        type: 'turn:done',
        turnId: stream.turnId,
        message: {id: messageId, roleId, room, content: answer},
      });
    }
    return returnEnvelope ? {answer, contextId: context.id, roleId, room, route: context.route} : answer;
  }

  _commitTurnSuccess({
    task,
    roleId,
    room,
    source,
    requestId,
    attemptId,
    context,
    result,
    reportedModel,
    circuitKey,
    images,
    turnState,
  }) {
    const localReply = source === 'desktop' && !turnState.skipLocalReply;
    const recordSuccess = () => {
      this.db.runtime.circuitResult(circuitKey, true);
      this.db.log(
        roleId,
        turnState.logKind || 'reply',
        turnState.logDetail || (images.length ? '已生成含图片观察的回复' : '已生成文字回复')
      );
    };
    const commitCtx = {...turnState, context, result, requestId, attemptId, reportedModel};
    let savedMessageId = null;
    transaction(this.db.db, () => {
      this.db.finishModelRequest(requestId, {status: 'completed', reportedModel});
      this.db.runtime.finishAttempt(attemptId, 'succeeded', {external: 'response_received', local: 'adopted'});
      this.features.runTurnHookSync('commitTurn', commitCtx);
      if (localReply) {
        // Keep the reply and its provenance in the same commit as its adoption receipt.
        if (this.db.memory.conversation(roleId, room).channel === 'desktop-group') {
          this.db.groups.confirmedReply(task, context.id, result.answer);
        } else {
          savedMessageId = this._savePrivateReply({
            task,
            roleId,
            room,
            source,
            context,
            answer: result.answer,
            modelState: 'completed',
          });
        }
        recordSuccess();
      } else {
        this.db.runtime.finishTask(task.id, turnState.completeTaskOnCommit ? 'completed' : 'running', null, {
          modelState: 'completed',
          contextId: context.id,
        });
      }
    });
    if (!localReply) recordSuccess();
    if (source === 'desktop' && room === 'desktop') this.coreLife?.afterTurn(task.id);
    this.features.runTurnHookSync('afterTurn', commitCtx);
    return {messageId: savedMessageId};
  }

  _beginTurnStream({task, roleId, room, source, conversation, turnState, controller, credential}) {
    if (
      source !== 'desktop' ||
      conversation.channel !== 'desktop' ||
      turnState.skipLocalReply ||
      this.closed ||
      this.listenerCount('turn:event') === 0
    ) {
      return null;
    }
    const turnId = task.id;
    this.emit('turn:event', {type: 'turn:start', turnId, roleId, room});
    return {
      turnId,
      onDelta: chunk => {
        if (this.closed || controller.signal.aborted || typeof chunk !== 'string' || !chunk) return;
        const safeText = credential ? chunk.split(credential).join('[凭证已隐藏]') : chunk;
        this.emit('turn:event', {type: 'turn:delta', turnId, text: safeText});
      },
    };
  }

  _handleTurnFailure({
    error: e,
    task,
    roleId,
    requestId,
    attemptId,
    reservation,
    credential,
    circuitKey,
    controller,
    dispatched,
    responseReceived,
    streamTurnId = null,
  }) {
    if (this.closed) throw new Error('程序已经关闭，未确认的请求保留待核对');
    const errorCode = !dispatched
      ? 'LOCAL_NOT_SUBMITTED'
      : responseReceived
        ? 'MODEL_RESULT_DISCARDED'
        : e instanceof ModelCallError
          ? e.code
          : controller.signal.aborted
            ? 'MODEL_CANCELLED_UNKNOWN'
            : 'MODEL_UNKNOWN_ERROR';
    if (reservation) {
      if (outcomeForCode(errorCode)?.externalOutcome === 'not_submitted') {
        this.db.settle(reservation, {prompt_tokens: 0, completion_tokens: 0}, 'not_submitted');
      } else {
        this.db.failUsage(reservation);
      }
    }
    let message = controller.signal.aborted ? '本轮已停止' : String(e.message || '本轮未完成');
    if (credential) message = message.split(credential).join('[凭证已隐藏]');
    if (requestId) {
      this.db.finishModelRequest(requestId, {status: controller.signal.aborted ? 'cancelled' : 'failed', errorCode});
    }
    const cause =
      typeof controller.signal.reason?.code === 'string'
        ? controller.signal.reason.code
        : e.code || this.db.runtime.task(task.id).reason || errorCode;
    const outcome = outcomeForCode(errorCode);
    const citationFailure = responseReceived && ['WEB_CITATIONS', 'BILI_CITATIONS'].includes(e.code);
    if (attemptId) {
      this.db.runtime.finishAttempt(
        attemptId,
        citationFailure
          ? 'rejected'
          : outcome?.externalOutcome === 'not_submitted'
            ? 'not_submitted'
            : outcome?.externalOutcome === 'rejected'
              ? 'rejected'
              : 'unknown',
        {...outcome, ...(citationFailure ? {local: 'invalid_citations', external: 'response_received'} : {})}
      );
    }
    this.db.runtime.finishTask(
      task.id,
      cause === 'TASK_EXPIRED'
        ? 'expired'
        : controller.signal.aborted
          ? 'cancelled'
          : citationFailure
            ? 'failed'
            : outcome?.state === 'unknown'
              ? 'unknown'
              : 'failed',
      cause,
      {
        modelState: controller.signal.aborted
          ? 'cancelled'
          : outcome?.externalOutcome === 'unknown'
            ? 'unknown'
            : 'failed',
      }
    );
    if (dispatched && !responseReceived && !controller.signal.aborted && outcome?.externalOutcome !== 'not_submitted') {
      this.db.runtime.circuitResult(circuitKey, false);
    }
    this.db.log(
      roleId,
      'error',
      e.code === 'CONTEXT_INVALIDATED' || controller.signal.reason?.code === 'CONTEXT_INVALIDATED'
        ? '本轮来源或授权变化，已停止使用结果'
        : controller.signal.aborted
          ? '本轮已停止'
          : '本轮请求未完成，详情仅在当前操作中显示'
    );
    if (streamTurnId && !this.closed) {
      this.emit('turn:event', {type: 'turn:error', turnId: streamTurnId, code: e.code || errorCode, error: message});
    }
    throw Object.assign(new Error(message), {code: e.code || errorCode});
  }

  _assertGeneratePreconditions({roleId, room, content, images, source, existingId, route, execution}) {
    if (this.closed) throw new Error('程序已经关闭');
    this.db.executionLock.assert();
    this.db.assertExternalAllowed();
    const task = this.db.runtime.assertTask(execution.taskId);
    if (this.family.modeOf(task.scene_id) === 'preview') throw Error('本地试聊不会提交模型请求。');
    if (
      task.role_id !== roleId ||
      task.room !== room ||
      task.input_id !== existingId ||
      JSON.stringify(route) !== task.route_json
    ) {
      throw new Error('任务与当前生成范围不匹配');
    }
    if (images.length && this.db.setting('offline.profile', null)) throw new Error('离线演练不执行媒体处理');
    const clonedImages = images.slice(0, 3).map(image => ({...image, buffer: Buffer.from(image.buffer)}));
    this.db.role(roleId);
    const key = roleId + '|' + room;
    if (this.jobs.has(key) && this.jobs.get(key) !== execution.controller) {
      throw new Error('上一条还在回复，可以先停止它');
    }
    if (!text(content) && !clonedImages.length) throw new Error('先说点什么或选择一张图片');
    const conversation = this.db.memory.conversation(roleId, room);
    if (
      (source === 'desktop' && !['desktop', 'desktop-group'].includes(conversation.channel)) ||
      (source === 'qq' &&
        (!['qq-private', 'onebot-simulation'].includes(conversation.channel) || !route || !existingId)) ||
      !['desktop', 'qq'].includes(source)
    ) {
      throw new Error('请求来源与会话渠道不匹配');
    }
    const binding = roleModelVersion(this.db.db, roleId, task.config_id);
    if (!binding || binding.status === 'unconfigured') throw new Error('先为当前角色保存自己的模型设置');
    const circuitKey = 'model:' + roleId + ':' + binding.id;
    if (this.db.runtime.circuit(circuitKey).paused) {
      throw Object.assign(new Error('当前模型连续未完成请求，已暂停；请核对后在运行管理中恢复'), {
        code: 'CIRCUIT_PAUSED',
      });
    }
    return {
      task,
      conversation,
      binding,
      config: binding.settings,
      circuitKey,
      images: clonedImages,
      key,
      controller: execution.controller,
    };
  }

  async _prepareTurnInputs({task, roleId, room, content, images, source, existingId, route, conversation, controller}) {
    if (existingId) {
      const input = this.db.db
        .prepare('SELECT * FROM messages WHERE id=? AND role_id=? AND room=?')
        .get(existingId, roleId, room);
      if (!input || text(input.content, 10000) !== text(content, 10000)) throw new Error('输入与来源消息不一致');
    }
    const inputRecord = JSON.parse(task.input_json);
    const turnState = {
      studio: this,
      task,
      roleId,
      room,
      route,
      content,
      images,
      source,
      existingId,
      conversation,
      controller,
      inputRecord,
      requiredSources: [],
      maxHistoryCharsCap: null,
      skipUserMessage: false,
      skipLocalReply: false,
      completeTaskOnCommit: false,
      webSourceId: null,
      requireAbortWait: false,
      deferBeforeSubmit: false,
      beforeSerialize: null,
      allowLifeCue: false,
      logKind: null,
      logDetail: null,
    };
    await this.features.runTurnHook('beforeTurn', turnState);
    const inputId = turnState.skipUserMessage
      ? null
      : existingId ||
        this.db.addMessage(
          roleId,
          room,
          'user',
          text(content, 10000) + (images.length ? '\n[本轮附图 ' + images.length + ' 张]' : ''),
          source
        );
    const closing = turnState.skipLocalReply ? null : turnState.localAcknowledgment;
    const markRecall =
      !closing && source === 'desktop' && room === 'desktop' && !inputRecord.action && !turnState.skipLocalReply;
    const recallLab =
      this.recallLab && markRecall && !images.length && conversation.channel === 'desktop'
        ? await this.recallLab.options(roleId, room, inputId, controller.signal)
        : null;
    if (recallLab) {
      controller.signal.throwIfAborted();
      this.db.runtime.assertTask(task.id);
    }
    const lifeScope = {roleId, conversationId: conversation.id};
    const lifeCue =
      !closing &&
      source === 'desktop' &&
      room === 'desktop' &&
      conversation.channel === 'desktop' &&
      !inputRecord.family &&
      (!inputRecord.action || turnState.allowLifeCue)
        ? this.coreLife?.state.cue(lifeScope)
        : null;
    const checkLifeCue = () => {
      if (lifeCue && this.coreLife.state.cue(lifeScope)?.token !== lifeCue.token) {
        throw Object.assign(Error('本轮使用的生活状态已变化，请重新打开原私聊。'), {code: 'LIFE_SCOPE_CHANGED'});
      }
    };
    return {inputRecord, inputId, markRecall, recallLab, lifeCue, checkLifeCue, turnState, closing};
  }

  _makeBeforeSubmitGuard({
    task,
    roleId,
    room,
    route,
    context,
    attemptId,
    requestId,
    reservation,
    execution,
    controller,
    checkLifeCue,
    turnState,
  }) {
    return () => {
      controller.signal.throwIfAborted();
      this.db.runtime.assertTask(task.id);
      this.db.runtime.budget.assertSubmission(attemptId);
      this.db.memory.assertContext(context.id, {roleId, room, route});
      this.runner.validateTicket(task, execution.ticket);
      checkLifeCue();
      this.features.runTurnHookSync('beforeSubmit', {...turnState, context, attemptId, requestId});
      if (this.db.runtime.attempt(attemptId).state === 'prepared')
        this.db.submitModelRequest(requestId, reservation, {attemptId});
      return true;
    };
  }

  async _validateTurnResponse({
    result,
    task,
    roleId,
    room,
    route,
    context,
    attemptId,
    credential,
    controller,
    checkLifeCue,
    turnState,
  }) {
    controller.signal.throwIfAborted();
    this.db.runtime.assertTask(task.id);
    this.db.memory.assertContext(context.id, {roleId, room, route});
    if (credential && String(result.answer).includes(credential)) {
      throw new Error('模型响应包含凭证，已阻止显示和发送');
    }
    checkLifeCue();
    await this.features.runTurnHook('validateResponse', {...turnState, context, attemptId, result, credential});
    return credential
      ? String(result.reportedModel || '')
          .split(credential)
          .join('[凭证已隐藏]')
      : result.reportedModel || null;
  }

  async generate({
    roleId,
    room = 'desktop',
    content,
    images = [],
    source = 'desktop',
    existingId = null,
    route = null,
    returnEnvelope = false,
    [EXECUTION_TASK]: execution,
  }) {
    const pre = this._assertGeneratePreconditions({
      roleId,
      room,
      content,
      images,
      source,
      existingId,
      route,
      execution,
    });
    const {task, conversation, binding, config, circuitKey, key, controller} = pre;
    images = pre.images;
    this.jobs.set(key, controller);
    this.update();
    let reservation = null,
      requestId = null,
      credential = '',
      context = null,
      dispatched = false,
      responseReceived = false,
      attemptId = null,
      stream = null;
    try {
      controller.signal.throwIfAborted();
      const inputs = await this._prepareTurnInputs({
        task,
        roleId,
        room,
        content,
        images,
        source,
        existingId,
        route,
        conversation,
        controller,
      });
      const {inputRecord, inputId, markRecall, recallLab, lifeCue, checkLifeCue, turnState, closing} = inputs;
      context = this.db.memory.buildContext(roleId, room, {
        inputId,
        inputOnly: Boolean(closing),
        taskId: task.id,
        route,
        maxHistoryChars:
          turnState.maxHistoryCharsCap != null
            ? Math.min(config.maxHistoryChars, turnState.maxHistoryCharsCap)
            : config.maxHistoryChars,
        requiredSources: [...turnState.requiredSources, ...(lifeCue?.sourceIds ?? [])],
        requiredMemories: lifeCue?.memoryId ? [lifeCue.memoryId] : [],
        ownerMemoryDecisions: !!inputRecord.ownerMemoryDecisions,
        useCurrentCorrections: turnState.useCurrentCorrections,
        webSourceId: turnState.webSourceId,
        markRecall,
        recallLab,
        excludedHistoryActions: turnState.excludedHistoryActions,
        excludedMemoryMethods: turnState.excludedMemoryMethods,
      });
      controller.contextId = context.id;
      const localReply = closing || this.recallLab?.localReply(context, content);
      if (localReply) {
        this._commitLocalReply({turnState, context, answer: localReply, checkLifeCue});
        return this._turnResult({answer: localReply, context, roleId, room, returnEnvelope});
      }
      requestId = this.db.startModelRequest(roleId, binding, room, source, images.length > 0, {contextId: context.id});
      credential = await this._resolveTurnCredential(binding);
      controller.signal.throwIfAborted();
      const messages = await buildTurnMessages(this, {
        context,
        content,
        images,
        lifeCue,
        execution,
        config,
        controller,
        turnState,
      });
      if (credential && JSON.stringify(messages).includes(credential)) {
        throw new Error('本轮资料含当前模型凭证，已阻止发送；请先从设定或材料中移除');
      }
      controller.signal.throwIfAborted();
      this.db.memory.assertContext(context.id, {roleId, room, route});
      const estimated =
        Buffer.byteLength(
          JSON.stringify(
            messages.map(m => ({
              ...m,
              content: Array.isArray(m.content) ? m.content.filter(p => p.type === 'text') : m.content,
            }))
          )
        ) +
        config.maxOutputTokens +
        images.length * 2500;
      const attempt = this.db.runtime.prepareAttempt(task.id, 'model', {
        requestId,
        contextId: context.id,
        payloadHash: fingerprint(modelPayload(config, messages, {responseFormat: turnState.responseFormat})),
        transport: execution.ticket
          ? {
              accountId: execution.ticket.accountId,
              generation: execution.ticket.generation,
              selfId: execution.ticket.selfId,
            }
          : {},
      });
      attemptId = attempt.id;
      const budget = this.db.runtime.budget.reserve(attemptId, {tokens: estimated, images: images.length});
      reservation = budget.usageId;
      const beforeSubmit = this._makeBeforeSubmitGuard({
        task,
        roleId,
        room,
        route,
        context,
        attemptId,
        requestId,
        reservation,
        execution,
        controller,
        checkLifeCue,
        turnState,
      });
      if (!turnState.deferBeforeSubmit) beforeSubmit();
      else if (turnState.beforeSerialize) await turnState.beforeSerialize();
      const beforeSerialize = turnState.beforeSerialize || undefined;
      stream = this._beginTurnStream({task, roleId, room, source, conversation, turnState, controller, credential});
      dispatched = true;
      const pendingResult = this.model({
        config,
        responseFormat: turnState.responseFormat,
        key: credential,
        messages,
        signal: controller.signal,
        beforeSubmit,
        beforeSerialize,
        ...(stream ? {onDelta: stream.onDelta} : {}),
        ...(context.recall?.lab ? {recallCue: context.recall.lab} : {}),
        requestContext: {
          roleId,
          configId: binding.id,
          configVersion: binding.version,
          contextId: context.id,
          taskId: task.id,
          rootTriggerId: task.root_id,
        },
      });
      const result =
        turnState.requireAbortWait || context.ownerDecisions?.length
          ? await waitModelResult(pendingResult, controller.signal)
          : await pendingResult;
      if (this.closed) throw new Error('程序已经关闭');
      responseReceived = true;
      this.db.settle(reservation, result.usage);
      reservation = null;
      const reportedModel = await this._validateTurnResponse({
        result,
        task,
        roleId,
        room,
        route,
        context,
        attemptId,
        credential,
        controller,
        checkLifeCue,
        turnState,
      });
      const committed = this._commitTurnSuccess({
        task,
        roleId,
        room,
        source,
        requestId,
        attemptId,
        context,
        result,
        reportedModel,
        circuitKey,
        images,
        turnState,
      });
      return this._turnResult(
        {answer: result.answer, context, roleId, room, returnEnvelope},
        stream,
        committed.messageId
      );
    } catch (error) {
      this._handleTurnFailure({
        error,
        task,
        roleId,
        requestId,
        attemptId,
        reservation,
        credential,
        circuitKey,
        controller,
        dispatched,
        responseReceived,
        streamTurnId: stream?.turnId ?? null,
      });
    } finally {
      this.update();
    }
  }
  async connect(id) {
    if (this.db.setting('offline.profile', null)) throw new Error('离线演练资料禁止建立真实QQ连接');
    if (this.closed) throw new Error('程序已经关闭');
    this.db.assertExternalAllowed();
    this.disconnect(id);
    const a = this.db.accounts().find(x => x.id === id);
    if (!a) throw new Error('接入配置不存在');
    const revision = this.db.accountRevision(id),
      gate = this.db.runtime.gate(a.role_id, null),
      guard = () => {
        if (this.closed) throw new Error('程序已经关闭');
        this.db.runtime.assertGate(a.role_id, null, gate);
        if (
          this.db.accountRevision(id).version !== revision.version ||
          fingerprint(this.db.accounts().find(x => x.id === id)) !== fingerprint(a)
        )
          throw new Error('接入配置已变化，请重新连接');
        return true;
      };
    guard();
    const token = await this.vault.get(revision.credentialRef);
    guard();
    const conn = this.connectorFactory({url: a.ws_url, token, beforeConnect: guard, beforeCall: guard});
    this.connections.set(id, conn);
    conn.on('status', status => {
      this.update();
      if (status === 'connected') void this.verifyConnectionLogin(id, conn, conn.generation);
    });
    conn.on('diagnostic', message => {
      this.db.log(a.role_id, 'connection', message);
      this.update();
    });
    conn.on('message', event =>
      this.incoming(a, conn, event).catch(() => {
        if (this.closed) return;
        this.db.log(a.role_id, 'error', '这条QQ消息未能完整处理，请检查连接和模型配置');
        this.update();
      })
    );
    conn.start();
    return true;
  }
  disconnect(id) {
    this.connections.get(id)?.stop();
    this.connections.delete(id);
    this.update();
  }
  async groupChat(args) {
    const mode = this.family.modeOf(args.sceneId);
    if (mode) {
      const v = this.family.view(mode);
      return this.family.start({
        ...args,
        mode,
        limit: 1,
        requestId: uid(),
        expectedModels: Object.fromEntries(v.members.map(m => [m.id, m.configId])),
      });
    }
    const result = this.db.groups.accept(args);
    this.update();
    if (!result.task) return {postId: result.postId, decision: result.decision};
    const answer = await this.runner.schedule(result.task);
    return {postId: result.postId, decision: result.decision, answer};
  }
  async incoming(a, conn, event) {
    if (
      this.db.setting('offline.profile', null) &&
      (!this.simulation?.isConnection(conn) || event.message_type !== 'group')
    )
      throw new Error('离线演练只接收可信模拟群投递');
    return this.runner.incoming(a, conn, event);
  }

  shutdown() {
    if (this.closed) return;
    if (this.trackBoot) {
      try {
        finishBoot(this.db);
      } catch {}
    }
    this.features?.runShutdown();
    this.closed = true;
    for (const c of this.jobs.values()) c.abort();
    for (const c of this.connections.values()) c.stop();
    this.connections.clear();
  }
}
