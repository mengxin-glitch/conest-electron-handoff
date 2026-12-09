import {transaction} from './role-models.mjs';
import {principalList} from './memory-policy.mjs';
import {fingerprint, runtimeError} from './runtime-state.mjs';
import {trustedDelivery, trustedSimulationConnection, offlineAuthorityValid} from './offline-environment.mjs';
const parse = JSON.parse,
  origins = new WeakMap();
const fail = (code, message) => {
  throw runtimeError(code, message);
};
export class GroupSimulation {
  constructor(studio, entry) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.groups = this.store.groups;
    this.runtime = this.store.runtime;
    this.network = entry.network;
    this.groups.simulator = this;
    for (const p of this.db.prepare('SELECT * FROM simulation_groups').all()) {
      this.db
        .prepare(
          "UPDATE simulation_groups SET ingress_epoch=ingress_epoch+1,state='paused',reason='SIMULATION_RESTART' WHERE scene_id=?"
        )
        .run(p.scene_id);
      this.cancel(p.scene_id, 'SIMULATION_RESTART');
    }
    this.onMembers = id => {
      const p = this.byGroup(id);
      if (p && !this.studio.closed) {
        try {
          this.rearm(p.scene_id, {membershipOnly: true});
        } catch {
          this.pause(p.scene_id, 'MEMBERS_UNVERIFIED');
        }
      }
    };
    this.network.on('members', this.onMembers);
  }
  active() {
    return offlineAuthorityValid(this.store.offlineAuthority, this.store);
  }
  plan(sceneId) {
    return this.db.prepare('SELECT * FROM simulation_groups WHERE scene_id=?').get(sceneId) || null;
  }
  byGroup(groupId) {
    return this.db.prepare('SELECT * FROM simulation_groups WHERE group_id=?').get(String(groupId)) || null;
  }
  assertActive() {
    this.store.assertExternalAllowed();
    if (!this.active()) fail('SIMULATION_UNAVAILABLE', '离线演练能力已关闭');
  }
  routes(sceneId) {
    return this.db.prepare('SELECT * FROM simulation_routes WHERE scene_id=? ORDER BY role_id').all(sceneId);
  }
  senderSelf(sceneId, roleId) {
    return (
      this.db.prepare('SELECT send_self_id FROM simulation_routes WHERE scene_id=? AND role_id=?').get(sceneId, roleId)
        ?.send_self_id || ''
    );
  }
  watermark(sceneId, streamId) {
    return (
      this.db
        .prepare('SELECT sequence FROM simulation_stream_watermarks WHERE scene_id=? AND stream_id=?')
        .get(sceneId, streamId)?.sequence ?? -1
    );
  }
  advance(sceneId, streamId, sequence) {
    const old = this.watermark(sceneId, streamId);
    if (sequence < old) fail('SIMULATION_CURSOR_REGRESSED', '可信事件流序号发生回拨');
    if (old < 0)
      this.db.prepare('INSERT INTO simulation_stream_watermarks VALUES(?,?,?)').run(sceneId, streamId, sequence);
    else if (sequence > old)
      this.db
        .prepare('UPDATE simulation_stream_watermarks SET sequence=? WHERE scene_id=? AND stream_id=?')
        .run(sequence, sceneId, streamId);
  }
  authorization(sceneId) {
    const p = this.plan(sceneId);
    return p
      ? {
          channel: 'onebot-simulation',
          realmId: p.realm_id,
          groupId: p.group_id,
          version: p.routing_version,
          routes: this.routes(sceneId).map(r => ({roleId: r.role_id, selfId: r.send_self_id})),
        }
      : null;
  }
  connection(selfId, {sending = true} = {}) {
    const binding = this.db.prepare('SELECT * FROM channel_bindings WHERE self_id=?').get(selfId);
    if (!binding || binding.state !== 'active' || (sending && this.runtime.circuit('transport:' + binding.id).paused))
      fail('SIMULATION_ROUTE_UNAVAILABLE', '模拟发送账号没有有效主连接');
    const account = this.store.accounts().find(a => a.id === binding.active_account_id),
      conn = account && this.studio.connections.get(account.id);
    if (account) this.runtime.assertGate(account.role_id, null);
    if (
      !account ||
      (sending && !account.reply_enabled) ||
      account.self_id !== selfId ||
      !trustedSimulationConnection(this.network, conn) ||
      !this.studio.connectionIdentity(account.id, conn)
    )
      fail('SIMULATION_ROUTE_UNAVAILABLE', '模拟发送账号尚未核对或发送关闭');
    return {binding, account, conn, proof: this.network.connectionProof(conn)};
  }
  attach(accountId, connection) {
    this.assertActive();
    const a = this.store.accounts().find(a => a.id === accountId),
      proof = this.network.connectionProof(connection);
    if (a) this.runtime.assertGate(a.role_id, null);
    if (!a || !proof || a.self_id !== proof.selfId)
      fail('SIMULATION_CONNECTION_INVALID', '不能把未知或真实连接当成离线连接');
    this.studio.connections.set(a.id, connection);
    this.runtime.registerBinding(a.id, proof.selfId);
    this.studio.update();
    return true;
  }
  isConnection(conn) {
    return trustedSimulationConnection(this.network, conn);
  }
  targetMembers(groupId, roleIds) {
    const roster = this.network.snapshot(groupId);
    return {
      roster,
      audience: principalList([...roster.members.map(x => 'human:qq:' + x), ...roleIds.map(x => 'role:' + x)]),
    };
  }
  route(sceneId, roleId) {
    const p = this.plan(sceneId),
      selfId = this.senderSelf(sceneId, roleId),
      binding = this.db.prepare('SELECT id FROM channel_bindings WHERE self_id=?').get(selfId);
    if (!p || !selfId || !binding) throw Error('模拟角色路由缺失');
    return {
      kind: 'onebot-simulation',
      room: this.groups.room(sceneId),
      sceneId,
      groupId: p.group_id,
      accountId: binding.id,
      selfId,
      realmId: p.realm_id,
      routingVersion: p.routing_version,
    };
  }
  create({name, groupId, roleRoutes, ingressSelfId}) {
    this.assertActive();
    return transaction(this.db, () => {
      if (
        !Array.isArray(roleRoutes) ||
        !roleRoutes.length ||
        roleRoutes.length > 12 ||
        new Set(roleRoutes.map(x => x.roleId)).size !== roleRoutes.length
      )
        throw Error('模拟群角色映射无效');
      const roleIds = roleRoutes.map(r => r.roleId),
        {roster, audience} = this.targetMembers(String(groupId), roleIds);
      for (const r of roleRoutes) {
        this.store.role(r.roleId);
        this.connection(String(r.selfId));
        if (!roster.members.includes(String(r.selfId))) throw Error('角色发送账号不在实际模拟群');
      }
      this.connection(String(ingressSelfId), {sending: false});
      const fence = this.network.fence(String(ingressSelfId), roster.id),
        g = this.groups.create({name: name || '离线模拟群', roleIds, cooldownMs: 0});
      this.db
        .prepare("INSERT INTO simulation_groups VALUES(?,?,?,?,1,?,?,1,?,?,1,'active',NULL,?)")
        .run(
          g.scene_id,
          roster.id,
          this.network.realmId,
          String(ingressSelfId),
          fence.streamId,
          fence.sequence,
          roster.revision,
          JSON.stringify(roster.members),
          this.store.now()
        );
      this.advance(g.scene_id, fence.streamId, fence.sequence);
      for (const r of roleRoutes)
        this.db.prepare('INSERT INTO simulation_routes VALUES(?,?,?)').run(g.scene_id, r.roleId, String(r.selfId));
      this.writeRoutes(g.scene_id);
      this.applyAudience(g.scene_id, audience);
      return this.groups.space(g.scene_id);
    });
  }
  applyAudience(sceneId, audience) {
    const scene = this.groups.space(sceneId),
      old = this.groups.audience(sceneId);
    if (JSON.stringify(old) !== JSON.stringify(audience)) {
      const version = scene.scene_version + 1;
      this.db
        .prepare(
          "UPDATE scene_members SET state='removed' WHERE scene_id=? AND principal NOT IN (SELECT value FROM json_each(?))"
        )
        .run(sceneId, JSON.stringify(audience));
      for (const p of audience) {
        const existing = this.db
          .prepare('SELECT state FROM scene_members WHERE scene_id=? AND principal=?')
          .get(sceneId, p);
        if (!existing) this.db.prepare("INSERT INTO scene_members VALUES(?,?,?,'active')").run(sceneId, p, version);
        else if (existing.state !== 'active')
          this.db
            .prepare("UPDATE scene_members SET state='active',joined_version=? WHERE scene_id=? AND principal=?")
            .run(version, sceneId, p);
      }
      this.db.prepare('UPDATE scenes SET version=? WHERE id=?').run(version, sceneId);
      this.db
        .prepare('UPDATE conversations SET audience_json=? WHERE scene_id=?')
        .run(JSON.stringify(audience), sceneId);
    }
  }
  writeRoutes(sceneId) {
    for (const r of this.routes(sceneId))
      this.db
        .prepare("UPDATE conversations SET channel='onebot-simulation',route_json=? WHERE role_id=? AND scene_id=?")
        .run(JSON.stringify(this.route(sceneId, r.role_id)), r.role_id, sceneId);
  }
  cancel(sceneId, reason) {
    for (const t of this.db
      .prepare("SELECT id FROM runtime_tasks WHERE scene_id=? AND state IN ('queued','running','ready')")
      .all(sceneId))
      this.runtime.cancelTask(t.id, reason);
    for (const c of this.db.prepare("SELECT id FROM scoped_contexts WHERE scene_id=? AND status='valid'").all(sceneId))
      this.store.memory.invalidateContext(c.id, reason);
  }
  pause(sceneId, reason) {
    transaction(this.db, () => {
      this.db
        .prepare("UPDATE simulation_groups SET ingress_epoch=ingress_epoch+1,state='paused',reason=? WHERE scene_id=?")
        .run(reason, sceneId);
      this.cancel(sceneId, reason);
    });
    this.studio.cancelInvalidated();
    this.studio.update();
  }
  rearm(sceneId, {ingressSelfId, roleRoutes, membershipOnly = false} = {}) {
    this.assertActive();
    const result = transaction(this.db, () => {
      const p = this.plan(sceneId);
      if (!p || p.realm_id !== this.network.realmId) throw Error('模拟世界不匹配');
      if (roleRoutes) {
        const old = this.routes(sceneId);
        if (
          roleRoutes.length !== old.length ||
          new Set(roleRoutes.map(r => r.roleId)).size !== old.length ||
          roleRoutes.some(r => !old.some(o => o.role_id === r.roleId))
        )
          throw Error('本轮只调整现有角色的代发账号');
        for (const r of roleRoutes)
          this.db
            .prepare('UPDATE simulation_routes SET send_self_id=? WHERE scene_id=? AND role_id=?')
            .run(String(r.selfId), sceneId, r.roleId);
      }
      const self = String(ingressSelfId || p.ingress_self_id),
        routes = this.routes(sceneId),
        {roster, audience} = this.targetMembers(
          p.group_id,
          routes.map(r => r.role_id)
        );
      this.connection(self, {sending: false});
      for (const r of routes) {
        this.connection(r.send_self_id);
        if (!roster.members.includes(r.send_self_id)) throw Error('代发账号不在模拟群');
      }
      const fence = this.network.fence(self, p.group_id);
      this.advance(sceneId, fence.streamId, fence.sequence);
      this.db
        .prepare(
          "UPDATE simulation_groups SET ingress_self_id=?,ingress_epoch=ingress_epoch+1,fence_stream_id=?,fence_sequence=?,routing_version=routing_version+1,roster_revision=?,roster_json=?,state='active',reason=NULL WHERE scene_id=?"
        )
        .run(
          self,
          fence.streamId,
          membershipOnly && self === p.ingress_self_id && fence.streamId === p.fence_stream_id
            ? p.fence_sequence
            : fence.sequence,
          roster.revision,
          JSON.stringify(roster.members),
          sceneId
        );
      this.applyAudience(sceneId, audience);
      this.writeRoutes(sceneId);
      this.cancel(sceneId, 'SIMULATION_CONFIGURATION_CHANGED');
      return this.plan(sceneId);
    });
    this.studio.cancelInvalidated();
    this.studio.update();
    return result;
  }
  live(sceneId) {
    this.groups.space(sceneId);
    const p = this.plan(sceneId);
    if (!p || !this.active() || p.state !== 'active' || !p.enabled || p.realm_id !== this.network.realmId)
      fail('SIMULATION_UNAVAILABLE', '离线群尚未激活或已暂停');
    const ingressBinding = this.db.prepare('SELECT * FROM channel_bindings WHERE self_id=?').get(p.ingress_self_id);
    if (!ingressBinding || ingressBinding.state !== 'active')
      fail('SIMULATION_INGRESS_UNVERIFIED', '唯一入站账号身份存在冲突');
    const roster = this.network.snapshot(p.group_id),
      fence = this.network.fence(p.ingress_self_id, p.group_id);
    if (fence.streamId !== p.fence_stream_id)
      fail('SIMULATION_STREAM_CHANGED', '可信账号流已变化，需要重新建立入站栅栏');
    if (fence.sequence < this.watermark(sceneId, p.fence_stream_id))
      fail('SIMULATION_CURSOR_REGRESSED', '可信事件流序号发生回拨');
    if (roster.revision !== p.roster_revision || JSON.stringify(roster.members) !== p.roster_json)
      fail('SIMULATION_AUDIENCE_CHANGED', '模拟群的实际受众已变化');
    return {p, roster};
  }
  scopeAudience(c, scene, route) {
    try {
      const {p, roster} = this.live(scene.id),
        expected = this.route(scene.id, c.role_id),
        audience = principalList([
          ...roster.members.map(x => 'human:qq:' + x),
          ...this.routes(scene.id).map(x => 'role:' + x.role_id),
        ]);
      if (
        c.channel !== 'onebot-simulation' ||
        JSON.stringify(route) !== JSON.stringify(expected) ||
        !audience.includes('role:' + c.role_id) ||
        p.group_id !== route.groupId
      )
        return null;
      return audience;
    } catch {
      return null;
    }
  }
  shareCapability(sceneId) {
    const {p} = this.live(sceneId);
    return {kind: 'simulated-exact', version: p.routing_version, exactAudienceAtSubmit: true};
  }
  roleEligible(sceneId, roleId) {
    try {
      this.live(sceneId);
      this.connection(this.senderSelf(sceneId, roleId));
      return true;
    } catch {
      return false;
    }
  }
  assertOrigin(origin, sceneId) {
    const value = origins.get(origin);
    if (!value || value.hub !== this || value.sceneId !== sceneId)
      fail('SIMULATION_ORIGIN_INVALID', '没有可信入站证明');
    const {p} = this.live(sceneId);
    if (p.ingress_epoch !== origin.ingressEpoch || p.ingress_self_id !== origin.selfId)
      fail('SIMULATION_INGRESS_CHANGED', '唯一入站执行权已变化');
  }
  taskTransport(sceneId, roleId, origin) {
    this.assertOrigin(origin, sceneId);
    const {p} = this.live(sceneId),
      sender = this.connection(this.senderSelf(sceneId, roleId));
    const admission = origins.get(origin),
      ingress = this.network.connectionProof(admission.conn),
      binding = this.db.prepare('SELECT version FROM channel_bindings WHERE self_id=?').get(origin.selfId);
    return {
      generationOnly: false,
      simulation: true,
      replyReference: this.network.referenceFor(admission.delivery.logicalKey, sender.proof.selfId),
      actorRoleId: roleId,
      actorLabel: this.store.role(roleId).name,
      ingressAccountId: admission.accountId,
      ingressConnectionId: ingress.id,
      ingressGeneration: ingress.generation,
      ingressBindingVersion: binding.version,
      ingressAccountVersion: this.store.accountRevision(admission.accountId).version,
      realmId: p.realm_id,
      ingressEpoch: p.ingress_epoch,
      routingVersion: p.routing_version,
      rosterRevision: p.roster_revision,
      ingressSelfId: p.ingress_self_id,
      sendSelfId: sender.proof.selfId,
      accountId: sender.account.id,
      bindingVersion: sender.binding.version,
      accountVersion: this.store.accountRevision(sender.account.id).version,
      connectionId: sender.proof.id,
      generation: sender.proof.generation,
    };
  }
  assertTask(task) {
    const {p} = this.live(task.scene_id),
      f = parse(task.transport_json);
    if (
      !f.simulation ||
      f.actorRoleId !== task.role_id ||
      typeof f.actorLabel !== 'string' ||
      !f.actorLabel ||
      f.realmId !== p.realm_id ||
      f.ingressEpoch !== p.ingress_epoch ||
      f.routingVersion !== p.routing_version ||
      f.rosterRevision !== p.roster_revision ||
      JSON.stringify(this.route(task.scene_id, task.role_id)) !== task.route_json
    )
      fail('SIMULATION_ROUTE_CHANGED', '冻结的模拟群路由已失效');
    const ingressConn = this.studio.connections.get(f.ingressAccountId),
      ingress = this.network.connectionProof(ingressConn),
      ingressBinding = this.db.prepare('SELECT version FROM channel_bindings WHERE self_id=?').get(p.ingress_self_id);
    if (
      !ingress ||
      ingress.id !== f.ingressConnectionId ||
      ingress.generation !== f.ingressGeneration ||
      ingress.selfId !== f.ingressSelfId ||
      ingressBinding.version !== f.ingressBindingVersion ||
      this.store.accountRevision(f.ingressAccountId).version !== f.ingressAccountVersion
    )
      fail('SIMULATION_INGRESS_CHANGED', '原入站连接或配置代际已变化');
    const sender = this.connection(this.senderSelf(task.scene_id, task.role_id));
    if (
      sender.account.id !== f.accountId ||
      sender.binding.version !== f.bindingVersion ||
      this.store.accountRevision(sender.account.id).version !== f.accountVersion ||
      sender.proof.id !== f.connectionId ||
      sender.proof.generation !== f.generation ||
      sender.proof.selfId !== f.sendSelfId
    )
      fail('SIMULATION_CONNECTION_CHANGED', '模拟连接代际已变化，旧任务不改投');
    this.network.assertReference(f.replyReference, p.group_id, f.sendSelfId);
  }
  ticket(task) {
    this.assertTask(task);
    const sender = this.connection(this.senderSelf(task.scene_id, task.role_id));
    return {
      ...sender,
      simulation: true,
      accountId: sender.account.id,
      bindingId: sender.binding.id,
      selfId: sender.proof.selfId,
      generation: sender.proof.generation,
      executorId: this.store.executionLock.id,
    };
  }
  validate(task, ticket) {
    this.assertTask(task);
    if (
      ticket &&
      (!ticket.simulation ||
        ticket.executorId !== this.store.executionLock.id ||
        this.studio.connections.get(ticket.accountId) !== ticket.conn ||
        ticket.generation !== ticket.conn.generation ||
        !this.isConnection(ticket.conn))
    )
      fail('SIMULATION_CONNECTION_CHANGED', '模拟发送执行权已变化');
    return true;
  }
  groupProof(task) {
    this.assertTask(task);
    const {roster} = this.live(task.scene_id);
    return {
      realmId: this.network.realmId,
      groupId: roster.id,
      revision: roster.revision,
      members: roster.members,
      replyReference: parse(task.transport_json).replyReference,
    };
  }
  outgoingReference(task, reference) {
    this.assertTask(task);
    const frozen = parse(task.transport_json).replyReference;
    if (fingerprint(reference) !== fingerprint(frozen)) fail('SIMULATION_REFERENCE_CHANGED', '冻结的回复引用已变化');
    return frozen;
  }
  async incoming(account, conn, event) {
    this.assertActive();
    const p = this.byGroup(event.group_id);
    if (!p) return;
    const identity = this.studio.connectionIdentity(account.id, conn),
      delivery = trustedDelivery(this.network, conn, event);
    if (
      !identity ||
      !delivery ||
      !this.isConnection(conn) ||
      identity.selfId !== delivery.selfId ||
      String(event.self_id) !== delivery.selfId ||
      String(event.group_id) !== delivery.groupId ||
      String(event.user_id) !== delivery.senderId
    )
      return {observed: true, reason: 'UNVERIFIED_SIMULATION_DELIVERY'};
    let task = null,
      result;
    transaction(this.db, () => {
      const raw = this.runtime.receive({
        selfId: delivery.selfId,
        kind: 'group',
        peerId: p.group_id,
        senderId: delivery.senderId,
        eventId: event.message_id,
        payloadHash: fingerprint({
          selfId: delivery.selfId,
          groupId: delivery.groupId,
          senderId: delivery.senderId,
          message: event.message,
        }),
        accountId: account.id,
        generation: identity.generation,
      });
      if (raw.duplicate) {
        const old = this.db.prepare('SELECT * FROM simulation_inputs WHERE event_id=?').get(raw.id);
        if (old && (old.stream_id !== delivery.streamId || old.platform_sequence !== delivery.sequence)) {
          this.runtime.markInput(raw.id, 'conflict', 'DELIVERY_PROOF_CHANGED');
          this.db
            .prepare(
              "UPDATE simulation_groups SET ingress_epoch=ingress_epoch+1,state='paused',reason='DELIVERY_PROOF_CHANGED' WHERE scene_id=?"
            )
            .run(p.scene_id);
          this.cancel(p.scene_id, 'DELIVERY_PROOF_CHANGED');
          raw.state = 'conflict';
        }
        if (raw.state === 'conflict' && old?.post_id) this.groups.withdrawPost(p.scene_id, old.post_id);
        result = {duplicate: true, eventId: raw.id};
        return;
      }
      let reason = null;
      try {
        const live = this.live(p.scene_id);
        if (event.post_type !== 'message' || event.message_type !== 'group') reason = 'NOT_GROUP_MESSAGE';
        else if (!raw.event_key) reason = 'NO_RELIABLE_EVENT_ID';
        else if (delivery.selfId !== live.p.ingress_self_id) reason = 'NOT_INGRESS';
        else if (delivery.streamId !== live.p.fence_stream_id || delivery.sequence <= live.p.fence_sequence)
          reason = 'BEFORE_INGRESS_FENCE';
        else if (
          this.db
            .prepare(
              'SELECT event_id FROM simulation_inputs WHERE scene_id=? AND stream_id=? AND platform_sequence=? AND event_id<>?'
            )
            .get(p.scene_id, delivery.streamId, delivery.sequence, raw.id)
        )
          reason = 'STREAM_SEQUENCE_REUSED';
        else if (delivery.sequence <= this.watermark(p.scene_id, delivery.streamId)) reason = 'OUT_OF_ORDER_STREAM';
        else if (!live.roster.members.includes(delivery.senderId)) reason = 'SENDER_NOT_MEMBER';
        else if (this.network.accounts.has(delivery.senderId) || event.sender?.is_bot === true)
          reason = 'CONTROLLED_OR_BOT_ECHO';
        else if (!this.runtime.budget.current()?.config.automatic) reason = 'AUTO_BUDGET_DISABLED';
        else this.runtime.assertGate(null, p.scene_id);
      } catch (e) {
        reason = e.code || 'GROUP_NOT_AVAILABLE';
      }
      const segments = event.message;
      if (
        !reason &&
        (!Array.isArray(segments) ||
          segments.length > 100 ||
          segments.some(x => !['text', 'at', 'reply'].includes(x.type)))
      )
        reason = 'GROUP_CONTENT_UNSUPPORTED';
      let text = '',
        mentions = [],
        reply = null;
      if (!reason)
        for (const part of segments) {
          if (part.type === 'text') text += String(part.data?.text || '');
          if (part.type === 'at') mentions.push(String(part.data?.qq || ''));
          if (part.type === 'reply') reply = String(part.data?.id || '');
        }
      if (!reason && (!text.trim() || text.length > 10000)) reason = 'EMPTY_OR_OVERSIZE_INPUT';
      if (reason) {
        if (['SIMULATION_STREAM_CHANGED', 'SIMULATION_CURSOR_REGRESSED', 'STREAM_SEQUENCE_REUSED'].includes(reason)) {
          this.db
            .prepare(
              "UPDATE simulation_groups SET ingress_epoch=ingress_epoch+1,state='paused',reason=? WHERE scene_id=?"
            )
            .run(reason, p.scene_id);
          this.cancel(p.scene_id, reason);
        }
        this.runtime.markInput(raw.id, 'observed', reason);
        this.db
          .prepare('INSERT INTO simulation_inputs VALUES(?,?,?,?,?,NULL,?)')
          .run(raw.id, p.scene_id, p.ingress_epoch, delivery.streamId || null, delivery.sequence, reason);
        result = {observed: true, reason};
        return;
      }
      this.advance(p.scene_id, delivery.streamId, delivery.sequence);
      const origin = {
        eventId: raw.id,
        actor: 'human:qq:' + delivery.senderId,
        label: '模拟成员 ' + delivery.senderId,
        selfId: delivery.selfId,
        ingressEpoch: p.ingress_epoch,
        selection: {
          mentions: mentions.filter(x => x !== 'all'),
          atAll: mentions.includes('all'),
          ...(reply ? {reply: this.replyTarget(p.scene_id, reply)} : {}),
        },
      };
      origins.set(origin, {hub: this, sceneId: p.scene_id, accountId: account.id, conn, delivery});
      this.db.exec('SAVEPOINT simulation_admission');
      let accepted;
      try {
        accepted = this.groups.acceptInbound({sceneId: p.scene_id, content: text}, origin);
        this.db.exec('RELEASE simulation_admission');
      } catch (error) {
        this.db.exec('ROLLBACK TO simulation_admission; RELEASE simulation_admission');
        const why = error.code || 'SIMULATION_ADMISSION_FAILED';
        this.runtime.markInput(raw.id, 'blocked', why);
        this.db
          .prepare('INSERT INTO simulation_inputs VALUES(?,?,?,?,?,NULL,?)')
          .run(raw.id, p.scene_id, p.ingress_epoch, delivery.streamId || null, delivery.sequence, why);
        result = {observed: true, reason: why};
        return;
      }
      task = accepted.task;
      this.db
        .prepare('INSERT INTO simulation_inputs VALUES(?,?,?,?,?,?,?)')
        .run(
          raw.id,
          p.scene_id,
          p.ingress_epoch,
          delivery.streamId || null,
          delivery.sequence,
          accepted.postId,
          accepted.decision.reason
        );
      if (!task) this.runtime.markInput(raw.id, 'observed', accepted.decision.reason);
      result = {eventId: raw.id, postId: accepted.postId, taskId: task?.id || null, decision: accepted.decision};
    });
    this.studio.cancelInvalidated();
    this.studio.update();
    if (task) await this.studio.runner.schedule(task);
    return result;
  }
  replyTarget(sceneId, id) {
    const row = this.db
      .prepare(
        "SELECT t.role_id,t.route_json FROM outbox_parts p JOIN runtime_tasks t ON t.id=p.task_id WHERE p.state='confirmed' AND p.receipt=? AND t.scene_id=?"
      )
      .get(id, sceneId);
    return row ? {verified: true, groupId: sceneId, roleId: row.role_id} : {verified: false, groupId: sceneId};
  }
  retryLink(original, child) {
    const row = this.db.prepare('SELECT post_id FROM simulation_task_posts WHERE task_id=?').get(original.id);
    if (!row) throw Error('模拟重发没有原触发');
    this.db.prepare('INSERT INTO simulation_task_posts VALUES(?,?)').run(child.id, row.post_id);
  }
  status(sceneId) {
    const p = this.plan(sceneId);
    if (!p) throw Error('模拟群不存在');
    const roster = this.network.snapshot(p.group_id),
      accounts = [
        ...new Set(
          this.store
            .accounts()
            .filter(a => this.isConnection(this.studio.connections.get(a.id)) && roster.members.includes(a.self_id))
            .map(a => a.self_id)
        ),
      ];
    let available = true,
      reason = p.reason;
    try {
      this.live(sceneId);
    } catch (e) {
      available = false;
      reason = e.code;
    }
    return {
      groupId: p.group_id,
      ingressSelfId: p.ingress_self_id,
      epoch: p.ingress_epoch,
      available,
      reason,
      members: roster.members,
      senders: roster.members.filter(id => !this.network.accounts.has(id)),
      accounts,
      routes: this.routes(sceneId).map(r => ({roleId: r.role_id, selfId: r.send_self_id})),
      accepted: this.network.accepted.filter(r => r.groupId === p.group_id).length,
      automatic: !!this.runtime.budget.current()?.config.automatic,
    };
  }
  async inject({sceneId, senderId, content}) {
    this.assertActive();
    const p = this.plan(sceneId);
    if (!p) throw Error('模拟群不存在');
    const key = this.network.publish(p.group_id, senderId, content),
      results = await Promise.allSettled(
        this.store
          .accounts()
          .filter(
            a =>
              this.isConnection(this.studio.connections.get(a.id)) &&
              this.network.snapshot(p.group_id).members.includes(a.self_id)
          )
          .map(a => {
            const c = this.studio.connections.get(a.id);
            return this.network.deliver(key, c, event => this.studio.incoming(a, c, event));
          })
      );
    return {
      simulation: true,
      deliveries: results.map(r =>
        r.status === 'fulfilled' ? r.value : {reason: r.reason.code || 'SIMULATION_INPUT_FAILED'}
      ),
      accepted: this.network.accepted.filter(r => r.groupId === p.group_id).length,
    };
  }
  shutdown() {
    this.network.off('members', this.onMembers);
    for (const p of this.db.prepare('SELECT scene_id FROM simulation_groups').all())
      this.db
        .prepare(
          "UPDATE simulation_groups SET ingress_epoch=ingress_epoch+1,state='paused',reason='OFFLINE_RUNTIME_STOPPED' WHERE scene_id=?"
        )
        .run(p.scene_id);
  }
}
