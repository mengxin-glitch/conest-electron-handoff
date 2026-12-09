import {randomUUID} from 'node:crypto';
import {prepareRead} from '../read-statement.mjs';
import {rankMemories} from '../memory-recall.mjs';
import {transaction} from '../role-models.mjs';
import {historyForTurn, historyBeforeTask, assertTurnOrderHealthy} from '../turn-order.mjs';
import {json, digest, invalid, proofDigest, MAX_PROOFS} from './shared.mjs';

function assertConversationReady(store, roleId, room, route) {
  store.assertRunAllowed?.();
  const isolation = prepareRead(store.db, "SELECT value FROM settings WHERE key='p0.restoreIsolation'").get();
  if (isolation && json(isolation.value).isolated) throw new Error('恢复副本仍处于隔离核对状态');
  assertTurnOrderHealthy(store.db);
  const scope = store.scope(roleId, room);
  if (
    !scope.verifiedAudience ||
    scope.sceneState !== 'active' ||
    scope.audience.some(p => !scope.activeMembers.includes(p))
  )
    throw new Error('会话受众或成员尚未核对，暂不调用模型');
  if (route && JSON.stringify(route) !== scope.conversation.route_json) throw invalid();
  return scope;
}

function collectOwnerDecisions(store, {taskId, inputId, scope, id, proofs, resolution, onSuppressed}) {
  try {
    const ownerProofs = new Map();
    const decision = store._ownerDecisionProof(
      taskId,
      scope,
      store.ownerDecisionProfile?.(),
      {id},
      ownerProofs,
      resolution
    );
    if (decision.inputId !== inputId || ownerProofs.size > MAX_PROOFS - 2) throw invalid();
    for (const [key, proof] of ownerProofs) proofs.set(key, proof);
    return decision.items;
  } catch {
    // A stale local operation record should not prevent the ordinary reply.
    onSuppressed();
    return undefined;
  }
}

// Ordinary chat filters exact old statements and their replies even when
// recall did not select the new version. Compound messages remain intact.
function correctedExchanges(db, scope, checkedMemories, fullSourceOnly) {
  const corrections = checkedMemories
    .filter(
      ({webDerived, claim}) =>
        !webDerived && claim.creationMethod === 'correction' && claim.createdBy === 'human:local-owner'
    )
    .map(({id, content, claim}) => ({id, content, previous: claim.correctsVersion}));
  if (!corrections.length) return null;
  const rows = prepareRead(
    db,
    `SELECT id FROM (
     WITH superseded AS (
       SELECT DISTINCT s.ref_id AS id FROM json_each(?) revision
       JOIN memory_versions previous ON previous.id=json_extract(revision.value,'$.previous')
         AND previous.memory_id=json_extract(revision.value,'$.id')
       JOIN memory_versions v ON v.memory_id=previous.memory_id
         AND (v.number=previous.number OR (? AND v.number<previous.number))
       JOIN json_each(v.source_ids_json) ref
       JOIN content_sources s ON s.id=CASE ref.type WHEN 'object' THEN json_extract(ref.value,'$.id') ELSE ref.value END
       JOIN messages m ON m.id=s.ref_id AND m.role_id=s.role_id
       WHERE v.content<>json_extract(revision.value,'$.content') AND s.kind='message'
         AND s.role_id=? AND s.conversation_id=? AND m.room=? AND m.content<>json_extract(revision.value,'$.content')
         AND (NOT ? OR m.content=v.content)
     )
     SELECT id FROM superseded UNION SELECT output.message_id FROM superseded
     JOIN task_messages input ON input.message_id=superseded.id AND input.phase='input'
     JOIN task_messages output ON output.task_id=input.task_id AND output.phase='output'
   )`
  ).all(
    JSON.stringify(corrections),
    Number(fullSourceOnly),
    scope.roleId,
    scope.conversation.id,
    scope.conversation.room,
    Number(fullSourceOnly)
  );
  return new Set(rows.map(({id}) => id));
}

