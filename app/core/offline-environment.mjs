import {EventEmitter} from 'node:events';
import {randomUUID, createHash} from 'node:crypto';
const environments = new WeakMap(),
  deliveries = new WeakMap(),
  connections = new WeakMap(),
  privateCandidates = new WeakMap();
export const PRIVATE_CANDIDATE = 'private-candidate';

// A disk marker locks the copy, it does not grant execution. Only the local
// host holding the matching live adapter can make a private candidate turn.
export function createPrivateCandidate({directory, realmId, model, initialize = false}) {
  if (!directory || typeof realmId !== 'string' || !/^[a-f0-9-]{36}$/.test(realmId) || typeof model !== 'function')
    throw Error('自用候选执行参数无效。');
  const token = Object.freeze({});
  privateCandidates.set(token, {directory, realmId, model, initialize, studio: null});
  return token;
}
export function bindPrivateCandidate(token, studio) {
  const entry = privateCandidates.get(token),
    store = studio.db;
  if (!entry || entry.studio || store.directory !== entry.directory || store.recoveryStatus()?.isolated)
    throw Error('自用候选未获得本机执行绑定。');
  const marker = store.setting('offline.profile', null);
  if (!marker && entry.initialize && store.roles().length === 0)
    store.setSetting('offline.profile', {kind: PRIVATE_CANDIDATE, realmId: entry.realmId});
  else if (marker?.kind !== PRIVATE_CANDIDATE || marker.realmId !== entry.realmId)
    throw Error('自用候选与本机执行绑定不一致。');
  entry.studio = studio;
  store.offlineAuthority = token;
  // No fallback to the normal network-backed adapter in this process.
  Object.defineProperty(studio, 'model', {value: entry.model, writable: false, configurable: false});
}
export function isPrivateCandidate(store) {
  const entry = privateCandidates.get(store?.offlineAuthority);
  if (!entry?.studio || entry.studio.db !== store || entry.studio.closed || entry.studio.model !== entry.model)
    return false;
  const saved = store.setting('offline.profile', null);
  return saved?.kind === PRIVATE_CANDIDATE && saved.realmId === entry.realmId;
}
const id = value => {
  const s = String(value);
  if (!/^[1-9]\d{4,14}$/.test(s)) throw Error('模拟账号或群号无效');
  return s;
};
const payloadHash = event => createHash('sha256').update(JSON.stringify(event)).digest('hex');
const notSent = message => Object.assign(Error(message), {code: 'ONEBOT_NOT_SUBMITTED'});
const numericReplyId = value => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  return /^-?(0|[1-9]\d*)$/.test(text) && Number.isSafeInteger(Number(text)) ? text : null;
};
const logicalMessageHash = m =>
  payloadHash({groupId: m.groupId, senderId: m.senderId, sequence: m.sequence, message: m.message});
