import {randomUUID} from 'node:crypto';
import WebSocket from 'ws';
import {OneBot} from '../core/onebot.mjs';
import {authorizeManualQqTask, FRIEND_QQ_REPLY_ACTION} from '../core/budget.mjs';
import {transaction} from '../core/role-models.mjs';
import {fingerprint} from '../core/runtime-state.mjs';

const setting = 'friend.qq.config.v1';
const maxText = 10_000;
const maxToken = 512;
const connectLimit = 19_000;
const replyWindow = 120_000;
const reasons = Object.freeze({
  FRIEND_QQ_ARGUMENTS: '请填写本机 OneBot 地址，以及不同的机器人号和本人 QQ 号。',
  FRIEND_QQ_CONFIG: '接入配置发生变化或未能核对，请重新打开接入设置。',
  FRIEND_QQ_SCOPE: '本机接入只绑定小屋里的原角色和你指定的这一段 QQ 私聊。',
  FRIEND_QQ_CREDENTIAL: '本机 OneBot 令牌保护或读取未完成，请重新填写。',
  FRIEND_QQ_UNCONFIGURED: '先保存本机 OneBot 地址和两个账号，再手动连接。',
  FRIEND_QQ_BUSY: '当前接入操作仍在进行，请等它完成或断开。',
  FRIEND_QQ_CLOSED: '本机 QQ 接入已关闭。',
  FRIEND_QQ_CONNECT: 'OneBot 连接或登录核对未完成，请检查本机服务、地址和令牌。',
  FRIEND_QQ_IDENTITY: '当前 OneBot 登录账号与所填机器人号不同，连接已停止。',
  FRIEND_QQ_PAUSED: '当前运行或 QQ 私聊已暂停，请恢复后手动连接。',
  FRIEND_QQ_STOPPED: '本机 QQ 已断开，未确认的发送不会自动补发。',
  FRIEND_QQ_LOST: '本机 OneBot 连接已断开，需要手动重新连接。',
  FRIEND_QQ_CLOSE_PENDING: '正等待上一条 OneBot 连接关闭，请稍后再连接。',
  FRIEND_QQ_STALE: '只可手动回复本次连接中最新、尚未处理且来源有效的一条来信。',
  FRIEND_QQ_MODEL: '先给当前角色保存可用的模型配置。',
  SAFE_MODE: '安全模式期间，接入只允许查阅与断开。',
});
const fail = code => Object.assign(Error(reasons[code]), {code});
const owns = (obj, key) => Object.hasOwn(obj, key);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const qqId = value => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  return typeof value === 'string' && /^[1-9]\d{4,14}$/u.test(value) ? value : null;
};
const remoteMessageId = value => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  return typeof value === 'string' && /^-?[1-9]\d{0,18}$/u.test(value) ? value : null;
};
const tokenString = value => typeof value === 'string' && value.length <= maxToken && /^[\x21-\x7e]*$/u.test(value);
const plainText = text =>
  typeof text === 'string' && text.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text);
const object = value =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
function fields(value, required, optional = []) {
  return (
    object(value) &&
    required.every(key => owns(value, key)) &&
    Reflect.ownKeys(value).every(
      key =>
        (required.includes(key) || optional.includes(key)) && owns(Object.getOwnPropertyDescriptor(value, key), 'value')
    )
  );
}

function loopback(value) {
  // Validate raw syntax as well as the parsed URL. In particular, no alternative
  // decimal/hex IP spelling, redirects, hostname, credentials, query, or fragment.
  if (
    typeof value !== 'string' ||
    value.length > 256 ||
    !/^ws:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?(?:\/[A-Za-z0-9._~\/-]*)?$/u.test(value)
  )
    throw fail('FRIEND_QQ_ARGUMENTS');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail('FRIEND_QQ_ARGUMENTS');
  }
  if (
    url.protocol !== 'ws:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw fail('FRIEND_QQ_ARGUMENTS');
  }
  return url.href;
}

class LocalOneBotSocket extends WebSocket {
  constructor(address, options) {
    super(loopback(address), {
      ...options,
      followRedirects: false,
      agent: false,
      family: 4,
      localAddress: '127.0.0.1',
      perMessageDeflate: false,
      maxPayload: 64 * 1024,
    });
  }
}