function assembleConversationContext(
  store,
  {
    roleId,
    room,
    scope,
    taskId,
    inputId,
    contact,
    maxHistoryChars,
    useCurrentCorrections,
    markRecall,
    recallLab,
    excludedHistoryActions,
    excludedMemoryMethods,
    proofs,
    resolution,
    attempt,
    onSuppressed,
  }
) {
  let persona = '';
  const p = prepareRead(store.db, "SELECT id FROM content_sources WHERE kind='persona' AND ref_id=?").get(roleId);
  if (p) {
    const allowed = attempt(map => store._source(p.id, scope, map, resolution));
    if (allowed) persona = allowed.body;
  }
  // Validate the query source before local retrieval; never rank another scope's records.
  let query = '';
  if (inputId) {
    const input = prepareRead(
      store.db,
      "SELECT id FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=?"
    ).get(inputId, roleId);
    if (!input) throw invalid();
    query = store._source(input.id, scope, proofs).body;
  }
  const {candidates, groupPersona} = store._collectContextCandidates({
    roleId,
    room,
    scope,
    resolution,
    recallLab,
    excludedMemoryMethods,
    attempt,
    onSuppressed,
  });
  if (groupPersona !== null) persona = groupPersona;
  const directHome = recallLab?.homeActivity && !recallLab.homeActivity.contextual;
  const ranked = directHome ? [] : rankMemories(candidates, query);
  const homeRecent = recallLab?.homeActivity ? [] : store._surfaceHomeRecent(roleId, candidates, proofs);
  const {memories, recall} = store._resolveRecallMemories({
    roleId,
    scope,
    taskId,
    inputId,
    query,
    maxHistoryChars,
    markRecall,
    recallLab,
    candidates,
    ranked,
    resolution,
    attempt,
  });
  const ordinaryPrivate = markRecall && scope.scene.kind === 'private' && scope.conversation.channel === 'desktop';
  const checkedCorrections = useCurrentCorrections ? memories : candidates.map(candidate => candidate.memory);
  const history = directHome
    ? []
    : store._collectContextHistory({
        roleId,
        room,
        scope,
        inputId,
        taskId,
        contact,
        maxHistoryChars,
        excludedHistoryActions,
        excluded:
          useCurrentCorrections || ordinaryPrivate
            ? correctedExchanges(store.db, scope, checkedCorrections, !useCurrentCorrections)
            : null,
        resolution,
        attempt,
        onSuppressed,
      });
  return {persona, memories, recall, history, homeRecent};
}

function buildHomeDayDigest(store, {roleId, room, scope, webSourceId, attempt}) {
  // A dated digest is private memory, not a global snapshot attached after proof collection.
  if (
    webSourceId ||
    scope.scene.kind !== 'private' ||
    scope.conversation.channel !== 'desktop' ||
    room !== 'desktop' ||
    !store.homeDayDigest
  )
    return [];
  return store.homeDayDigest(roleId, event => attempt(map => store.homeMemory(event, scope, map)?.content) || null);
}

