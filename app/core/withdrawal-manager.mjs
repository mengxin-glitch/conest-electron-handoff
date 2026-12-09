import {prepareRead} from './read-statement.mjs';
import {randomUUID} from 'node:crypto';
import {transaction} from './role-models.mjs';
import {assertExecutionLock} from './executor-lock.mjs';
import {WithdrawalJournal, enrollmentSetting, requireWithdrawalEnrollment} from './withdrawal-ledger.mjs';
import {
  WITHDRAWAL_KINDS,
  withdrawalHash as hash,
  withdrawalError as error,
  normalizeWithdrawalEffects,
  withdrawalEffectsFromEntries,
  withdrawsSourceWithMemory,
} from './withdrawal-schema.mjs';

const capabilities = new WeakMap();
const libraryId = db => {
  const row = prepareRead(db, "SELECT value FROM settings WHERE key='p1b.libraryIdentity'").get();
  try {
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
};
function checkpoint(db) {
  const rows = prepareRead(db, 'SELECT * FROM withdrawal_state').all();
  if (rows.length > 1 || (rows.length && rows[0].id !== 1))
    throw error('WITHDRAWAL_PROGRESS', '资料中的独立记录登记不完整');
  return rows[0] || null;
}
const sortedEffects = rows =>
  rows
    .map(r => ({...r}))
    .sort((a, b) => (a.kind > b.kind) - (a.kind < b.kind) || (a.target_id > b.target_id) - (a.target_id < b.target_id));
function validatePrefix(prefix, data) {
  if (!prefix) return;
  if (
    prefix.anchor_id !== data.metadata.anchorId ||
    prefix.library_id !== data.metadata.libraryId ||
    prefix.genesis_hash !== data.genesis ||
    prefix.coverage_started !== data.metadata.startedAt ||
    !Number.isSafeInteger(prefix.applied_sequence) ||
    prefix.applied_sequence < 0 ||
    prefix.applied_sequence > data.sequence ||
    data.hashes[prefix.applied_sequence] !== prefix.applied_hash
  )
    throw error('WITHDRAWAL_PREFIX', '备份或资料中的记录前缀与权威记录不一致');
}
function materialize(db, data, {allowMissing = false} = {}) {
  if (libraryId(db) !== data.metadata.libraryId) throw error('WITHDRAWAL_LIBRARY', '停用记录不属于这份资料');
  const previous = checkpoint(db),
    actual = sortedEffects(db.prepare('SELECT * FROM withdrawal_effects').all());
  if (!previous && !allowMissing)
    throw error('WITHDRAWAL_DATABASE_ROLLBACK', '库外登记仍在，但资料内的登记缺失，保持关闭');
  validatePrefix(previous, data);
  const expectedPrevious = withdrawalEffectsFromEntries(
    data.metadata,
    data.entries.slice(0, previous?.applied_sequence || 0)
  );
  if (JSON.stringify(actual) !== JSON.stringify(expectedPrevious))
    throw error('WITHDRAWAL_COVERAGE', '资料内的停用覆盖缺失、冲突或被改变');
  if (!previous)
    db.prepare('INSERT INTO withdrawal_state VALUES(1,?,?,?,?,0,?)').run(
      data.metadata.anchorId,
      data.metadata.libraryId,
      data.genesis,
      data.metadata.startedAt,
      data.genesis
    );
  const present = new Set(actual.map(r => JSON.stringify([r.kind, r.target_id])));
  for (const row of data.effects)
    if (!present.has(JSON.stringify([row.kind, row.target_id])))
      db.prepare('INSERT INTO withdrawal_effects VALUES(?,?,?,?,?,?)').run(
        row.kind,
        row.target_id,
        row.anchor_id,
        row.source_sequence,
        row.operation_id,
        row.entry_hash
      );
  if ((previous?.applied_sequence || 0) < data.sequence)
    db.prepare('UPDATE withdrawal_state SET applied_sequence=?,applied_hash=? WHERE id=1').run(
      data.sequence,
      data.headHash
    );
  return {
    previousSequence: previous?.applied_sequence ?? null,
    sequence: data.sequence,
    hash: data.headHash,
    addedEffects: data.effects.length - actual.length,
  };
}
export function withdrawalBackupPrefix(rows) {
  const all = rows.withdrawal_state || [];
  if (all.length > 1) throw error('WITHDRAWAL_PROGRESS', '备份包含冲突的独立记录登记');
  return all[0] ? {...all[0]} : null;
}

export class WithdrawalManager {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.isolated = store.recoveryStatus()?.isolated === true;
    this.libraryId = libraryId(this.db);
    this.closed = false;
    this.ownerActive = () => true;
    this.checkpoint = () => {};
    this.syncing = false;
    this.data = null;
    this.fault = null;
    this.everManaged = false;
    this.intentEpoch = 0;
    this.journal = new WithdrawalJournal({
      directory: store.directory,
      libraryId: this.libraryId,
      assertOwner: () => this.assertLive(),
      now: store.now,
      checkpoint: stage => {
        if (stage === 'after-withdrawal-registration') this.everManaged = true;
        if (stage === 'after-withdrawal-intent') this.intentEpoch++;
        this.checkpoint(stage);
      },
    });
  }
  assertLive() {
    if (this.closed || !this.ownerActive()) throw error('WITHDRAWAL_CLOSED', '独立记录来源已关闭');
    assertExecutionLock(this.store.executionLock, this.store.directory);
    this.db.prepare('SELECT 1').get();
    if (typeof this.libraryId !== 'string' || libraryId(this.db) !== this.libraryId)
      throw error('WITHDRAWAL_LIBRARY', '资料库身份发生变化');
  }
  managed({probe = false} = {}) {
    if (this.everManaged) return true;
    if (this.probed && !probe) return false;
    this.probed = true;
    this.everManaged = !!(
      checkpoint(this.db) ||
      this.journal.footprint() ||
      this.db.prepare('SELECT 1 FROM settings WHERE key=?').get(enrollmentSetting) ||
      this.db.prepare('SELECT 1 FROM withdrawal_effects LIMIT 1').get()
    );
    return this.everManaged;
  }
  enrollmentRequest() {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(enrollmentSetting);
    if (!row) return null;
    let request;
    try {
      request = JSON.parse(row.value);
    } catch {}
    if (
      request?.format !== 1 ||
      !['pending', 'bound'].includes(request.state) ||
      typeof request.anchorId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(request.anchorId)
    ) {
      throw error('WITHDRAWAL_BINDING', '新资料的登记要求无法核对。');
    }
    this.journal.checkSource(request);
    this.journal.expectedAnchorId = request.anchorId;
    return request;
  }
  baseline() {
    const effects = [];
    for (const row of this.db
      .prepare("SELECT id FROM content_sources WHERE status='retracted' AND kind<>'persona'")
      .all())
      effects.push({kind: 'source', id: row.id});
    for (const row of this.db
      .prepare(
        "SELECT v.id FROM memory_versions v JOIN memories m ON m.id=v.memory_id LEFT JOIN memory_heads h ON h.memory_id=m.id WHERE h.version_id IS NULL OR v.id<>h.version_id OR v.status='retracted' OR m.status='retracted'"
      )
      .all())
      effects.push({kind: 'memory_version', id: row.id});
    for (const row of this.db.prepare("SELECT id FROM group_posts WHERE status='retracted'").all())
      effects.push({kind: 'group_post', id: row.id});
    for (const row of this.db
      .prepare("SELECT proposal_id FROM share_decisions WHERE state IN ('rejected','revoked')")
      .all())
      effects.push({kind: 'share', id: row.proposal_id});
    return normalizeWithdrawalEffects(effects);
  }
  initialize({autoEnrollNew = false} = {}) {
    try {
      if (autoEnrollNew && this.store.migration.steps.includes('0→1:initialize-empty')) this.enroll();
      else if (this.managed()) this.synchronize();
    } catch (e) {
      this.fault = e;
    }
    return this.status({refresh: false});
  }
  enroll() {
    this.assertLive();
    if (this.store.recoveryStatus()?.isolated)
      throw error('WITHDRAWAL_RESTORE_ISOLATED', '恢复副本不能重新建立原资料的权威记录，仍需保持隔离');
    if (this.db.isTransaction) throw error('WITHDRAWAL_BUSY', '请在当前资料操作结束后启用独立记录');
    const before = checkpoint(this.db);
    let request = this.enrollmentRequest();
    if (request?.state === 'bound' && !before)
      throw error('WITHDRAWAL_DATABASE_ROLLBACK', '资料曾完成登记，但对应的资料进度已缺失。');
    if (!request && !before && !this.journal.footprint()) {
      request = requireWithdrawalEnrollment(this.db, this.store.directory);
      this.journal.expectedAnchorId = request.anchorId;
    }
    this.everManaged = true;
    if (before && this.journal.footprint()) {
      this.synchronize();
      return this.status({refresh: false});
    }
    if (before && !this.journal.footprint())
      throw error('WITHDRAWAL_MISSING', '已有登记的独立记录缺失，不能以空账本替代');
    let data;
    try {
      data = this.journal.enroll(this.baseline());
      const witness = this.journal.readWitness();
      if (!before && witness.bindingConfirmed)
        throw error('WITHDRAWAL_DATABASE_ROLLBACK', '库外已确认登记，但当前资料登记缺失；不能降级为未受管资料');
      if (!before && data.sequence !== 1)
        throw error('WITHDRAWAL_DATABASE_ROLLBACK', '登记之外已有后续记录，不能重新绑定旧资料');
      transaction(this.db, () => {
        materialize(this.db, data, {allowMissing: !before});
        if (request)
          this.db
            .prepare('UPDATE settings SET value=? WHERE key=?')
            .run(JSON.stringify({...request, state: 'bound'}), enrollmentSetting);
        this.checkpoint('after-withdrawal-enrollment-database');
      });
      this.checkpoint('after-withdrawal-enrollment-database-commit');
      this.data = this.journal.confirmBinding(checkpoint(this.db));
      this.fault = null;
      return this.status({refresh: false});
    } catch (cause) {
      if (request?.state === 'pending' && !before && !this.journal.footprint()) {
        this.fault = error(
          'WITHDRAWAL_ENROLLMENT',
          '资料已保存登记要求，尚未建立独立记录。请确认上一级目录可以写入，再继续完成原登记。'
        );
        this.fault.cause = cause;
      } else {
        this.fault = cause;
      }
      throw this.fault;
    }
  }
  synchronize() {
    if (!this.managed()) {
      this.fault = null;
      this.data = null;
      return null;
    }
    this.assertAuthority();
    if (this.syncing) return this.data;
    this.syncing = true;
    try {
      const progress = checkpoint(this.db),
        request = this.enrollmentRequest();
      if (request?.state === 'pending' && !progress && !this.journal.footprint()) {
        throw error(
          'WITHDRAWAL_ENROLLMENT',
          '这份资料已要求独立登记。请确认资料上一级目录可以写入，再继续完成原登记。'
        );
      }
      if (request?.state === 'bound' && !progress)
        throw error('WITHDRAWAL_DATABASE_ROLLBACK', '原登记已完成，资料内的进度缺失。');
      const data = this.journal.readVerified(progress);
      if (!progress)
        throw error(
          data.bindingConfirmed ? 'WITHDRAWAL_DATABASE_ROLLBACK' : 'WITHDRAWAL_ENROLLMENT',
          data.bindingConfirmed
            ? '库外已确认登记，但当前资料内的登记缺失，保持关闭。'
            : '独立记录尚未绑定到资料，请继续完成原登记。'
        );
      if (progress.applied_sequence !== data.sequence)
        transaction(this.db, () => {
          materialize(this.db, data);
          this.checkpoint('after-withdrawal-overlay');
        });
      else materialize(this.db, data);
      this.data = data;
      const known = this.baseline();
      if (
        known.some(
          e => !this.db.prepare('SELECT 1 FROM withdrawal_effects WHERE kind=? AND target_id=?').get(e.kind, e.id)
        )
      )
        throw error('WITHDRAWAL_COVERAGE', '当前资料存在未被独立记录覆盖的停用对象，保持关闭');
      if (!this.db.isTransaction) {
        if (!data.bindingConfirmed) this.data = this.journal.confirmBinding(checkpoint(this.db));
        else if (data.databaseSequence !== data.sequence)
          this.data = this.journal.acknowledgeDatabase(checkpoint(this.db));
      }
      this.fault = null;
      return this.data;
    } catch (e) {
      this.fault = e;
      throw e;
    } finally {
      this.syncing = false;
    }
  }
  assertExecutable() {
    if (this.managed({probe: true}) && !this.activeReadToken) this.synchronize();
  }
  assertCurrentUse() {
    if (this.isolated)
      throw error(
        'WITHDRAWAL_RESTORE_ISOLATED',
        '恢复副本仍处于隔离状态，不能证明当前仍可引用这些记录；原始记录保留供查看'
      );
  }
  read(fn) {
    this.assertCurrentUse();
    if (!this.managed() || this.activeReadToken) return fn();
    this.synchronize();
    this.activeReadToken = Object.freeze({});
    try {
      return fn();
    } finally {
      this.activeReadToken = null;
    }
  }
  assertUsable(kind, id) {
    this.assertCurrentUse();
    if (!this.managed()) return;
    if (!this.activeReadToken) this.synchronize();
    if (prepareRead(this.db, 'SELECT 1 FROM withdrawal_effects WHERE kind=? AND target_id=?').get(kind, id))
      throw error('CONTENT_WITHDRAWN', '这份内容已被独立更正或撤回记录停用');
  }
  existingOperation(id) {
    const data = this.synchronize();
    return data?.entries.find(e => e.operation.id === id)?.operation || null;
  }
  record(operation) {
    if (!this.managed()) return null;
    this.assertLive();
    try {
      this.synchronize();
      const data = this.journal.record(operation, checkpoint(this.db));
      this.intentEpoch++;
      transaction(this.db, () => {
        materialize(this.db, data);
        this.checkpoint('after-withdrawal-overlay');
      });
      this.data = data;
      this.fault = null;
      return data.entries.find(e => e.operation.id === operation.id).operation;
    } catch (e) {
      this.fault = e;
      throw e;
    }
  }
  mutation(fn) {
    this.managed({probe: true});
    const before = this.intentEpoch;
    let result;
    try {
      result = fn();
    } catch (cause) {
      const e = cause instanceof Error ? cause : Error(String(cause));
      if (this.managed()) {
        try {
          if (!this.db.isTransaction) this.synchronize();
        } catch {}
        if (this.intentEpoch > before && !e.withdrawalNoticeAdded) {
          e.message += '；本次停用意图已可靠保存，新正文是否写入请重新核对。';
          e.withdrawalNoticeAdded = true;
        }
      }
      throw e;
    }
    if (this.managed() && !this.db.isTransaction) {
      try {
        if (this.intentEpoch > before) this.checkpoint('after-withdrawal-business-commit');
        this.synchronize();
      } catch (e) {
        throw error(
          e.code || 'WITHDRAWAL_PENDING',
          '本地操作已结束，但独立记录进度未完全核对，自动执行保持关闭：' + e.message
        );
      }
    }
    return result;
  }
  prepareMemoryRevision({
    memoryId,
    previousVersionId,
    content,
    claim,
    retracted,
    refs,
    roleId,
    expectedVersionId,
    priorBindings,
  }) {
    if (!this.managed()) return null;
    const current = this.db
      .prepare(
        'SELECT m.role_id,h.version_id,c.id AS conversation_id FROM memories m JOIN memory_heads h ON h.memory_id=m.id JOIN memory_versions v ON v.id=h.version_id AND v.memory_id=m.id JOIN conversations c ON c.role_id=m.role_id AND c.room=m.room WHERE m.id=?'
      )
      .get(memoryId);
    if (!current || current.role_id !== roleId || current.version_id !== previousVersionId)
      throw error('WITHDRAWAL_VERSION_REQUIRED', '记忆身份或当前版本已经变化');
    if (expectedVersionId !== previousVersionId)
      throw error('WITHDRAWAL_VERSION_REQUIRED', '受管记忆更正必须核对当前版本，请重新打开记忆');
    if (!Array.isArray(refs) || !refs.length || refs.length > 128)
      throw error('WITHDRAWAL_SOURCE_OWNERSHIP', '无法完整核对本次操作涉及的来源，未开始停用');
    const sourceRows = refs.map(ref => {
      const sid = typeof ref === 'string' ? ref : ref?.id;
      if (typeof sid !== 'string') throw error('WITHDRAWAL_SOURCE_OWNERSHIP', '来源身份无效');
      const row = this.db
        .prepare('SELECT id,kind,conversation_id FROM content_sources WHERE id=? AND role_id=?')
        .get(sid, roleId);
      if (!row || (row.kind !== 'persona' && row.conversation_id !== current.conversation_id))
        throw error('WITHDRAWAL_SOURCE_OWNERSHIP', '不能完整核对这条记忆涉及的来源，未开始停用');
      return row;
    });
    const {timeReferenceAt, ...stableClaim} = claim;
    const intentHash = hash({
        memoryId,
        roleId,
        conversationId: current.conversation_id,
        previousVersionId,
        bodyHash: hash(content),
        claimHash: hash(stableClaim),
        priorBindingsHash: hash(priorBindings),
        retracted,
      }),
      id = hash(['memory_revision', memoryId, previousVersionId, intentHash]),
      existing = this.existingOperation(id),
      newVersionId = existing?.expectation?.newVersionId || randomUUID(),
      effects = this.db
        .prepare(
          "SELECT v.id FROM memory_versions v WHERE v.memory_id=? AND NOT EXISTS(SELECT 1 FROM withdrawal_effects e WHERE e.kind='memory_version' AND e.target_id=v.id)"
        )
        .all(memoryId)
        .map(v => ({kind: 'memory_version', id: v.id}));
    effects.push({kind: 'memory_version', id: previousVersionId});
    if (retracted) {
      effects.push({kind: 'memory_version', id: newVersionId});
      for (const row of sourceRows) if (withdrawsSourceWithMemory(row.kind)) effects.push({kind: 'source', id: row.id});
    }
    if (existing) {
      if (
        existing.expectation.memoryId !== memoryId ||
        existing.expectation.previousVersionId !== previousVersionId ||
        existing.expectation.bodyHash !== hash(content)
      )
        throw error('WITHDRAWAL_OPERATION_CONFLICT', '重试与原更正对象不一致');
      return this.record(existing).expectation.newVersionId;
    }
    const op = {
      id,
      purpose: 'memory_revision',
      intentHash,
      effects,
      expectation: {
        memoryId,
        previousVersionId,
        newVersionId,
        bodyHash: hash(content),
        status: retracted ? 'retracted' : 'active',
      },
    };
    return this.record(op).expectation.newVersionId;
  }
  hasLocalEffect(kind, id) {
    return !!this.db.prepare('SELECT 1 FROM withdrawal_effects WHERE kind=? AND target_id=?').get(kind, id);
  }
  retire(kind, id, purpose) {
    if (!this.managed()) return null;
    return this.record({
      id: hash([purpose, kind, id]),
      purpose,
      intentHash: hash([kind, id]),
      effects: [{kind, id}],
      expectation: null,
    });
  }
  status({refresh = true} = {}) {
    let managed = false;
    try {
      managed = this.managed({probe: true});
      if (refresh && managed) this.synchronize();
    } catch (e) {
      this.fault = e;
      managed = true;
    }
    const data = this.data,
      progress = (() => {
        try {
          return checkpoint(this.db);
        } catch {
          return null;
        }
      })();
    const recent = (data?.entries || [])
      .filter(e => e.operation.purpose !== 'enrollment')
      .slice(-12)
      .reverse()
      .map(e => {
        const expectation = e.operation.expectation;
        let localOutcome = 'not_applicable';
        if (expectation) {
          const row = this.db
            .prepare('SELECT v.content,v.status,v.memory_id FROM memory_versions v WHERE v.id=?')
            .get(expectation.newVersionId);
          localOutcome = !row
            ? 'new_version_not_found'
            : row.memory_id === expectation.memoryId &&
                row.status === expectation.status &&
                hash(row.content) === expectation.bodyHash
              ? 'new_version_present'
              : 'new_version_conflict';
        }
        return {
          id: e.operation.id,
          purpose: e.operation.purpose,
          sequence: e.sequence,
          created: e.created,
          effects: e.operation.effects.length,
          localOutcome,
        };
      });
    return {
      managed,
      blocked: this.isolated || (managed && !!this.fault),
      state: this.isolated ? 'isolated' : !managed ? 'unmanaged' : this.fault ? 'unverified' : 'active',
      reason: this.fault?.message || null,
      code: this.fault?.code || null,
      anchorId: data?.metadata.anchorId || progress?.anchor_id || null,
      appliedSequence: progress?.applied_sequence ?? null,
      verifiedSequence: this.fault ? null : (data?.sequence ?? null),
      verifiedHash: this.fault ? null : data?.headHash || null,
      coverageStarted: data?.metadata.startedAt ?? progress?.coverage_started ?? null,
      coveredKinds: [...WITHDRAWAL_KINDS],
      effectCount: this.db.prepare('SELECT COUNT(*) n FROM withdrawal_effects').get().n,
      verifiedEffectCount: this.fault ? null : (data?.effects.length ?? null),
      recordDirectory: managed ? this.journal.paths.root : null,
      witnessFile: managed ? this.journal.paths.witness : null,
      recent,
      canEnroll: !this.store.recoveryStatus()?.isolated && (!managed || this.fault?.code === 'WITHDRAWAL_ENROLLMENT'),
      freshness: 'local_consistency_only',
      fullRevocationHistoryVerified: false,
    };
  }
  assertAuthority() {
    this.assertLive();
    if (this.store.recoveryStatus()?.isolated)
      throw error('WITHDRAWAL_RESTORE_ISOLATED', '恢复副本没有原资料的权威记录能力');
  }
  replayCapability() {
    this.assertAuthority();
    if (this.db.isTransaction) throw error('WITHDRAWAL_SOURCE_BUSY', '来源正在提交资料，暂不签发恢复核对能力');
    const data = this.synchronize();
    if (!data || !data.bindingConfirmed) return null;
    const capability = Object.freeze({});
    capabilities.set(capability, this);
    return capability;
  }
  safeReplayCapability() {
    try {
      return this.replayCapability();
    } catch {
      return null;
    }
  }
  close() {
    this.closed = true;
    this.journal.close();
  }
}

