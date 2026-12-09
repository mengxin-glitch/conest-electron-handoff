import {attachOwnerMemoryDecisions} from './owner-memory-decisions.mjs';
import {transaction, roleModelVersion} from './role-models.mjs';
import {runtimeError, fingerprint, reliableEventId} from './runtime-state.mjs';
import {getTaskAdapter} from './kernel/kernel-hooks.mjs';
import {qqImage, prepareImage} from './media.mjs';
import {storeInputImages, loadInputImages} from './runtime-files.mjs';
export const EXECUTION_TASK = Symbol('internal-execution-task');
const parse = value => JSON.parse(value),
  body = value =>
    String(value ?? '')
      .trim()
      .slice(0, 24000);

function assertChatRoute(source, conversation, route, existingId) {
  const valid = source === 'desktop' ? conversation.channel === 'desktop' : source === 'qq' && route && existingId;
  if (!valid) throw Error('请求来源与会话渠道不匹配');
}

export class TaskRunner {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.runtime = this.store.runtime;
    this.pending = new Map();
    this.tails = new Map();
  }
  assertOpen() {
    if (this.studio.closed) throw runtimeError('STUDIO_CLOSED', '程序已关闭');
    this.runtime.assertOwner();
  }
  _onebotAdapter() {
    const adapter = this.studio.features?.getTaskHandler('onebot') || getTaskAdapter('onebot');
    if (!adapter) throw runtimeError('ONEBOT_DISABLED', 'QQ OneBot 接入模块未启用');
    return adapter;
  }
  sourceProof(messageId) {
    const row = this.store.db
      .prepare("SELECT id,version,body_hash,status FROM content_sources WHERE kind='message' AND ref_id=?")
      .get(messageId);
    if (!row) throw runtimeError('SOURCE_MISSING', '输入没有可核对来源');
    return {id: row.id, version: row.version, hash: row.body_hash};
  }
  async connectionInfo(account, conn, generation) {
    this.assertOpen();
    this.runtime.assertGate(account.role_id, null);
    const task = this.runtime.managementTask(account.role_id, {
      accountId: account.id,
      generation,
      action: 'get_login_info',
    });
    this.runtime.claim(task.id);
    const attempt = this.runtime.prepareAttempt(task.id, 'qq_read', {
      payloadHash: fingerprint({action: 'get_login_info'}),
      transport: {accountId: account.id, generation},
    });
    let reservation,
      submitted = false;
    const guard = () => {
      this.assertOpen();
      this.runtime.assertTask(task.id);
      if (
        this.studio.connections.get(account.id) !== conn ||
        conn.generation !== generation ||
        conn.status !== 'connected'
      )
        throw runtimeError('CONNECTION_CHANGED', '连接代际已变化');
      this.runtime.budget.assertSubmission(attempt.id);
      return true;
    };
    try {
      reservation = this.runtime.budget.reserve(attempt.id, {});
      this.runtime.submitAttempt(attempt.id, guard);
      submitted = true;
      const user = await conn.call('get_login_info', {}, 10000, {beforeSend: guard});
      if (this.studio.closed) throw runtimeError('STUDIO_CLOSED', '程序已关闭');
      this.runtime.finishAttempt(attempt.id, 'succeeded', {external: 'response_received'});
      this.runtime.budget.settle(reservation.id);
      return {user, taskId: task.id};
    } catch (error) {
      if (!this.studio.closed) {
        const notSubmitted = !submitted || error.code === 'ONEBOT_NOT_SUBMITTED';
        this.runtime.finishAttempt(attempt.id, notSubmitted ? 'not_submitted' : 'unknown', {
          external: notSubmitted ? 'not_submitted' : 'unknown',
        });
        if (reservation) this.runtime.budget.settle(reservation.id, {notSubmitted, unknown: !notSubmitted});
        this.runtime.finishTask(task.id, notSubmitted ? 'failed' : 'unknown', error.code || 'LOGIN_CHECK_FAILED');
      }
      throw error;
    }
  }
  assertInput(task, proof = parse(task.input_json).sourceProof) {
    if (!proof) return;
    const current = this.sourceProof(task.input_id);
    if (JSON.stringify(current) !== JSON.stringify(proof)) throw runtimeError('SOURCE_CHANGED', '输入来源已经变化');
    this.store.memory.readSourceForContext(task.role_id, task.room, proof.id);
  }
  selectedConnection(binding) {
    if (!binding || binding.state !== 'active') throw runtimeError('ACCOUNT_CONFLICT', 'QQ账号归属有冲突或已暂停');
    if (this.runtime.circuit('transport:' + binding.id).paused)
      throw runtimeError('CIRCUIT_PAUSED', 'QQ接入连续未完成请求，已暂停');
    const conn = this.studio.connections.get(binding.active_account_id),
      identity = conn && this.studio.connectionIdentity(binding.active_account_id, conn);
    if (!identity || identity.selfId !== binding.self_id)
      throw runtimeError('WAITING_CONNECTION', '当前QQ连接尚未核对，请连接所选主接入');
    return {
      conn,
      accountId: binding.active_account_id,
      bindingId: binding.id,
      bindingVersion: binding.version,
      ...identity,
      executorId: this.store.executionLock.id,
    };
  }
  validateTicket(task, ticket, {observe = false} = {}) {
    this.assertOpen();
    this.runtime.assertTask(task.id);
    if (parse(task.route_json).kind === 'onebot-simulation') {
      if (!this.studio.simulation) throw runtimeError('SIMULATION_UNAVAILABLE', '离线演练能力不可用');
      return this.studio.simulation.validate(task, ticket);
    }
    if (!ticket) return true;
    const binding = this.runtime.binding(ticket.bindingId),
      route = parse(task.route_json);
    if (
      !binding ||
      binding.state !== 'active' ||
      binding.version !== ticket.bindingVersion ||
      binding.active_account_id !== ticket.accountId ||
      binding.role_id !== task.role_id ||
      ticket.executorId !== this.store.executionLock.id ||
      !this.studio.sameConnectionIdentity(ticket.accountId, ticket.conn, ticket) ||
      ticket.selfId !== route.selfId
    )
      throw runtimeError('CONNECTION_CHANGED', '本次连接身份或代际已变化，旧任务未发送');
    const account = this.store.accounts().find(a => a.id === ticket.accountId);
    if (
      !account ||
      account.role_id !== task.role_id ||
      (account.self_id && account.self_id !== ticket.selfId) ||
      (!observe && (!account.reply_enabled || !account.owners.includes(route.userId)))
    )
      throw runtimeError('ACCOUNT_PERMISSION', '当前QQ回复授权已变化');
    return true;
  }
  resolveRoom(binding, userId) {
    const desired = binding.id + ':private:' + userId,
      all = this.store.db
        .prepare(
          "SELECT c.* FROM conversations c JOIN scenes s ON s.id=c.scene_id WHERE c.role_id=? AND c.channel='qq-private' AND c.audience_verified=1 AND s.kind='private' AND s.world_id IS NULL ORDER BY c.created,c.id"
        )
        .all(binding.role_id);
    const candidates = all.filter(c => {
      const r = parse(c.route_json);
      return (
        r.selfId === binding.self_id &&
        r.userId === userId &&
        (r.accountId === binding.id || r.accountId === binding.active_account_id)
      );
    });
    let existing = candidates.find(c => parse(c.route_json).accountId === binding.id) || candidates[0],
      room = existing?.room || desired;
    if (!existing && all.some(c => c.room === room)) room += ':self:' + binding.self_id;
    const route = {kind: 'qq-private', room, accountId: binding.id, selfId: binding.self_id, userId};
    if (existing && existing.route_json !== JSON.stringify(route)) {
      this.store.db.prepare('UPDATE conversations SET route_json=? WHERE id=?').run(JSON.stringify(route), existing.id);
      this.store.db
        .prepare(
          "UPDATE scoped_contexts SET status='invalidated',reason='LOGICAL_ACCOUNT_BINDING_CHANGED' WHERE conversation_id=? AND status='valid'"
        )
        .run(existing.id);
    } else this.store.memory.bindQq(binding.role_id, room, route);
    return {room, route};
  }
  chat(args, {onInputSaved} = {}) {
    const task = this.createChatTask(args);
    onInputSaved?.(task);
    return this.schedule(task, {returnEnvelope: args.returnEnvelope});
  }
  // The trusted turn API wraps this acceptance path in its own transaction.
  createChatTask(
    {
      roleId,
      room = 'desktop',
      content,
      images = [],
      source = 'desktop',
      existingId = null,
      route = null,
      memoryCandidate = false,
      storyId,
      acceptDraft,
    },
    coreTurn = null
  ) {
    this.assertOpen();
    if (typeof memoryCandidate !== 'boolean' && memoryCandidate !== 'role-choice')
      throw Error('请明确是否让她考虑记住这句话');
    this.store.assertExternalAllowed();
    if (images.length && this.store.setting('offline.profile', null))
      throw runtimeError('OFFLINE_MEDIA_DISABLED', '离线群演练只使用合成文字，不读取图片或执行媒体程序');
    if (!body(content) && !images.length) throw Error('先说点什么或选择一张图片');
    const conversation = this.store.memory.conversation(roleId, room);
    assertChatRoute(source, conversation, route, existingId);
    const config = this.store.modelConfig(roleId);
    if (!config || config.status === 'unconfigured') {
      const message = '先为当前角色保存自己的模型设置';
      throw coreTurn ? runtimeError('MODEL_CONFIGURATION', message) : Error(message);
    }
    this.runtime.assertGate(roleId, conversation.scene_id);
    if (memoryCandidate) this.studio.memoryCandidates.available({roleId, room, source, existingId, images, storyId});
    const story = source === 'desktop' && !existingId ? this.studio.story.forChat(roleId, room, storyId) : null;
    if (storyId != null && (!story || memoryCandidate))
      throw runtimeError('STORY_CHANGED', '请在当前可用的共创作品里继续发送。');
    return transaction(this.store.db, () => {
      const contentText =
        body(content).slice(0, 10000) + (images.length && !existingId ? '\n[本轮附图 ' + images.length + ' 张]' : '');
      const messageId = existingId || this.store.addMessage(roleId, room, 'user', contentText, source);
      const refs = storeInputImages(this.store, roleId, messageId, images);
      const input = {
        text: contentText,
        messageId,
        images: refs,
        sourceProof: this.sourceProof(messageId),
        storyId: storyId === null ? null : undefined,
      };
      if (coreTurn) input.coreTurn = coreTurn;
      if (story) Object.assign(input, {story, action: 'story_turn', maintenance: true});
      if (memoryCandidate)
        Object.assign(input, {
          memoryCandidate: {format: memoryCandidate === true ? 1 : 2},
          action: 'chat_memory_candidate',
          maintenance: true,
        });
      attachOwnerMemoryDecisions(this.studio, input, {roleId, room, source, existingId});
      const created = this.runtime.createTask({
        roleId,
        room,
        source,
        configId: config.id,
        route,
        transport: {generationOnly: true},
        input,
      });
      if (memoryCandidate) this.studio.memoryCandidates.register(created);
      if (acceptDraft !== undefined) {
        if (source !== 'desktop' || existingId || typeof acceptDraft !== 'function') {
          throw runtimeError('DRAFT_SCOPE', '这条输入没有本机草稿受理权限。');
        }
        if (acceptDraft(conversation) !== undefined) throw TypeError('草稿受理钩子必须同步完成。');
      }
      return created;
    });
  }
  schedule(task, options = {}) {
    if (this.pending.has(task.id)) return this.pending.get(task.id);
    const grouped = this.store.groups.isGroupChannel(parse(task.route_json).kind),
      order = this.store.db.prepare('SELECT sequence FROM runtime_order WHERE task_id=?').get(task.id);
    for (const earlier of this.store.db
      .prepare(
        "SELECT t.* FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id WHERE ((?=1 AND t.scene_id=?) OR (?=0 AND t.role_id=? AND t.room=?)) AND t.state='queued' AND o.sequence<? ORDER BY o.sequence"
      )
      .all(grouped ? 1 : 0, task.scene_id, grouped ? 1 : 0, task.role_id, task.room, order.sequence))
      if (!this.pending.has(earlier.id) && !parse(earlier.input_json).maintenance)
        this.schedule(earlier).catch(() => {});
    const key = grouped ? 'group:' + task.scene_id : task.role_id + '|' + task.room,
      prior = this.tails.get(key) || Promise.resolve();
    const running = prior.catch(() => {}).then(() => this.run(task.id, options));
    this.pending.set(task.id, running);
    this.tails.set(key, running);
    running
      .finally(() => {
        this.pending.delete(task.id);
        if (this.tails.get(key) === running) this.tails.delete(key);
        if (!this.studio.closed) this.studio.update();
      })
      .catch(() => {});
    this.studio.update();
    return running;
  }
  kick() {
    if (this.studio.closed || this.store.recoveryStatus()?.isolated) return;
    for (const task of this.store.db
      .prepare(
        "SELECT t.* FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id WHERE t.state='queued' ORDER BY o.sequence"
      )
      .all()) {
      if (this.pending.has(task.id)) continue;
      try {
        if (parse(task.input_json).maintenance) {
          this.runtime.cancelTask(task.id, 'MAINTENANCE_RESTARTED');
          continue;
        }
        this.runtime.assertTask(task.id);
        if (parse(task.route_json).kind === 'onebot-simulation') this.studio.simulation?.ticket(task);
        else if (['qq', 'observe', 'retry_send'].includes(task.source) && !parse(task.transport_json).generationOnly)
          this.selectedConnection(this.runtime.binding(parse(task.route_json).accountId));
        this.schedule(task).catch(() => {});
      } catch (error) {
        if (error.code !== 'WAITING_CONNECTION') this.runtime.cancelTask(task.id, error.code || 'RECOVERY_BLOCKED');
      }
    }
  }
  async incoming(a, conn, event) {
    this.assertOpen();
    if (this.store.turnOrderStatus().externalBlocked) this.store.assertExternalAllowed();
    const identity = this.studio.connectionIdentity(a.id, conn),
      current = this.store.accounts().find(x => x.id === a.id);
    if (identity && String(event.self_id) !== identity.selfId) {
      conn.login = null;
      conn.verifiedGeneration = null;
      this.store.log(a.role_id, 'connection', '收到不同账号身份的事件，已停止沿用旧登录核对');
      this.studio.update();
      return;
    }
    if (
      !identity ||
      !current ||
      current.role_id !== a.role_id ||
      (current.self_id && current.self_id !== identity.selfId)
    )
      return;
    const peer = String(event.user_id),
      kind = event.message_type;
    if (
      !/^[1-9]\d{4,14}$/.test(peer) ||
      !['private', 'group'].includes(kind) ||
      (kind === 'group' && !/^[1-9]\d{4,14}$/.test(String(event.group_id)))
    )
      return;
    if (kind === 'group' && this.studio.simulation?.byGroup(event.group_id))
      return this.studio.simulation.incoming(a, conn, event);
    const controlled = new Set([
      ...this.store.accounts().map(x => x.self_id),
      ...this.store.db
        .prepare('SELECT self_id FROM channel_bindings')
        .all()
        .map(x => x.self_id),
      identity.selfId,
    ]);
    if (controlled.has(peer) || event.sender?.is_bot === true) return;
    const binding = this.runtime.registerBinding(a.id, identity.selfId);
    this.studio.cancelInvalidated();
    const {parseSegments} = this._onebotAdapter();
    const parsed = parseSegments(structuredClone(event.message)),
      packet = {text: parsed.text, media: parsed.media, forwards: parsed.forwards, reply: parsed.reply};
    let task = null,
      existingTask = null;
    transaction(this.store.db, () => {
      const received = this.runtime.receive({
        selfId: identity.selfId,
        kind,
        peerId: kind === 'group' ? String(event.group_id) : peer,
        senderId: peer,
        eventId: event.message_id,
        payloadHash: fingerprint(packet),
        accountId: a.id,
        generation: identity.generation,
      });
      if (received.duplicate) {
        existingTask = this.store.db.prepare('SELECT * FROM runtime_tasks WHERE event_id=?').get(received.id);
        return;
      }
      if (binding.state !== 'active') {
        this.runtime.markInput(received.id, 'blocked', 'ACCOUNT_ROLE_CONFLICT');
        return;
      }
      if (kind === 'group') {
        const room = binding.id + ':group:' + String(event.group_id);
        this.store.addMessage(binding.role_id, room, 'user', parsed.text, 'qq', received.platform_event_id);
        this.runtime.markInput(received.id, 'observed', 'GROUP_OBSERVE_ONLY');
        return;
      }
      const {room, route} = this.resolveRoom(binding, peer),
        messageId = this.store.addMessage(binding.role_id, room, 'user', parsed.text, 'qq', received.platform_event_id);
      if (!messageId) {
        this.runtime.markInput(received.id, 'observed', 'LEGACY_MESSAGE_ALREADY_RECORDED');
        return;
      }
      if (!received.event_key) {
        this.runtime.markInput(received.id, 'blocked', 'NO_RELIABLE_EVENT_ID');
        return;
      }
      const active = this.store.accounts().find(x => x.id === binding.active_account_id),
        policy = this.runtime.budget.current(),
        config = this.store.modelConfig(binding.role_id);
      const reply =
        active?.reply_enabled &&
        active.owners.includes(peer) &&
        policy?.config.automatic &&
        config?.status === 'configured';
      try {
        task = this.runtime.createTask({
          roleId: binding.role_id,
          room,
          source: reply ? 'qq' : 'observe',
          eventId: received.id,
          route,
          transport: {bindingId: binding.id, bindingVersion: binding.version, generationOnly: false},
          input: {
            ...packet,
            text: body(parsed.text),
            messageId,
            images: [],
            sourceProof: this.sourceProof(messageId),
            observationReason: !reply ? 'OBSERVE_OR_AUTO_DISABLED' : null,
          },
        });
      } catch (error) {
        this.runtime.markInput(received.id, 'blocked', error.code || 'TASK_NOT_ACCEPTED');
        this.store.log(binding.role_id, 'input-blocked', '消息已收录，本次未启动自动处理');
      }
    });
    this.studio.update();
    if (existingTask) return this.pending.get(existingTask.id);
    if (task) return this.schedule(task);
  }
  async tool(task, ticket, controller, kind, payload, operation) {
    if (this.store.setting('offline.profile', null))
      throw runtimeError('OFFLINE_TOOL_DISABLED', '离线演练不执行远程媒体或读取工具');
    this.validateTicket(task, ticket, {observe: task.source === 'observe'});
    this.assertInput(task);
    controller.signal.throwIfAborted();
    const a = this.runtime.prepareAttempt(task.id, kind, {
      payloadHash: fingerprint(payload),
      transport: ticket ? {accountId: ticket.accountId, generation: ticket.generation, selfId: ticket.selfId} : {},
    });
    let reservation,
      submitted = false;
    const progress = {dnsRequests: 0, httpRequests: 0, blockedPhase: null};
    const guard = event => {
      try {
        controller.signal.throwIfAborted();
        this.assertInput(task);
        this.runtime.budget.assertSubmission(a.id);
        this.validateTicket(task, ticket, {observe: task.source === 'observe'});
      } catch (error) {
        progress.blockedPhase = event?.phase || 'before_tool_submit';
        throw error;
      }
      if (event?.phase === 'before_dns') progress.dnsRequests++;
      if (event?.phase === 'before_http') progress.httpRequests++;
      return true;
    };
    try {
      reservation = this.runtime.budget.reserve(a.id, {});
      this.runtime.submitAttempt(a.id, () => guard());
      submitted = true;
      const value = await operation(guard);
      if (this.studio.closed) throw runtimeError('STUDIO_CLOSED', '程序已关闭');
      this.runtime.finishAttempt(a.id, 'succeeded', {
        external: 'response_received',
        ...(kind === 'media' ? {...progress, httpOutcome: 'response_received'} : {}),
      });
      this.runtime.budget.settle(reservation.id);
      controller.signal.throwIfAborted();
      this.validateTicket(task, ticket, {observe: task.source === 'observe'});
      this.assertInput(task);
      return value;
    } catch (error) {
      if (!this.studio.closed) {
        const started =
            kind === 'media'
              ? progress.dnsRequests > 0 || progress.httpRequests > 0
              : submitted && error.code !== 'ONEBOT_NOT_SUBMITTED',
          current = this.runtime.attempt(a.id);
        if (['prepared', 'submitted'].includes(current.state))
          this.runtime.finishAttempt(a.id, started ? 'unknown' : 'not_submitted', {
            external: started ? 'unknown' : 'not_submitted',
            ...(kind === 'media'
              ? {...progress, httpOutcome: progress.httpRequests ? 'unknown' : 'not_submitted'}
              : {}),
          });
        if (reservation) this.runtime.budget.settle(reservation.id, {notSubmitted: !started, unknown: started});
      }
      throw error;
    }
  }
  async prepareIncoming(task, ticket, controller) {
    const input = parse(task.input_json);
    this.assertInput(task);
    let content = input.text;
    const media = [...(input.media || [])];
    let reads = 0;
    const forward = async params => {
      if (++reads > 4) throw runtimeError('FORWARD_LIMIT', '本轮转发读取已达上限');
      return this.tool(task, ticket, controller, 'qq_read', params, guard =>
        ticket.conn.call('get_forward_msg', params, 10000, {beforeSend: guard})
      );
    };
    const forwards = input.forwards || [],
      notes = [];
    for (const [index, id] of forwards.slice(0, 2).entries()) {
      try {
        const {expandForward, forwardNodes} = this._onebotAdapter();
        const expanded = await expandForward(forwardNodes(await forward({id})), {
          forwardIndex: index + 1,
          fetchNested: async nested => forwardNodes(await forward({id: nested})),
        });
        content += '\n' + expanded.text;
        media.push(...expanded.media);
      } catch (error) {
        if (
          controller.signal.aborted ||
          ['CONNECTION_CHANGED', 'RUNTIME_STOPPED', 'SOURCE_CHANGED', 'TASK_EXPIRED'].includes(error.code)
        )
          throw error;
        notes.push('[转发' + (index + 1) + '未能完整读取，不能推测未读内容]');
      }
    }
    if (forwards.length > 2) notes.push('[本轮只展开前两份合并转发，其余未读取]');
    const images = [],
      preparedImages = [];
    let decodeFailure;
    if (task.source === 'qq') {
      const maximum = Math.min(3, this.runtime.budget.policy().limits.request.images);
      const config = roleModelVersion(this.store.db, task.role_id, task.config_id).settings;
      for (const [index, item] of media.slice(0, 40).entries()) {
        const ref = item.ref || '图片' + (index + 1);
        const caption = ref + ' · ' + (item.speaker || '本条QQ来信');
        if (index >= maximum) {
          notes.push('[' + caption + '：本轮图片上限，未读取]');
          continue;
        }
        let buffer;
        try {
          buffer = await this.tool(task, ticket, controller, 'media', {url: item.url}, guard =>
            qqImage(item.url, controller.signal, 0, guard)
          );
        } catch (error) {
          if (
            controller.signal.aborted ||
            ['CONNECTION_CHANGED', 'RUNTIME_STOPPED', 'SOURCE_CHANGED', 'TASK_EXPIRED'].includes(error.code)
          )
            throw error;
          notes.push('[' + caption + '：附图获取失败，不能推测图像内容]');
          continue;
        }
        try {
          const prepared = await prepareImage(buffer, {ffmpeg: config.ffmpeg, signal: controller.signal});
          images.push({buffer, caption});
          preparedImages.push(prepared);
          // This receipt shares the reserved suffix with skips and failures.
          // It survives even when the quoted sentence is cut from the preview.
          notes.push((item.speaker || '本条QQ来信') + '：[' + ref + ']（本轮附图' + images.length + '）');
        } catch (error) {
          controller.signal.throwIfAborted();
          decodeFailure = error;
          notes.push('[' + caption + '：未能读取画面，' + error.message + ']');
        }
      }
      if (media.length > 40) notes.push('[其余附图超过记录上限，未读取]');
    }
    const suffix = notes.length ? '\n' + notes.join('\n') : '';
    const cut = '\n[超过读取范围，未展开全部聊天记录]';
    const available = 10000 - suffix.length;
    content =
      content.length <= available
        ? content + suffix
        : content.slice(0, Math.max(0, available - cut.length)) + cut + suffix;
    this.validateTicket(task, ticket, {observe: task.source === 'observe'});
    this.assertInput(task);
    this.store.memory.replaceMessage(task.input_id, content);
    this.store.attach(task.role_id, task.input_id, media);
    if (decodeFailure && !images.length) throw decodeFailure;
    const refs = storeInputImages(this.store, task.role_id, task.input_id, images);
    return {content, images: loadInputImages(this.store, task.role_id, task.input_id, refs), preparedImages};
  }
  async run(id, {returnEnvelope = false} = {}) {
    this.assertOpen();
    let task,
      ticket = null;
    try {
      task = this.runtime.claim(id);
    } catch (error) {
      this.runtime.cancelTask(id, error.code || 'TASK_NOT_STARTED');
      throw error;
    }
    const controller = new AbortController(),
      key = task.role_id + '|' + task.room,
      timeout = setTimeout(
        () => controller.abort(runtimeError('TASK_EXPIRED', '本轮已达到时长上限')),
        Math.max(1, task.deadline - this.runtime.now())
      );
    controller.taskId = task.id;
    controller.roleId = task.role_id;
    controller.sceneId = task.scene_id;
    try {
      const input = parse(task.input_json),
        generationOnly = parse(task.transport_json).generationOnly,
        simulated = parse(task.route_json).kind === 'onebot-simulation';
      controller.blocksComposer = input.action !== 'contact_proposal';
      this.studio.jobs.set(key, controller);
      this.studio.update();
      if (simulated) ticket = this.studio.simulation.ticket(task);
      else if (!generationOnly && ['qq', 'observe', 'retry_send'].includes(task.source)) {
        ticket = this.selectedConnection(this.runtime.binding(parse(task.route_json).accountId));
        if (ticket.bindingVersion !== parse(task.transport_json).bindingVersion)
          throw runtimeError('CONNECTION_CHANGED', '本次连接身份或代际已变化，旧任务未发送');
      }
      if (task.source === 'retry_send') {
        this.runtime.createParts(task.id, input.contextId, input.parts);
        return await this.send(this.runtime.task(task.id), ticket, controller);
      }
      const prepared =
        !simulated && ['qq', 'observe'].includes(task.source) && !generationOnly
          ? await this.prepareIncoming(task, ticket, controller)
          : {content: input.text, images: loadInputImages(this.store, task.role_id, task.input_id, input.images || [])};
      if (input.action === 'web_auto_draft') {
        const d = this.studio.studyDrafts.guard(task);
        controller.readingPlanId = d.plan_id;
        controller.draftPlanId = d.plan_id;
      } else if (input.action === 'contact_proposal') {
        controller.contactEventId = this.studio.contacts.preparing(task).id;
      } else {
        controller.inputProof = this.sourceProof(task.input_id);
        if (input.action === 'story_turn') {
          controller.storyId = input.story?.id;
          this.studio.story.prepare(task);
        }
      }
      if (task.source === 'observe') {
        this.runtime.finishTask(id, 'completed', input.observationReason, {
          modelState: 'not_requested',
          sendState: 'not_requested',
        });
        this.runtime.markInput(task.event_id, 'observed', input.observationReason);
        return;
      }
      const envelope = await this.studio.chat({
        roleId: task.role_id,
        room: task.room,
        content: prepared.content,
        images: prepared.images,
        source: task.source,
        existingId: task.input_id,
        route: parse(task.route_json),
        returnEnvelope: true,
        [EXECUTION_TASK]: {taskId: id, controller, ticket, preparedImages: prepared.preparedImages},
      });
      if (task.source === 'qq' && !generationOnly) {
        const payload = simulated
          ? {
              text: '[' + parse(task.transport_json).actorLabel + '] ' + envelope.answer,
              groupBody: envelope.answer,
              actorLabel: parse(task.transport_json).actorLabel,
              actorRoleId: task.role_id,
              replyReference: parse(task.transport_json).replyReference,
            }
          : {text: envelope.answer};
        this.ensureOutgoing(task, payload.text);
        try {
          this.runtime.createParts(id, envelope.contextId, [{kind: 'text', payload}]);
        } catch (error) {
          this.store.db.prepare("UPDATE outgoing SET state='cancelled' WHERE id=?").run(id);
          this.runtime.cancelTask(id, error.code || 'SOURCE_CHANGED');
          throw error;
        }
        await this.send(this.runtime.task(id), ticket, controller);
        return envelope.answer;
      }
      // Desktop replies commit their final state with the output.
      if (
        task.source !== 'desktop' &&
        !['web_auto_draft', 'contact_proposal', 'story_turn', 'chat_memory_candidate'].includes(input.action)
      ) {
        this.runtime.finishTask(id, 'completed', null, {modelState: 'completed', contextId: envelope.contextId});
      }
      return returnEnvelope ? envelope : envelope.answer;
    } catch (error) {
      if (!this.studio.closed) {
        const t = this.runtime.task(id);
        if (!['completed', 'unknown', 'cancelled', 'expired', 'failed'].includes(t.state))
          this.runtime.finishTask(
            id,
            controller.signal.aborted ? 'cancelled' : error.code === 'TASK_EXPIRED' ? 'expired' : 'failed',
            error.code || 'TASK_FAILED'
          );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      if (this.studio.jobs.get(key) === controller) this.studio.jobs.delete(key);
      this.studio.update();
    }
  }
  ensureOutgoing(task, content) {
    const route = parse(task.route_json),
      old = this.store.db.prepare('SELECT * FROM outgoing WHERE id=?').get(task.id);
    if (old) {
      if (old.account_id !== route.accountId || old.room !== task.room || old.content !== content)
        throw runtimeError('OUTGOING_CHANGED', '已冻结的发送内容或目标发生变化');
      return;
    }
    this.store.db
      .prepare("INSERT INTO outgoing VALUES(?,?,?,?,'pending',NULL,?)")
      .run(task.id, route.accountId, task.room, content, this.runtime.now());
  }
  retry({taskId, partIds, acknowledgeUnknown = false}) {
    this.assertOpen();
    this.store.assertExternalAllowed();
    const original = this.runtime.task(taskId);
    if (
      !['unknown', 'failed', 'cancelled'].includes(original.state) ||
      !Array.isArray(partIds) ||
      !partIds.length ||
      partIds.length > 4 ||
      new Set(partIds).size !== partIds.length
    )
      throw runtimeError('RETRY_INVALID', '请选择本次需要重新尝试的部分');
    const parts = this.runtime.parts(taskId).filter(p => partIds.includes(p.id));
    if (parts.length !== partIds.length || parts.some(p => p.state === 'confirmed'))
      throw runtimeError('RETRY_INVALID', '已经确认发送的部分不能重复发送');
    for (const part of parts) {
      const review = this.store.db
        .prepare(
          'SELECT * FROM operation_reviews WHERE task_id=? AND (part_id=? OR part_id IS NULL) ORDER BY number DESC LIMIT 1'
        )
        .get(taskId, part.id);
      if (!review || !['verified_not_sent', 'still_unknown'].includes(review.outcome))
        throw runtimeError('REVIEW_REQUIRED', '请先记录具体核对结果，再建立新的发送尝试');
      if (part.state === 'unknown' && review.outcome !== 'verified_not_sent' && !acknowledgeUnknown)
        throw runtimeError('RETRY_UNKNOWN', '发送仍未知；需要明确接受重复发送的可能');
      this.store.memory.assertContext(part.context_id, {
        roleId: original.role_id,
        room: original.room,
        route: parse(original.route_json),
      });
    }
    const simulated = parse(original.route_json).kind === 'onebot-simulation',
      binding = this.runtime.binding(parse(original.route_json).accountId);
    if (simulated) this.studio.simulation.ticket(original);
    else this.selectedConnection(binding);
    const task = transaction(this.store.db, () => {
      for (const part of parts)
        if (this.store.db.prepare('SELECT child_task_id FROM retry_links WHERE parent_part_id=?').get(part.id))
          throw runtimeError('RETRY_EXISTS', '这部分已有后续尝试，请在最新那次尝试中继续核对');
      const task = this.runtime.createTask({
        roleId: original.role_id,
        room: original.room,
        source: 'retry_send',
        rootId: original.root_id,
        parentId: original.id,
        configId: original.config_id,
        route: parse(original.route_json),
        transport: simulated
          ? parse(original.transport_json)
          : {bindingId: binding.id, bindingVersion: binding.version, generationOnly: false},
        input: {
          messageId: original.input_id,
          contextId: parts[0].context_id,
          retryOfPartIds: parts.map(p => p.id),
          parts: parts.map(p => ({kind: p.kind, payload: parse(p.payload_json)})),
        },
      });
      if (simulated) this.studio.simulation.retryLink(original, task);
      for (const part of parts)
        this.store.db.prepare('INSERT INTO retry_links VALUES(?,?,?)').run(part.id, task.id, this.runtime.now());
      return task;
    });
    this.schedule(task).catch(() => {});
    return {id: task.id, rootId: task.root_id, parentId: original.id};
  }
  releaseUnsubmitted(taskId) {
    for (const attempt of this.store.db
      .prepare("SELECT * FROM task_attempts WHERE task_id=? AND state='prepared'")
      .all(taskId)) {
      const r = this.runtime.budget.reservationForAttempt(attempt.id);
      if (r) this.runtime.budget.settle(r.id, {notSubmitted: true});
      this.runtime.finishAttempt(attempt.id, 'cancelled', {external: 'not_submitted'});
    }
    this.store.db.prepare("UPDATE outbox_parts SET state='cancelled' WHERE task_id=? AND state='ready'").run(taskId);
  }
  async send(task, ticket, controller) {
    const parts = this.runtime.parts(task.id),
      route = parse(task.route_json),
      content = parts.map(p => (p.kind === 'text' ? parse(p.payload_json).text : '[图片]')).join('\n');
    this.ensureOutgoing(task, content);
    const guard = part => {
      controller.signal.throwIfAborted();
      this.validateTicket(task, ticket);
      this.store.memory.assertContext(part.context_id, {roleId: task.role_id, room: task.room, route});
      if (fingerprint(part.payload_json) !== part.payload_hash)
        throw runtimeError('OUTGOING_CHANGED', '发送内容指纹已变化');
      return true;
    };
    try {
      transaction(this.store.db, () => {
        for (const part of parts) {
          guard(part);
          if (part.state !== 'ready') throw runtimeError('OUTGOING_FINAL', '已提交的发送部分不能重复执行');
          const attempt = this.runtime.prepareAttempt(task.id, 'send', {
            contextId: part.context_id,
            payloadHash: part.payload_hash,
            transport: {accountId: ticket.accountId, generation: ticket.generation, selfId: ticket.selfId},
          });
          this.runtime.budget.reserve(attempt.id, {});
          this.store.db
            .prepare('UPDATE outbox_parts SET attempt_id=? WHERE id=? AND attempt_id IS NULL')
            .run(attempt.id, part.id);
        }
        if (!this.store.db.prepare('SELECT outgoing_id FROM outgoing_contexts WHERE outgoing_id=?').get(task.id))
          this.store.memory.bindOutgoing(task.id, parts[0].context_id, task.role_id);
      });
      for (const part of this.runtime.parts(task.id)) {
        guard(part);
        const attempt = this.runtime.attempt(part.attempt_id),
          reservation = this.runtime.budget.reservationForAttempt(attempt.id);
        if (
          attempt.task_id !== task.id ||
          attempt.context_id !== part.context_id ||
          attempt.kind !== 'send' ||
          attempt.payload_hash !== part.payload_hash
        )
          throw runtimeError('OUTGOING_CHANGED', '发送尝试与冻结内容不匹配');
        const data = parse(part.payload_json);
        let message;
        if (part.kind === 'text') {
          if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 20000)
            throw runtimeError('BAD_PART', '文字发送内容无效');
          message = [{type: 'text', data: {text: data.text}}];
        } else {
          const [image] = loadInputImages(this.store, task.role_id, task.input_id, [data]);
          message = [{type: 'image', data: {file: 'base64://' + image.buffer.toString('base64')}}];
        }
        if (ticket.simulation) {
          const reference = this.studio.simulation.outgoingReference(task, data.replyReference);
          if (reference.mode === 'mapped') message.unshift({type: 'reply', data: {id: reference.messageId}});
        } else {
          const trigger = this.store.db
            .prepare('SELECT e.platform_event_id FROM task_roots r JOIN inbox_events e ON e.id=r.event_id WHERE r.id=?')
            .get(task.root_id);
          if (part.ordinal === 0 && /^-?\d+$/.test(trigger?.platform_event_id || ''))
            message.unshift({type: 'reply', data: {id: trigger.platform_event_id}});
        }
        const beforeSend = () => {
          guard(part);
          this.runtime.budget.assertSubmission(attempt.id);
          return true;
        };
        transaction(this.store.db, () => {
          this.runtime.submitAttempt(attempt.id, beforeSend);
          this.runtime.markPartSubmitted(part.id, attempt.id);
          this.runtime.finishTask(task.id, 'sending', null, {sendState: 'submitted'});
          this.store.db.prepare("UPDATE outgoing SET state='sending' WHERE id=?").run(task.id);
        });
        let receipt;
        try {
          receipt = ticket.simulation
            ? await ticket.conn.call('send_group_msg', {group_id: Number(route.groupId), message}, 10000, {
                beforeSend,
                groupProof: this.studio.simulation.groupProof(task),
              })
            : await ticket.conn.call('send_private_msg', {user_id: Number(route.userId), message}, 10000, {beforeSend});
          if (this.studio.closed) return;
          if (reliableEventId(receipt?.message_id) === null)
            throw runtimeError('RECEIPT_UNKNOWN', '没有可核对消息回执');
        } catch (error) {
          if (this.studio.closed) return;
          const notSubmitted = error.code === 'ONEBOT_NOT_SUBMITTED';
          transaction(this.store.db, () => {
            this.runtime.finishAttempt(attempt.id, notSubmitted ? 'not_submitted' : 'unknown', {
              external: notSubmitted ? 'not_submitted' : 'unknown',
            });
            this.runtime.finishPart(part.id, notSubmitted ? 'not_submitted' : 'unknown');
            this.runtime.budget.settle(reservation.id, {notSubmitted, unknown: !notSubmitted});
            this.releaseUnsubmitted(task.id);
            this.runtime.finishTask(
              task.id,
              notSubmitted ? 'cancelled' : 'unknown',
              notSubmitted ? 'SEND_NOT_SUBMITTED' : 'SEND_UNKNOWN',
              {sendState: notSubmitted ? 'cancelled' : 'unknown'}
            );
            this.store.db
              .prepare('UPDATE outgoing SET state=? WHERE id=?')
              .run(notSubmitted ? 'cancelled' : 'unknown', task.id);
            if (!notSubmitted) this.runtime.circuitResult('transport:' + ticket.bindingId, false);
          });
          this.store.log(
            task.role_id,
            'send-unknown',
            notSubmitted ? '消息尚未提交，未自动重发' : '发送结果未确认，未自动重发'
          );
          return;
        }
        transaction(this.store.db, () => {
          this.runtime.finishAttempt(attempt.id, 'succeeded', {
            external: 'confirmed',
            receiptId: String(receipt.message_id),
            selfId: ticket.selfId,
          });
          this.runtime.finishPart(part.id, 'confirmed', String(receipt.message_id));
          this.runtime.budget.settle(reservation.id);
          this.runtime.circuitResult('transport:' + ticket.bindingId, true);
          let valid = true;
          try {
            this.store.memory.assertContext(part.context_id, {roleId: task.role_id, room: task.room, route});
          } catch {
            valid = false;
          }
          if (ticket.simulation) {
            if (
              part.kind !== 'text' ||
              data.actorRoleId !== task.role_id ||
              typeof data.actorLabel !== 'string' ||
              data.text !== '[' + data.actorLabel + '] ' + data.groupBody
            )
              throw runtimeError('BAD_SIMULATION_PART', '模拟署名与正文不符');
            this.store.groups.recordExternalReply(task, part.context_id, data.groupBody, data.actorLabel, valid);
          } else
            this.store.addMessage(
              task.role_id,
              task.room,
              'assistant',
              part.kind === 'text' ? data.text : '[已发送图片]',
              valid ? 'qq' : 'qq-confirmed-audit',
              'outbox:' + part.id,
              valid ? part.context_id : null,
              task.id
            );
        });
      }
      const ended = this.runtime.task(task.id);
      this.runtime.finishTask(
        task.id,
        ['cancelled', 'expired'].includes(ended.state) ? ended.state : 'completed',
        ['cancelled', 'expired'].includes(ended.state) ? 'CONFIRMED_AFTER_STOP' : null,
        {sendState: 'confirmed'}
      );
      this.store.db
        .prepare("UPDATE outgoing SET state='confirmed',receipt=? WHERE id=?")
        .run(JSON.stringify(this.runtime.parts(task.id).map(p => p.receipt)), task.id);
      this.store.log(
        task.role_id,
        'sent',
        ticket.simulation ? '离线模拟器已返回回执；未发送真实QQ' : 'QQ已返回消息回执'
      );
    } catch (error) {
      if (!this.studio.closed) {
        if (error.code === 'CONNECTION_CHANGED' && task.context_id)
          this.store.memory.invalidateContext(task.context_id, 'transport_identity_changed');
        this.releaseUnsubmitted(task.id);
        this.runtime.cancelTask(task.id, error.code || 'SEND_BLOCKED');
        if (this.runtime.task(task.id).state === 'sending')
          this.runtime.finishTask(task.id, 'cancelled', error.code || 'SEND_BLOCKED', {sendState: 'cancelled'});
        const confirmed = this.runtime.parts(task.id).some(p => p.state === 'confirmed');
        this.store.db
          .prepare('UPDATE outgoing SET state=? WHERE id=?')
          .run(confirmed ? 'partial' : 'cancelled', task.id);
        this.store.log(task.role_id, 'send-blocked', '发送前来源、授权、预算或实际目标变化，未提交剩余部分');
      }
      throw error;
    } finally {
      this.studio.update();
    }
  }
}
