import {randomUUID} from 'node:crypto';
import {prepareRead} from '../read-statement.mjs';
import {transaction} from '../role-models.mjs';
import {insertSource} from '../memory-schema.mjs';
import {classifyMemory, memoryLabel} from '../memory-policy.mjs';
import {withdrawsSourceWithMemory} from '../withdrawal-schema.mjs';
import {text, memoryText, json} from './shared.mjs';

function buildCorrectionRevision(db, old, data, scope, content, oldClaim, priorRefs) {
  const origin = text(data.origin, 1500) || null;
  const sourceId = insertSource(db, {
    roleId: old.role_id,
    conversation: scope.conversation,
    kind: data.kind === 'external' ? 'external' : 'owner_note',
    refId: randomUUID(),
    body: content,
    metadata: {speaker: 'human:local-owner', reviewState: 'ready', origin},
  });
  const claim = classifyMemory(
    {...data, content, kind: data.kind || oldClaim.kind, worldId: data.worldId ?? oldClaim.worldId},
    {source: {kind: 'owner_note', body: content, speaker: 'human:local-owner', origin}}
  );
  claim.scopeVersion = scope.scene.version;
  claim.timeReferenceAt =
    claim.eventTimeText === oldClaim.eventTimeText ? oldClaim.timeReferenceAt || old.created : Date.now();
  if (oldClaim.reading) claim.reading = oldClaim.reading;
  claim.correctsVersion = old.version_id;
  claim.createdBy = 'human:local-owner';
  claim.creationMethod = 'correction';
  return {claim, refs: [...priorRefs, sourceId]};
}

function retractLinkedSources(store, refs, roleId) {
  for (const ref of refs) {
    const sourceId = typeof ref === 'string' ? ref : ref.id,
      source = store.db.prepare('SELECT * FROM content_sources WHERE id=? AND role_id=?').get(sourceId, roleId);
    if (source && withdrawsSourceWithMemory(source.kind)) {
      store.db
        .prepare("UPDATE content_sources SET status='retracted',version=version+1 WHERE id=? AND status<>'retracted'")
        .run(sourceId);
      store.invalidateKey('S:' + sourceId, 'source_retracted');
      if (source.kind === 'home_event') store.homeEventRetracted?.(roleId, source.ref_id);
    }
  }
}