function privateText(event, config, verifiedAt, now, token) {
  if (
    !object(event) ||
    event.post_type !== 'message' ||
    event.message_type !== 'private' ||
    (owns(event, 'sub_type') && event.sub_type !== 'friend') ||
    owns(event, 'group_id') ||
    qqId(event.self_id) !== config.selfId ||
    qqId(event.user_id) !== config.peerId ||
    event.sender?.is_bot === true ||
    (object(event.sender) && owns(event.sender, 'user_id') && qqId(event.sender.user_id) !== config.peerId) ||
    !Number.isSafeInteger(event.time) ||
    event.time < Math.floor(verifiedAt / 1000) ||
    event.time < Math.floor((now - 45_000) / 1000) ||
    event.time > Math.floor((now + 10_000) / 1000)
  )
    return null;
  const messageId = remoteMessageId(event.message_id);
  if (!messageId) return null;
  let text = event.message;
  if (Array.isArray(text)) {
    if (
      !text.length ||
      text.length > 32 ||
      text.some(part => !object(part) || part.type !== 'text' || !object(part.data) || !plainText(part.data.text))
    )
      return null;
    text = text.map(part => part.data.text).join('');
  }
  // OneBot can deliver a CQ-code encoded string. Never hand media-like input
  // to the general ingress parser, even as another segment in a valid letter.
  if (
    !plainText(text) ||
    text.length > maxText ||
    !text.trim() ||
    /\[CQ:/iu.test(text) ||
    (token && text.includes(token))
  )
    return null;
  return {messageId, text: text.trim()};
}

const fish = studio => studio.family.record()?.members.find(member => member.key === 'fish')?.id;
const acceptView = task => ({taskId: task.id, state: task.state, sendState: task.send_state});

/** Owner-only local channel. The renderer does not supply a role, database, room or destination for a reply. */
export function createFriendQq(studio) {
  const store = studio.db,
    db = store.db,
    runtime = store.runtime;
  const roleId = fish(studio);
  if (!uuid(roleId)) throw fail('FRIEND_QQ_SCOPE');
  let active = null,
    drain = null,
    saving = false,
    closed = false,
    reason = null;
  const notify = () => {
    try {
      studio.update();
    } catch {
      /* UI observers do not own the transport. */
    }
  };
  const usable = () => {
    if (closed || studio.closed) throw fail('FRIEND_QQ_CLOSED');
    if (fish(studio) !== roleId) throw fail('FRIEND_QQ_SCOPE');
  };
  const readConfig = () => {
    const record = store.setting(setting, null);
    if (!record) return null;
    if (
      !fields(record, ['format', 'id', 'roleId', 'revision']) ||
      record.format !== 1 ||
      record.roleId !== roleId ||
      !uuid(record.id)
    ) {
      throw fail('FRIEND_QQ_CONFIG');
    }
    const account = store.accounts().find(row => row.id === record.id);
    const revision = store.accountRevision(record.id);
    const ref = revision.credentialRef;
    if (
      !account ||
      account.role_id !== roleId ||
      !account.reply_enabled ||
      account.owners.length !== 1 ||
      !qqId(account.self_id) ||
      !qqId(account.owners[0]) ||
      account.self_id === account.owners[0] ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 1 ||
      record.revision !== revision.version ||
      typeof ref !== 'string' ||
      !/^(?:account|account-credential):[a-f0-9-]{36}$/u.test(ref) ||
      loopback(account.ws_url) !== account.ws_url
    ) {
      throw fail('FRIEND_QQ_CONFIG');
    }
    return {
      id: record.id,
      revision: record.revision,
      wsUrl: account.ws_url,
      selfId: account.self_id,
      peerId: account.owners[0],
      credentialRef: ref,
      hasToken: !!store.setting('secret:' + ref, null),
    };
  };
  const sameConfig = (before, after) =>
    (before === null && after === null) ||
    (!!before &&
      !!after &&
      ['id', 'revision', 'wsUrl', 'selfId', 'peerId', 'credentialRef', 'hasToken'].every(
        key => before[key] === after[key]
      ));
  const bindingFor = config => {
    const binding = db.prepare('SELECT * FROM channel_bindings WHERE self_id=?').get(config.selfId);
    if (!binding) return null;
    if (
      binding.platform !== 'onebot' ||
      binding.role_id !== roleId ||
      binding.active_account_id !== config.id ||
      binding.state !== 'active'
    ) {
      throw fail('FRIEND_QQ_SCOPE');
    }
    return binding;
  };
  const roomFor = (config, binding = bindingFor(config)) => {
    if (!binding) return null;
    const rooms = db
      .prepare(
        `SELECT c.id,c.room,c.scene_id,c.route_json,s.state
      FROM conversations c JOIN scenes s ON s.id=c.scene_id
      WHERE c.role_id=? AND c.channel='qq-private' AND c.audience_verified=1 AND s.kind='private' AND s.world_id IS NULL`
      )
      .all(roleId)
      .filter(row => {
        const route = JSON.parse(row.route_json);
        return (
          route.kind === 'qq-private' &&
          route.room === row.room &&
          route.accountId === binding.id &&
          route.selfId === config.selfId &&
          route.userId === config.peerId
        );
      });
    if (rooms.length > 1) throw fail('FRIEND_QQ_SCOPE');
    return rooms[0] ?? null;
  };
  function assertOwnedRoom(config, binding, room) {
    const scope = store.memory.scope(roleId, room.room);
    if (
      scope.conversation.id !== room.id ||
      scope.sceneId !== room.scene_id ||
      scope.sceneState !== 'active' ||
      !scope.verifiedAudience ||
      !scope.audience.every(actor => scope.activeMembers.includes(actor)) ||
      scope.route.accountId !== binding.id ||
      scope.route.selfId !== config.selfId ||
      scope.route.userId !== config.peerId
    ) {
      throw fail('FRIEND_QQ_SCOPE');
    }
    return scope;
  }
  function assertGate(config, gate) {
    usable();
    if (store.setting('offline.profile', null) || store.recoveryStatus()?.isolated) throw fail('FRIEND_QQ_SCOPE');
    try {
      runtime.assertGate(roleId, null, gate);
      if (config) {
        const room = roomFor(config);
        if (room?.state !== undefined && room.state !== 'active') throw fail('FRIEND_QQ_PAUSED');
        if (room) runtime.assertGate(roleId, room.scene_id, gate?.some(item => item.type === 'scene') ? gate : null);
      }
    } catch (error) {
      if (error.code === 'RUNTIME_STOPPED') throw fail('FRIEND_QQ_PAUSED');
      throw error;
    }
  }
  function proveSession(session, verified = false) {
    if (active !== session || !sameConfig(session.config, readConfig())) throw fail('FRIEND_QQ_STOPPED');
    assertGate(session.config, session.gate);
    if (session.conn && studio.connections.get(session.config.id) !== session.conn) throw fail('FRIEND_QQ_STOPPED');
    if (!verified) return null;
    const identity = studio.connectionIdentity(session.config.id, session.conn);
    const binding = bindingFor(session.config);
    if (
      session.state !== 'connected' ||
      identity?.selfId !== session.config.selfId ||
      identity.generation !== session.generation ||
      binding?.id !== session.bindingId ||
      binding.version !== session.bindingVersion
    )
      throw fail('FRIEND_QQ_SCOPE');
    return binding;
  }

  function recent(config) {
    const room = roomFor(config);
    if (!room || room.state !== 'active') return [];
    return db
      .prepare(
        `SELECT m.id messageId,m.created at,m.content,m.external_id remoteId,s.id sourceId,
        e.id eventId,e.state eventState,t.id taskId,t.state taskState,t.send_state sendState
      FROM messages m JOIN runtime_order o ON o.message_id=m.id JOIN content_sources s ON s.kind='message'
        AND s.ref_id=m.id AND s.status='active' AND s.role_id=m.role_id AND s.conversation_id=?
      JOIN inbox_events e ON e.self_id=? AND e.peer_id=? AND e.sender_id=? AND e.kind='private' AND e.platform_event_id=m.external_id
      LEFT JOIN runtime_tasks t ON t.event_id=e.id
      WHERE m.role_id=? AND m.room=? AND m.speaker='user' AND m.source='qq'
        AND EXISTS (SELECT 1 FROM inbox_receipts r WHERE r.event_id=e.id AND r.account_id=?)
      ORDER BY o.sequence DESC LIMIT 10`
      )
      .all(room.id, config.selfId, config.peerId, config.peerId, roleId, room.room, config.id)
      .flatMap(row => {
        try {
          const source = store.memory.readSourceForContext(roleId, room.room, row.sourceId);
          if (
            source.kind !== 'message' ||
            source.speaker !== 'human:qq:' + config.peerId ||
            source.body !== row.content
          )
            return [];
          return [{...row, room}];
        } catch {
          return [];
        }
      });
  }
  const canReply = (session, row) =>
    session?.state === 'connected' &&
    !saving &&
    !session.task &&
    row.eventState === 'observed' &&
    !row.taskId &&
    session.latest === row.messageId &&
    session.latestAt >= runtime.now() - replyWindow &&
    store.publicModelConfig(roleId)?.status === 'configured';
  const publicRow = (row, session) => ({
    messageId: row.messageId,
    at: row.at,
    text: row.content,
    canReply: !!canReply(session, row),
    state: row.taskState ?? row.eventState,
    sendState: row.sendState ?? 'not_requested',
  });
  function inbox() {
    if (closed || studio.closed) return [];
    try {
      const config = readConfig();
      return config ? recent(config).map(row => publicRow(row, active)) : [];
    } catch {
      return [];
    }
  }
  function status() {
    const ended = closed || studio.closed;
    let config,
      error = reason;
    if (!ended) {
      try {
        config = readConfig();
      } catch {
        error = reasons.FRIEND_QQ_CONFIG;
      }
    }
    const state = ended ? 'closed' : (active?.state ?? (config ? 'disconnected' : 'unconfigured'));
    return {
      state,
      connected: state === 'connected',
      configured: !!config,
      roleId,
      wsUrl: config?.wsUrl ?? '',
      selfId: config?.selfId ?? '',
      peerId: config?.peerId ?? '',
      hasToken: config?.hasToken === true,
      reason: error,
      latest: state === 'connected' ? (inbox()[0] ?? null) : null,
    };
  }

  function detach(session, code = 'FRIEND_QQ_STOPPED') {
    if (!session || active !== session) return drain?.promise ?? Promise.resolve();
    active = null;
    clearTimeout(session.timer);
    reason = reasons[code];
    const conn = session.conn,
      socket = session.socket ?? conn?.socket;
    if (conn && studio.connections.get(session.config.id) === conn) studio.connections.delete(session.config.id);
    session.task?.revoke?.();
    if (session.task && !studio.closed) {
      const {id, room} = session.task;
      const job = studio.jobs.get(roleId + '|' + room);
      if (job?.taskId === id) job.abort(fail('FRIEND_QQ_STOPPED'));
      // Leave already submitted, unconfirmed sends to the existing receipt path.
      try {
        runtime.cancelTask(id, 'FRIEND_QQ_DISCONNECTED');
      } catch {
        /* Shutdown may already own recovery. */
      }
    }
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      const closing = {promise: new Promise(resolve => socket.once('close', resolve))};
      drain = closing;
      closing.promise
        .then(() => {
          if (drain === closing) drain = null;
        })
        .catch(() => {});
    }
    conn?.removeAllListeners('status');
    conn?.removeAllListeners('message');
    conn?.stop();
    // No reconnect or graceful drain can retain the old routing authorization.
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    session.token = '';
    session.opened.reject(fail(code));
    notify();
    return drain?.promise ?? Promise.resolve();
  }

  function onChange() {
    const session = active;
    if (!session) return;
    try {
      proveSession(session, session.state === 'connected');
    } catch (error) {
      const code =
        error.code === 'SAFE_MODE'
          ? 'SAFE_MODE'
          : error.code === 'RUNTIME_STOPPED'
            ? 'FRIEND_QQ_PAUSED'
            : Object.hasOwn(reasons, error.code)
              ? error.code
              : 'FRIEND_QQ_SCOPE';
      void detach(session, code);
    }
  }
  studio.on('change', onChange);
  studio.on('scope:changed', onChange);

  function ingest(session, event) {
    if (active !== session || session.state !== 'connected') return;
    const safe = privateText(event, session.config, session.verifiedAt, runtime.now(), session.token);
    if (!safe) return;
    const config = session.config;
    let messageId;
    transaction(db, () => {
      const binding = proveSession(session, true);
      const received = runtime.receive({
        selfId: config.selfId,
        kind: 'private',
        peerId: config.peerId,
        senderId: config.peerId,
        eventId: safe.messageId,
        payloadHash: fingerprint({text: safe.text, media: [], forwards: [], reply: null}),
        accountId: config.id,
        generation: session.generation,
      });
      if (received.duplicate) return;
      const {room} = studio.runner.resolveRoom(binding, config.peerId);
      const bound = roomFor(config, binding);
      if (!bound || bound.room !== room) throw fail('FRIEND_QQ_SCOPE');
      const scope = assertOwnedRoom(config, binding, bound);
      runtime.assertGate(roleId, scope.sceneId);
      messageId = store.addMessage(roleId, room, 'user', safe.text, 'qq', received.platform_event_id);
      runtime.markInput(
        received.id,
        'observed',
        messageId ? 'FRIEND_QQ_MANUAL_ONLY' : 'LEGACY_MESSAGE_ALREADY_RECORDED'
      );
    });
    if (messageId) {
      session.latest = messageId;
      session.latestAt = runtime.now();
      const room = roomFor(config);
      session.gate = runtime.gate(roleId, room.scene_id);
    }
    notify();
  }

  function proveManual(session, expected, task) {
    const binding = proveSession(session, true);
    if (
      session.task !== expected ||
      task.id !== expected.id ||
      task.event_id !== expected.eventId ||
      task.input_id !== expected.messageId ||
      task.room !== expected.room ||
      task.conversation_id !== expected.conversationId ||
      task.role_id !== roleId
    )
      return false;
    const transport = JSON.parse(task.transport_json);
    if (
      transport.session !== session.nonce ||
      transport.bindingId !== binding.id ||
      transport.bindingVersion !== binding.version
    )
      return false;
    const event = db
      .prepare('SELECT state,self_id,peer_id,platform_event_id FROM inbox_events WHERE id=?')
      .get(expected.eventId);
    return (
      event?.state === 'queued' &&
      event.self_id === session.config.selfId &&
      event.peer_id === session.config.peerId &&
      event.platform_event_id === expected.remoteId
    );
  }
  function mayCall(session, action, params) {
    proveSession(session);
    if (action === 'get_login_info' && session.state === 'verifying' && fields(params, [])) return true;
    if (
      action !== 'send_private_msg' ||
      !session.task ||
      !fields(params, ['user_id', 'message']) ||
      qqId(params.user_id) !== session.config.peerId ||
      !Array.isArray(params.message)
    )
      return false;
    const expected = session.task,
      task = runtime.task(expected.id);
    if (!proveManual(session, expected, task) || task.state !== 'sending') return false;
    const parts = runtime.parts(task.id),
      [part] = parts;
    if (parts.length !== 1 || part.kind !== 'text' || part.state !== 'submitted') return false;
    const [reference, segment] = params.message;
    return (
      params.message.length === 2 &&
      reference?.type === 'reply' &&
      remoteMessageId(reference.data?.id) === expected.remoteId &&
      segment?.type === 'text' &&
      plainText(segment.data?.text) &&
      segment.data.text === JSON.parse(part.payload_json).text &&
      !/\[CQ:/iu.test(segment.data.text) &&
      !(session.token && segment.data.text.includes(session.token))
    );
  }
  const notSubmitted = () => Object.assign(Error('没有当前这次手动回复的出站授权。'), {code: 'ONEBOT_NOT_SUBMITTED'});
  async function establish(session) {
    if (session.config.hasToken) {
      let token;
      try {
        token = await studio.vault.get(session.config.credentialRef);
      } catch {
        throw fail('FRIEND_QQ_CREDENTIAL');
      }
      if (!tokenString(token) || !token.length) throw fail('FRIEND_QQ_CREDENTIAL');
      if (active !== session) return;
      session.token = token;
    }
    proveSession(session);
    if (studio.connections.has(session.config.id)) throw fail('FRIEND_QQ_BUSY');
    let attempted = false;
    const conn = new OneBot({
      url: session.config.wsUrl,
      token: session.token,
      WebSocketClass: LocalOneBotSocket,
      beforeConnect() {
        proveSession(session);
        if (attempted) return false;
        attempted = true;
        return true;
      },
    });
    session.conn = conn;
    const call = conn.call.bind(conn);
    conn.call = async (action, params, timeout, options) => {
      const guard = () =>
        mayCall(session, action, params) && (options?.beforeSend ? options.beforeSend() === true : true);
      let result;
      try {
        if (!mayCall(session, action, params)) throw notSubmitted();
      } catch {
        throw notSubmitted();
      }
      result = await call(action, params, timeout, {beforeSend: guard});
      if (action === 'get_login_info') {
        const id = qqId(result?.user_id);
        if (id !== session.config.selfId) session.loginFailure = 'FRIEND_QQ_IDENTITY';
        return {user_id: id ?? '', nickname: ''}; // Never publish unsolicited remote profile fields.
      }
      return {message_id: remoteMessageId(result?.message_id)};
    };
    studio.connections.set(session.config.id, conn);
    conn.on('message', event => {
      try {
        ingest(session, event);
      } catch {
        onChange(); /* An unadopted event leaves no room or history. */
      }
    });
    conn.on('status', state => {
      if (active !== session) return;
      if (state === 'connected') {
        session.state = 'verifying';
        notify();
        void (async () => {
          await studio.verifyConnectionLogin(session.config.id, conn, conn.generation);
          if (active !== session) return;
          const identity = studio.connectionIdentity(session.config.id, conn),
            binding = bindingFor(session.config);
          if (identity?.selfId !== session.config.selfId || !binding) throw fail('FRIEND_QQ_CONNECT');
          proveSession(session);
          session.generation = identity.generation;
          session.bindingId = binding.id;
          session.bindingVersion = binding.version;
          session.verifiedAt = runtime.now();
          session.state = 'connected';
          clearTimeout(session.timer);
          notify();
          session.opened.resolve(status());
        })().catch(() => {
          void detach(session, session.loginFailure || 'FRIEND_QQ_CONNECT');
        });
      } else if (state === 'disconnected' || state === 'paused') {
        void detach(
          session,
          session.loginFailure || (session.state === 'connected' ? 'FRIEND_QQ_LOST' : 'FRIEND_QQ_CONNECT')
        );
      }
    });
    conn.start();
    session.socket = conn.socket;
    conn.reconnects = 3; // Native connector must not retry after this explicitly started connection.
  }

  return Object.freeze({
    status,
    inbox,
    async save(args) {
      if (
        !fields(args, ['wsUrl', 'selfId', 'peerId'], ['token']) ||
        typeof args.selfId !== 'string' ||
        typeof args.peerId !== 'string' ||
        !qqId(args.selfId) ||
        !qqId(args.peerId) ||
        args.selfId === args.peerId ||
        (owns(args, 'token') && !tokenString(args.token))
      ) {
        throw fail('FRIEND_QQ_ARGUMENTS');
      }
      const wsUrl = loopback(args.wsUrl),
        {selfId, peerId} = args;
      usable();
      store.assertExternalAllowed();
      if (saving || drain) throw fail('FRIEND_QQ_BUSY');
      const before = readConfig();
      const changing = !before || wsUrl !== before.wsUrl || selfId !== before.selfId || peerId !== before.peerId;
      if (!changing && !owns(args, 'token')) return status();
      saving = true;
      try {
        await detach(active);
        let sealedCredential;
        if (args.token) {
          try {
            sealedCredential = await studio.vault.encrypt(args.token);
          } catch {
            throw fail('FRIEND_QQ_CREDENTIAL');
          }
          if (typeof sealedCredential !== 'string' || !sealedCredential) throw fail('FRIEND_QQ_CREDENTIAL');
        }
        usable();
        store.assertExternalAllowed();
        transaction(db, () => {
          if (!sameConfig(before, readConfig())) throw fail('FRIEND_QQ_CONFIG');
          const id = store.saveAccount({
            id: before?.id,
            roleId,
            name: '本机 QQ 私聊',
            wsUrl,
            selfId,
            owners: peerId,
            replyEnabled: true,
            sealedCredential,
            expectedRevision: before?.revision ?? 0,
          });
          const version = store.accountRevision(id).version;
          if (!sealedCredential && before?.hasToken) {
            store.setSetting('p2.accountRevision:' + id, {version, credentialRef: 'account:' + randomUUID()});
          }
          const after = store.accountRevision(id);
          if (before?.hasToken && before.credentialRef !== after.credentialRef) {
            db.prepare('DELETE FROM settings WHERE key=?').run('secret:' + before.credentialRef);
          }
          store.setSetting(setting, {format: 1, id, roleId, revision: version});
        });
        reason = null;
        studio.cancelInvalidated();
        notify();
        return status();
      } finally {
        saving = false;
      }
    },
    async connect() {
      usable();
      if (saving || drain || active) throw fail('FRIEND_QQ_BUSY');
      const config = readConfig();
      if (!config) throw fail('FRIEND_QQ_UNCONFIGURED');
      const room = roomFor(config),
        gate = runtime.gate(roleId, room?.scene_id ?? null);
      assertGate(config, gate);
      const opened = Promise.withResolvers();
      const session = {
        config,
        gate,
        opened,
        nonce: randomUUID(),
        state: 'connecting',
        token: '',
        latest: null,
        latestAt: 0,
        task: null,
      };
      active = session;
      reason = null;
      session.timer = setTimeout(() => {
        void detach(session, 'FRIEND_QQ_CONNECT');
      }, connectLimit);
      session.timer.unref?.();
      notify();
      void establish(session).catch(error => {
        void detach(session, Object.hasOwn(reasons, error.code) ? error.code : 'FRIEND_QQ_CONNECT');
      });
      return opened.promise;
    },
    async disconnect() {
      await detach(active);
      return status();
    },
    reply(args) {
      if (!fields(args, ['messageId']) || !uuid(args.messageId)) throw fail('FRIEND_QQ_ARGUMENTS');
      const session = active;
      if (!session || session.state !== 'connected') throw fail('FRIEND_QQ_STOPPED');
      if (saving || session.task) throw fail('FRIEND_QQ_BUSY');
      let expected, task;
      transaction(db, () => {
        const binding = proveSession(session, true);
        const row = recent(session.config)[0];
        if (!row || row.messageId !== args.messageId || !canReply(session, row)) throw fail('FRIEND_QQ_STALE');
        const scope = assertOwnedRoom(session.config, binding, row.room);
        task = runtime.createTask({
          roleId,
          room: row.room.room,
          source: 'qq',
          eventId: row.eventId,
          route: scope.route,
          transport: {
            generationOnly: false,
            bindingId: binding.id,
            bindingVersion: binding.version,
            session: session.nonce,
          },
          deadlineMs: 90_000,
          input: {
            action: FRIEND_QQ_REPLY_ACTION,
            maintenance: true,
            text: row.content,
            messageId: row.messageId,
            images: [],
            media: [],
            forwards: [],
            sourceProof: studio.runner.sourceProof(row.messageId),
          },
        });
        expected = {
          id: task.id,
          eventId: row.eventId,
          messageId: row.messageId,
          remoteId: row.remoteId,
          room: task.room,
          conversationId: task.conversation_id,
        };
        expected.revoke = authorizeManualQqTask(runtime, task.id, current => proveManual(session, expected, current));
      });
      session.task = expected;
      let pending;
      try {
        pending = studio.runner.schedule(task);
      } catch {
        expected.revoke();
        session.task = null;
        runtime.cancelTask(task.id, 'FRIEND_QQ_NOT_SCHEDULED');
        notify();
        return acceptView(runtime.task(task.id));
      }
      void pending
        .catch(() => {})
        .finally(() => {
          expected.revoke();
          if (session.task === expected) session.task = null;
          notify();
        });
      return acceptView(task);
    },
    async close() {
      if (!closed) {
        closed = true;
        studio.off('change', onChange);
        studio.off('scope:changed', onChange);
      }
      await detach(active);
      return status();
    },
  });
}
