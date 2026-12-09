import {createHash} from 'node:crypto';

export const repairHash = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export const REPAIR_REASON = 'MR2_ORDER_REPAIR';
export const REPAIR_TABLE_COLUMNS = {
  turn_repair_batches: [
    'id',
    'format',
    'library_id',
    'plan_json',
    'plan_hash',
    'review_hash',
    'approved_by',
    'approved_at',
    'backup_id',
    'backup_directory',
  ],
  turn_input_corrections: [
    'message_id',
    'batch_id',
    'retry_task_id',
    'original_task_id',
    'message_sequence',
    'evidence_json',
    'evidence_hash',
  ],
};
const immutable =
  table => `CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'turn repair is immutable');END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'turn repair audit cannot be deleted');END;`;
export const REPAIR_SCHEMA_SQL = `
CREATE TABLE turn_repair_batches(id TEXT PRIMARY KEY NOT NULL,format INTEGER NOT NULL CHECK(format=1),library_id TEXT NOT NULL,plan_json TEXT NOT NULL,plan_hash TEXT NOT NULL CHECK(length(plan_hash)=64),review_hash TEXT NOT NULL CHECK(length(review_hash)=64),approved_by TEXT NOT NULL CHECK(approved_by='human:local-owner'),approved_at INTEGER NOT NULL,backup_id TEXT NOT NULL,backup_directory TEXT NOT NULL) WITHOUT ROWID;
CREATE TRIGGER turn_repair_batches_no_replace BEFORE INSERT ON turn_repair_batches WHEN EXISTS(SELECT 1 FROM turn_repair_batches WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'repair batch already exists');END;
CREATE TABLE turn_input_corrections(message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id),batch_id TEXT NOT NULL REFERENCES turn_repair_batches(id),retry_task_id TEXT NOT NULL REFERENCES runtime_tasks(id),original_task_id TEXT NOT NULL REFERENCES runtime_tasks(id),message_sequence INTEGER NOT NULL REFERENCES runtime_order(sequence),evidence_json TEXT NOT NULL,evidence_hash TEXT NOT NULL CHECK(length(evidence_hash)=64)) WITHOUT ROWID;
CREATE TRIGGER turn_input_corrections_no_replace BEFORE INSERT ON turn_input_corrections WHEN EXISTS(SELECT 1 FROM turn_input_corrections WHERE message_id=NEW.message_id) OR NOT EXISTS(SELECT 1 FROM task_messages m JOIN runtime_tasks t ON t.id=m.task_id JOIN runtime_order o ON o.message_id=m.message_id WHERE m.message_id=NEW.message_id AND m.phase='input' AND t.source='retry_send' AND t.id=NEW.retry_task_id AND o.sequence=NEW.message_sequence AND o.kind='message') BEGIN SELECT RAISE(ABORT,'repair input evidence does not match');END;
${immutable('turn_repair_batches')}
${immutable('turn_input_corrections')}`;
export function migrateTurnRepairRegistry(db) {
  return {
    tables: Object.fromEntries(Object.keys(REPAIR_TABLE_COLUMNS).map(t => [t, db.prepare('SELECT * FROM ' + t).all()])),
    settingsAdded: [],
  };
}
export const repairTablesAvailable = db =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turn_input_corrections'").get();
export function repairLibraryId(db) {
  const value = db.prepare("SELECT value FROM settings WHERE key='p1b.libraryIdentity'").get();
  try {
    return value ? JSON.parse(value.value) : null;
  } catch {
    return null;
  }
}
function rawTurnIssues(db, {roleId = null, room = null} = {}) {
  return db
    .prepare(
      "SELECT tm.message_id AS messageId,tm.task_id AS retryTaskId,t.role_id AS roleId,t.room,t.scene_id AS sceneId,t.parent_id AS parentTaskId FROM runtime_tasks t JOIN task_messages tm ON tm.message_id=t.input_id AND tm.task_id=t.id WHERE t.source='retry_send' AND (? IS NULL OR t.role_id=?) AND (? IS NULL OR t.room=?) ORDER BY tm.message_id"
    )
    .all(roleId, roleId, room, room);
}
const bad = reason => {
  throw Object.assign(Error(reason), {code: 'TURN_REPAIR_UNPROVEN'});
};
const taskIdentity = t =>
  Object.fromEntries(
    [
      'id',
      'root_id',
      'parent_id',
      'event_id',
      'role_id',
      'conversation_id',
      'scene_id',
      'room',
      'source',
      'config_id',
      'route_json',
      'input_id',
      'context_id',
    ]
      .map(k => [k, t[k]])
      .concat([['input_hash', repairHash(t.input_json)]])
  );

