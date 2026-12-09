import {storyHash, messageBinding} from './story-evidence.mjs';
import {candidateMessage} from './memory-candidate-policy.mjs';
export {messageBinding};
export const candidateKey = (id, format = 1) => 'memory.candidate.v' + format + ':' + id;
export const candidateAuthority = format =>
  format === 2 ? 'role-public-choice-candidate-v2' : 'user-turn-memory-candidate-v1';
export const candidateOrigin = r => (r.format === 2 ? r.answer : r.input);
export const PUBLIC_CHOICE_SOURCE = 'role_choice_proposal';
export const candidateHash = storyHash;
const invalid = () =>
  Object.assign(Error('记忆提议的任务、原话或来源需要重新核对。'), {code: 'MEMORY_CANDIDATE_EVIDENCE'});
export function candidateRecord(db, id) {
  const rows = db
    .prepare('SELECT key,value FROM settings WHERE key IN (?,?)')
    .all(candidateKey(id), candidateKey(id, 2));
  let r;
  try {
    r = rows.length === 1 && JSON.parse(rows[0].value);
  } catch {
    throw invalid();
  }
  if (
    !r ||
    ![1, 2].includes(r.format) ||
    rows[0].key !== candidateKey(id, r.format) ||
    r.authority !== candidateAuthority(r.format) ||
    r.id !== id ||
    r.taskId !== id ||
    r.room !== 'desktop' ||
    typeof r.roleId !== 'string' ||
    typeof r.conversationId !== 'string' ||
    typeof r.sceneId !== 'string' ||
    !Number.isSafeInteger(r.sceneVersion) ||
    !Number.isSafeInteger(r.version) ||
    r.version < 1 ||
    !['requesting', 'pending', 'none', 'invalid', 'accepted', 'rejected'].includes(r.status)
  )
    throw invalid();
  return r;
}
export function candidateReviewHash(r) {
  const binding = {
    id: r.id,
    roleId: r.roleId,
    conversationId: r.conversationId,
    sceneId: r.sceneId,
    sceneVersion: r.sceneVersion,
    taskHash: r.taskHash,
    profile: r.profile,
    requestId: r.requestId,
    contextId: r.contextId,
    input: r.input,
    answer: r.answer,
    proposal: r.proposal,
    content: r.content,
    reason: r.reason,
    proposedBy: r.proposedBy,
  };
  return candidateHash(r.format === 2 ? {format: r.format, authority: r.authority, ...binding} : binding);
}
function checkedMessage(db, binding, t, speaker, source) {
  if (!binding || typeof binding.messageId !== 'string' || !Number.isSafeInteger(binding.version)) throw invalid();
  const m = db
    .prepare(
      "SELECT m.*,s.id AS source_id,s.role_id AS source_role,s.conversation_id,s.version AS source_version,s.body_hash FROM messages m JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id WHERE m.id=?"
    )
    .get(binding.messageId);
  if (
    !m ||
    m.role_id !== t.role_id ||
    m.source_role !== t.role_id ||
    m.room !== t.room ||
    m.conversation_id !== t.conversation_id ||
    m.speaker !== speaker ||
    m.source !== source ||
    m.source_id !== binding.sourceId ||
    candidateHash(m.content) !== binding.hash
  )
    throw invalid();
  if (m.source_version !== binding.version || m.body_hash !== binding.hash) throw invalid();
  if (speaker === 'assistant') {
    const link = db.prepare('SELECT * FROM task_messages WHERE message_id=? AND task_id=?').get(m.id, t.id);
    if (!link || link.phase !== 'output') throw invalid();
  }
  if (
    speaker === 'assistant' &&
    !db
      .prepare('SELECT 1 FROM message_derivations WHERE message_id=? AND context_id=? AND role_id=?')
      .get(m.id, t.context_id, t.role_id)
  )
    throw invalid();
  return m;
}
export function checkedCandidateAnswer(db, r, t) {
  if (t.context_id !== r.contextId || t.model_state !== 'completed') throw invalid();
  return checkedMessage(db, r.answer, t, 'assistant', 'desktop');
}
function checkedChoiceSource(db, r) {
  const source = db
    .prepare('SELECT * FROM content_sources WHERE id=? AND kind=? AND ref_id=? AND role_id=? AND conversation_id=?')
    .get(r.proposal?.sourceId || null, PUBLIC_CHOICE_SOURCE, r.taskId, r.roleId, r.conversationId);
  if (
    !source ||
    source.version !== r.proposal.version ||
    source.body_hash !== r.proposal.hash ||
    source.body !== r.content ||
    candidateHash(source.body) !== r.proposal.hash ||
    JSON.parse(source.metadata_json).speaker !== r.proposedBy
  )
    throw invalid();
  return source;
}
export function completedCandidate(db, id) {
  const r = candidateRecord(db, id),
    t = db.prepare('SELECT * FROM runtime_tasks WHERE id=?').get(id);
  if (
    !t ||
    t.state !== 'completed' ||
    t.model_state !== 'completed' ||
    t.source !== 'desktop' ||
    t.role_id !== r.roleId ||
    t.room !== r.room ||
    t.conversation_id !== r.conversationId ||
    t.scene_id !== r.sceneId ||
    t.config_id !== r.configId ||
    t.root_id !== r.rootId ||
    t.context_id !== r.contextId ||
    candidateHash(t.input_json) !== r.taskHash ||
    !['pending', 'accepted', 'rejected'].includes(r.status)
  )
    throw invalid();
  const input = JSON.parse(t.input_json);
  if (
    input.action !== 'chat_memory_candidate' ||
    input.maintenance !== true ||
    input.memoryCandidate?.format !== r.format ||
    input.messageId !== t.input_id ||
    input.images?.length
  )
    throw invalid();
  const request = db
    .prepare(
      "SELECT a.request_id FROM task_attempts a JOIN model_requests m ON m.id=a.request_id JOIN request_contexts c ON c.request_id=m.id WHERE a.task_id=? AND a.kind='model' AND a.state='succeeded' AND a.context_id=? AND m.status='completed' AND m.role_id=? AND m.config_id=? AND c.context_id=?"
    )
    .get(id, r.contextId, r.roleId, r.configId, r.contextId);
  if (!request || request.request_id !== r.requestId) throw invalid();
  const original = checkedMessage(db, r.input, t, 'user', 'desktop'),
    answer = checkedCandidateAnswer(db, r, t);
  const proposal =
    r.format === 2 ? checkedChoiceSource(db, r) : checkedMessage(db, r.proposal, t, 'assistant', 'memory-proposal');
  const content = r.format === 2 ? answer.content : original.content;
  if (
    original.id !== t.input_id ||
    input.text !== original.content ||
    r.content !== content ||
    [...content].length > 600 ||
    typeof r.reason !== 'string' ||
    !r.reason ||
    [...r.reason].length > 240 ||
    r.proposedBy !== 'role:' + r.roleId ||
    (r.format === 1 && proposal.content !== candidateMessage(r)) ||
    r.reviewHash !== candidateReviewHash(r)
  )
    throw invalid();
  const proof = db
    .prepare('SELECT version FROM context_sources WHERE context_id=? AND source_key=?')
    .get(r.contextId, 'S:' + r.input.sourceId);
  if (!proof || proof.version !== String(r.input.version)) throw invalid();
  return {record: r, task: t, original, answer, proposal};
}
export function proposalClaim(r) {
  if (r.format === 2)
    return {
      format: 2,
      id: r.id,
      proposedBy: r.proposedBy,
      acceptedBy: 'human:local-owner',
      acceptedAt: r.approval.at,
      sourceMessageId: r.answer.messageId,
      sourceId: r.answer.sourceId,
      proposalSourceId: r.proposal.sourceId,
      reviewHash: r.reviewHash,
    };
  return {
    id: r.id,
    proposedBy: r.proposedBy,
    acceptedBy: 'human:local-owner',
    acceptedAt: r.approval.at,
    sourceMessageId: r.input.messageId,
    sourceId: r.input.sourceId,
    proposalMessageId: r.proposal.messageId,
    reviewHash: r.reviewHash,
  };
}
export function acceptedCandidate(db, id, memoryId) {
  const result = completedCandidate(db, id),
    r = result.record;
  if (
    r.status !== 'accepted' ||
    r.memoryId !== memoryId ||
    r.approval?.actor !== 'human:local-owner' ||
    r.approval?.decision !== 'accepted' ||
    r.approval?.reviewHash !== r.reviewHash ||
    !Number.isSafeInteger(r.approval?.at)
  )
    throw invalid();
  return result;
}