export const recordLifecycleMethods = {
  /** Resolve a dated home entry from the live memory version, never from the world view. */
  homeMemory(event, scope, proofs) {
    if (
      !event?.id ||
      !event.memoryId ||
      !event.memorySourceId ||
      event.memoryRetracted ||
      scope.scene.kind !== 'private' ||
      scope.conversation.channel !== 'desktop' ||
      scope.conversation.room !== 'desktop'
    )
      return null;
    const origin = prepareRead(
      this.db,
      "SELECT id,metadata_json FROM content_sources WHERE id=? AND kind='home_event' AND ref_id=? AND role_id=? AND conversation_id=?"
    ).get(event.memorySourceId, event.id, scope.roleId, scope.conversation.id);
    if (!origin || !Number.isSafeInteger(event.at) || json(origin.metadata_json).occurredAt !== event.at) return null;
    const verified = new Map();
    let current;
    try {
      current = this._memory(event.memoryId, scope, verified);
    } catch (error) {
      if (['CONTEXT_INVALIDATED', 'CONTENT_WITHDRAWN'].includes(error?.code)) return null;
      throw error;
    }
    if (
      current.webDerived ||
      current.claim.kind !== 'observation' ||
      !verified.has('S:' + origin.id) ||
      !json(current.source_ids_json).some(ref => ref.id === origin.id)
    )
      return null;
    for (const p of verified.values()) this._addProof(proofs, p.source_key, p.version, p.fingerprint);
    return current;
  },
  listMemories(roleId, room) {
    const rows = this.db
      .prepare(
        'SELECT m.*,v.id AS version_id,v.number AS version,v.claim_json,v.source_ids_json FROM memories m LEFT JOIN memory_heads h ON h.memory_id=m.id LEFT JOIN memory_versions v ON v.id=h.version_id WHERE m.role_id=? AND (? IS NULL OR m.room=?) ORDER BY m.created DESC'
      )
      .all(roleId, room ?? null, room ?? null);
    return rows
      .filter(m => room === undefined || (m.room === room && m.status === 'active'))
      .map(m => {
        const claim = m.claim_json ? json(m.claim_json) : {reviewState: 'needs_review'};
        return {
          ...m,
          claim,
          label: memoryLabel(claim),
          sourceIds: m.source_ids_json
            ? json(m.source_ids_json).map(ref => (typeof ref === 'string' ? ref : ref.id))
            : [],
        };
      });
  },
  reviseMemory(data) {
    return this.withdrawalMutation(() => {
      const old = this.db
        .prepare(
          'SELECT m.*,v.id AS version_id,v.claim_json,v.source_ids_json FROM memories m JOIN memory_heads h ON h.memory_id=m.id JOIN memory_versions v ON v.id=h.version_id WHERE m.id=? AND m.role_id=?'
        )
        .get(data.id, data.roleId);
      if (!old) throw new Error('没有这条记忆');
      if (data.expectedVersionId && data.expectedVersionId !== old.version_id)
        throw new Error('记忆已有新版本，请重新打开');
      const scope = this.scope(old.role_id, old.room),
        retracted = data.status === 'retracted',
        content = retracted ? old.content : memoryText(data.content),
        oldClaim = json(old.claim_json);
      if (!content) throw new Error('记忆内容不能为空');
      let claim = oldClaim,
        refs = json(old.source_ids_json);
      if (!retracted) {
        ({claim, refs} = buildCorrectionRevision(this.db, old, data, scope, content, oldClaim, refs));
      }
      const assignedVersionId = this.withdrawals?.prepareMemoryRevision({
        memoryId: old.id,
        previousVersionId: old.version_id,
        content,
        claim,
        retracted,
        refs,
        roleId: old.role_id,
        expectedVersionId: data.expectedVersionId,
        priorBindings: old.source_ids_json,
      });
      this._revision(old.id, content, claim, refs, scope, retracted ? 'retracted' : 'active', assignedVersionId);
      this.db
        .prepare('UPDATE memories SET content=?,status=? WHERE id=?')
        .run(content, retracted ? 'retracted' : 'active', old.id);
      this.invalidateKey('M:' + old.id, retracted ? 'memory_retracted' : 'memory_corrected');
      if (retracted) retractLinkedSources(this, refs, old.role_id);
      return true;
    });
  },
  retractSource(roleId, room, id) {
    return this.withdrawalMutation(() => {
      const source = this.db
        .prepare(
          'SELECT s.* FROM content_sources s JOIN conversations c ON c.id=s.conversation_id WHERE s.id=? AND s.role_id=? AND c.room=?'
        )
        .get(id, roleId, room);
      if (!source || source.kind === 'persona') throw new Error('来源不属于本会话，或应通过角色设定授权管理');
      this.withdrawals?.retire('source', id, 'source_withdrawal');
      this.db
        .prepare("UPDATE content_sources SET status='retracted',version=version+1 WHERE id=? AND status<>'retracted'")
        .run(id);
      this.invalidateKey('S:' + id, 'source_retracted');
      if (source.kind === 'home_event') this.homeEventRetracted?.(roleId, source.ref_id);
      return true;
    });
  },
  exportMemories(...args) {
    return this.withdrawalRead(() => this._exportMemories(...args));
  },
  _exportMemories(roleId, room) {
    const scope = this.scope(roleId, room),
      records = [];
    let excluded = 0;
    for (const row of this.listMemories(roleId).filter(m => m.room === room)) {
      try {
        const m = this._memory(row.id, scope, new Map());
        records.push({
          id: row.id,
          versionId: m.id,
          version: m.number,
          content: m.content,
          claim: m.claim,
          sourceReferences: row.sourceIds,
        });
      } catch {
        excluded++;
      }
    }
    return {
      format: 'cohabit-memory-export-v1',
      createdAt: new Date().toISOString(),
      roleId,
      sceneId: scope.sceneId,
      sceneName: scope.scene.name,
      sceneKind: scope.scene.kind,
      worldId: scope.worldId,
      room,
      audience: scope.audience,
      records,
      excluded,
      scope: 'Only currently usable records in this role and conversation; not an approval to disclose elsewhere',
    };
  },
  requestShare(roleId, memoryId, targetSceneId) {
    return transaction(this.db, () => {
      const memory = this.db
        .prepare(
          'SELECT m.room,h.version_id FROM memories m JOIN memory_heads h ON h.memory_id=m.id WHERE m.id=? AND m.role_id=?'
        )
        .get(memoryId, roleId);
      if (!memory || !this.db.prepare('SELECT id FROM scenes WHERE id=?').get(targetSceneId))
        throw new Error('来源或目标场景不存在');
      this._memory(memoryId, this.scope(roleId, memory.room), new Map());
      const id = randomUUID();
      this.db
        .prepare('INSERT INTO memory_share_grants VALUES(?,?,?,?,?,?,?,?)')
        .run(id, memory.version_id, targetSceneId, '[]', '', 'pending', 1, Date.now());
      return id;
    });
  },
  rejectShare(roleId, id, state = 'rejected') {
    if (!['rejected', 'revoked'].includes(state)) throw new Error('本阶段尚未开放跨范围分享批准');
    const grant = this.db
      .prepare(
        'SELECT g.id FROM memory_share_grants g JOIN memory_versions v ON v.id=g.memory_version_id JOIN memories m ON m.id=v.memory_id WHERE g.id=? AND m.role_id=?'
      )
      .get(id, roleId);
    if (!grant) throw new Error('没有属于当前角色的分享申请');
    this.db.prepare('UPDATE memory_share_grants SET state=?,version=version+1 WHERE id=?').run(state, id);
    return true;
  },
};
