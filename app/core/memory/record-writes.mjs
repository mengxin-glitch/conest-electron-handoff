import {randomUUID} from 'node:crypto';
import {storyProgressEvidence} from '../story-evidence.mjs';
import {completedCandidate, candidateOrigin, proposalClaim} from '../memory-candidate-evidence.mjs';
import {transaction} from '../role-models.mjs';
import {insertSource, sourceBody, modelOperationEvidence} from '../memory-schema.mjs';
import {classifyMemory, contentHash, operationObservation} from '../memory-policy.mjs';
import {text, memoryText, json, invalid} from './shared.mjs';

// 家庭事件用北京时间口语描述时间，正文本身不写死日期。
function homeEventTime(at) {
  const local = new Date(Number(at || Date.now()) + 8 * 3600000);
  const hour = local.getUTCHours();
  const period = hour < 5 ? '凌晨' : hour < 12 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : '晚上';
  const clock = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
  return `${local.getUTCFullYear()}年${local.getUTCMonth() + 1}月${local.getUTCDate()}日${period}${clock}点`;
}

function resolveSaveMemorySource(store, data, scope, content) {
  if (data.sourceId) {
    const row = store.db
      .prepare("SELECT * FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?")
      .get(data.sourceId, data.roleId, scope.conversation.id);
    if (!row || row.status === 'retracted') throw new Error('记忆来源不属于这个角色和会话，或已撤回');
    store.withdrawals?.assertUsable('source', row.id);
    let resolved;
    if (scope.verifiedAudience && row.status === 'active') resolved = store._source(row.id, scope, new Map());
    else {
      const body = sourceBody(store.db, row, scope.conversation);
      if (contentHash(body) !== row.body_hash) throw invalid();
      resolved = {source: row, body, metadata: json(row.metadata_json)};
    }
    return {resolved, refs: [row.id]};
  }
  const kind = data.kind === 'external' ? 'external' : 'owner_note',
    origin = text(data.origin, 1500) || null,
    sourceId = insertSource(store.db, {
      roleId: data.roleId,
      conversation: scope.conversation,
      kind,
      refId: randomUUID(),
      body: content,
      metadata: {speaker: 'human:local-owner', origin, reviewState: 'ready'},
    });
  return {
    resolved: {source: {kind}, body: content, metadata: {speaker: 'human:local-owner', origin}},
    refs: [sourceId],
  };
}

