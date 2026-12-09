import {prepareRead} from './read-statement.mjs';
import {randomUUID} from 'node:crypto';
import {transaction} from './role-models.mjs';
import {contentHash, principalList} from './memory-policy.mjs';
import {insertSource} from './memory-schema.mjs';
import {selectResponder} from './group-policy.mjs';
import {proposeShare, approveShare, recipientView} from './share-policy.mjs';
const json = JSON.parse,
  digest = x => contentHash(JSON.stringify(x)),
  clean = (x, n = 10000) =>
    String(x ?? '')
      .trim()
      .slice(0, n);
const invalid = () => Object.assign(Error('共同空间的来源、成员或批准已经变化'), {code: 'CONTEXT_INVALIDATED'});
export class GroupStore {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.memory = store.memory;
    this.runtime = store.runtime;
    this.shareStack = new Set();
    this.introPreviews = new Map();
  }
  space(id) {
    const r = this.db
      .prepare(
        "SELECT g.*,CASE WHEN x.scene_id IS NULL THEN g.channel ELSE 'onebot-simulation' END AS channel,s.name,s.state,s.version AS scene_version,s.world_id FROM group_spaces g JOIN scenes s ON s.id=g.scene_id LEFT JOIN simulation_groups x ON x.scene_id=g.scene_id WHERE g.scene_id=?"
      )
      .get(id);
    if (!r) throw Error('共同空间不存在');
    const channels = this.db
      .prepare('SELECT DISTINCT channel FROM conversations WHERE scene_id=?')
      .all(id)
      .map(c => c.channel);
    if (!channels.length || channels.some(c => c !== r.channel))
      throw Object.assign(Error('共同空间的有效渠道不一致，已拒绝运行'), {code: 'GROUP_CHANNEL_CONFLICT'});
    return r;
  }
  isGroupChannel(channel) {
    return ['desktop-group', 'onebot-simulation'].includes(channel);
  }
  audience(id) {
    return principalList(
      this.db
        .prepare("SELECT principal FROM scene_members WHERE scene_id=? AND state='active' ORDER BY principal")
        .all(id)
        .map(x => x.principal)
    );
  }
  participants(id) {
    return this.db
      .prepare(
        "SELECT p.*,r.name FROM group_participants p JOIN roles r ON r.id=p.role_id JOIN scene_members m ON m.scene_id=p.scene_id AND m.principal='role:'||p.role_id AND m.state='active' WHERE p.scene_id=? ORDER BY p.role_id"
      )
      .all(id);
  }
  room(id) {
    return 'family:' + id;
  }
  list() {
    return this.db
      .prepare('SELECT scene_id FROM group_spaces ORDER BY created,scene_id')
      .all()
      .map(x => ({
        ...this.space(x.scene_id),
        participants: this.participants(x.scene_id).map(p => ({
          roleId: p.role_id,
          name: p.name,
          participating: !!p.participating,
          topics: json(p.topics_json),
        })),
        audience: this.audience(x.scene_id),
      }));
  }
  create({name, roleIds, cooldownMs = 3000, unaddressed = true}) {
    return transaction(this.db, () => {
      if (!Array.isArray(roleIds) || !roleIds.length || roleIds.length > 12 || new Set(roleIds).size !== roleIds.length)
        throw Error('请选择1至12位不同伙伴');
      roleIds.forEach(id => this.store.role(id));
      if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > 3600000) throw Error('冷却时间无效');
      const id = randomUUID(),
        now = this.store.now(),
        audience = principalList(['human:local-owner', ...roleIds.map(id => 'role:' + id)]);
      this.db
        .prepare("INSERT INTO scenes VALUES(?,?,'family',NULL,'active',1,?)")
        .run(id, clean(name, 80) || '共同空间', now);
      this.db
        .prepare("INSERT INTO group_spaces VALUES(?,'desktop-group',1,?,?,?)")
        .run(id, cooldownMs, unaddressed ? 1 : 0, now);
      for (const p of audience) this.db.prepare("INSERT INTO scene_members VALUES(?,?,1,'active')").run(id, p);
      for (const roleId of roleIds) this.addParticipant(id, roleId, audience, now);
      return this.space(id);
    });
  }
  addParticipant(id, roleId, audience, now) {
    const room = this.room(id);
    if (!this.db.prepare('SELECT id FROM conversations WHERE role_id=? AND room=?').get(roleId, room))
      this.db
        .prepare("INSERT INTO conversations VALUES(?,?,?,?,'desktop-group',?,1,?,?)")
        .run(
          randomUUID(),
          roleId,
          room,
          id,
          JSON.stringify(audience),
          JSON.stringify({kind: 'desktop-group', room, sceneId: id, owner: 'human:local-owner'}),
          now
        );
    if (!this.db.prepare('SELECT role_id FROM group_participants WHERE scene_id=? AND role_id=?').get(id, roleId))
      this.db.prepare("INSERT INTO group_participants VALUES(?,?,NULL,1,'[]',0,0)").run(id, roleId);
  }
  scopeAudience(c, scene, route) {
    if (c.channel === 'onebot-simulation') return this.simulator?.scopeAudience(c, scene, route) || null;
    try {
      const g = this.space(scene.id),
        a = this.audience(scene.id);
      return c.channel === 'desktop-group' &&
        g.channel === c.channel &&
        route.kind === c.channel &&
        route.sceneId === scene.id &&
        route.owner === 'human:local-owner' &&
        route.room === this.room(scene.id) &&
        c.room === route.room &&
        a.includes('role:' + c.role_id)
        ? a
        : null;
    } catch {
      return null;
    }
  }
  participantOwnerInfo(sceneId, roleId) {
    const g = this.space(sceneId),
      p = this.participants(sceneId).find(p => p.role_id === roleId);
    if (!p) throw Error('角色不是当前成员');
    const source = p.public_source_id
      ? this.db.prepare('SELECT * FROM content_sources WHERE id=?').get(p.public_source_id)
      : null;
    const body = source ? this.memory.inspectSourceForOwner(roleId, this.room(sceneId), source.id).body : '';
    const audience = this.audience(sceneId),
      members = audience.map(id => ({
        id,
        label: id === 'human:local-owner' ? '你' : id.startsWith('role:') ? this.store.role(id.slice(5)).name : id,
      }));
    let introAvailable = false;
    if (source)
      try {
        this.memory.readSourceForContext(roleId, this.room(sceneId), source.id);
        introAvailable = true;
      } catch {}
    return {
      participating: !!p.participating,
      topics: json(p.topics_json),
      publicIntro: body,
      introAvailable,
      needsIntroApproval: !!source && !this.validIntroSource(source, json(source.metadata_json)),
      introBinding: {
        channel: g.channel,
        transportAuthorization:
          g.channel === 'onebot-simulation' ? this.simulator?.authorization(sceneId) || null : null,
        verifiedAudience: this.memory.scope(roleId, this.room(sceneId)).verifiedAudience,
        sceneId,
        roleId,
        sceneVersion: g.scene_version,
        state: g.state,
        audience,
        members,
        source: source
          ? {
              id: source.id,
              version: source.version,
              bodyHash: source.body_hash,
              status: source.status,
              audience: json(source.audience_json),
              metadataHash: digest(source.metadata_json),
            }
          : null,
      },
    };
  }
  previewIntro({sceneId, roleId, body, expected}) {
    return transaction(this.db, () => {
      const current = this.participantOwnerInfo(sceneId, roleId);
      if (current.introBinding.state !== 'active') throw Error('请先重新打开共同空间');
      if (!current.introBinding.verifiedAudience) throw Error('实际受众尚未核对，不能批准介绍');
      if (digest(expected) !== digest(current.introBinding))
        throw Object.assign(Error('介绍来源或成员已经变化，请重新打开介绍，再核对当前正文和成员。'), {
          code: 'INTRO_CHANGED',
        });
      if (typeof body !== 'string' || body.length > 3000) throw Error('公开介绍请控制在3000字以内');
      const now = this.store.now();
      for (const [id, p] of this.introPreviews)
        if (now >= p.expiresAt || now < p.createdAt) this.introPreviews.delete(id);
      while (this.introPreviews.size >= 50) this.introPreviews.delete(this.introPreviews.keys().next().value);
      const payload = {
        id: randomUUID(),
        sceneId,
        roleId,
        roleName: this.store.role(roleId).name,
        sceneName: this.space(sceneId).name,
        body: body.trim(),
        binding: current.introBinding,
        createdAt: now,
        expiresAt: now + 300000,
      };
      const preview = {...payload, reviewHash: digest(payload)};
      this.introPreviews.set(preview.id, preview);
      return structuredClone(preview);
    });
  }
  withdrawalMutation(fn) {
    return this.store.withdrawals
      ? this.store.withdrawals.mutation(() => transaction(this.db, fn))
      : transaction(this.db, fn);
  }
  publishIntro({id, reviewHash}) {
    const preview = this.introPreviews.get(id);
    if (!preview || preview.reviewHash !== reviewHash)
      throw Object.assign(Error('这份介绍确认已失效，请重新展示正文和成员。'), {code: 'INTRO_PREVIEW_INVALID'});
    const result = this.withdrawalMutation(() => {
      const now = this.store.now(),
        current = this.participantOwnerInfo(preview.sceneId, preview.roleId);
      if (
        now < preview.createdAt ||
        now >= preview.expiresAt ||
        digest(current.introBinding) !== digest(preview.binding)
      )
        throw Object.assign(Error('介绍来源、成员或有效期已经变化，请重新核对后批准。'), {code: 'INTRO_CHANGED'});
      const {sceneId, roleId, body} = preview,
        old = current.introBinding.source,
        c = this.memory.conversation(roleId, this.room(sceneId));
      const prior = old ? this.db.prepare('SELECT * FROM content_sources WHERE id=?').get(old.id) : null;
      if (
        prior &&
        current.introAvailable &&
        body === current.publicIntro &&
        prior.audience_json === JSON.stringify(preview.binding.audience) &&
        json(prior.metadata_json).sceneVersion === preview.binding.sceneVersion
      )
        return {changed: false, sourceId: old.id};
      const sourceId = insertSource(this.db, {
        roleId,
        conversation: c,
        kind: 'owner_note',
        refId: randomUUID(),
        body,
        metadata: {
          speaker: 'human:local-owner',
          reviewState: 'ready',
          publicGroupIntro: true,
          introductionApproval: {
            format: 1,
            id: preview.id,
            reviewHash: preview.reviewHash,
            approvedBodyHash: contentHash(body),
            approvedBy: 'human:local-owner',
            approvedAt: now,
            binding: preview.binding,
          },
        },
      });
      if (old) this.memory.retractSource(roleId, c.room, old.id);
      this.db
        .prepare('UPDATE group_participants SET public_source_id=? WHERE scene_id=? AND role_id=?')
        .run(sourceId, sceneId, roleId);
      return {changed: true, sourceId};
    });
    this.introPreviews.delete(id);
    return result;
  }
  validIntroSource(source, metadata) {
    const a = metadata.introductionApproval,
      c = this.db
        .prepare('SELECT scene_id,channel FROM conversations WHERE id=? AND role_id=?')
        .get(source.conversation_id, source.role_id);
    return !!(
      a &&
      a.format === 1 &&
      a.id &&
      /^[a-f0-9]{64}$/.test(a.reviewHash) &&
      a.approvedBy === 'human:local-owner' &&
      Number.isSafeInteger(a.approvedAt) &&
      a.approvedBodyHash === source.body_hash &&
      a.binding?.roleId === source.role_id &&
      a.binding.sceneId === c?.scene_id &&
      this.isGroupChannel(c.channel) &&
      (c.channel === 'desktop-group' ||
        (a.binding.channel === c.channel &&
          a.binding.verifiedAudience === true &&
          digest(a.binding.transportAuthorization) === digest(this.simulator?.authorization(c.scene_id)))) &&
      a.binding.sceneVersion === metadata.sceneVersion &&
      JSON.stringify(a.binding.audience) === source.audience_json
    );
  }
  update({sceneId, roleIds, state}) {
    return transaction(this.db, () => {
      const g = this.space(sceneId),
        next = this.audience(sceneId);
      if (
        roleIds &&
        this.family?.modeOf(sceneId) &&
        JSON.stringify([...roleIds].sort()) !==
          JSON.stringify(
            this.family
              .record()
              .members.map(m => m.id)
              .sort()
          )
      )
        throw Error('这个家庭客厅固定由你和三位伙伴组成，可另建共同空间选择其他成员。');
      if (g.channel !== 'desktop-group') throw Error('请通过离线群接入管理调整模拟成员与路由');
      if (state && !['active', 'closed'].includes(state)) throw Error('场景状态无效');
      let members = next;
      if (roleIds) {
        if (
          !Array.isArray(roleIds) ||
          !roleIds.length ||
          roleIds.length > 12 ||
          new Set(roleIds).size !== roleIds.length
        )
          throw Error('成员选择无效');
        roleIds.forEach(id => this.store.role(id));
        members = principalList(['human:local-owner', ...roleIds.map(id => 'role:' + id)]);
      }
      const version = g.scene_version + 1;
      this.db
        .prepare(
          "UPDATE scene_members SET state='removed' WHERE scene_id=? AND principal NOT IN(SELECT value FROM json_each(?))"
        )
        .run(sceneId, JSON.stringify(members));
      for (const p of members) {
        const old = this.db.prepare('SELECT state FROM scene_members WHERE scene_id=? AND principal=?').get(sceneId, p);
        if (!old) this.db.prepare("INSERT INTO scene_members VALUES(?,?,?,'active')").run(sceneId, p, version);
        else if (old.state !== 'active')
          this.db
            .prepare("UPDATE scene_members SET state='active',joined_version=? WHERE scene_id=? AND principal=?")
            .run(version, sceneId, p);
      }
      for (const roleId of roleIds || []) this.addParticipant(sceneId, roleId, members, this.store.now());
      this.db
        .prepare('UPDATE conversations SET audience_json=? WHERE scene_id=?')
        .run(JSON.stringify(members), sceneId);
      this.db.prepare('UPDATE scenes SET version=?,state=? WHERE id=?').run(version, state || g.state, sceneId);
      for (const c of this.db
        .prepare("SELECT id FROM scoped_contexts WHERE scene_id=? AND status='valid'")
        .all(sceneId))
        this.memory.invalidateContext(c.id, 'GROUP_CHANGED');
      for (const t of this.db
        .prepare("SELECT id FROM runtime_tasks WHERE scene_id=? AND state IN ('queued','running','ready')")
        .all(sceneId))
        this.runtime.cancelTask(t.id, 'GROUP_CHANGED');
      return this.space(sceneId);
    });
  }
  setParticipant({sceneId, roleId, participating, topics, publicIntro}) {
    return transaction(this.db, () => {
      this.space(sceneId);
      const p = this.participants(sceneId).find(p => p.role_id === roleId);
      if (!p) throw Error('角色不是当前成员');
      if (
        topics !== undefined &&
        (!Array.isArray(topics) || topics.length > 20 || topics.some(x => typeof x !== 'string' || x.length > 30))
      )
        throw Error('话题词无效');
      if (publicIntro !== undefined) {
        const old = this.participantOwnerInfo(sceneId, roleId);
        if (typeof publicIntro !== 'string' || publicIntro !== old.publicIntro)
          throw Object.assign(Error('公开介绍需要单独核对正文和成员后批准，参与设置不会修改介绍。'), {
            code: 'INTRO_APPROVAL_REQUIRED',
          });
      }
      this.db
        .prepare('UPDATE group_participants SET participating=?,topics_json=? WHERE scene_id=? AND role_id=?')
        .run(
          participating === undefined ? p.participating : participating ? 1 : 0,
          topics === undefined ? p.topics_json : JSON.stringify(topics),
          sceneId,
          roleId
        );
      if (participating === false)
        for (const t of this.db
          .prepare(
            "SELECT id FROM runtime_tasks WHERE scene_id=? AND role_id=? AND state IN ('queued','running','ready')"
          )
          .all(sceneId, roleId))
          this.runtime.cancelTask(t.id, 'PARTICIPATION_CHANGED');
      return true;
    });
  }
  mirror(post, {roleIds = null, validContext = true} = {}) {
    const rows = [],
      participants = roleIds ? roleIds.map(role_id => ({role_id})) : this.participants(post.scene_id);
    for (const p of participants) {
      const own = post.actor === 'role:' + p.role_id,
        speaker = post.kind === 'role' && own ? 'assistant' : 'user',
        body = post.kind === 'role' && !own ? '[' + post.actor_label + '] ' + post.body : post.body;
      const id = this.store.addMessage(
        p.role_id,
        this.room(post.scene_id),
        speaker,
        body,
        this.space(post.scene_id).channel,
        'group:' + post.id,
        speaker === 'assistant' && validContext ? post.context_id : null,
        speaker === 'assistant' ? post.task_id : null
      );
      this.db.prepare('INSERT INTO group_message_links VALUES(?,?)').run(id, post.id);
      const src = this.db.prepare("SELECT * FROM content_sources WHERE kind='message' AND ref_id=?").get(id),
        meta = json(src.metadata_json);
      this.db
        .prepare('UPDATE content_sources SET audience_json=?,metadata_json=? WHERE id=?')
        .run(
          post.audience_json,
          JSON.stringify({...meta, speaker: post.actor, groupPostId: post.id, sceneVersion: post.scene_version}),
          src.id
        );
      rows.push({roleId: p.role_id, messageId: id});
    }
    return rows;
  }
  post(id) {
    const p = this.db.prepare('SELECT * FROM group_posts WHERE id=?').get(id);
    if (!p) throw invalid();
    return p;
  }
  accept(args) {
    if (this.family?.modeOf(args.sceneId)) throw Error('请从家庭客厅发起这轮对话。');
    if (this.space(args.sceneId).channel !== 'desktop-group') throw Error('模拟群输入必须通过可信离线连接交付');
    return this._accept(args);
  }
  acceptInbound(args, origin) {
    this.simulator?.assertOrigin(origin, args.sceneId);
    if (!this.simulator) throw invalid();
    return this._accept(args, origin);
  }
  _accept({sceneId, content, targetRoleId = null}, origin = null, family = null) {
    return transaction(this.db, () => {
      this.store.assertExternalAllowed();
      const g = this.space(sceneId);
      this.runtime.assertGate(null, sceneId);
      if (g.state !== 'active') throw Error('共同空间已关闭');
      const body = clean(content);
      if (!body) throw Error('先说点什么');
      if (targetRoleId && !this.participants(sceneId).some(p => p.role_id === targetRoleId))
        throw Error('点名对象不是当前成员');
      const id = randomUUID(),
        now = this.store.now(),
        audience = this.audience(sceneId);
      this.db
        .prepare(
          "INSERT INTO group_posts(id,scene_id,kind,actor,actor_label,body,scene_version,audience_json,parent_id,context_id,task_id,status,version,created) VALUES(?,?,'human',?,?,?,?,?,NULL,NULL,NULL,'active',1,?)"
        )
        .run(
          id,
          sceneId,
          origin?.actor || 'human:local-owner',
          origin?.label || '你',
          body,
          g.scene_version,
          JSON.stringify(audience),
          now
        );
      const post = this.post(id),
        copies = this.mirror(post),
        roles = this.participants(sceneId).map(p => ({
          id: p.role_id,
          name: p.name,
          aliases: family
            ? [...new Set([...this.store.aliases(p.role_id), ...this.family.seatAliases(p.role_id)])]
            : this.store.aliases(p.role_id),
          selfId: origin ? this.simulator.senderSelf(sceneId, p.role_id) : '',
          active: true,
          participating: !!p.participating,
          modelConfigured:
            family?.mode === 'preview' ||
            (family ? this.store.publicModelConfig(p.role_id) : this.store.modelConfig(p.role_id))?.status ===
              'configured',
          routeWritable: !origin || this.simulator.roleEligible(sceneId, p.role_id),
          budgetEligible: true,
          paused: !!this.runtime.control('role', p.role_id).paused,
          lastSelectedAt: p.last_selected_at,
          lastSelectedSequence: p.last_selected_sequence,
          topics: json(p.topics_json),
        }));
      const decision = family?.silent
        ? {roleId: null, reason: 'OWNER_STOP'}
        : selectResponder({
            now,
            scene: {
              id: sceneId,
              version: g.scene_version,
              state: g.state,
              enabled: true,
              ingressBindingId: origin?.selfId || 'local-owner',
              ingressEpoch: origin?.ingressEpoch || g.rules_version,
              groupId: sceneId,
              controlledAccounts: [],
              unaddressed: !!g.unaddressed,
              cooldownMs: g.cooldown_ms,
            },
            event: {
              key: id,
              bindingId: origin?.selfId || 'local-owner',
              ingressEpoch: origin?.ingressEpoch || g.rules_version,
              postType: 'message',
              kind: 'group',
              groupId: sceneId,
              senderId: 'human:local-owner',
              senderVerified: true,
              text: body,
              ...(origin?.selection || {}),
              ...(targetRoleId ? {explicitRoleId: targetRoleId} : {}),
            },
            roles,
          });
      let task = null;
      if (decision.roleId) {
        const messageId = copies.find(c => c.roleId === decision.roleId).messageId,
          source = this.db
            .prepare("SELECT id,version,body_hash FROM content_sources WHERE kind='message' AND ref_id=?")
            .get(messageId);
        task = this.runtime.createTask({
          roleId: decision.roleId,
          room: this.room(sceneId),
          source: origin ? 'qq' : 'desktop',
          eventId: origin?.eventId || null,
          transport: origin ? this.simulator.taskTransport(sceneId, decision.roleId, origin) : {generationOnly: true},
          familyLimit: family?.limit || 1,
          input: {
            ...(family ? {family, action: 'family_reply', maintenance: true} : {}),
            text: body,
            messageId,
            images: [],
            groupPostId: id,
            sourceProof: {id: source.id, version: source.version, hash: source.body_hash},
          },
        });
        this.db
          .prepare(
            'UPDATE group_participants SET last_selected_sequence=?,last_selected_at=? WHERE scene_id=? AND role_id=?'
          )
          .run(post.number, now, sceneId, decision.roleId);
      }
      this.db.prepare('INSERT INTO group_turns VALUES(?,?,?)').run(id, task?.id || null, decision.reason);
      if (origin && task) this.db.prepare('INSERT INTO simulation_task_posts VALUES(?,?)').run(task.id, id);
      return {postId: id, task, decision};
    });
  }
  assertTask(task) {
    const c = this.db.prepare('SELECT channel FROM conversations WHERE id=?').get(task.conversation_id);
    if (!this.isGroupChannel(c?.channel)) return;
    this.family?.guard(task);
    if (c.channel === 'onebot-simulation') {
      if (!this.simulator) throw invalid();
      this.simulator.assertTask(task);
    }
    const row = this.db
        .prepare(
          'SELECT p.* FROM (SELECT post_id,task_id FROM group_turns UNION SELECT post_id,task_id FROM simulation_task_posts) t JOIN group_posts p ON p.id=t.post_id JOIN group_message_links l ON l.post_id=p.id WHERE t.task_id=? AND l.message_id=?'
        )
        .get(task.id, task.input_id),
      g = this.space(task.scene_id);
    if (
      !this.participants(task.scene_id).some(p => p.role_id === task.role_id && p.participating) ||
      !row ||
      row.status !== 'active' ||
      row.scene_id !== task.scene_id ||
      row.scene_version !== g.scene_version ||
      g.state !== 'active'
    )
      throw invalid();
  }
  confirmedReply(task, contextId, body, actorLabel = null) {
    return transaction(this.db, () => {
      this.assertTask(task);
      this.memory.assertContext(contextId, {roleId: task.role_id, room: task.room, route: json(task.route_json)});
      if (this.db.prepare('SELECT id FROM group_posts WHERE task_id=?').get(task.id)) throw Error('这次群回复已经登记');
      const input = this.db
          .prepare(
            'SELECT post_id FROM group_turns WHERE task_id=? UNION SELECT post_id FROM simulation_task_posts WHERE task_id=?'
          )
          .get(task.id, task.id),
        g = this.space(task.scene_id),
        id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO group_posts(id,scene_id,kind,actor,actor_label,body,scene_version,audience_json,parent_id,context_id,task_id,status,version,created) VALUES(?,?,'role',?,?,?,?,?,?,?,?,'active',1,?)"
        )
        .run(
          id,
          task.scene_id,
          'role:' + task.role_id,
          actorLabel || this.store.role(task.role_id).name,
          body,
          g.scene_version,
          JSON.stringify(this.audience(task.scene_id)),
          input.post_id,
          contextId,
          task.id,
          this.store.now()
        );
      this.mirror(this.post(id));
      this.runtime.finishTask(task.id, 'completed', null, {modelState: 'completed', contextId});
      return id;
    });
  }
  recordExternalReply(task, contextId, body, actorLabel, validContext) {
    const context = this.db.prepare('SELECT * FROM scoped_contexts WHERE id=?').get(contextId),
      input = this.db.prepare('SELECT post_id FROM simulation_task_posts WHERE task_id=?').get(task.id);
    if (
      !context ||
      !input ||
      context.role_id !== task.role_id ||
      context.scene_id !== task.scene_id ||
      context.route_json !== task.route_json
    )
      throw invalid();
    if (this.db.prepare('SELECT id FROM group_posts WHERE task_id=?').get(task.id)) return;
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO group_posts(id,scene_id,kind,actor,actor_label,body,scene_version,audience_json,parent_id,context_id,task_id,status,version,created) VALUES(?,?,'role',?,?,?,?,?,?,?,?,'active',1,?)"
      )
      .run(
        id,
        task.scene_id,
        'role:' + task.role_id,
        actorLabel,
        body,
        context.scene_version,
        context.audience_json,
        input.post_id,
        contextId,
        task.id,
        this.store.now()
      );
    const roleIds = json(context.audience_json)
      .filter(p => p.startsWith('role:'))
      .map(p => p.slice(5));
    this.mirror(this.post(id), {roleIds, validContext});
  }
  history(roleId, room, inputId, taskId) {
    const current = this.db
      .prepare('SELECT p.* FROM group_message_links l JOIN group_posts p ON p.id=l.post_id WHERE l.message_id=?')
      .get(inputId);
    if (!current || current.scene_id !== this.memory.conversation(roleId, room).scene_id) throw invalid();
    if (taskId) this.assertTask(this.runtime.task(taskId));
    return this.db
      .prepare(
        "SELECT m.* FROM messages m JOIN group_message_links l ON l.message_id=m.id JOIN group_posts p ON p.id=l.post_id LEFT JOIN group_posts root ON root.id=p.parent_id WHERE m.role_id=? AND m.room=? AND m.id<>? AND COALESCE(root.number,p.number)<? ORDER BY COALESCE(root.number,p.number) DESC,CASE WHEN p.kind='role' THEN 1 ELSE 0 END DESC,p.number DESC LIMIT 24"
      )
      .all(roleId, room, inputId, current.number);
  }
  postEvidence(id, scope) {
    this.store.withdrawals?.assertUsable('group_post', id);
    const p = this.post(id),
      audience = this.audience(scope.sceneId);
    if (
      p.status !== 'active' ||
      p.scene_id !== scope.sceneId ||
      p.audience_json !== JSON.stringify(audience) ||
      scope.members.some(m => audience.includes(m.principal) && m.joined_version > p.scene_version)
    )
      throw invalid();
    return {post: p, fingerprint: digest(p)};
  }
  sourceEvidence(message, source, scope) {
    const link = prepareRead(this.db, 'SELECT post_id FROM group_message_links WHERE message_id=?').get(message.id);
    if (!link) {
      if (this.isGroupChannel(scope.conversation.channel)) throw invalid();
      return null;
    }
    const {post, fingerprint} = this.postEvidence(link.post_id, scope),
      own = post.actor === 'role:' + scope.roleId,
      expected = post.kind === 'role' && !own ? '[' + post.actor_label + '] ' + post.body : post.body;
    if (
      message.content !== expected ||
      message.speaker !== (post.kind === 'role' && own ? 'assistant' : 'user') ||
      json(source.metadata_json).speaker !== post.actor
    )
      throw invalid();
    return {post, fingerprint};
  }
  // Local-owner audit view, not a recipient API. Models use history() and scoped proof checks.
  publicHistory(sceneId, before = null) {
    this.space(sceneId);
    return this.db
      .prepare(
        'SELECT p.*,t.task_id AS response_task_id,t.decision,r.state AS task_state,r.reason AS task_reason FROM group_posts p LEFT JOIN group_turns t ON t.post_id=p.id LEFT JOIN runtime_tasks r ON r.id=t.task_id WHERE p.scene_id=? AND (? IS NULL OR p.number<?) ORDER BY p.number DESC LIMIT 100'
      )
      .all(sceneId, before, before)
      .reverse()
      .map(p => ({
        id: p.id,
        number: p.number,
        kind: p.kind,
        actor: p.actor,
        actorLabel: p.actor_label,
        body: p.body,
        status: p.status,
        withdrawalRecorded: !!this.store.withdrawals?.hasLocalEffect('group_post', p.id),
        created: p.created,
        decision: p.decision,
        taskState: p.task_state,
        taskReason: p.task_reason,
      }));
  }
  withdrawPost(sceneId, id) {
    return this.withdrawalMutation(() => {
      const p = this.post(id);
      if (p.scene_id !== sceneId) throw invalid();
      this.store.withdrawals?.retire('group_post', id, 'group_post_withdrawal');
      this.db.prepare("UPDATE group_posts SET status='retracted',version=version+1 WHERE id=?").run(id);
      this.memory.invalidateKey('E:' + id, 'GROUP_POST_RETRACTED');
      for (const l of this.db.prepare('SELECT message_id FROM group_message_links WHERE post_id=?').all(id)) {
        const source = this.db
          .prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?")
          .get(l.message_id);
        if (source) this.memory.invalidateKey('S:' + source.id, 'GROUP_POST_RETRACTED');
      }
      return true;
    });
  }
  shareFacts(memoryId, sceneId) {
    const m = this.db.prepare('SELECT role_id,room FROM memories WHERE id=?').get(memoryId);
    if (!m) throw invalid();
    const proofs = new Map(),
      record = this.memory._memory(memoryId, this.memory.scope(m.role_id, m.room), proofs),
      g = this.space(sceneId),
      libraryId = this.store.setting('p1b.libraryIdentity');
    this.family?.assertShareSource(sceneId, proofs);
    return {
      now: this.store.now(),
      operatorPrincipal: 'human:local-owner',
      canShare: true,
      source: {
        id: memoryId,
        libraryId,
        ownerRoleId: m.role_id,
        version: record.number,
        usable: true,
        kind: record.claim.kind,
        worldId: record.claim.worldId,
        expiresAt: record.claim.expiresAt,
        dependencies: [...proofs.values()].map(p => ({
          key: p.source_key,
          version: p.version,
          fingerprint: p.fingerprint,
        })),
      },
      target: {
        id: sceneId,
        libraryId,
        state: g.state,
        channel: g.channel,
        sceneVersion: g.scene_version,
        policyVersion: g.rules_version,
        audience: this.audience(sceneId),
        audienceVerified: true,
        capability:
          g.channel === 'onebot-simulation'
            ? this.simulator?.shareCapability(sceneId)
            : {kind: 'local-controlled', version: g.scene_version, exactAudienceAtSubmit: true},
        environment: g.channel === 'onebot-simulation' ? 'test' : 'production',
        worldId: g.world_id,
      },
      memoryVersionId: record.id,
    };
  }
  propose({roleId, memoryId, memoryVersionId, sceneId, summary}) {
    return transaction(this.db, () => {
      const facts = this.shareFacts(memoryId, sceneId);
      if (facts.source.ownerRoleId !== roleId) throw Error('记忆不属于所选角色');
      if (memoryVersionId !== facts.memoryVersionId) throw Error('原记忆版本已变化，请重新查看后整理摘要');
      const proposal = proposeShare({id: randomUUID(), revision: 1, summary}, facts);
      this.db
        .prepare('INSERT INTO share_proposals VALUES(?,?,?,?,?,?,?)')
        .run(proposal.id, roleId, memoryId, facts.memoryVersionId, sceneId, JSON.stringify(proposal), this.store.now());
      this.db.prepare("INSERT INTO share_decisions VALUES(?,'pending',1,NULL,?)").run(proposal.id, this.store.now());
      for (const p of facts.source.dependencies)
        this.db
          .prepare('INSERT INTO share_dependencies VALUES(?,?,?,?)')
          .run(proposal.id, p.key, p.version, p.fingerprint);
      return proposal;
    });
  }
  approve({id, revision, reviewHash}) {
    return transaction(this.db, () => {
      this.store.withdrawals?.assertUsable('share', id);
      const row = this.db
        .prepare('SELECT p.*,d.state FROM share_proposals p JOIN share_decisions d ON d.proposal_id=p.id WHERE p.id=?')
        .get(id);
      if (!row || row.state !== 'pending') throw Error('分享提案已经处理或不存在');
      const facts = this.shareFacts(row.memory_id, row.target_scene_id);
      if (facts.memoryVersionId !== row.memory_version_id) throw invalid();
      const grant = approveShare(json(row.payload_json), {id, revision, reviewHash, accepted: true}, facts);
      this.db
        .prepare(
          "UPDATE share_decisions SET state='approved',version=version+1,record_json=?,changed=? WHERE proposal_id=?"
        )
        .run(JSON.stringify(grant), this.store.now(), id);
      return {shareId: id};
    });
  }
  revoke(id) {
    return this.withdrawalMutation(() => {
      const old = this.db.prepare('SELECT state FROM share_decisions WHERE proposal_id=?').get(id);
      if (!old || !['pending', 'approved'].includes(old.state)) throw Error('分享已经关闭');
      this.store.withdrawals?.retire('share', id, 'share_withdrawal');
      this.db
        .prepare('UPDATE share_decisions SET state=?,version=version+1,changed=? WHERE proposal_id=?')
        .run(old.state === 'pending' ? 'rejected' : 'revoked', this.store.now(), id);
      this.memory.invalidateKey('G:' + id, 'SHARE_REVOKED');
      return true;
    });
  }
  shareEvidence(id, scope) {
    if (this.shareStack.has(id) || this.shareStack.size >= 16) throw invalid();
    this.shareStack.add(id);
    try {
      return this._shareEvidence(id, scope);
    } finally {
      this.shareStack.delete(id);
    }
  }
  _shareEvidence(id, scope) {
    this.store.withdrawals?.assertUsable('share', id);
    const row = this.db
      .prepare(
        'SELECT p.*,d.state,d.version AS decision_version,d.record_json FROM share_proposals p JOIN share_decisions d ON d.proposal_id=p.id WHERE p.id=?'
      )
      .get(id);
    if (!row || row.state !== 'approved' || row.target_scene_id !== scope.sceneId) throw invalid();
    const facts = this.shareFacts(row.memory_id, row.target_scene_id);
    if (facts.memoryVersionId !== row.memory_version_id) throw invalid();
    const grant = json(row.record_json),
      view = recipientView(grant, scope.roleId, {
        ...facts,
        approvalId: row.id,
        approvalHash: grant.recordHash,
        approvalState: 'active',
        approvalRevision: grant.revision,
      });
    return {
      view,
      fingerprint: digest([row.payload_json, row.record_json, row.decision_version]),
      version: row.decision_version,
    };
  }
  shared(scope) {
    return this.db
      .prepare(
        "SELECT p.id FROM share_proposals p JOIN share_decisions d ON d.proposal_id=p.id WHERE p.target_scene_id=? AND d.state='approved' ORDER BY p.created DESC,p.id DESC"
      )
      .all(scope.sceneId)
      .map(x => x.id);
  }
  shareListScopes(sceneId) {
    const space = this.space(sceneId),
      room = this.room(sceneId);
    const recipients = this.audience(sceneId)
      .filter(id => id.startsWith('role:'))
      .map(id => id.slice(5));
    if (space.state !== 'active' || !recipients.length || this.participants(sceneId).length !== recipients.length)
      return [];
    const existing = this.db.prepare(
      'SELECT 1 FROM conversations WHERE role_id=? AND room=? AND scene_id=? AND channel=?'
    );
    const scopes = [];
    for (const roleId of recipients) {
      if (!existing.get(roleId, room, sceneId, space.channel)) return [];
      const scope = this.memory.scope(roleId, room);
      if (
        !scope.verifiedAudience ||
        scope.sceneState !== 'active' ||
        scope.audience.some(id => !scope.activeMembers.includes(id))
      )
        return [];
      scopes.push(scope);
    }
    return scopes;
  }
  shareListUsable(row, scopes) {
    if (
      !scopes.length ||
      !this.db
        .prepare('SELECT 1 FROM memories m JOIN conversations c ON c.role_id=m.role_id AND c.room=m.room WHERE m.id=?')
        .get(row.memory_id)
    )
      return false;
    try {
      for (const scope of scopes) this.shareEvidence(row.id, scope);
      return true;
    } catch {
      return false;
    }
  }
  shareList(sceneId) {
    const rows = this.db
      .prepare(
        'SELECT p.id,p.memory_id,p.owner_role_id,p.payload_json,d.state FROM share_proposals p JOIN share_decisions d ON d.proposal_id=p.id WHERE p.target_scene_id=? ORDER BY p.created,p.id'
      )
      .all(sceneId);
    const present = (scopes = []) =>
      rows.map(row => {
        const withdrawalRecorded = !!this.store.withdrawals?.hasLocalEffect('share', row.id);
        return {
          id: row.id,
          ownerRoleId: row.owner_role_id,
          proposal: json(row.payload_json),
          state: row.state,
          withdrawalRecorded,
          currentUsable: row.state === 'approved' && !withdrawalRecorded && this.shareListUsable(row, scopes),
        };
      });
    if (!rows.some(row => row.state === 'approved')) return present();
    try {
      return this.memory.withdrawalRead(() => present(this.shareListScopes(sceneId)));
    } catch {
      return present();
    }
  }
}
