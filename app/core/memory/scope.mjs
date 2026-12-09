import {randomUUID} from 'node:crypto';
import {prepareRead} from '../read-statement.mjs';
import {transaction} from '../role-models.mjs';
import {ensureConversation, insertSource} from '../memory-schema.mjs';
import {contentHash, principalList} from '../memory-policy.mjs';
import {text, json} from './shared.mjs';

function expectedScopeAudience(conversation, scene, route, roleId, groups) {
  const grouped = groups?.scopeAudience(conversation, scene, route);
  if (grouped) return grouped;
  const local =
    ['desktop', 'management'].includes(conversation.channel) &&
    route.kind === 'desktop' &&
    route.room === conversation.room &&
    route.owner === 'human:local-owner';
  if (local) return principalList(['human:local-owner', 'role:' + roleId]);
  const qq =
    conversation.channel === 'qq-private' &&
    route.kind === 'qq-private' &&
    route.room === conversation.room &&
    typeof route.accountId === 'string' &&
    /^[1-9]\d{4,14}$/.test(route.selfId) &&
    /^[1-9]\d{4,14}$/.test(route.userId);
  if (qq) return principalList(['human:qq:' + route.userId, 'role:' + roleId]);
  return null;
}

export const scopeMethods = {
  conversation(roleId, room = 'desktop', options) {
    return ensureConversation(this.db, roleId, room, options);
  },
  scope(roleId, room = 'desktop') {
    const c = this.conversation(roleId, room),
      scene = prepareRead(this.db, 'SELECT * FROM scenes WHERE id=?').get(c.scene_id),
      members = prepareRead(this.db, "SELECT * FROM scene_members WHERE scene_id=? AND state='active'").all(c.scene_id);
    const route = json(c.route_json),
      audience = principalList(json(c.audience_json));
    const expected = expectedScopeAudience(c, scene, route, roleId, this.groups);
    return {
      conversation: c,
      scene,
      roleId,
      sceneId: scene.id,
      sceneState: scene.state,
      verifiedAudience:
        c.audience_verified === 1 && !!expected && JSON.stringify(audience) === JSON.stringify(expected),
      audience,
      activeMembers: members.map(x => x.principal),
      members,
      worldId: scene.world_id,
      now: Date.now(),
      route,
    };
  },
  createLocal(roleId, {name, kind = 'private', worldId = null, includePersona = false, personaApproval} = {}) {
    return transaction(this.db, () => {
      if (!['private', 'fiction'].includes(kind)) throw new Error('本阶段只创建私人或剧情会话');
      const room = 'local:' + randomUUID(),
        conversation = this.conversation(roleId, room, {
          name: text(name, 80) || '私人主题',
          kind,
          worldId: kind === 'fiction' ? text(worldId, 100) || randomUUID() : null,
          binding: {kind: 'desktop', room},
        });
      if (includePersona) this.setPersonaPermission(roleId, conversation.scene_id, true, personaApproval);
      return conversation;
    });
  },
  bindQq(roleId, room, binding) {
    return transaction(this.db, () => {
      const existing = this.db.prepare('SELECT * FROM conversations WHERE role_id=? AND room=?').get(roleId, room);
      if (existing) {
        const route = json(existing.route_json);
        if (JSON.stringify(route) !== JSON.stringify(binding))
          throw new Error('会话实际账号或目标已变化，需要新的会话范围');
        return existing;
      }
      return this.conversation(roleId, room, {name: 'QQ私聊 ' + binding.userId, binding});
    });
  },
  invalidateKey(key, reason = 'source_changed') {
    this.db
      .prepare(
        "WITH RECURSIVE keys(k) AS (SELECT ? UNION SELECT 'G:'||d.proposal_id FROM share_dependencies d JOIN keys k ON d.source_key=k.k), affected(id) AS (SELECT context_id FROM context_sources WHERE source_key IN (SELECT k FROM keys) UNION SELECT d.context_id FROM context_sources d JOIN affected p ON d.source_key IN ('D:'||p.id,'X:'||p.id)) UPDATE scoped_contexts SET status='invalidated',reason=? WHERE status='valid' AND id IN (SELECT id FROM affected)"
      )
      .run(key, reason);
  },
  invalidateContext(id, reason) {
    return transaction(this.db, () => {
      this.db
        .prepare("UPDATE scoped_contexts SET status='invalidated',reason=? WHERE id=? AND status='valid'")
        .run(reason, id);
      this.invalidateKey('D:' + id, reason);
    });
  },
  registerMessage(id, {contextId = null} = {}) {
    const m = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id);
    if (!m) throw new Error('消息不存在');
    const conversation = this.conversation(m.role_id, m.room),
      scene = this.db.prepare('SELECT version FROM scenes WHERE id=?').get(conversation.scene_id);
    const sourceId = insertSource(this.db, {
      roleId: m.role_id,
      conversation,
      kind: 'message',
      refId: id,
      status: m.speaker === 'assistant' && !contextId ? 'needs_review' : 'active',
      metadata: {
        speaker:
          m.speaker === 'assistant'
            ? 'role:' + m.role_id
            : json(conversation.audience_json).find(x => x.startsWith('human:')) || '未核对',
        messageSpeaker: m.speaker,
        transport: m.source,
        reviewState: m.speaker === 'assistant' && !contextId ? 'needs_review' : 'ready',
        sceneVersion: scene.version,
      },
      created: m.created,
    });
    if (contextId) {
      this.assertContext(contextId, {roleId: m.role_id, room: m.room});
      this.db.prepare('INSERT INTO message_derivations VALUES(?,?,?)').run(id, contextId, m.role_id);
    }
    return sourceId;
  },
  replaceMessage(id, content) {
    return transaction(this.db, () => {
      const source = this.db.prepare("SELECT * FROM content_sources WHERE kind='message' AND ref_id=?").get(id);
      if (!source) throw new Error('消息缺少来源登记');
      if (source.body_hash === contentHash(text(content, 24000))) return;
      this.db.prepare('UPDATE messages SET content=? WHERE id=?').run(text(content, 24000), id);
      this.db
        .prepare('UPDATE content_sources SET body_hash=?,version=version+1 WHERE id=?')
        .run(contentHash(text(content, 24000)), source.id);
      this.invalidateKey('S:' + source.id);
    });
  },
  annotateMedia(roleId, room, messageId, media) {
    return transaction(this.db, () => {
      const source = this.db
        .prepare(
          "SELECT s.* FROM content_sources s JOIN conversations c ON c.id=s.conversation_id WHERE s.kind='message' AND s.ref_id=? AND s.role_id=? AND c.room=?"
        )
        .get(messageId, roleId, room);
      if (!source) throw new Error('附图来源与当前会话不符');
      const metadata = {...json(source.metadata_json), media};
      this.db
        .prepare('UPDATE content_sources SET metadata_json=?,version=version+1 WHERE id=?')
        .run(JSON.stringify(metadata), source.id);
      this.invalidateKey('S:' + source.id, 'media_changed');
    });
  },
  updateScene(roleId, sceneId, {state, members} = {}) {
    return transaction(this.db, () => {
      const conversation = this.db
        .prepare('SELECT * FROM conversations WHERE role_id=? AND scene_id=?')
        .get(roleId, sceneId);
      if (!conversation) throw new Error('场景不属于当前角色');
      const scene = this.db.prepare('SELECT * FROM scenes WHERE id=?').get(sceneId),
        version = scene.version + 1;
      if (this.db.prepare('SELECT scene_id FROM group_spaces WHERE scene_id=?').get(sceneId))
        throw new Error('请在共同空间中管理成员与状态');
      if (state && !['active', 'closed'].includes(state)) throw new Error('场景状态无效');
      if (members) {
        const wanted = principalList(members);
        this.db
          .prepare(
            "UPDATE scene_members SET state='removed' WHERE scene_id=? AND principal NOT IN (SELECT value FROM json_each(?))"
          )
          .run(sceneId, JSON.stringify(wanted));
        for (const principal of wanted)
          this.db
            .prepare(
              "INSERT INTO scene_members VALUES(?,?,?,'active') ON CONFLICT(scene_id,principal) DO UPDATE SET joined_version=CASE WHEN state='removed' THEN excluded.joined_version ELSE joined_version END,state='active'"
            )
            .run(sceneId, principal, version);
      }
      this.db.prepare('UPDATE scenes SET version=?,state=? WHERE id=?').run(version, state || scene.state, sceneId);
      this.db
        .prepare(
          "UPDATE scoped_contexts SET status='invalidated',reason='scene_changed' WHERE scene_id=? AND status='valid'"
        )
        .run(sceneId);
    });
  },
};
