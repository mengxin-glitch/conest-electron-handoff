import {candidateHash, candidateRecord, candidateReviewHash} from './memory-candidate-evidence.mjs';
import {localDesktopReply} from './quiet-reply.mjs';

const key = (conversationId, suffix) => `memory.owner-decision.v1:${conversationId}:${suffix}`;
const invalid = () => new Error('本机记忆决定的任务、来源或范围已变化');
const settings = (db, name) => {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(name);
  return row ? JSON.parse(row.value) : null;
};
const binding = (scope, profile) => ({
  roleId: scope.roleId,
  conversationId: scope.conversation.id,
  sceneId: scope.sceneId,
  sceneVersion: scope.scene.version,
  audience: scope.conversation.audience_json,
  route: scope.conversation.route_json,
  profile,
});
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function privateDesktop(scope) {
  return (
    scope.conversation.room === 'desktop' &&
    scope.conversation.channel === 'desktop' &&
    scope.scene.kind === 'private' &&
    scope.sceneState === 'active' &&
    scope.verifiedAudience &&
    scope.audience.every(member => scope.activeMembers.includes(member))
  );
}

export function recordOwnerMemoryDecision(store, scope, profile, proposal) {
  if (!store.db.isTransaction || !privateDesktop(scope)) throw invalid();
  const conversationId = scope.conversation.id;
  const sequence = store.setting(key(conversationId, 'latest'), 0) + 1;
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw invalid();
  const head = proposal.memoryId && memoryHead(store.db, scope, proposal.memoryId);
  if (proposal.status === 'accepted' && (!head || head.number !== 1 || head.status !== 'active')) throw invalid();
  const receipt = {
    sequence,
    scope: binding(scope, profile),
    proposalId: proposal.id,
    proposalVersion: proposal.version,
    reviewHash: proposal.reviewHash,
    approval: proposal.approval,
    memoryId: proposal.memoryId || null,
    initialVersion: head?.id || null,
  };
  store.setSetting(key(conversationId, sequence), receipt);
  store.setSetting(key(conversationId, 'latest'), sequence);
}

// The caller creates the user message and task in this same transaction.
function allocateOwnerMemoryDecisions(store, scope, profile) {
  if (!store.db.isTransaction) throw invalid();
  if (!privateDesktop(scope)) return [];
  const conversationId = scope.conversation.id;
  const latest = store.setting(key(conversationId, 'latest'), 0);
  const assigned = store.setting(key(conversationId, 'assigned'), 0);
  if (!Number.isSafeInteger(latest) || !Number.isSafeInteger(assigned) || assigned < 0 || latest < assigned)
    throw invalid();
  if (latest === assigned) return [];
  const selected = [];
  for (let sequence = Math.max(assigned + 1, latest - 2); sequence <= latest; sequence++) {
    const receipt = store.setting(key(conversationId, sequence), null);
    if (receipt?.sequence === sequence && same(receipt.scope, binding(scope, profile))) {
      selected.push({sequence, hash: candidateHash(receipt)});
    }
  }
  store.setSetting(key(conversationId, 'assigned'), latest);
  return selected;
}

export function attachOwnerMemoryDecisions(studio, input, {roleId, room, source, existingId}) {
  if (input.action || source !== 'desktop' || room !== 'desktop' || existingId || !studio.story.ordinary()) return;
  if (localDesktopReply({...input, source, room})) return;
  const scope = studio.db.memory.scope(roleId, room);
  const decisions = allocateOwnerMemoryDecisions(studio.db, scope, studio.story.identity());
  if (decisions.length) Object.assign(input, {ownerMemoryDecisions: decisions, maintenance: true});
}

function memoryHead(db, scope, id) {
  return db
    .prepare(
      `SELECT v.id,v.number,v.status,m.status AS record_status
    FROM memories m JOIN memory_heads h ON h.memory_id=m.id
    JOIN memory_versions v ON v.id=h.version_id AND v.memory_id=m.id
    WHERE m.id=? AND m.role_id=? AND m.room=? AND v.scene_id=? AND v.audience_json=?`
    )
    .get(id, scope.roleId, scope.conversation.room, scope.sceneId, scope.conversation.audience_json);
}

