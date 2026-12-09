import {prepareRead} from '../read-statement.mjs';
import {ownerMemoryDecisionProof} from '../owner-memory-decisions.mjs';
import {transaction} from '../role-models.mjs';
import {json, digest, invalid, proofDigest, sameProof, MAX_PROOFS, contextStamp} from './shared.mjs';

const MAX_CONTEXT_GRAPH = 10000;

function syncWithdrawalCache(store, cache) {
  const token = store.withdrawals?.activeReadToken;
  if (!token) return;
  store.withdrawalCacheTokens ??= new WeakMap();
  if (store.withdrawalCacheTokens.get(cache) !== token) {
    cache.clear();
    store.withdrawalCacheTokens.set(cache, token);
  }
}

function assertContextScopeMatches(scope, context) {
  if (
    !scope.verifiedAudience ||
    scope.sceneState !== 'active' ||
    scope.scene.version !== context.scene_version ||
    scope.conversation.audience_json !== context.audience_json ||
    scope.conversation.route_json !== context.route_json ||
    scope.audience.some(p => !scope.activeMembers.includes(p))
  )
    throw invalid();
}

function verifyParentContextProof(store, key, context, scope, checked, pending) {
  const parent = prepareRead(store.db, 'SELECT rowid AS sequence,* FROM scoped_contexts WHERE id=?').get(key.slice(2));
  const mismatch = key.startsWith('X:')
    ? parent?.scene_id !== context.scene_id ||
      parent?.audience_json !== context.audience_json ||
      !store.groups?.isGroupChannel(scope.conversation.channel)
    : parent?.role_id !== context.role_id || parent?.conversation_id !== context.conversation_id;
  if (!parent || parent.status !== 'valid' || parent.sequence >= context.sequence || mismatch) throw invalid();
  store._addProof(checked, key, parent.dependencies_hash, contextStamp(parent));
  pending.push(parent.id);
}

function verifySingleContextNode(store, currentId, sourceCache, pending, ownerProfileBox) {
  const context = prepareRead(store.db, 'SELECT rowid AS sequence,* FROM scoped_contexts WHERE id=?').get(currentId);
  if (!context || context.status !== 'valid') throw invalid();
  const conversation = prepareRead(store.db, 'SELECT * FROM conversations WHERE id=? AND role_id=?').get(
    context.conversation_id,
    context.role_id
  );
  if (!conversation) throw invalid();
  const scope = store.scope(context.role_id, conversation.room);
  assertContextScopeMatches(scope, context);
  const proofs = prepareRead(
    store.db,
    'SELECT source_key,version,fingerprint FROM context_sources WHERE context_id=? ORDER BY source_key'
  ).all(currentId);
  if (!proofs.length || proofs.length > MAX_PROOFS || proofDigest(proofs) !== context.dependencies_hash)
    throw invalid();
  const checked = new Map(),
    stored = new Map(proofs.map(proof => [proof.source_key, proof])),
    mode = {checkOnly: true, sourceCache};
  for (const proof of proofs) {
    store._verifyContextProof(proof, context, scope, checked, mode, pending, ownerProfileBox);
  }
  for (const [key, proof] of checked) if (!sameProof(stored.get(key), proof)) throw invalid();
  return {context, proofs};
}

