import {prepareRead} from '../read-statement.mjs';
import {storyProgressEvidence} from '../story-evidence.mjs';
import {
  completedCandidate,
  acceptedCandidate,
  candidateOrigin,
  proposalClaim,
  PUBLIC_CHOICE_SOURCE,
} from '../memory-candidate-evidence.mjs';
import {transaction} from '../role-models.mjs';
import {sourceBody} from '../memory-schema.mjs';
import {canUseMemory, classifyMemory, contentHash, principalList, operationObservation} from '../memory-policy.mjs';
import {json, digest, invalid, sameProof, MAX_PROOFS, contextStamp} from './shared.mjs';

function assertSourceRowEligible(db, groups, source, meta) {
  if (meta.reviewState !== 'ready') throw invalid();
  if (meta.publicGroupIntro === true && !groups?.validIntroSource(source, meta)) throw invalid();
  if (
    source.kind === 'model_operation' &&
    meta.operationFormatVersion !== 2 &&
    prepareRead(db, 'SELECT status FROM model_requests WHERE id=?').get(source.ref_id)?.status === 'failed'
  )
    throw invalid();
}

function resolveSourceGrantAndEpoch(store, source, meta, scope) {
  let grant = null,
    epoch = meta.sceneVersion;
  if (source.kind === 'persona') {
    grant = store._grant(source, scope);
    if (!grant) throw invalid();
    epoch = grant.scene_version;
  } else if (source.conversation_id !== scope.conversation.id) throw invalid();
  if (
    !canUseMemory(
      {
        status: 'active',
        reviewState: 'ready',
        sceneId: scope.sceneId,
        readableRoles: [source.role_id],
        audience: grant ? json(grant.audience_json) : principalList(json(source.audience_json)),
        kind: 'observation',
      },
      scope
    )
  )
    throw invalid();
  if (
    !Number.isSafeInteger(epoch) ||
    scope.members.some(m => scope.audience.includes(m.principal) && m.joined_version > epoch)
  )
    throw invalid();
  return grant;
}

function buildSourceFingerprint(db, source, scope, grant) {
  const derivation =
    source.kind === 'message'
      ? prepareRead(db, 'SELECT context_id FROM message_derivations WHERE message_id=? AND role_id=?').get(
          source.ref_id,
          scope.roleId
        )
      : null;
  const attachments =
    source.kind === 'message'
      ? prepareRead(db, 'SELECT id,role_id,kind,url,speaker FROM attachments WHERE message_id=? ORDER BY id').all(
          source.ref_id
        )
      : [];
  if (attachments.some(a => a.role_id !== scope.roleId)) throw invalid();
  const fingerprint = digest([
    source.id,
    source.role_id,
    source.conversation_id,
    source.kind,
    source.ref_id,
    source.body_hash,
    source.status,
    source.audience_json,
    source.metadata_json,
    grant,
    derivation?.context_id || null,
    attachments,
  ]);
  return {derivation, fingerprint};
}

function resolveMemorySourceRefs(store, refs, scope, proofs, trail) {
  if (!Array.isArray(refs) || !refs.length || refs.length > 128) throw invalid();
  const resolved = [];
  for (const ref of refs) {
    if (!ref || typeof ref.id !== 'string' || !Number.isSafeInteger(ref.version) || typeof ref.hash !== 'string')
      throw invalid();
    const current = prepareRead(store.db, 'SELECT version,body_hash FROM content_sources WHERE id=?').get(ref.id);
    if (!current || current.version !== ref.version || current.body_hash !== ref.hash) throw invalid();
    resolved.push(store._source(ref.id, scope, proofs, trail));
  }
  return resolved;
}