function verifyLegacyMessageAndBinding(db, issue) {
  const message = db.prepare('SELECT * FROM messages WHERE id=?').get(issue.messageId);
  const binding = db.prepare('SELECT * FROM task_messages WHERE message_id=?').get(issue.messageId);
  const order = db.prepare('SELECT * FROM runtime_order WHERE message_id=?').get(issue.messageId);
  const first = db.prepare('SELECT * FROM runtime_tasks WHERE id=?').get(issue.retryTaskId);
  const validMessage = message && message.speaker === 'user' && message.source === 'qq';
  const validBinding = binding && binding.phase === 'input' && binding.task_id === issue.retryTaskId;
  const validOrder = order && order.kind === 'message';
  const validFirst =
    first &&
    first.source === 'retry_send' &&
    first.input_id === message?.id &&
    first.role_id === message?.role_id &&
    first.room === message?.room;
  if (!validMessage || !validBinding || !validOrder || !validFirst) bad('旧输入、原消息顺序或重发关联无法核对');
  return {message, binding, order, first};
}

function verifyLegacyAnchorScope(db, message, first) {
  const conversation = db.prepare('SELECT * FROM conversations WHERE id=?').get(first.conversation_id);
  const sameScope =
    conversation &&
    conversation.role_id === message.role_id &&
    conversation.room === message.room &&
    conversation.scene_id === first.scene_id;
  if (!sameScope) bad('会话归属无法核对');
  const sources = db
    .prepare(
      "SELECT id,role_id,conversation_id,ref_id,body_hash FROM content_sources WHERE kind='message' AND ref_id=?"
    )
    .all(message.id);
  const source = sources.length === 1 ? sources[0] : null;
  const validSource =
    source &&
    source.role_id === message.role_id &&
    source.conversation_id === first.conversation_id &&
    source.body_hash === repairHash(message.content);
  if (!validSource) bad('保留消息与其来源记录不一致');
  const route = JSON.parse(first.route_json);
  if (route.kind !== 'qq-private' || route.room !== message.room) bad('本轮只修正已识别的旧QQ私聊输入关联');
  return {source, route};
}

const CHAIN_SCOPE_KEYS = ['role_id', 'room', 'conversation_id', 'scene_id', 'root_id', 'input_id', 'route_json'];
const RELATED_SCOPE_KEYS = ['root_id', 'role_id', 'room', 'conversation_id', 'scene_id'];

function traceLegacyRetryChain(db, first, message, order) {
  const chain = [];
  const links = [];
  const visited = new Set();
  let current = first;
  let childSequence = Infinity;
  while (current) {
    if (visited.has(current.id) || visited.size >= 32) bad('原任务链存在循环或超出核对范围');
    visited.add(current.id);
    if (JSON.parse(current.input_json).messageId !== message.id) bad('任务正文记录与原输入不符');
    if (CHAIN_SCOPE_KEYS.some(k => current[k] !== first[k])) bad('原任务链跨越了角色、会话或触发根');
    const position = db.prepare('SELECT * FROM runtime_order WHERE task_id=?').get(current.id);
    if (!position || position.sequence >= childSequence || position.sequence <= order.sequence)
      bad('原任务的持久顺序无法核对');
    childSequence = position.sequence;
    chain.push({task: taskIdentity(current), order: position});
    if (current.source !== 'retry_send') break;
    if (!current.parent_id || position.kind !== 'task') bad('重发任务缺少可信父任务');
    const parts = db
      .prepare(
        'SELECT l.parent_part_id,l.child_task_id,p.task_id AS parent_task_id,p.context_id,p.payload_hash FROM retry_links l JOIN outbox_parts p ON p.id=l.parent_part_id WHERE l.child_task_id=? ORDER BY l.parent_part_id'
      )
      .all(current.id);
    if (!parts.length || parts.some(p => p.parent_task_id !== current.parent_id)) bad('人工新尝试的原发送部分无法核对');
    links.push(...parts);
    current = db.prepare('SELECT * FROM runtime_tasks WHERE id=?').get(current.parent_id);
  }
  const isLegacyOrigin =
    current && current.source === 'qq' && current.parent_id === null && chain.at(-1).order.kind === 'legacy_task';
  if (!isLegacyOrigin) bad('不能证明原输入来自升级前的原任务');
  return {original: current, chain, links};
}