function decisionEvidence(db, scope, profile, slot, taskOrder, contextSequence) {
  const receipt = settings(db, key(scope.conversation.id, slot.sequence));
  if (
    !receipt ||
    receipt.sequence !== slot.sequence ||
    candidateHash(receipt) !== slot.hash ||
    !same(receipt.scope, binding(scope, profile))
  )
    throw invalid();
  const proposal = candidateRecord(db, receipt.proposalId);
  const origin = db
    .prepare(
      `SELECT t.*,o.sequence,c.rowid AS context_sequence,c.status AS context_status,c.dependencies_hash
    FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id
    JOIN scoped_contexts c ON c.id=t.context_id AND c.role_id=t.role_id AND c.conversation_id=t.conversation_id
    WHERE t.id=? AND t.role_id=? AND t.conversation_id=? AND t.scene_id=? AND t.room='desktop'
      AND t.source='desktop' AND t.state='completed' AND t.model_state='completed'
      AND c.scene_id=t.scene_id AND c.scene_version=? AND c.audience_json=? AND c.route_json=?`
    )
    .get(
      proposal.taskId,
      scope.roleId,
      scope.conversation.id,
      scope.sceneId,
      scope.scene.version,
      scope.conversation.audience_json,
      scope.conversation.route_json
    );
  if (
    !origin ||
    origin.sequence >= taskOrder ||
    origin.context_sequence >= contextSequence ||
    origin.context_id !== proposal.contextId ||
    candidateHash(origin.input_json) !== proposal.taskHash ||
    proposal.roleId !== scope.roleId ||
    proposal.conversationId !== scope.conversation.id ||
    proposal.sceneId !== scope.sceneId ||
    proposal.sceneVersion !== scope.scene.version ||
    proposal.profile !== profile ||
    proposal.version !== receipt.proposalVersion ||
    proposal.reviewHash !== receipt.reviewHash ||
    proposal.reviewHash !== candidateReviewHash(proposal) ||
    !same(proposal.approval, receipt.approval) ||
    proposal.approval?.actor !== 'human:local-owner' ||
    proposal.approval.reviewHash !== receipt.reviewHash ||
    !Number.isSafeInteger(proposal.approval.at) ||
    !['accepted', 'rejected'].includes(proposal.status) ||
    proposal.approval.decision !== proposal.status ||
    (proposal.memoryId || null) !== receipt.memoryId
  )
    throw invalid();

  // This proves the owner's decision, even if the adopted wording was later retired.
  // Memory usability still comes exclusively from the normal scoped memory check.
  const readSource = db.prepare(`SELECT status,version,body_hash FROM content_sources
    WHERE id=? AND ref_id=? AND kind='message' AND role_id=? AND conversation_id=?`);
  const bindings = [proposal.input, proposal.answer, proposal.proposal];
  const sources = bindings.map(
    ref => readSource.get(ref.sourceId, ref.messageId, scope.roleId, scope.conversation.id) || null
  );
  const unchanged = sources.every((source, i) => {
    const ref = bindings[i];
    return source?.status === 'active' && source.version === ref.version && source.body_hash === ref.hash;
  });
  const head = receipt.memoryId ? memoryHead(db, scope, receipt.memoryId) || null : null;
  const withdrawn =
    proposal.status === 'accepted' && head?.status === 'retracted' && head.record_status === 'retracted';
  if (!withdrawn && (!unchanged || origin.context_status !== 'valid')) throw invalid();
  let state = '无采纳记忆';
  if (proposal.status === 'accepted') {
    state = '当前状态未核对';
    if (withdrawn) state = '已撤回';
    else if (head?.status === 'active' && head.record_status === 'active') {
      if (head.id !== receipt.initialVersion && head.number > 1) state = '已更正，可用内容以本轮获准资料为准';
      else if (head.id === receipt.initialVersion) state = '原版已保存，可用内容以本轮获准资料为准';
    }
  }
  return {
    item: {
      提议标识: proposal.id,
      决定: proposal.status === 'accepted' ? '采纳' : '拒绝',
      决定时间: new Date(proposal.approval.at).toISOString(),
      当前记忆状态: state,
    },
    evidence: [slot.hash, origin.context_id, origin.context_status, origin.dependencies_hash, sources, head],
    sources: withdrawn ? [] : bindings.map(ref => ref.sourceId),
    activeMemoryVersion: head?.status === 'active' && head.record_status === 'active' ? head.id : null,
  };
}