/** The capability is a live source object, never a serialized path, flag, or events array. */
export function withdrawalProtectedRoots(capability) {
  if (capability == null) return [];
  const manager = capabilities.get(capability);
  if (!manager) throw error('WITHDRAWAL_CAPABILITY', '恢复核对能力不是可信签发对象');
  manager.assertAuthority();
  return [manager.store.directory, manager.journal.paths.root, manager.journal.paths.witness];
}
export function replaySupportedWithdrawals(db, capability, {backupPrefix = undefined} = {}) {
  if (capability == null)
    return {status: 'not_checked', applied: false, reason: '没有可核对的独立记录来源', coverageComplete: false};
  const manager = capabilities.get(capability);
  if (!manager) throw error('WITHDRAWAL_CAPABILITY', '恢复核对能力不是可信签发对象');
  manager.assertAuthority();
  const isolation = JSON.parse(
    db.prepare("SELECT value FROM settings WHERE key='p0.restoreIsolation'").get()?.value || 'null'
  );
  if (db === manager.db || isolation?.isolated !== true || isolation.revocationHistoryVerified !== false)
    throw error('WITHDRAWAL_TARGET', '独立核对只写入保持隔离的恢复副本');
  if (manager.db.isTransaction) throw error('WITHDRAWAL_SOURCE_BUSY', '来源仍有未提交资料，不能据此确认恢复进度');
  if (libraryId(db) !== manager.libraryId)
    return {status: 'different_library', applied: false, reason: '独立记录不属于这份备份', coverageComplete: false};
  const data = manager.synchronize();
  if (!data?.bindingConfirmed) throw error('WITHDRAWAL_CAPABILITY', '独立记录尚未完成登记');
  const initial = backupPrefix === undefined ? checkpoint(db) : backupPrefix;
  try {
    validatePrefix(initial, data);
    validatePrefix(checkpoint(db), data);
  } catch (e) {
    return {status: 'prefix_mismatch', applied: false, reason: e.message, coverageComplete: false};
  }
  const result = transaction(db, () => materialize(db, data, {allowMissing: true}));
  return {
    expectedTables: {
      withdrawal_state: [
        {
          id: 1,
          anchor_id: data.metadata.anchorId,
          library_id: data.metadata.libraryId,
          genesis_hash: data.genesis,
          coverage_started: data.metadata.startedAt,
          applied_sequence: data.sequence,
          applied_hash: data.headHash,
        },
      ],
      withdrawal_effects: data.effects.map(e => ({...e})),
    },
    status: initial ? 'supported_withdrawals_applied' : 'known_withdrawals_only',
    applied: true,
    anchorId: data.metadata.anchorId,
    sequence: data.sequence,
    hash: data.headHash,
    effectCount: data.effects.length,
    addedEffects: result.addedEffects,
    backupSequence: initial?.applied_sequence ?? null,
    backupHash: initial?.applied_hash ?? null,
    coverageStarted: data.metadata.startedAt,
    coveredKinds: [...WITHDRAWAL_KINDS],
    coverageComplete: false,
    revocationHistoryVerified: false,
    reason: initial
      ? '已应用四类可验证停用记录，完整权限和删除范围仍未核对。'
      : '备份早于独立登记，只应用可核对的停用记录，不能证明更早历史完整。',
  };
}