function verifyRetryBranchStep(db, related, child) {
  const parent = related.find(t => t.id === child.parent_id);
  const po = parent && db.prepare('SELECT sequence FROM runtime_order WHERE task_id=?').get(parent.id);
  const co = db.prepare('SELECT sequence,kind FROM runtime_order WHERE task_id=?').get(child.id);
  const edges = db
    .prepare('SELECT p.task_id FROM retry_links l JOIN outbox_parts p ON p.id=l.parent_part_id WHERE l.child_task_id=?')
    .all(child.id);
  const validStep = parent && po && co && co.kind === 'task' && po.sequence < co.sequence && edges.length > 0;
  if (!validStep || edges.some(e => e.task_id !== parent.id)) bad('关联重发分支缺少一致的原发送部分');
  return parent;
}

function verifyRelatedInputTasks(db, message, first, original) {
  const related = db
    .prepare(
      'SELECT id,source,parent_id,root_id,role_id,room,conversation_id,scene_id FROM runtime_tasks WHERE input_id=? ORDER BY id'
    )
    .all(message.id);
  if (related.some(t => RELATED_SCOPE_KEYS.some(k => t[k] !== first[k])))
    bad('同一输入存在其他触发或归属，不能自动判断');
  const nonRetries = related.filter(t => t.source !== 'retry_send');
  if (nonRetries.length !== 1 || nonRetries[0].id !== original.id) bad('同一输入存在多个可解释的原任务');
  for (const relative of related.filter(t => t.source === 'retry_send')) {
    let cursor = relative;
    const seen = new Set();
    while (cursor.id !== original.id) {
      if (seen.has(cursor.id) || seen.size >= 32 || cursor.source !== 'retry_send') bad('关联重发分支存在冲突');
      seen.add(cursor.id);
      cursor = verifyRetryBranchStep(db, related, cursor);
    }
  }
  return related;
}

function verifyQqInboxOrigin(db, first, original, route, message) {
  const root = db.prepare('SELECT id,event_id,origin FROM task_roots WHERE id=?').get(first.root_id);
  const event = root?.event_id
    ? db
        .prepare(
          'SELECT id,event_key,self_id,kind,peer_id,sender_id,platform_event_id,payload_hash,state FROM inbox_events WHERE id=?'
        )
        .get(root.event_id)
    : null;
  const validRoot = root && root.origin === 'qq' && root.event_id === original.event_id;
  const validEvent =
    event &&
    event.kind === 'private' &&
    event.self_id === route.selfId &&
    event.peer_id === route.userId &&
    event.sender_id === route.userId &&
    event.platform_event_id === message.external_id &&
    event.state !== 'conflict';
  if (!validRoot || !validEvent) bad('原QQ收件身份或正文存在冲突');
  return {root, event};
}

/** Recognize only the actual legacy-input / retry-binding defect; never guess a parent. */
export function explainTurnIssue(db, issue) {
  try {
    const {message, binding, order, first} = verifyLegacyMessageAndBinding(db, issue);
    const {source, route} = verifyLegacyAnchorScope(db, message, first);
    const {original, chain, links} = traceLegacyRetryChain(db, first, message, order);
    const related = verifyRelatedInputTasks(db, message, first, original);
    const {root, event} = verifyQqInboxOrigin(db, first, original, route, message);
    const evidence = {
      format: 1,
      action: 'use_existing_message_order',
      source,
      message: {
        id: message.id,
        roleId: message.role_id,
        room: message.room,
        speaker: message.speaker,
        source: message.source,
        externalId: message.external_id,
        contentHash: repairHash(message.content),
      },
      binding,
      order,
      chain,
      links,
      root,
      event: {...event, state: undefined},
      related,
    };
    // Store canonical JSON evidence with body hashes, not another plaintext copy of the chat.
    const canonical = JSON.parse(JSON.stringify(evidence));
    return {
      supported: true,
      messageId: message.id,
      retryTaskId: first.id,
      originalTaskId: original.id,
      roleId: message.role_id,
      room: message.room,
      conversationId: first.conversation_id,
      sceneId: first.scene_id,
      messageSequence: order.sequence,
      evidence: canonical,
      evidenceHash: repairHash(canonical),
    };
  } catch (error) {
    return {
      supported: false,
      messageId: issue.messageId,
      reason: error.code === 'TURN_REPAIR_UNPROVEN' ? error.message : '原始关联资料不完整或格式异常',
    };
  }
}