export const provenanceMethods = {
  _addProof(proofs, key, version, fingerprint) {
    const value = {source_key: key, version: String(version), fingerprint},
      previous = proofs.get(key);
    if (previous && !sameProof(previous, value)) throw invalid();
    proofs.set(key, value);
    if (proofs.size > MAX_PROOFS) throw invalid();
  },
  _grant(source, scope) {
    const grant = prepareRead(this.db, 'SELECT * FROM persona_permissions WHERE role_id=? AND scene_id=?').get(
      scope.roleId,
      scope.sceneId
    );
    if (this.groups?.isGroupChannel(scope.conversation.channel)) return null;
    if (
      !grant?.enabled ||
      grant.source_id !== source.id ||
      grant.source_version !== source.version ||
      grant.scene_version !== scope.scene.version ||
      grant.audience_json !== scope.conversation.audience_json
    )
      return null;
    return grant;
  },
  withdrawalRead(fn) {
    return this.withdrawals ? this.withdrawals.read(fn) : fn();
  },
  withdrawalMutation(fn) {
    return this.withdrawals ? this.withdrawals.mutation(() => transaction(this.db, fn)) : transaction(this.db, fn);
  },
  _source(...args) {
    return this.withdrawalRead(() => this._checkedSource(...args));
  },
  _assertPublicChoiceSource(source, body, meta, scope, proofs, trail) {
    const {record: r} = completedCandidate(this.db, source.ref_id);
    if (
      r.format !== 2 ||
      r.proposal.sourceId !== source.id ||
      r.roleId !== scope.roleId ||
      r.conversationId !== scope.conversation.id ||
      r.sceneVersion !== scope.scene.version ||
      r.content !== body ||
      meta.speaker !== r.proposedBy
    )
      throw invalid();
    const reply = this._source(r.answer.sourceId, scope, proofs, trail);
    if (reply.body !== body || reply.source.version !== r.answer.version || reply.metadata.speaker !== r.proposedBy)
      throw invalid();
  },
  _verifyMessageSourceProofs(source, derivation, scope, proofs, trail) {
    const message = prepareRead(this.db, 'SELECT * FROM messages WHERE id=?').get(source.ref_id);
    if (message.speaker === 'assistant') {
      if (!derivation) throw invalid();
      const parent = trail.checkOnly
        ? prepareRead(this.db, 'SELECT * FROM scoped_contexts WHERE id=?').get(derivation.context_id)
        : this._validatedContext(derivation.context_id, trail.validationCache || (trail.validationCache = new Map()))
            .context;
      if (
        !parent ||
        parent.status !== 'valid' ||
        parent.role_id !== scope.roleId ||
        parent.conversation_id !== scope.conversation.id
      )
        throw invalid();
      this._addProof(proofs, 'D:' + parent.id, parent.dependencies_hash, contextStamp(parent));
    }
    if (this.groups) {
      const group = this.groups.sourceEvidence(message, source, scope);
      if (group) this._groupProof(group.post.id, scope, proofs, trail);
    }
  },
  _verifyStoryProgressSource(source, body, meta, scope, proofs, trail) {
    if (source.kind !== 'external') throw invalid();
    const storyEvidence = storyProgressEvidence(this.db, meta.storyProgress.taskId);
    if (
      storyEvidence.roleId !== scope.roleId ||
      storyEvidence.room !== scope.conversation.room ||
      source.ref_id !== storyEvidence.id ||
      meta.storyProgress.storyId !== storyEvidence.storyId ||
      meta.storyProgress.receiptHash !== storyEvidence.receiptHash ||
      body !== operationObservation(storyEvidence)
    )
      throw invalid();
    for (const ref of storyEvidence.bindings) {
      const current = prepareRead(this.db, 'SELECT version,body_hash FROM content_sources WHERE id=?').get(
        ref.sourceId
      );
      if (!current || current.version !== ref.version || current.body_hash !== ref.hash) throw invalid();
      this._source(ref.sourceId, scope, proofs, trail);
    }
    return storyEvidence;
  },
  _checkedSource(sourceId, scope, proofs, trail = new Set()) {
    this.withdrawals?.assertUsable('source', sourceId);
    // Only one synchronous context-graph check owns this cache. A later check,
    // including every check after an await or withdrawal, reads sources anew.
    const sourceCache = trail.checkOnly ? trail.sourceCache : null,
      destination = proofs;
    const cacheKey = sourceCache
      ? JSON.stringify([
          scope.roleId,
          scope.conversation.id,
          scope.scene.version,
          scope.conversation.audience_json,
          sourceId,
        ])
      : null;
    if (sourceCache?.has(cacheKey)) {
      const entry = sourceCache.get(cacheKey);
      for (const p of entry.proofs) this._addProof(proofs, p.source_key, p.version, p.fingerprint);
      return entry.result;
    }
    if (sourceCache) proofs = new Map();
    const source = prepareRead(
      this.db,
      "SELECT * FROM content_sources WHERE id=? AND role_id=? AND (conversation_id=? OR kind='persona')"
    ).get(sourceId, scope.roleId, scope.conversation.id);
    if (!source || source.status !== 'active') throw invalid();
    const ownConversation = prepareRead(this.db, 'SELECT * FROM conversations WHERE id=?').get(source.conversation_id),
      meta = json(source.metadata_json);
    assertSourceRowEligible(this.db, this.groups, source, meta);
    const grant = resolveSourceGrantAndEpoch(this, source, meta, scope);
    const body = sourceBody(this.db, source, ownConversation);
    if (contentHash(body) !== source.body_hash) throw invalid();
    if (source.kind === PUBLIC_CHOICE_SOURCE) {
      this._assertPublicChoiceSource(source, body, meta, scope, proofs, trail);
    }
    const {derivation, fingerprint} = buildSourceFingerprint(this.db, source, scope, grant);
    this._addProof(proofs, 'S:' + source.id, source.version, fingerprint);
    if (source.kind === 'message') this._verifyMessageSourceProofs(source, derivation, scope, proofs, trail);
    const storyEvidence = meta.storyProgress
      ? this._verifyStoryProgressSource(source, body, meta, scope, proofs, trail)
      : null;
    const result = {source, body, metadata: meta, storyEvidence};
    if (sourceCache) {
      const captured = [...proofs.values()];
      sourceCache.set(cacheKey, {result, proofs: captured});
      for (const p of captured) this._addProof(destination, p.source_key, p.version, p.fingerprint);
    }
    return result;
  },
  _groupProof(id, scope, proofs, trail) {
    const {post, fingerprint} = this.groups.postEvidence(id, scope);
    this._addProof(proofs, 'E:' + id, post.version, fingerprint);
    if (post.context_id) {
      const parent = trail.checkOnly
          ? prepareRead(this.db, 'SELECT * FROM scoped_contexts WHERE id=?').get(post.context_id)
          : this._validatedContext(post.context_id, trail.validationCache || (trail.validationCache = new Map()))
              .context,
        task = prepareRead(this.db, 'SELECT role_id,context_id FROM runtime_tasks WHERE id=?').get(post.task_id);
      if (
        !parent ||
        parent.status !== 'valid' ||
        parent.scene_id !== scope.sceneId ||
        parent.audience_json !== scope.conversation.audience_json ||
        post.actor !== 'role:' + parent.role_id ||
        task?.role_id !== parent.role_id ||
        task.context_id !== parent.id
      )
        throw invalid();
      this._addProof(proofs, 'X:' + parent.id, parent.dependencies_hash, contextStamp(parent));
    }
  },
  _memory(...args) {
    return this.withdrawalRead(() => this._checkedMemory(...args));
  },
  _verifyObservationMemory(row, claim, resolved, scope) {
    if (claim.kind !== 'observation') {
      if (claim.verification !== (claim.kind === 'fiction' ? 'fiction' : 'unverified')) throw invalid();
      return;
    }
    if (claim.verification === 'system_evidence') {
      if (resolved.length !== 1 || row.content !== resolved[0].body) throw invalid();
      const evidence = resolved[0].storyEvidence;
      if (evidence) {
        if (
          claim.createdBy !== 'role:' + scope.roleId ||
          claim.creationMethod !== 'story_progress_choice' ||
          JSON.stringify(claim.operation) !==
            JSON.stringify(
              classifyMemory({content: row.content, kind: 'observation'}, {operationEvidence: evidence}).operation
            )
        )
          throw invalid();
      } else if (resolved[0].source.kind === 'home_event') {
        if (claim.creationMethod !== 'home_event' || claim.createdBy !== 'world:home') throw invalid();
      } else if (resolved[0].source.kind !== 'model_operation') throw invalid();
      return;
    }
    if (
      claim.verification !== 'observed_statement' ||
      !resolved.some(
        s => ['message', 'owner_note', PUBLIC_CHOICE_SOURCE].includes(s.source.kind) && s.body.includes(row.content)
      )
    )
      throw invalid();
  },
  _verifyRoleProposalMemory(id, row, claim, refs, scope, trail) {
    const e = acceptedCandidate(this.db, claim.proposal?.id, id),
      r = e.record,
      original = this._source(candidateOrigin(r).sourceId, scope, new Map(), trail);
    // Original input is already a required proof of the proposal's parent context.
    // Check it here without imposing a new direct proof on compatible older contexts.
    if (
      r.roleId !== scope.roleId ||
      r.conversationId !== scope.conversation.id ||
      refs.length !== 1 ||
      refs[0].id !== r.proposal.sourceId ||
      row.content !== r.content ||
      claim.kind !== 'observation' ||
      claim.verification !== 'observed_statement' ||
      claim.createdBy !== 'human:local-owner' ||
      claim.proposedBy !== r.proposedBy ||
      claim.acceptedBy !== 'human:local-owner' ||
      claim.speaker !== original.metadata.speaker ||
      claim.timeReferenceAt !== original.source.created ||
      (r.format === 2 && claim.speaker !== r.proposedBy) ||
      JSON.stringify(claim.proposal) !== JSON.stringify(proposalClaim(r))
    )
      throw invalid();
  },
  _checkedMemory(id, scope, proofs, trail = new Set()) {
    const row = prepareRead(
      this.db,
      'SELECT m.role_id,m.room,m.status AS record_status,v.* FROM memories m JOIN memory_heads h ON h.memory_id=m.id JOIN memory_versions v ON v.id=h.version_id AND v.memory_id=m.id WHERE m.id=? AND m.role_id=? AND m.room=?'
    ).get(id, scope.roleId, scope.conversation.room);
    if (!row || row.record_status !== 'active') throw invalid();
    this.withdrawals?.assertUsable('memory_version', row.id);
    const claim = json(row.claim_json);
    if (
      !canUseMemory(
        {
          status: row.status,
          reviewState: claim.reviewState,
          sceneId: row.scene_id,
          readableRoles: [row.role_id],
          audience: principalList(json(row.audience_json)),
          kind: claim.kind,
          worldId: claim.worldId,
          expiresAt: claim.expiresAt,
        },
        scope
      )
    )
      throw invalid();
    if (
      !Number.isSafeInteger(claim.scopeVersion) ||
      scope.members.some(m => scope.audience.includes(m.principal) && m.joined_version > claim.scopeVersion)
    )
      throw invalid();
    const refs = json(row.source_ids_json);
    const resolved = resolveMemorySourceRefs(this, refs, scope, proofs, trail);
    this._verifyObservationMemory(row, claim, resolved, scope);
    if (claim.creationMethod === 'role_proposal_owner_accepted') {
      this._verifyRoleProposalMemory(id, row, claim, refs, scope, trail);
    }
    this._addProof(
      proofs,
      'M:' + id,
      row.id,
      digest([row.id, row.content, row.claim_json, row.source_ids_json, row.audience_json, row.status])
    );
    return {...row, claim, webDerived: !!claim.reading || resolved.some(r => !!r.metadata.webRead)};
  },
  readSourceForContext(roleId, room, id) {
    const result = this._source(id, this.scope(roleId, room), new Map());
    return {body: result.body, kind: result.source.kind, speaker: result.metadata.speaker};
  },
  memoryAvailable(roleId, room, id) {
    return this.availableMemories(roleId, room, [id]).has(id);
  },
  availableMemories(roleId, room, ids) {
    if (!ids.length) return new Set();
    try {
      return this.withdrawalRead(() => {
        const scope = this.scope(roleId, room);
        const available = new Set();
        for (const id of ids) {
          try {
            this._memory(id, scope, new Map());
            available.add(id);
          } catch {
            // The shelf keeps entries whose source or grant is unavailable.
          }
        }
        return available;
      });
    } catch {
      // Without a current withdrawal witness no entry can be marked usable.
      return new Set();
    }
  },
  inspectSourceForOwner(roleId, room, id) {
    const source = this.db.prepare('SELECT * FROM content_sources WHERE id=? AND role_id=?').get(id, roleId),
      conversation = this.db.prepare('SELECT * FROM conversations WHERE role_id=? AND room=?').get(roleId, room);
    if (!source || !conversation || source.conversation_id !== conversation.id)
      throw new Error('来源不属于所选角色和会话');
    const body = sourceBody(this.db, source, conversation);
    if (contentHash(body) !== source.body_hash) throw new Error('来源指纹不符，暂不展示');
    return {
      id,
      body,
      kind: source.kind,
      status: source.status,
      version: source.version,
      metadata: json(source.metadata_json),
    };
  },
};