export const contextVerifyMethods = {
  _accountProof(route) {
    if (route.kind !== 'qq-private') return null;
    const binding = this.db.prepare('SELECT * FROM channel_bindings WHERE id=?').get(route.accountId);
    if (binding && (binding.state !== 'active' || binding.self_id !== route.selfId)) throw invalid();
    const row = this.db.prepare('SELECT * FROM accounts WHERE id=?').get(binding?.active_account_id || route.accountId);
    if (
      !row ||
      (binding && row.role_id !== binding.role_id) ||
      !row.reply_enabled ||
      (row.self_id && row.self_id !== route.selfId) ||
      !json(row.owners).includes(route.userId)
    )
      throw invalid();
    return binding ? {id: binding.id, role_id: binding.role_id, binding, account: row} : row;
  },
  _ownerDecisionProof(taskId, scope, profile, context, proofs, trail) {
    const decision = ownerMemoryDecisionProof(this.db, scope, profile, taskId, context.id, context.sequence);
    if (!decision) throw invalid();
    for (const version of decision.activeMemoryVersions) this.withdrawals?.assertUsable('memory_version', version);
    // Live receipts keep the normal S/D dependencies, including all earlier contexts.
    for (const source of decision.sources) this._source(source, scope, proofs, trail);
    this._addProof(proofs, 'R:' + taskId, 1, decision.hash);
    return decision;
  },
  _validatedContext(...args) {
    return this.withdrawalRead(() => this._checkedContext(...args));
  },
  _verifyContextProof(proof, context, scope, checked, mode, pending, ownerProfileBox) {
    const key = proof.source_key;
    if (typeof key !== 'string' || key.length > 180 || !/^[SMADGEXR]:[A-Za-z0-9_-]+$/.test(key)) throw invalid();
    if (key.startsWith('S:')) this._source(key.slice(2), scope, checked, mode);
    else if (key.startsWith('M:')) this._memory(key.slice(2), scope, checked, mode);
    else if (key.startsWith('R:')) {
      ownerProfileBox.value ??= this.ownerDecisionProfile?.();
      this._ownerDecisionProof(key.slice(2), scope, ownerProfileBox.value, context, checked, mode);
    } else if (key.startsWith('A:')) {
      const account = this._accountProof(scope.route);
      if (!account || account.id !== key.slice(2) || account.role_id !== scope.roleId) throw invalid();
      this._addProof(checked, key, 1, digest(account));
    } else if (key.startsWith('E:')) this._groupProof(key.slice(2), scope, checked, mode);
    else if (key.startsWith('G:')) {
      const g = this.groups.shareEvidence(key.slice(2), scope);
      this._addProof(checked, key, g.version, g.fingerprint);
    } else {
      verifyParentContextProof(this, key, context, scope, checked, pending);
    }
    if (!sameProof(checked.get(key), proof)) throw invalid();
  },
  _checkedContext(id, cache = new Map()) {
    syncWithdrawalCache(this, cache);
    if (cache.has(id)) return cache.get(id);
    const pending = [id],
      seen = new Set(),
      verified = new Map(),
      sourceCache = new Map(),
      ownerProfileBox = {value: undefined};
    while (pending.length) {
      const currentId = pending.pop();
      if (seen.has(currentId) || cache.has(currentId)) continue;
      if (seen.size + cache.size >= MAX_CONTEXT_GRAPH) {
        // The cache can include other roots. Check this graph on its own at the limit.
        if (cache.size) return this._checkedContext(id);
        throw invalid();
      }
      seen.add(currentId);
      verified.set(currentId, verifySingleContextNode(this, currentId, sourceCache, pending, ownerProfileBox));
    }
    const root = verified.get(id);
    if (!root) throw invalid();
    for (const [key, value] of verified) cache.set(key, value);
    return root;
  },
  assertContext(id, {roleId, room, route} = {}) {
    try {
      const result = this._validatedContext(id),
        c = result.context,
        conversation = prepareRead(this.db, 'SELECT room FROM conversations WHERE id=?').get(c.conversation_id);
      if (
        (roleId && roleId !== c.role_id) ||
        (room && room !== conversation.room) ||
        (route && JSON.stringify(route) !== c.route_json)
      )
        throw invalid();
      return c;
    } catch {
      throw invalid();
    }
  },
  bindOutgoing(outgoingId, contextId, roleId) {
    return transaction(this.db, () => {
      const c = this.assertContext(contextId, {roleId}),
        route = json(c.route_json),
        out = this.db.prepare('SELECT * FROM outgoing WHERE id=?').get(outgoingId);
      if (
        !out ||
        !['qq-private', 'onebot-simulation'].includes(route.kind) ||
        out.account_id !== route.accountId ||
        out.room !== route.room
      )
        throw invalid();
      if (route.kind === 'onebot-simulation') {
        const task = this.groups?.runtime.task(outgoingId);
        if (!task || task.role_id !== roleId) throw invalid();
        this.groups.simulator?.assertTask(task);
        if (!this.groups.simulator) throw invalid();
      } else {
        const account = this._accountProof(route);
        if (account.role_id !== roleId) throw invalid();
      }
      this.db.prepare('INSERT INTO outgoing_contexts VALUES(?,?,?)').run(outgoingId, contextId, roleId);
    });
  },
};