export const recordWriteMethods = {
  saveMemory(data, reading = null) {
    return transaction(this.db, () => {
      const room = data.room || 'desktop',
        scope = this.scope(data.roleId, room),
        id = randomUUID(),
        content = memoryText(data.content);
      if (!content) throw new Error('记忆内容不能为空');
      const {resolved, refs} = resolveSaveMemorySource(this, data, scope, content);
      const claim = classifyMemory(
        {...data, content},
        {source: {kind: resolved.source.kind, body: resolved.body, ...resolved.metadata}}
      );
      claim.scopeVersion = scope.scene.version;
      claim.timeReferenceAt = resolved.source.created || Date.now();
      claim.createdBy = 'human:local-owner';
      claim.creationMethod = 'manual';
      if (!scope.verifiedAudience || resolved.source.status === 'needs_review') claim.reviewState = 'needs_review';
      if (reading) {
        this._source(reading.sourceId, scope, new Map());
        // The assistant message already depends on this source through its
        // verified model context. Withdrawing a note should retire that summary,
        // while the independently captured original remains available.
        claim.createdBy = 'role:' + data.roleId;
        claim.creationMethod = 'web_learning_owner_saved';
        claim.origin = reading.origin;
        claim.reading = {
          readId: reading.readId,
          requestId: reading.requestId,
          paragraphIds: reading.paragraphIds,
          readAt: reading.readAt,
        };
      }
      this.db
        .prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)')
        .run(id, data.roleId, room, content, data.sourceId || null, 'active', Date.now());
      this._revision(id, content, claim, refs, scope, 'active');
      return id;
    });
  },
  saveRoleProposal(taskId) {
    return transaction(this.db, () => {
      const e = completedCandidate(this.db, taskId),
        r = e.record;
      if (
        r.status !== 'accepted' ||
        r.memoryId ||
        r.approval?.actor !== 'human:local-owner' ||
        r.approval?.decision !== 'accepted' ||
        r.approval?.reviewHash !== r.reviewHash
      )
        throw invalid();
      const scope = this.scope(r.roleId, r.room),
        original = this._source(candidateOrigin(r).sourceId, scope, new Map());
      this._source(r.proposal.sourceId, scope, new Map());
      if (r.format === 2 && original.metadata.speaker !== r.proposedBy) throw invalid();
      const id = randomUUID(),
        claim = classifyMemory(
          {content: r.content, kind: 'observation'},
          {source: {kind: original.source.kind, body: original.body, ...original.metadata}}
        );
      Object.assign(claim, {
        scopeVersion: scope.scene.version,
        timeReferenceAt: original.source.created,
        createdBy: 'human:local-owner',
        creationMethod: 'role_proposal_owner_accepted',
        proposedBy: r.proposedBy,
        acceptedBy: 'human:local-owner',
        proposal: proposalClaim(r),
      });
      this.db
        .prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)')
        .run(id, r.roleId, r.room, r.content, r.proposal.messageId ?? r.answer.messageId, 'active', Date.now());
      this._revision(id, r.content, claim, [r.proposal.sourceId], scope, 'active');
      return id;
    });
  },
  saveOperationMemory({roleId, room = 'desktop', requestId}) {
    return transaction(this.db, () => {
      const scope = this.scope(roleId, room),
        evidence = modelOperationEvidence(this.db, roleId, room, requestId),
        content = operationObservation(evidence),
        id = randomUUID();
      let source = this.db
        .prepare("SELECT * FROM content_sources WHERE kind='model_operation' AND ref_id=?")
        .get(requestId);
      if (source && source.status !== 'active') throw new Error('这项操作的来源已停用，未自动重新授权');
      if (source) this.withdrawals?.assertUsable('source', source.id);
      if (
        source &&
        (json(source.metadata_json).operationFormatVersion !== 2 || source.body_hash !== contentHash(content))
      ) {
        this.db
          .prepare('UPDATE content_sources SET metadata_json=?,body_hash=?,version=version+1 WHERE id=?')
          .run(
            JSON.stringify({...json(source.metadata_json), operationFormatVersion: 2}),
            contentHash(content),
            source.id
          );
        this.invalidateKey('S:' + source.id, 'operation_evidence_clarified');
      }
      if (!source)
        source = {
          id: insertSource(this.db, {
            roleId,
            conversation: scope.conversation,
            kind: 'model_operation',
            refId: requestId,
            metadata: {speaker: evidence.actor, reviewState: 'ready', operationFormatVersion: 2},
          }),
        };
      const claim = classifyMemory({content, kind: 'observation'}, {operationEvidence: evidence});
      claim.scopeVersion = scope.scene.version;
      claim.createdBy = 'human:local-owner';
      claim.creationMethod = 'system_observation';
      this.db
        .prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)')
        .run(id, roleId, room, content, null, 'active', Date.now());
      this._revision(id, content, claim, [source.id], scope, 'active');
      return id;
    });
  },
  /** 家庭事件：世界端写入的公共经历。正文就是记录本身，不接受改写。 */
  saveHomeEvent({
    roleId,
    room = 'desktop',
    eventId,
    content,
    eventType = null,
    origin = '家庭事件',
    sourceId: stableSourceId,
    place = null,
    homeRoom = null,
    at = Date.now(),
  } = {}) {
    return transaction(this.db, () => {
      if (typeof eventId !== 'string' || !eventId) throw new Error('家事记录缺少事件编号');
      const body = memoryText(content);
      if (!body) throw new Error('记忆内容不能为空');
      if (stableSourceId) this.withdrawals?.assertUsable('source', stableSourceId);
      const existing = this.db
        .prepare("SELECT id FROM content_sources WHERE kind='home_event' AND ref_id=?")
        .get(eventId);
      if (existing) {
        const versions = this.db
          .prepare(
            'SELECT v.memory_id,v.source_ids_json FROM memory_versions v JOIN memories m ON m.id=v.memory_id WHERE m.role_id=? AND m.status=?'
          )
          .all(roleId, 'active');
        const found = versions.find(v => v.source_ids_json.includes(existing.id));
        return {sourceId: existing.id, memoryId: found?.memory_id ?? null, duplicate: true};
      }
      const scope = this.scope(roleId, room);
      const sourceId = insertSource(this.db, {
        roleId,
        conversation: scope.conversation,
        kind: 'home_event',
        refId: eventId,
        body,
        created: at,
        metadata: {
          speaker: 'world:home',
          origin,
          eventType,
          place,
          homeRoom,
          occurredAt: at,
          reviewState: 'ready',
        },
        id: stableSourceId,
      });
      const claim = classifyMemory(
        {content: body, kind: 'observation', occurredAt: at, eventTimeText: homeEventTime(at)},
        {source: {kind: 'home_event', body, speaker: 'world:home', origin}}
      );
      claim.scopeVersion = scope.scene.version;
      claim.timeReferenceAt = at;
      claim.createdBy = 'world:home';
      claim.creationMethod = 'home_event';
      if (!scope.verifiedAudience) claim.reviewState = 'needs_review';
      const id = randomUUID();
      this.db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)').run(id, roleId, room, body, null, 'active', at);
      this._revision(id, body, claim, [sourceId], scope, 'active');
      return {sourceId, memoryId: id};
    });
  },
  saveStoryProgress(taskId) {
    return transaction(this.db, () => {
      const evidence = storyProgressEvidence(this.db, taskId),
        roleId = evidence.roleId,
        room = evidence.room,
        scope = this.scope(roleId, room),
        content = operationObservation(evidence),
        id = randomUUID();
      for (const ref of evidence.bindings) {
        const current = this.db.prepare('SELECT version,body_hash FROM content_sources WHERE id=?').get(ref.sourceId);
        if (!current || current.version !== ref.version || current.body_hash !== ref.hash) throw invalid();
        this._source(ref.sourceId, scope, new Map());
      }
      const sourceId = insertSource(this.db, {
        roleId,
        conversation: scope.conversation,
        kind: 'external',
        refId: evidence.id,
        body: content,
        metadata: {
          speaker: 'system:story',
          reviewState: 'ready',
          storyProgress: {taskId, storyId: evidence.storyId, receiptHash: evidence.receiptHash},
        },
      });
      const claim = classifyMemory({content, kind: 'observation'}, {operationEvidence: evidence});
      claim.scopeVersion = scope.scene.version;
      claim.createdBy = 'role:' + roleId;
      claim.creationMethod = 'story_progress_choice';
      claim.timeReferenceAt = evidence.created;
      claim.speaker = 'system:story';
      this.db
        .prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)')
        .run(id, roleId, room, content, null, 'active', evidence.created);
      this._revision(id, content, claim, [sourceId], scope, 'active');
      return id;
    });
  },
  _revision(id, content, claim, refs, scope, status, assignedVersionId = null) {
    const versionId = assignedVersionId || randomUUID(),
      number = this.db.prepare('SELECT COALESCE(MAX(number),0)+1 n FROM memory_versions WHERE memory_id=?').get(id).n;
    if (refs.length > 128) throw new Error('该记忆来源链已达到本版上限，未丢弃来源或保存不完整版本');
    const bindings = refs.map(ref => {
      if (typeof ref === 'object') return ref;
      const source = this.db.prepare('SELECT id,version,body_hash FROM content_sources WHERE id=?').get(ref);
      if (!source) throw new Error('记忆来源缺失');
      return {id: source.id, version: source.version, hash: source.body_hash};
    });
    this.db
      .prepare('INSERT INTO memory_versions VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(
        versionId,
        id,
        number,
        content,
        JSON.stringify(claim),
        JSON.stringify(bindings),
        scope.conversation.audience_json,
        scope.sceneId,
        status,
        Date.now()
      );
    this.db
      .prepare(
        'INSERT INTO memory_heads VALUES(?,?) ON CONFLICT(memory_id) DO UPDATE SET version_id=excluded.version_id'
      )
      .run(id, versionId);
    return versionId;
  },
};
