import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {transaction} from './role-models.mjs';
import {createBackup, verifyBackup} from './backup.mjs';
import {validateSchema} from './schema.mjs';
import {turnOrderStatus} from './turn-order.mjs';
import {
  repairHash,
  repairLibraryId,
  repairTablesAvailable,
  turnRepairState,
  explainTurnIssue,
  repairContextClosure,
  REPAIR_REASON,
} from './turn-repair-state.mjs';

const fail = (code, message) => {
  throw Object.assign(Error(message), {code});
};
function makeTurnRepairPlan(db) {
  if (!repairTablesAvailable(db)) fail('TURN_REPAIR_SCHEMA', '请先通过备份升级资料格式');
  const libraryId = repairLibraryId(db),
    state = turnRepairState(db);
  if (typeof libraryId !== 'string' || !libraryId) fail('TURN_REPAIR_LIBRARY', '资料库身份无法核对');
  if (state.invalidCorrections.length)
    fail('TURN_REPAIR_AUDIT_INVALID', '已有修正审计不完整或与原证据不符，本轮不能再次覆盖');
  if (!state.unresolved.length) fail('TURN_REPAIR_NOT_NEEDED', '没有尚待处理的旧输入关联');
  if (state.unresolved.length > 50) fail('TURN_REPAIR_LIMIT', '待核对关联超过本轮显示范围，请先保留备份');
  const explanations = state.unresolved.map(issue => explainTurnIssue(db, issue));
  const unsupported = explanations.filter(x => !x.supported);
  if (unsupported.length)
    fail(
      'TURN_REPAIR_UNPROVEN',
      '有 ' + unsupported.length + ' 条关联无法证明原顺序，继续保持隔离：' + unsupported[0].reason
    );
  const conversations = [...new Set(explanations.map(x => x.conversationId))].sort(),
    contexts = repairContextClosure(db, conversations);
  const items = explanations.map(x => ({
    messageId: x.messageId,
    retryTaskId: x.retryTaskId,
    originalTaskId: x.originalTaskId,
    messageSequence: x.messageSequence,
    evidenceHash: x.evidenceHash,
  }));
  const display = explanations.map(x => {
    const m = db.prepare('SELECT content,created FROM messages WHERE id=?').get(x.messageId),
      role = db.prepare('SELECT name FROM roles WHERE id=?').get(x.roleId),
      scene = db.prepare('SELECT name FROM scenes WHERE id=?').get(x.sceneId);
    return {
      messageId: x.messageId,
      roleId: x.roleId,
      roleName: role.name,
      conversationName: scene.name,
      bodyHash: repairHash(m.content),
      created: m.created,
      originalMessageSequence: x.messageSequence,
    };
  });
  const pending = db
    .prepare(
      "SELECT id,role_id,scene_id,state FROM runtime_tasks WHERE state IN ('queued','running','ready') ORDER BY id"
    )
    .all();
  const plan = {
    format: 1,
    libraryId,
    items,
    contexts,
    display,
    pending,
    priorRepairs: state.resolved.map(x => ({messageId: x.messageId, batchId: x.correctionId})),
    rawIssueCount: state.raw.length,
  };
  return {plan, planHash: repairHash(plan), explanations};
}