export const contextBuildMethods = {
  buildContext(...args) {
    return this.withdrawalRead(() => this._buildContext(...args));
  },
  _collectContextHistory({
    roleId,
    room,
    scope,
    inputId,
    taskId,
    contact,
    maxHistoryChars,
    excluded,
    excludedHistoryActions,
    resolution,
    attempt,
    onSuppressed,
  }) {
    const history = [];
    let remaining = maxHistoryChars;
    const rows = contact
      ? historyBeforeTask(this.db, {roleId, room, taskId})
      : this.groups?.isGroupChannel(scope.conversation.channel)
        ? this.groups.history(roleId, room, inputId, taskId)
        : historyForTurn(this.db, {roleId, room, inputId, taskId, excludedHistoryActions});
    for (const m of rows) {
      if (remaining <= 0 || history.length >= 18) break;
      if (excluded?.has(m.id)) continue;
      const source = prepareRead(this.db, "SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(m.id);
      if (!source) {
        onSuppressed();
        continue;
      }
      const allowed = attempt(map => this._source(source.id, scope, map, resolution));
      if (allowed) {
        const content = allowed.body.slice(-Math.min(remaining, 1800));
        history.unshift({role: m.speaker === 'assistant' ? 'assistant' : 'user', content});
        remaining -= content.length;
      }
    }
    return history;
  },
  _assertContextTailProofs({
    roleId,
    scope,
    taskId,
    inputId,
    webSourceId,
    contact,
    requiredSources,
    requiredMemories,
    proofs,
    resolution,
  }) {
    for (const sourceId of requiredSources) this._source(sourceId, scope, proofs, resolution);
    for (const memoryId of requiredMemories) this._memory(memoryId, scope, proofs, resolution);
    if (proofs.size > MAX_PROOFS - 2) throw invalid();
    if (inputId) {
      const input = prepareRead(
        this.db,
        "SELECT id FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=?"
      ).get(inputId, roleId);
      if (!input) throw invalid();
      this._source(input.id, scope, proofs);
    } else if (
      !contact &&
      (!webSourceId ||
        !prepareRead(this.db, 'SELECT 1 FROM study_drafts WHERE task_id=? AND source_id=?').get(taskId, webSourceId))
    )
      throw invalid();
    const account = this._accountProof(scope.route);
    if (account) {
      if (account.role_id !== roleId) throw invalid();
      this._addProof(proofs, 'A:' + account.id, 1, digest(account));
    }
  },
  _persistScopedContext({id, roleId, scope, proofs, requestId}) {
    const dependencies = [...proofs.values()];
    this.db
      .prepare('INSERT INTO scoped_contexts VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        roleId,
        scope.conversation.id,
        scope.sceneId,
        scope.scene.version,
        scope.conversation.audience_json,
        scope.conversation.route_json,
        proofDigest(dependencies),
        'valid',
        null,
        Date.now()
      );
    for (const proof of dependencies)
      this.db
        .prepare('INSERT INTO context_sources VALUES(?,?,?,?)')
        .run(id, proof.source_key, proof.version, proof.fingerprint);
    if (requestId) this.db.prepare('INSERT INTO request_contexts VALUES(?,?,?)').run(requestId, id, roleId);
  },
  _buildContext(
    roleId,
    room,
    {
      inputId,
      inputOnly = false,
      requestId,
      taskId = null,
      route = null,
      maxHistoryChars = 10000,
      useCurrentCorrections = false,
      webSourceId = null,
      requiredSources = [],
      requiredMemories = [],
      ownerMemoryDecisions = false,
      markRecall = false,
      recallLab = null,
      excludedHistoryActions = [],
      excludedMemoryMethods = [],
    } = {}
  ) {
    return transaction(this.db, () => {
      const scope = assertConversationReady(this, roleId, room, route);
      if (inputOnly && (!inputId || scope.scene.kind !== 'private' || scope.conversation.channel !== 'desktop'))
        throw invalid();
      const contact =
        inputId === null && !webSourceId && taskId && this.assertContactTask?.(taskId, roleId, room) === true;
      if (!inputId && !webSourceId && !contact) throw invalid();
      const proofs = new Map(),
        resolution = new Set(),
        role = prepareRead(this.db, 'SELECT * FROM roles WHERE id=?').get(roleId),
        id = randomUUID();
      let suppressed = 0;
      const onSuppressed = () => {
        suppressed++;
      };
      const attempt = fn => {
        const candidate = new Map(proofs);
        try {
          const result = fn(candidate);
          if (candidate.size > MAX_PROOFS - 2) throw invalid();
          for (const [key, value] of candidate) proofs.set(key, value);
          return result;
        } catch {
          suppressed++;
          return null;
        }
      };
      const ownerDecisions =
        ownerMemoryDecisions && inputId && !webSourceId && !contact
          ? collectOwnerDecisions(this, {taskId, inputId, scope, id, proofs, resolution, onSuppressed})
          : undefined;
      let persona = '',
        recall = null,
        memories = [],
        history = [],
        homeRecent = [];
      if (webSourceId) {
        this._source(webSourceId, scope, proofs);
      } else if (!inputOnly) {
        ({persona, memories, recall, history, homeRecent} = assembleConversationContext(this, {
          roleId,
          room,
          scope,
          taskId,
          inputId,
          contact,
          maxHistoryChars,
          useCurrentCorrections,
          markRecall,
          recallLab,
          excludedHistoryActions,
          excludedMemoryMethods,
          proofs,
          resolution,
          attempt,
          onSuppressed,
        }));
      }
      this._assertContextTailProofs({
        roleId,
        scope,
        taskId,
        inputId,
        webSourceId,
        contact,
        requiredSources,
        requiredMemories,
        proofs,
        resolution,
      });
      const homeDays =
        inputOnly || recallLab?.homeActivity
          ? []
          : buildHomeDayDigest(this, {roleId, room, scope, webSourceId, attempt});
      this._persistScopedContext({id, roleId, scope, proofs, requestId});
      return {
        id,
        roleName: role.name,
        persona,
        history,
        memories,
        home: homeRecent,
        homeDays,
        recall,
        suppressed,
        ...(ownerDecisions ? {ownerDecisions} : {}),
        route: scope.route,
        scene: {name: scope.scene.name, kind: scope.scene.kind, worldId: scope.worldId},
      };
    });
  },
};