export function createOfflineEnvironment({model} = {}) {
  const token = Object.freeze({}),
    network = new OfflineNetwork();
  environments.set(token, {
    network,
    model:
      model ||
      (async input => {
        input.beforeSubmit?.();
        return {
          answer: '离线模拟回应：' + String(input.messages.at(-1)?.content || ''),
          usage: {prompt_tokens: 1, completion_tokens: 1},
        };
      }),
    studio: null,
  });
  return Object.freeze({
    token,
    network,
    revoke() {
      const e = environments.get(token);
      e.revoked = true;
      if (e.studio && !e.studio.closed) e.studio.stopScope({type: 'platform', id: 'all'});
    },
  });
}
export function bindOfflineEnvironment(token, studio) {
  const entry = environments.get(token);
  if (!entry || entry.revoked || (entry.studio && !entry.studio.closed)) throw Error('离线环境没有有效执行权');
  const marker = studio.db.setting('offline.profile', null);
  if (!marker && studio.db.roles().length) throw Error('离线演练只能从独立的新资料库建立');
  if (marker && marker.realmId !== entry.network.realmId) throw Error('离线资料与模拟世界不匹配');
  if (studio.db.recoveryStatus()?.isolated) throw Error('恢复副本仍处于隔离状态');
  entry.studio = studio;
  studio.db.setSetting('offline.profile', {kind: 'group-simulation', realmId: entry.network.realmId});
  studio.db.offlineAuthority = token;
  return entry;
}
export function offlineAuthorityValid(token, store) {
  const e = environments.get(token);
  return (
    (token === store.offlineAuthority && isPrivateCandidate(store)) ||
    !!(
      e &&
      !e.revoked &&
      e.studio?.db === store &&
      !e.studio.closed &&
      store.setting('offline.profile', null)?.realmId === e.network.realmId
    )
  );
}
export function trustedDelivery(network, connection, event) {
  const c = connections.get(connection),
    d = deliveries.get(event);
  if (
    !c ||
    c.network !== network ||
    !d ||
    d.connection !== connection ||
    d.generation !== connection.generation ||
    d.realmId !== network.realmId
  )
    return null;
  try {
    if (payloadHash(event) !== d.payloadHash) return null;
  } catch {
    return null;
  }
  return d;
}
export function trustedSimulationConnection(network, connection) {
  const c = connections.get(connection);
  return !!(
    c &&
    c.network === network &&
    connection.network === network &&
    connection.selfId === c.selfId &&
    c.connected &&
    connection.generation === c.generation &&
    connection.login?.generation === c.generation &&
    connection.status === 'connected' &&
    connection.verifiedGeneration === connection.generation &&
    connection.login?.id === c.selfId
  );
}
class OfflineConnection extends EventEmitter {
  constructor(network, selfId) {
    super();
    this.network = network;
    this.selfId = selfId;
    this.generation = 1;
    this.verifiedGeneration = 1;
    this.status = 'connected';
    this.login = Object.freeze({id: selfId, generation: 1});
    this.beforeWire = null;
    this.afterAccept = null;
    connections.set(this, {network, selfId, generation: 1, connected: true, id: randomUUID()});
  }
  start() {}
  stop() {
    this.status = 'disconnected';
    connections.get(this).connected = false;
  }
  reconnect() {
    const c = connections.get(this);
    c.generation++;
    c.connected = true;
    this.generation = c.generation;
    this.verifiedGeneration = this.generation;
    this.status = 'connected';
    this.login = Object.freeze({id: this.selfId, generation: this.generation});
  }
  async call(action, params, _timeout, {beforeSend, groupProof} = {}) {
    if (action === 'get_login_info') {
      if (!trustedSimulationConnection(this.network, this)) throw notSent('模拟连接尚未核对');
      beforeSend?.();
      return {user_id: Number(this.selfId), nickname: '模拟账号 ' + this.selfId};
    }
    if (action !== 'send_group_msg') throw notSent('离线环境只实现受控群发送');
    let accepted = false;
    try {
      if (this.beforeWire) await this.beforeWire();
      if (!trustedSimulationConnection(this.network, this)) throw notSent('模拟连接已变化');
      if (typeof beforeSend !== 'function') throw notSent('模拟发送缺少最终门禁');
      beforeSend();
      const receipt = this.network.accept(this, params, groupProof);
      accepted = true;
      if (this.afterAccept) await this.afterAccept(receipt);
      return receipt;
    } catch (error) {
      if (accepted) throw error;
      throw Object.assign(notSent(error.message || '模拟发送尚未提交'), {causeCode: error.code || null});
    }
  }
}
class OfflineNetwork extends EventEmitter {
  constructor() {
    super();
    this.realmId = randomUUID();
    this.groups = new Map();
    this.accounts = new Set();
    this.connections = new Set();
    this.messages = new Map();
    this.streams = new Map();
    this.beforeAccept = null;
    this.accepted = [];
    this.receipt = 0;
  }
  createGroup(groupId, members) {
    groupId = id(groupId);
    if (this.groups.has(groupId)) throw Error('模拟群已经存在');
    this.groups.set(groupId, {id: groupId, revision: 1, members: [...new Set(members.map(id))].sort(), sequence: 0});
    return this.snapshot(groupId);
  }
  snapshot(groupId) {
    const g = this.groups.get(id(groupId));
    if (!g) throw Error('模拟群不存在');
    return structuredClone({...g, realmId: this.realmId});
  }
  setMembers(groupId, members, {notify = true} = {}) {
    const g = this.groups.get(id(groupId));
    if (!g) throw Error('模拟群不存在');
    g.members = [...new Set(members.map(id))].sort();
    g.revision++;
    if (notify) this.emit('members', g.id);
    return this.snapshot(groupId);
  }
  connect(selfId) {
    selfId = id(selfId);
    this.accounts.add(selfId);
    const c = new OfflineConnection(this, selfId);
    this.connections.add(c);
    return c;
  }
  connectionProof(connection) {
    const c = connections.get(connection);
    return c?.network === this && trustedSimulationConnection(this, connection)
      ? {id: c.id, selfId: c.selfId, generation: c.generation}
      : null;
  }
  stream(selfId, groupId) {
    const key = id(selfId) + ':' + id(groupId);
    if (!this.streams.has(key)) this.streams.set(key, randomUUID());
    return this.streams.get(key);
  }
  rotateStream(selfId, groupId) {
    this.streams.set(id(selfId) + ':' + id(groupId), randomUUID());
    return this.stream(selfId, groupId);
  }
  referenceCandidates(groupId, selfId, streamId, messageId) {
    return [...this.messages.values()].filter(
      m =>
        m.groupId === groupId && m.streamIds[selfId] === streamId && numericReplyId(m.platformIds[selfId]) === messageId
    );
  }
  referenceFor(logicalKey, selfId) {
    const m = this.messages.get(logicalKey);
    selfId = id(selfId);
    if (!m) throw notSent('原消息没有可信模拟映射');
    const messageId = numericReplyId(m.platformIds[selfId]),
      streamId = m.streamIds[selfId] || null;
    let reason = null;
    if (!Object.hasOwn(m.platformIds, selfId) || m.platformIds[selfId] == null) reason = 'NO_SENDER_MAPPING';
    else if (messageId === null) reason = 'UNSUPPORTED_REFERENCE_ID';
    else if (streamId !== this.stream(selfId, m.groupId)) reason = 'REFERENCE_STREAM_CHANGED';
    else if (this.referenceCandidates(m.groupId, selfId, streamId, messageId).length !== 1)
      reason = 'AMBIGUOUS_REFERENCE_ID';
    return Object.freeze({
      format: 1,
      realmId: this.realmId,
      logicalKey,
      logicalHash: logicalMessageHash(m),
      groupId: m.groupId,
      selfId,
      streamId,
      mode: reason ? 'omitted' : 'mapped',
      messageId: reason ? null : messageId,
      reason,
    });
  }
  assertReference(ref, groupId, selfId) {
    const m = ref && this.messages.get(ref.logicalKey);
    if (
      !m ||
      ref.format !== 1 ||
      ref.realmId !== this.realmId ||
      ref.groupId !== String(groupId) ||
      ref.selfId !== String(selfId) ||
      m.groupId !== ref.groupId ||
      logicalMessageHash(m) !== ref.logicalHash
    )
      throw notSent('模拟引用与原消息、发送账号或群不匹配');
    if (ref.mode === 'omitted') {
      if (
        ref.messageId !== null ||
        ![
          'NO_SENDER_MAPPING',
          'UNSUPPORTED_REFERENCE_ID',
          'REFERENCE_STREAM_CHANGED',
          'AMBIGUOUS_REFERENCE_ID',
        ].includes(ref.reason)
      )
        throw notSent('省略引用的冻结记录无效');
      return true;
    }
    const matches = this.referenceCandidates(ref.groupId, ref.selfId, ref.streamId, ref.messageId);
    if (
      ref.mode !== 'mapped' ||
      ref.reason !== null ||
      typeof ref.messageId !== 'string' ||
      numericReplyId(ref.messageId) !== ref.messageId ||
      numericReplyId(m.platformIds[ref.selfId]) !== ref.messageId ||
      m.streamIds[ref.selfId] !== ref.streamId ||
      this.stream(ref.selfId, ref.groupId) !== ref.streamId ||
      matches.length !== 1 ||
      matches[0].key !== ref.logicalKey
    )
      throw notSent('发送账号的原消息引用已缺失、变化或存在歧义');
    return true;
  }
  fence(selfId, groupId) {
    const g = this.snapshot(groupId);
    if (!g.members.includes(id(selfId))) throw Error('入站账号不在模拟群');
    return {streamId: this.stream(selfId, g.id), sequence: g.sequence};
  }
  publish(groupId, senderId, text, {idsByAccount = {}, segments, isBot = false} = {}) {
    const g = this.groups.get(id(groupId));
    senderId = id(senderId);
    if (!g || !g.members.includes(senderId)) throw Error('发言者不在模拟群');
    const sequence = ++g.sequence,
      key = randomUUID(),
      platformIds = {},
      streamIds = {};
    for (const selfId of this.accounts) {
      if (!g.members.includes(selfId)) continue;
      streamIds[selfId] = this.stream(selfId, g.id);
      platformIds[selfId] = Object.hasOwn(idsByAccount, selfId) ? idsByAccount[selfId] : selfId + ':' + sequence;
    }
    const record = {
      key,
      groupId: g.id,
      senderId,
      sequence,
      platformIds,
      streamIds,
      isBot,
      message: structuredClone(segments || [{type: 'text', data: {text: String(text)}}]),
    };
    this.messages.set(key, record);
    return key;
  }
  async deliver(key, connection, handler, {change} = {}) {
    const original = this.messages.get(key);
    if (
      !original ||
      !Object.hasOwn(original.platformIds, connection.selfId) ||
      !trustedSimulationConnection(this, connection)
    )
      throw Error('没有可信模拟投递');
    const event = {
      post_type: 'message',
      message_type: 'group',
      self_id: Number(connection.selfId),
      group_id: Number(original.groupId),
      user_id: Number(original.senderId),
      message_id: original.platformIds[connection.selfId],
      sender: {is_bot: original.isBot},
      message: structuredClone(original.message),
    };
    const frozenHash = payloadHash(event);
    if (change) change(event);
    deliveries.set(event, {
      logicalKey: original.key,
      payloadHash: frozenHash,
      realmId: this.realmId,
      connection,
      generation: connection.generation,
      selfId: connection.selfId,
      groupId: original.groupId,
      senderId: original.senderId,
      sequence: original.sequence,
      streamId: original.streamIds[connection.selfId],
    });
    return handler(event);
  }
  accept(connection, params, proof) {
    this.beforeAccept?.();
    const g = this.snapshot(params.group_id);
    if (
      !proof ||
      proof.realmId !== this.realmId ||
      proof.groupId !== g.id ||
      proof.revision !== g.revision ||
      JSON.stringify(proof.members) !== JSON.stringify(g.members) ||
      !g.members.includes(connection.selfId)
    )
      throw notSent('模拟服务器的实际受众已变化');
    this.assertReference(proof.replyReference, g.id, connection.selfId);
    const references = Array.isArray(params.message) ? params.message.filter(p => p.type === 'reply') : null,
      ref = proof.replyReference;
    if (
      !references ||
      (ref.mode === 'mapped'
        ? references.length !== 1 || references[0].data?.id !== ref.messageId
        : references.length !== 0)
    )
      throw notSent('提交的引用消息段不符合冻结的原消息映射');
    const row = {
      id: 'simulation-receipt-' + ++this.receipt,
      selfId: connection.selfId,
      groupId: g.id,
      rosterRevision: g.revision,
      replyReference: structuredClone(ref),
      message: structuredClone(params.message),
    };
    this.accepted.push(row);
    return Object.freeze({message_id: row.id, simulation: true});
  }
}