export function repairContextClosure(db, conversationIds) {
  const rows = db
    .prepare(
      `WITH RECURSIVE keys(k) AS (
    SELECT 'D:'||id FROM scoped_contexts WHERE conversation_id IN (SELECT value FROM json_each(?))
    UNION SELECT 'X:'||id FROM scoped_contexts WHERE conversation_id IN (SELECT value FROM json_each(?))
    UNION SELECT 'G:'||s.proposal_id FROM share_dependencies s JOIN keys k ON s.source_key=k.k
    UNION SELECT 'D:'||s.context_id FROM context_sources s JOIN keys k ON s.source_key=k.k
    UNION SELECT 'X:'||s.context_id FROM context_sources s JOIN keys k ON s.source_key=k.k
  ) SELECT id,conversation_id,role_id,scene_id,dependencies_hash,status,reason FROM scoped_contexts WHERE status='valid' AND 'D:'||id IN (SELECT k FROM keys) ORDER BY id`
    )
    .all(JSON.stringify(conversationIds), JSON.stringify(conversationIds));
  if (rows.length > 10000) bad('受影响的旧上下文过多，本轮不自动修正');
  return rows;
}

function validBatch(db, batch, allCorrections, libraryId) {
  try {
    if (
      !batch ||
      batch.format !== 1 ||
      batch.library_id !== libraryId ||
      batch.approved_by !== 'human:local-owner' ||
      !Number.isSafeInteger(batch.approved_at) ||
      !/^[a-f0-9]{64}$/.test(batch.review_hash) ||
      !batch.backup_id ||
      !batch.backup_directory
    )
      return false;
    const plan = JSON.parse(batch.plan_json);
    if (
      plan.format !== 1 ||
      plan.libraryId !== libraryId ||
      repairHash(plan) !== batch.plan_hash ||
      !Array.isArray(plan.items) ||
      !plan.items.length ||
      plan.items.length > 1000 ||
      !Array.isArray(plan.contexts) ||
      plan.contexts.length > 10000
    )
      return false;
    const entries = allCorrections.filter(c => c.batch_id === batch.id);
    if (entries.length !== plan.items.length || new Set(plan.items.map(i => i.messageId)).size !== entries.length)
      return false;
    for (const item of plan.items) {
      const c = entries.find(c => c.message_id === item.messageId);
      if (
        !c ||
        c.retry_task_id !== item.retryTaskId ||
        c.original_task_id !== item.originalTaskId ||
        c.message_sequence !== item.messageSequence ||
        c.evidence_hash !== item.evidenceHash ||
        repairHash(JSON.parse(c.evidence_json)) !== c.evidence_hash
      )
        return false;
    }
    if (new Set(plan.contexts.map(c => c.id)).size !== plan.contexts.length) return false;
    for (const before of plan.contexts) {
      const now = db
        .prepare(
          'SELECT id,conversation_id,role_id,scene_id,dependencies_hash,status,reason FROM scoped_contexts WHERE id=?'
        )
        .get(before.id);
      if (
        before.status !== 'valid' ||
        !now ||
        now.status !== 'invalidated' ||
        now.reason !== REPAIR_REASON ||
        ['id', 'conversation_id', 'role_id', 'scene_id', 'dependencies_hash'].some(k => before[k] !== now[k])
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function turnRepairState(db, scope = {}) {
  const raw = rawTurnIssues(db, scope),
    resolved = [],
    unresolved = [],
    invalidCorrections = [];
  if (!repairTablesAvailable(db)) return {raw, resolved, unresolved: raw, invalidCorrections};
  const corrections = db.prepare('SELECT * FROM turn_input_corrections').all(),
    batches = db.prepare('SELECT * FROM turn_repair_batches').all(),
    libraryId = repairLibraryId(db),
    batchValid = new Map(batches.map(b => [b.id, validBatch(db, b, corrections, libraryId)]));
  const relevant = c => {
    const m = db.prepare('SELECT role_id,room FROM messages WHERE id=?').get(c.message_id);
    return !m || ((!scope.roleId || m.role_id === scope.roleId) && (!scope.room || m.room === scope.room));
  };
  for (const issue of raw) {
    const correction = corrections.find(c => c.message_id === issue.messageId),
      explanation = correction ? explainTurnIssue(db, issue) : null;
    if (
      correction &&
      batchValid.get(correction.batch_id) &&
      explanation.supported &&
      explanation.evidenceHash === correction.evidence_hash &&
      explanation.originalTaskId === correction.original_task_id &&
      explanation.messageSequence === correction.message_sequence
    )
      resolved.push({...issue, correctionId: correction.batch_id});
    else unresolved.push(issue);
  }
  for (const c of corrections.filter(relevant))
    if (!raw.some(i => i.messageId === c.message_id) || !resolved.some(i => i.messageId === c.message_id))
      invalidCorrections.push({messageId: c.message_id, batchId: c.batch_id});
  // An orphan or altered audit record never acts as permission to run.
  if (!scope.roleId && !scope.room)
    for (const b of batches) if (!batchValid.get(b.id)) invalidCorrections.push({batchId: b.id});
  return {raw, resolved, unresolved, invalidCorrections};
}
