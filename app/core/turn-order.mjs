import {turnRepairState} from './turn-repair-state.mjs';
export function historyBeforeTask(db, {roleId, room, taskId}) {
  const current = db
    .prepare(
      `SELECT o.sequence FROM runtime_order o JOIN runtime_tasks t ON t.id=o.task_id
       WHERE t.id=? AND t.role_id=? AND t.room=? AND t.source='desktop' AND t.input_id IS NULL AND o.kind='task'`
    )
    .get(taskId, roleId, room);
  if (!current || room !== 'desktop') throw Error('历史消息与当前任务范围不匹配');
  assertTurnOrderHealthy(db, {roleId, room});
  const corrected = turnRepairState(db, {roleId, room}).resolved.map(r => r.messageId);
  return db
    .prepare(
      `SELECT m.*,COALESCE(t.sequence,o.sequence) AS turn_sequence,CASE WHEN tm.phase='output' THEN 1 ELSE 0 END AS turn_phase,COALESCE(o.sequence,m.rowid) AS item_sequence
    FROM messages m LEFT JOIN task_messages tm ON tm.message_id=m.id AND tm.message_id NOT IN (SELECT value FROM json_each(?))
    LEFT JOIN runtime_order t ON t.task_id=tm.task_id LEFT JOIN runtime_order o ON o.message_id=m.id
    WHERE m.role_id=? AND m.room=? AND o.sequence<? AND ((t.sequence IS NOT NULL AND t.sequence<?) OR (tm.task_id IS NULL AND o.sequence<?))
    ORDER BY turn_sequence DESC,turn_phase DESC,item_sequence DESC LIMIT 24`
    )
    .all(JSON.stringify(corrected), roleId, room, current.sequence, current.sequence, current.sequence);
}
export const TURN_TABLE_COLUMNS = {
  runtime_order: ['sequence', 'task_id', 'message_id', 'kind'],
  task_messages: ['message_id', 'task_id', 'phase'],
};
export const TURN_SCHEMA_SQL = `
CREATE TABLE runtime_order(sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK(sequence>0 AND sequence<=9007199254740991),task_id TEXT UNIQUE REFERENCES runtime_tasks(id),message_id TEXT UNIQUE REFERENCES messages(id),kind TEXT NOT NULL CHECK(kind IN ('task','legacy_task','message')),CHECK((task_id IS NOT NULL AND message_id IS NULL AND kind IN ('task','legacy_task')) OR (task_id IS NULL AND message_id IS NOT NULL AND kind='message')));
CREATE TRIGGER runtime_order_insert BEFORE INSERT ON runtime_order WHEN EXISTS(SELECT 1 FROM runtime_order WHERE sequence=NEW.sequence OR task_id=NEW.task_id OR message_id=NEW.message_id) BEGIN SELECT RAISE(ABORT,'order identity already exists');END;
CREATE TRIGGER runtime_order_monotonic AFTER INSERT ON runtime_order WHEN NEW.sequence<>(SELECT MAX(sequence) FROM runtime_order) BEGIN SELECT RAISE(ABORT,'order must increase');END;
CREATE TRIGGER runtime_order_update BEFORE UPDATE ON runtime_order BEGIN SELECT RAISE(ABORT,'order is immutable');END;
CREATE TRIGGER runtime_order_delete BEFORE DELETE ON runtime_order BEGIN SELECT RAISE(ABORT,'order cannot be deleted');END;
CREATE TABLE task_messages(message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id),task_id TEXT NOT NULL REFERENCES runtime_tasks(id),phase TEXT NOT NULL CHECK(phase IN ('input','output'))) WITHOUT ROWID;
CREATE TRIGGER task_messages_insert BEFORE INSERT ON task_messages WHEN EXISTS(SELECT 1 FROM task_messages WHERE message_id=NEW.message_id) OR NOT EXISTS(SELECT 1 FROM messages m JOIN runtime_tasks t ON t.id=NEW.task_id AND t.role_id=m.role_id AND t.room=m.room WHERE m.id=NEW.message_id AND (NEW.phase='input' AND t.input_id=m.id AND m.speaker='user' OR NEW.phase='output' AND m.speaker='assistant')) BEGIN SELECT RAISE(ABORT,'message turn binding invalid');END;
CREATE TRIGGER task_messages_update BEFORE UPDATE ON task_messages BEGIN SELECT RAISE(ABORT,'message turn is immutable');END;
CREATE TRIGGER task_messages_delete BEFORE DELETE ON task_messages BEGIN SELECT RAISE(ABORT,'message turn cannot be deleted');END;`;
export function migrateTurnOrder(db) {
  for (const m of db.prepare('SELECT id FROM messages ORDER BY rowid').all())
    db.prepare("INSERT INTO runtime_order(message_id,kind) VALUES(?,'message')").run(m.id);
  for (const task of db.prepare('SELECT id FROM runtime_tasks ORDER BY created,id').all())
    db.prepare("INSERT INTO runtime_order(task_id,kind) VALUES(?,'legacy_task')").run(task.id);
  return {
    tables: Object.fromEntries(Object.keys(TURN_TABLE_COLUMNS).map(t => [t, db.prepare('SELECT * FROM ' + t).all()])),
    settingsAdded: [],
  };
}
export function recordTaskOrder(db, taskId, inputId) {
  db.prepare("INSERT INTO runtime_order(task_id,kind) VALUES(?,'task')").run(taskId);
  if (
    inputId &&
    !db.prepare('SELECT id FROM runtime_tasks WHERE input_id=? AND id<>? LIMIT 1').get(inputId, taskId) &&
    !db.prepare('SELECT message_id FROM task_messages WHERE message_id=?').get(inputId)
  )
    db.prepare("INSERT INTO task_messages VALUES(?,?,'input')").run(inputId, taskId);
}
export function recordMessageOrder(db, messageId, taskId = null) {
  db.prepare("INSERT INTO runtime_order(message_id,kind) VALUES(?,'message')").run(messageId);
  if (taskId) db.prepare("INSERT INTO task_messages VALUES(?,?,'output')").run(messageId, taskId);
}
export function turnOrderStatus(db, scope = {}) {
  const state = turnRepairState(db, scope),
    issues = state.unresolved,
    blocked = !!(issues.length || state.invalidCorrections.length);
  return {
    externalBlocked: blocked,
    issueCount: issues.length,
    rawIssueCount: state.raw.length,
    resolvedIssueCount: state.resolved.length,
    invalidCorrectionCount: state.invalidCorrections.length,
    roleCount: new Set(issues.map(x => x.roleId)).size,
    conversationCount: new Set(issues.map(x => x.sceneId)).size,
    code: blocked ? 'TURN_ORDER_REVIEW_REQUIRED' : null,
    message: blocked
      ? '检测到旧版本留下的会话顺序关联或修正审计异常。原记录保留，模型与QQ调用关闭；需核对并记录有效修正后再运行。'
      : state.resolved.length
        ? '已按批准记录恢复旧输入的有效顺序；原异常证据保留，旧生成内容停止自动引用。'
        : null,
    issues,
    resolvedIssues: state.resolved,
    invalidCorrections: state.invalidCorrections,
  };
}
export function assertTurnOrderHealthy(db, scope) {
  if (turnOrderStatus(db, scope).externalBlocked)
    throw Object.assign(
      new Error(
        '检测到旧版本会话顺序关联异常，模型与QQ调用已关闭。原消息和发送记录保留，请先备份并核对；恢复运行按钮不能解除此限制。'
      ),
      {code: 'TURN_ORDER_REVIEW_REQUIRED'}
    );
}
export function historyForTurn(db, {roleId, room, inputId, taskId, excludedHistoryActions = []}) {
  const current = taskId
    ? db
        .prepare(
          "SELECT o.sequence,t.* FROM runtime_order o JOIN runtime_tasks t ON t.id=o.task_id WHERE t.id=? AND o.kind='task'"
        )
        .get(taskId)
    : null;
  if (taskId && (!current || current.role_id !== roleId || current.room !== room || current.input_id !== inputId))
    throw Error('模型历史与当前轮次不匹配');
  assertTurnOrderHealthy(db, {roleId, room});
  const correctedInputs = turnRepairState(db, {roleId, room}).resolved.map(r => r.messageId);
  const input = db
    .prepare('SELECT rowid AS position FROM messages WHERE id=? AND role_id=? AND room=?')
    .get(inputId, roleId, room);
  if (!input) throw Error('当前输入不存在');
  const bound =
    current?.sequence ??
    db.prepare('SELECT sequence FROM runtime_order WHERE message_id=?').get(inputId)?.sequence ??
    0;
  return db
    .prepare(
      `SELECT m.*,COALESCE(t.sequence,o.sequence,0) AS turn_sequence,
        CASE WHEN tm.phase='output' THEN 1 ELSE 0 END AS turn_phase,
        COALESCE(o.sequence,m.rowid) AS item_sequence
      FROM messages m LEFT JOIN task_messages tm ON tm.message_id=m.id
        AND tm.message_id NOT IN (SELECT value FROM json_each(?))
      LEFT JOIN runtime_order t ON t.task_id=tm.task_id LEFT JOIN runtime_order o ON o.message_id=m.id
      WHERE m.role_id=? AND m.room=? AND m.id<>?
        AND ((t.sequence IS NOT NULL AND t.sequence<?) OR (tm.task_id IS NULL AND o.sequence<?)
          OR (tm.task_id IS NULL AND o.sequence IS NULL AND m.rowid<?))
        AND NOT EXISTS (
          SELECT 1 FROM runtime_tasks work JOIN json_each(?) ignored
            ON ignored.value=CASE WHEN json_valid(work.input_json) THEN json_extract(work.input_json,'$.action') END
          WHERE work.id=tm.task_id OR (tm.task_id IS NULL AND work.input_id=m.id)
        )
      ORDER BY turn_sequence DESC,turn_phase DESC,item_sequence DESC LIMIT 24`
    )
    .all(
      JSON.stringify(correctedInputs),
      roleId,
      room,
      inputId,
      bound,
      bound,
      input.position,
      JSON.stringify(excludedHistoryActions)
    );
}
