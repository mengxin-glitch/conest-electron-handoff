import {prepareRead} from './read-statement.mjs';
import {createHash} from 'node:crypto';
import {storyPlan, storyMeta, storyDecisionLabels} from './story-policy.mjs';
export const storyKeys = {
  head: id => 'story.head.v1:' + id,
  work: id => 'story.work.v1:' + id,
  run: id => 'story.run.v1:' + id,
  turn: id => 'story.turn.v1:' + id,
};
export const storyHash = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export const storySetting = (db, key) => {
  const row = prepareRead(db, 'SELECT value FROM settings WHERE key=?').get(key);
  return row ? JSON.parse(row.value) : null;
};
const invalid = () => Object.assign(new Error('这次创作的来源或记录需要核对，未继续使用。'), {code: 'STORY_EVIDENCE'});
export function readStoryWork(db, id) {
  const w = storySetting(db, storyKeys.work(id));
  if (
    !w ||
    w.format !== 1 ||
    w.authority !== 'private-story-v1' ||
    w.id !== id ||
    w.room !== 'desktop' ||
    typeof w.roleId !== 'string' ||
    typeof w.conversationId !== 'string' ||
    typeof w.sceneId !== 'string' ||
    !Number.isSafeInteger(w.version) ||
    w.version < 1 ||
    !Number.isSafeInteger(w.sceneVersion) ||
    w.sceneVersion < 1 ||
    !Number.isSafeInteger(w.draftCount) ||
    w.draftCount < 0 ||
    typeof w.userPaused !== 'boolean' ||
    typeof w.allowMemory !== 'boolean' ||
    typeof w.systemHold !== 'boolean' ||
    typeof w.profile !== 'string'
  )
    throw invalid();
  if (w.plan && JSON.stringify(storyPlan(w.plan)) !== JSON.stringify(w.plan)) throw invalid();
  return w;
}
export function storyTurnDigest(e) {
  const {memoryId, ...fixed} = e;
  return storyHash(fixed);
}
export function messageBinding(db, id) {
  const row = prepareRead(
    db,
    "SELECT m.*,s.id AS source_id,s.version AS source_version,s.body_hash FROM messages m JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id WHERE m.id=?"
  ).get(id);
  if (!row) throw invalid();
  return {messageId: id, sourceId: row.source_id, version: row.source_version, hash: row.body_hash};
}
function checkedMessage(db, binding, task, {input = false} = {}) {
  if (
    !binding ||
    typeof binding.messageId !== 'string' ||
    typeof binding.sourceId !== 'string' ||
    !Number.isSafeInteger(binding.version) ||
    typeof binding.hash !== 'string'
  )
    throw invalid();
  const row = prepareRead(
    db,
    "SELECT m.*,s.id AS source_id,s.body_hash,s.conversation_id FROM messages m JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id WHERE m.id=?"
  ).get(binding.messageId);
  if (
    !row ||
    row.role_id !== task.role_id ||
    row.room !== task.room ||
    row.conversation_id !== task.conversation_id ||
    row.source_id !== binding.sourceId ||
    storyHash(row.content) !== binding.hash ||
    row.body_hash !== binding.hash ||
    row.speaker !== (input ? 'user' : 'assistant')
  )
    throw invalid();
  if (input) {
    if (task.input_id !== row.id || row.source !== 'desktop') throw invalid();
  } else {
    const link = prepareRead(
      db,
      "SELECT 1 FROM task_messages t JOIN message_derivations d ON d.message_id=t.message_id WHERE t.message_id=? AND t.task_id=? AND t.phase='output' AND d.context_id=? AND d.role_id=?"
    ).get(row.id, task.id, task.context_id, task.role_id);
    if (!link) throw invalid();
  }
  return row;
}
export function storyReceipt(db, taskId) {
  const e = storySetting(db, storyKeys.turn(taskId)),
    task = prepareRead(db, 'SELECT * FROM runtime_tasks WHERE id=?').get(taskId);
  if (
    !e ||
    e.format !== 1 ||
    e.taskId !== taskId ||
    !task ||
    task.source !== 'desktop' ||
    task.room !== 'desktop' ||
    task.state !== 'completed' ||
    task.model_state !== 'completed' ||
    task.role_id !== e.roleId ||
    task.conversation_id !== e.conversationId ||
    task.scene_id !== e.sceneId ||
    task.root_id !== e.rootId ||
    task.context_id !== e.contextId ||
    task.config_id !== e.configId ||
    storyHash(task.input_json) !== e.taskHash
  )
    throw invalid();
  const input = JSON.parse(task.input_json);
  if (
    input.action !== 'story_turn' ||
    input.maintenance !== true ||
    input.story?.id !== e.storyId ||
    input.messageId !== task.input_id
  )
    throw invalid();
  const request = prepareRead(
    db,
    "SELECT r.id FROM task_attempts a JOIN model_requests r ON r.id=a.request_id JOIN request_contexts c ON c.request_id=r.id WHERE a.task_id=? AND a.kind='model' AND a.state='succeeded' AND r.status='completed' AND r.role_id=? AND r.config_id=? AND a.context_id=? AND c.context_id=?"
  ).get(taskId, e.roleId, e.configId, e.contextId, e.contextId);
  if (!request || request.id !== e.requestId) throw invalid();
  const w = readStoryWork(db, e.storyId);
  if (w.roleId !== e.roleId || w.conversationId !== e.conversationId || w.sceneId !== e.sceneId) throw invalid();
  if (
    !Object.hasOwn(storyDecisionLabels, e.fields?.decision) ||
    typeof e.fields?.reason !== 'string' ||
    typeof e.fields?.remember !== 'boolean' ||
    typeof e.memoryAllowed !== 'boolean' ||
    !Number.isSafeInteger(e.draftCountAfter) ||
    typeof e.actorName !== 'string' ||
    !e.actorName ||
    e.actorName.length > 120
  )
    throw invalid();
  if (e.fields.plan) storyPlan(e.fields.plan);
  if (e.planAfter) storyPlan(e.planAfter);
  const user = checkedMessage(db, e.input, task, {input: true}),
    reply = checkedMessage(db, e.reply, task);
  if (reply.source !== 'story-reply' || !reply.content.endsWith('\n\n' + storyMeta(e.fields, e.planAfter)))
    throw invalid();
  let draft = null;
  if (e.draft) {
    draft = checkedMessage(db, e.draft, task);
    if (
      draft.source !== 'story-draft' ||
      e.draft.number !== e.draftCountAfter ||
      !draft.content.startsWith('《' + e.planAfter?.title + '》 · 第' + e.draft.number + '稿（虚构作品）\n\n')
    )
      throw invalid();
  }
  return {event: e, task, work: w, user, reply, draft, bindings: [e.input, e.reply, ...(e.draft ? [e.draft] : [])]};
}
export function storyProgressEvidence(db, taskId) {
  const r = storyReceipt(db, taskId),
    e = r.event;
  if (!e.fields.remember || !e.memoryAllowed || e.fields.decision === 'unchanged') throw invalid();
  const choice = storyDecisionLabels[e.fields.decision],
    title = e.planAfter?.title || '未定题的故事';
  return {
    trusted: true,
    id: 'story:' + e.taskId,
    action: '共同写作中表达「' + choice + '」' + (e.draft ? '并保存第' + e.draft.number + '稿' : '（本次无新稿）'),
    actor: e.actorName,
    target: '《' + title + '》（虚构作品）',
    state: 'succeeded',
    roleId: e.roleId,
    room: 'desktop',
    taskId: e.taskId,
    storyId: e.storyId,
    receiptHash: storyTurnDigest(e),
    bindings: r.bindings,
    created: e.created,
  };
}