export class TurnRepairManager {
  constructor(studio, {checkpoint = () => {}} = {}) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.checkpoint = checkpoint;
    this.previews = new Map();
    this.running = false;
  }
  assertOwner() {
    if (this.studio.closed) fail('TURN_REPAIR_CLOSED', '工作台已经关闭');
    this.store.runtime.assertOwner();
    validateSchema(this.db);
  }
  report() {
    this.assertOwner();
    const status = turnOrderStatus(this.db),
      audits = this.db
        .prepare(
          'SELECT id,approved_at,backup_id,backup_directory,plan_json FROM turn_repair_batches ORDER BY approved_at,id'
        )
        .all()
        .map(row => {
          let p;
          try {
            p = JSON.parse(row.plan_json);
          } catch {}
          return {
            id: row.id,
            valid: !status.invalidCorrections.some(c => c.batchId === row.id),
            approvedAt: row.approved_at,
            backupId: row.backup_id,
            backupDirectory: row.backup_directory,
            inputCount: Array.isArray(p?.items) ? p.items.length : null,
            retiredContexts: Array.isArray(p?.contexts) ? p.contexts.length : null,
          };
        });
    let canPrepare = false,
      reason = null;
    try {
      makeTurnRepairPlan(this.db);
      canPrepare = true;
    } catch (e) {
      reason = e.message;
    }
    return {
      status,
      canPrepare,
      reason,
      audits,
      recoveryIsolated: !!this.store.recoveryStatus()?.isolated,
      offlineExecutionClosed: !!this.store.setting('offline.profile', null) && !this.studio.simulation?.active(),
      platformPaused: !!this.store.runtime.control('platform', 'all').paused,
    };
  }
  preview() {
    this.assertOwner();
    const now = this.store.now(),
      built = makeTurnRepairPlan(this.db);
    for (const [id, p] of this.previews) if (now >= p.expiresAt || now < p.createdAt) this.previews.delete(id);
    while (this.previews.size >= 10) this.previews.delete(this.previews.keys().next().value);
    const preview = {
      id: randomUUID(),
      format: 1,
      planHash: built.planHash,
      libraryId: built.plan.libraryId,
      createdAt: now,
      expiresAt: now + 300000,
      rawIssueCount: built.plan.rawIssueCount,
      repairCount: built.plan.items.length,
      retiredContextCount: built.plan.contexts.length,
      pendingTaskCount: built.plan.pending.length,
      messages: built.plan.display.map(d => ({
        ...d,
        body: this.db.prepare('SELECT content FROM messages WHERE id=?').get(d.messageId).content,
      })),
      consequences: [
        '原消息、错误关联、发送回执和未知结果保留。',
        '这些旧输入恢复到原有的消息顺序，不采用后来补录的任务序号。',
        '受影响会话中的旧回复，以及依赖它们生成的内容，将停止自动引用；原始发言仍按现有权限使用。',
        '先保存并验证完整备份，再一次性写入修正审计；成功后整个平台保持暂停。',
        '恢复副本隔离、离线演练执行限制和其他未解决异常不会被解除。',
      ],
    };
    preview.reviewHash = repairHash(preview);
    this.previews.set(preview.id, {...preview, plan: built.plan});
    return structuredClone(preview);
  }
  currentPreview(id, reviewHash) {
    const preview = this.previews.get(id),
      now = this.store.now();
    if (!preview || preview.reviewHash !== reviewHash || now < preview.createdAt || now >= preview.expiresAt)
      fail('TURN_REPAIR_PREVIEW_INVALID', '修正核对已失效，请重新展示并确认');
    let built;
    try {
      built = makeTurnRepairPlan(this.db);
    } catch {
      fail('TURN_REPAIR_CHANGED', '原证据或待处理关联发生变化，请重新核对');
    }
    if (built.planHash !== preview.planHash)
      fail('TURN_REPAIR_CHANGED', '原证据、待处理关联或受影响范围发生变化，请重新核对');
    return {preview, built};
  }
  async apply({id, reviewHash, backupDestination}) {
    this.assertOwner();
    if (this.running) fail('TURN_REPAIR_BUSY', '已有一次修正正在备份或提交，请等待结果');
    this.currentPreview(id, reviewHash);
    this.running = true;
    let result;
    try {
      const backup = await createBackup(this.store.directory, backupDestination);
      this.checkpoint('after-repair-backup', {backup});
      const verified = verifyBackup(backup.directory),
        snapshot = new DatabaseSync(path.join(verified.root, 'life.sqlite'), {readOnly: true});
      let backed;
      try {
        validateSchema(snapshot);
        backed = makeTurnRepairPlan(snapshot);
      } finally {
        snapshot.close();
      }
      this.assertOwner();
      const {preview} = this.currentPreview(id, reviewHash);
      if (backed.planHash !== preview.planHash)
        fail('TURN_REPAIR_BACKUP_MISMATCH', '备份与本次核对的来源或影响范围不一致，未写入修正');
      this.checkpoint('before-repair-transaction', {backup});
      result = transaction(this.db, () => {
        this.assertOwner();
        const current = this.currentPreview(id, reviewHash),
          plan = current.built.plan;
        if (current.built.planHash !== backed.planHash) fail('TURN_REPAIR_CHANGED', '备份后资料发生变化，未写入修正');
        const batchId = randomUUID(),
          at = this.store.now();
        this.store.runtime.setPaused({type: 'platform', id: 'all'}, true, REPAIR_REASON);
        for (const task of plan.pending) this.store.runtime.cancelTask(task.id, REPAIR_REASON);
        this.db
          .prepare('INSERT INTO turn_repair_batches VALUES(?,1,?,?,?,?,?,?,?,?)')
          .run(
            batchId,
            plan.libraryId,
            JSON.stringify(plan),
            current.built.planHash,
            reviewHash,
            'human:local-owner',
            at,
            verified.manifest.backupId,
            verified.root
          );
        for (const item of current.built.explanations)
          this.db
            .prepare('INSERT INTO turn_input_corrections VALUES(?,?,?,?,?,?,?)')
            .run(
              item.messageId,
              batchId,
              item.retryTaskId,
              item.originalTaskId,
              item.messageSequence,
              JSON.stringify(item.evidence),
              item.evidenceHash
            );
        this.checkpoint('after-repair-audit', {batchId});
        for (const c of plan.contexts) {
          const changed = this.db
            .prepare(
              "UPDATE scoped_contexts SET status='invalidated',reason=? WHERE id=? AND status='valid' AND dependencies_hash=?"
            )
            .run(REPAIR_REASON, c.id, c.dependencies_hash);
          if (changed.changes !== 1) fail('TURN_REPAIR_CHANGED', '旧上下文状态变化，修正已回滚');
        }
        const after = turnOrderStatus(this.db);
        if (after.externalBlocked) fail('TURN_REPAIR_INCOMPLETE', '修正审计未通过再次核对，已回滚');
        this.checkpoint('before-repair-commit', {batchId});
        return {
          applied: true,
          batchId,
          backupDirectory: verified.root,
          backupId: verified.manifest.backupId,
          repairedInputs: plan.items.length,
          retiredContexts: plan.contexts.length,
          rawIssueCount: after.rawIssueCount,
          resolvedIssueCount: after.resolvedIssueCount,
          platformPaused: true,
          recoveryIsolated: !!this.store.recoveryStatus()?.isolated,
        };
      });
      this.previews.delete(id);
      try {
        this.checkpoint('after-repair-commit', result);
      } catch {
        result.notice = '修正已记录，提交后的回报中断，请刷新核对审计记录。';
      }
      if (!this.studio.closed) {
        this.studio.stopScope({type: 'platform', id: 'all'});
        this.studio.cancelInvalidated();
        this.studio.update();
      }
      return result;
    } finally {
      this.running = false;
    }
  }
}