export function ownerMemoryDecisionProof(db, scope, profile, taskId, contextId, contextSequence = Infinity) {
  if (!privateDesktop(scope) || !profile) throw invalid();
  const task = db
    .prepare(
      `SELECT t.*,o.sequence FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id
    JOIN task_messages l ON l.task_id=t.id AND l.message_id=t.input_id AND l.phase='input'
    JOIN messages m ON m.id=t.input_id AND m.role_id=t.role_id AND m.room=t.room
    WHERE t.id=? AND t.role_id=? AND t.conversation_id=? AND t.scene_id=? AND t.route_json=?
      AND t.source='desktop' AND t.room='desktop' AND t.parent_id IS NULL AND t.event_id IS NULL
      AND m.speaker='user' AND m.source='desktop'`
    )
    .get(taskId, scope.roleId, scope.conversation.id, scope.sceneId, scope.conversation.route_json);
  if (!task) throw invalid();
  const input = JSON.parse(task.input_json);
  const slots = input.ownerMemoryDecisions;
  if (!slots) return null;
  if (
    input.action ||
    input.maintenance !== true ||
    input.messageId !== task.input_id ||
    !Array.isArray(slots) ||
    slots.length < 1 ||
    slots.length > 3 ||
    slots.some(
      (slot, i) =>
        !Number.isSafeInteger(slot?.sequence) ||
        slot.sequence < 1 ||
        !/^[a-f0-9]{64}$/.test(slot.hash) ||
        (i && slot.sequence <= slots[i - 1].sequence)
    )
  )
    throw invalid();
  const receipts = slots.map(slot => decisionEvidence(db, scope, profile, slot, task.sequence, contextSequence));
  return {
    inputId: task.input_id,
    items: receipts.map(receipt => receipt.item),
    sources: [...new Set(receipts.flatMap(receipt => receipt.sources))],
    activeMemoryVersions: receipts.map(receipt => receipt.activeMemoryVersion).filter(Boolean),
    hash: candidateHash([
      contextId,
      taskId,
      task.input_json,
      binding(scope, profile),
      receipts.map(receipt => receipt.evidence),
    ]),
  };
}

// A selection in task input is only a plan. Bind the saved reply to a
// completed request that actually had an R proof in its submitted context.
export function readProvidedOwnerMemoryDecisions(store, scope, messages, sourceAccess) {
  if (!privateDesktop(scope)) return [];
  const db = store.db;
  const find = db.prepare(`SELECT t.id AS task_id,t.context_id,rp.version,rp.fingerprint
    FROM task_messages output
    JOIN runtime_tasks t ON t.id=output.task_id
    JOIN message_derivations d ON d.message_id=output.message_id AND d.context_id=t.context_id AND d.role_id=t.role_id
    JOIN context_sources rp ON rp.context_id=d.context_id AND rp.source_key='R:'||t.id
    JOIN task_attempts a ON a.task_id=t.id AND a.context_id=d.context_id
    JOIN model_requests r ON r.id=a.request_id AND r.role_id=t.role_id AND r.room=t.room AND r.config_id=t.config_id
    JOIN request_contexts rc ON rc.request_id=r.id AND rc.context_id=d.context_id AND rc.role_id=t.role_id
    WHERE output.message_id=? AND output.phase='output' AND t.role_id=? AND t.conversation_id=?
      AND t.scene_id=? AND t.route_json=? AND t.room='desktop' AND t.source='desktop'
      AND t.state='completed' AND t.model_state='completed' AND a.kind='model' AND a.state='succeeded'
      AND json_extract(a.evidence_json,'$.external')='response_received'
      AND json_extract(a.evidence_json,'$.local')='adopted'
      AND r.source='desktop' AND r.status='completed' AND r.usage_id IS NOT NULL AND r.ended IS NOT NULL
    LIMIT 2`);
  const linked = [];
  for (const message of messages) {
    if (
      message.role_id !== scope.roleId ||
      message.room !== 'desktop' ||
      message.speaker !== 'assistant' ||
      message.source !== 'desktop'
    )
      continue;
    const rows = find.all(
      message.id,
      scope.roleId,
      scope.conversation.id,
      scope.sceneId,
      scope.conversation.route_json
    );
    if (rows.length === 1) linked.push({message, row: rows[0]});
  }
  if (!linked.length) return [];
  const unavailable = messageId => ({messageId, status: 'unavailable'});
  try {
    return store.memory.withdrawalRead(() => {
      const cache = new Map(),
        {profile, originalAvailable} = sourceAccess();
      return linked.map(({message, row}) => {
        if (message.recallState !== 'available') return unavailable(message.id);
        try {
          const {context} = store.memory._validatedContext(row.context_id, cache);
          const proof = ownerMemoryDecisionProof(db, scope, profile, row.task_id, context.id, context.sequence);
          if (!proof || row.version !== '1' || row.fingerprint !== proof.hash) return unavailable(message.id);
          return {
            messageId: message.id,
            status: 'provided',
            items: proof.items.map(item => ({
              proposalId: item.提议标识,
              decision: item.决定 === '采纳' ? 'accepted' : 'rejected',
              at: Date.parse(item.决定时间),
              originalAvailable: originalAvailable(item.提议标识),
            })),
          };
        } catch {
          return unavailable(message.id);
        }
      });
    });
  } catch {
    return linked.map(({message}) => unavailable(message.id));
  }
}
