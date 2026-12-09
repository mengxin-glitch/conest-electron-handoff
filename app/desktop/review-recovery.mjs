import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {SCHEMA_VERSION, TABLE_COLUMNS, validateSchema} from '../core/schema.mjs';
import {withdrawalFileIdentity} from '../core/withdrawal-ledger.mjs';
import {prepareRead} from '../core/read-statement.mjs';
import {contentHash, MEMORY_KINDS, operationObservation} from '../core/memory-policy.mjs';
import {sourceBody} from '../core/memory-schema.mjs';
import {storyReceipt, storyProgressEvidence} from '../core/story-evidence.mjs';
import {readHomeAwayArchive} from '../core/home-away.mjs';
import {createContinuityService, PRIVATE_READ_METHODS} from './continuity-service.mjs';

const registryKey = 'review.restores.v1';
const isolationKey = 'p0.restoreIsolation';
const databaseName = 'life.sqlite';
const reportName = 'restore-report.json';
const incompleteMarkers = ['BACKUP_BUNDLE.json', 'RESTORE_INCOMPLETE.json', 'INCOMPLETE.json'];
const ownerPrincipal = 'human:local-owner';
const pageSize = 30;
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const samePath = (a, b) => path.relative(a, b) === '';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 160 &&
  value.trim() === value &&
  value.isWellFormed() &&
  !/[\u0000-\u001f\u007f]/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const time = value => (Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null);
const errorText = {
  REVIEW_RESTORE_OWNER: '请在生成这份恢复副本的可写评审档中打开。',
  REVIEW_RESTORE_PATH: '请选择已经完成恢复的独立资料目录。',
  REVIEW_RESTORE_UNREGISTERED: '这份副本未在当前评审档登记。请先从备份恢复。',
  REVIEW_RESTORE_CHANGED: '登记的恢复副本或报告已变化。请重新恢复到新目录。',
  REVIEW_RESTORE_UNVERIFIED: '隔离状态或恢复报告未通过核对。',
  REVIEW_RECOVERY_CLOSED: '隔离查阅已关闭。',
  REVIEW_RECOVERY_ACTION: '隔离查阅仅支持查看历史资料。',
  REVIEW_RECOVERY_ARGUMENTS: '查阅参数无效。',
  REVIEW_RECOVERY_SCOPE: '记录与所选角色、会话或版本不匹配。',
  REVIEW_RECOVERY_EVIDENCE: '条目出处或稿件绑定未通过核对。',
  REVIEW_RECOVERY_READ: '读取隔离副本失败。',
};
const failure = code => Object.assign(new Error(errorText[code]), {code});
function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function localPath(value) {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    !path.isAbsolute(value) ||
    (process.platform === 'win32' && (!/^[A-Z]:[\\/]/i.test(value) || value.slice(2).includes(':')))
  ) {
    throw failure('REVIEW_RESTORE_PATH');
  }
  return path.resolve(value);
}
function physicalPath(file, {directory = false} = {}) {
  const identity = withdrawalFileIdentity(file, {directory});
  const canonical = fs.realpathSync.native(file);
  if (!samePath(file, canonical)) throw failure('REVIEW_RESTORE_PATH');
  return {canonical, identity};
}
function sameOrInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function reviewOwner(studio) {
  try {
    const store = studio?.db;
    if (!store || studio.closed || store.recoveryStatus() != null) throw failure('REVIEW_RESTORE_OWNER');
    const root = physicalPath(localPath(store.directory), {directory: true});
    return {
      store,
      directory: root.canonical,
      directoryIdentity: root.identity,
      databaseIdentity: physicalPath(path.join(root.canonical, databaseName)).identity,
    };
  } catch {
    throw failure('REVIEW_RESTORE_OWNER');
  }
}
function registry(owner) {
  const saved = owner.store.setting(registryKey);
  if (
    saved?.format === 1 &&
    typeof saved.owner?.directory === 'string' &&
    samePath(saved.owner.directory, owner.directory) &&
    saved.owner.directoryIdentity === owner.directoryIdentity &&
    saved.owner.databaseIdentity === owner.databaseIdentity &&
    Array.isArray(saved.entries)
  )
    return saved.entries;
  return [];
}
function disagree(owner, target) {
  if (
    sameOrInside(owner.directory, target.directory) ||
    sameOrInside(target.directory, owner.directory) ||
    owner.databaseIdentity === target.databaseIdentity
  )
    throw failure('REVIEW_RESTORE_PATH');
}
function requireAbsent(directory, names) {
  if (names.some(name => fs.lstatSync(path.join(directory, name), {throwIfNoEntry: false}))) {
    throw failure('REVIEW_RESTORE_PATH');
  }
}
function inspectTarget(directory) {
  const root = physicalPath(directory, {directory: true});
  const file = path.join(root.canonical, databaseName);
  const base = physicalPath(file);
  requireAbsent(root.canonical, [
    ...incompleteMarkers,
    ...['-journal', '-wal', '-shm'].map(suffix => databaseName + suffix),
  ]);
  return {
    directory: root.canonical,
    directoryIdentity: root.identity,
    databaseIdentity: base.identity,
    file: base.canonical,
  };
}
function sameTarget(left, right) {
  return (
    samePath(left.directory, right.directory) &&
    left.directoryIdentity === right.directoryIdentity &&
    left.databaseIdentity === right.databaseIdentity
  );
}
function readBoundFile(file, identity, read) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd, {bigint: true});
    if (!stat.isFile() || stat.nlink !== 1n || `${stat.dev}:${stat.ino}` !== identity) {
      throw failure('REVIEW_RESTORE_CHANGED');
    }
    return read(fd, stat);
  } finally {
    fs.closeSync(fd);
  }
}
function readReport(target) {
  const file = path.join(target.directory, reportName);
  const {identity} = physicalPath(file);
  return readBoundFile(file, identity, (fd, stat) => {
    if (stat.size < 2n || stat.size > 4_194_304n) throw failure('REVIEW_RESTORE_UNVERIFIED');
    const bytes = Buffer.alloc(Number(stat.size));
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw failure('REVIEW_RESTORE_UNVERIFIED');
    const report = readJson(bytes.toString('utf8'));
    if (
      report?.schemaVersion !== SCHEMA_VERSION ||
      !validIsolation(report.isolation) ||
      report.backupId !== report.isolation.backupId ||
      report.restoredAt !== report.isolation.restoredAt ||
      !object(report.comparison) ||
      Object.keys(report.comparison).length !== Object.keys(TABLE_COLUMNS).length ||
      !Object.keys(TABLE_COLUMNS).every(name => {
        const row = report.comparison[name];
        return (
          row?.equal === true &&
          Number.isSafeInteger(row.count) &&
          row.count >= 0 &&
          typeof row.actualSha256 === 'string' &&
          sha256.test(row.actualSha256) &&
          row.actualSha256 === row.expectedSha256
        );
      })
    )
      throw failure('REVIEW_RESTORE_UNVERIFIED');
    return {isolation: report.isolation, reportHash: createHash('sha256').update(bytes).digest('hex')};
  });
}
function validIsolation(value) {
  return (
    value?.isolated === true &&
    value.requiresCredentialReentry === true &&
    value.revocationHistoryVerified === false &&
    typeof value.restoreId === 'string' &&
    uuid.test(value.restoreId) &&
    typeof value.backupId === 'string' &&
    uuid.test(value.backupId) &&
    typeof value.restoredAt === 'string' &&
    Number.isFinite(Date.parse(value.restoredAt))
  );
}
function checkedIsolation(db, expected) {
  const row = prepareRead(db, 'SELECT value FROM settings WHERE key=?').get(isolationKey);
  const state = readJson(row?.value);
  if (!validIsolation(state) || ['restoreId', 'backupId', 'restoredAt'].some(key => state[key] !== expected[key])) {
    throw failure('REVIEW_RESTORE_UNVERIFIED');
  }
  const platform = prepareRead(
    db,
    "SELECT paused FROM execution_controls WHERE scope_type='platform' AND scope_id='all'"
  ).get();
  if (
    platform?.paused !== 1 ||
    prepareRead(db, "SELECT 1 FROM settings WHERE key LIKE 'secret:%' LIMIT 1").get() ||
    prepareRead(db, 'SELECT 1 FROM accounts WHERE reply_enabled<>0 LIMIT 1').get()
  ) {
    throw failure('REVIEW_RESTORE_UNVERIFIED');
  }
  return state;
}
function checkJournalHeader(target) {
  // Reject a WAL header before SQLite opens the database, even when its WAL
  // companions are absent. This branch never creates or recovers a sidecar.
  readBoundFile(target.file, target.databaseIdentity, fd => {
    const header = Buffer.alloc(20);
    if (
      fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.toString('ascii', 0, 16) !== 'SQLite format 3\0' ||
      header[18] !== 1 ||
      header[19] !== 1
    ) {
      throw failure('REVIEW_RESTORE_UNVERIFIED');
    }
  });
}
function openReadOnly(target, expected) {
  checkJournalHeader(target);
  const db = new DatabaseSync(target.file, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    if (validateSchema(db) !== SCHEMA_VERSION || db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') {
      throw failure('REVIEW_RESTORE_UNVERIFIED');
    }
    checkedIsolation(db, expected);
    if (!sameTarget(inspectTarget(target.directory), target)) throw failure('REVIEW_RESTORE_CHANGED');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
function publicError(error, fallback) {
  if (Object.hasOwn(errorText, error?.code)) return failure(error.code);
  return failure(fallback);
}

/** Trusted host only: call after restoreBackup returns a successful publication. */
export function registerReviewRestore(studio, directory) {
  const owner = reviewOwner(studio);
  try {
    const target = inspectTarget(localPath(directory));
    disagree(owner, target);
    const {isolation, reportHash} = readReport(target);
    openReadOnly(target, isolation).close();
    const {restoreId, backupId, restoredAt} = isolation;
    const {directory: root, directoryIdentity, databaseIdentity} = target;
    const entry = {directory: root, directoryIdentity, databaseIdentity, restoreId, backupId, restoredAt, reportHash};
    const entries = registry(owner);
    const prior = entries.find(row => row?.restoreId === restoreId);
    if (prior) {
      if (!sameTarget(prior, entry) || prior.reportHash !== reportHash) throw failure('REVIEW_RESTORE_CHANGED');
    } else {
      const {directory, directoryIdentity, databaseIdentity} = owner;
      owner.store.setSetting(registryKey, {
        format: 1,
        owner: {directory, directoryIdentity, databaseIdentity},
        entries: [
          ...entries.filter(row => typeof row?.directory === 'string' && !samePath(row.directory, root)),
          entry,
        ],
      });
    }
    return Object.freeze({directory: root, restoreId});
  } catch (error) {
    throw publicError(error, 'REVIEW_RESTORE_UNVERIFIED');
  }
}

export function latestRegisteredReviewRestore(studio) {
  const entry = registry(reviewOwner(studio)).findLast(
    row =>
      typeof row?.restoreId === 'string' &&
      uuid.test(row.restoreId) &&
      typeof row.restoredAt === 'string' &&
      Number.isFinite(Date.parse(row.restoredAt))
  );
  return entry ? {restoreId: entry.restoreId, restoredAt: entry.restoredAt} : null;
}

export function registeredReviewRestoreFile(studio, restoreId) {
  if (typeof restoreId !== 'string' || !uuid.test(restoreId)) throw failure('REVIEW_RESTORE_UNREGISTERED');
  const entry = registry(reviewOwner(studio)).find(
    row => row?.restoreId === restoreId && typeof row.directory === 'string'
  );
  if (!entry) throw failure('REVIEW_RESTORE_UNREGISTERED');
  return path.join(entry.directory, databaseName);
}

/** A closure around one registered database. It exposes no SQLite or Store object. */
export function openRegisteredReviewRestore(studio, file, {daily = false} = {}) {
  const owner = reviewOwner(studio);
  const selected = localPath(file);
  if (path.basename(selected) !== databaseName) throw failure('REVIEW_RESTORE_PATH');
  const entry = registry(owner).find(
    row => typeof row?.directory === 'string' && samePath(row.directory, path.dirname(selected))
  );
  if (!entry) throw failure('REVIEW_RESTORE_UNREGISTERED');
  let target, db;
  try {
    target = inspectTarget(path.dirname(selected));
    disagree(owner, target);
    if (!sameTarget(target, entry)) throw failure('REVIEW_RESTORE_CHANGED');
    const {isolation, reportHash} = readReport(target);
    if (
      entry.reportHash !== reportHash ||
      ['restoreId', 'backupId', 'restoredAt'].some(key => entry[key] !== isolation[key])
    ) {
      throw failure('REVIEW_RESTORE_CHANGED');
    }
    db = openReadOnly(target, isolation);
  } catch (error) {
    throw publicError(error, 'REVIEW_RESTORE_CHANGED');
  }
  let closed = false,
    continuity;
  try {
    if (daily) continuity = createContinuityService({db: {db}}, {readOnly: true});
  } catch (error) {
    db.close();
    throw publicError(error, 'REVIEW_RECOVERY_READ');
  }
  function close() {
    if (!closed) {
      closed = true;
      db.close();
    }
  }
  return Object.freeze({
    invoke(action, args = {}) {
      try {
        if (closed || studio.closed) throw failure('REVIEW_RECOVERY_CLOSED');
        const privateMethod =
          daily && Object.hasOwn(PRIVATE_READ_METHODS, action) ? PRIVATE_READ_METHODS[action] : null;
        const fields = privateMethod ? args : validateAction(action, args);
        if (!sameTarget(inspectTarget(target.directory), target)) throw failure('REVIEW_RESTORE_CHANGED');
        checkJournalHeader(target);
        db.exec('BEGIN');
        try {
          const isolation = checkedIsolation(db, entry);
          const value = privateMethod
            ? continuity[privateMethod](fields)
            : project(db, isolation, action, fields, daily);
          if (!sameTarget(inspectTarget(target.directory), target)) throw failure('REVIEW_RESTORE_CHANGED');
          return {ok: true, value};
        } finally {
          db.exec('ROLLBACK');
        }
      } catch (error) {
        const result = publicError(error, 'REVIEW_RECOVERY_READ');
        return {ok: false, error: result.message, code: result.code};
      }
    },
    close,
  });
}

const scopeIds = ['roleId', 'conversationId'];
const pageFields = [...scopeIds, 'before'];
const actions = new Map([
  ['recovery.status', []],
  ['recovery.roles', []],
  ['recovery.homeAway', []],
  ['recovery.conversations', ['roleId']],
  ['recovery.history', pageFields],
  ['recovery.memories', pageFields],
  ['recovery.stories', pageFields],
  ['recovery.source', [...scopeIds, 'memoryId', 'versionId', 'sourceId']],
  ['recovery.draft', [...scopeIds, 'storyId', 'taskId']],
]);
function validateAction(action, args) {
  const allowed = actions.get(action);
  if (!allowed) throw failure('REVIEW_RECOVERY_ACTION');
  if (
    !object(args) ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(args)) ||
    Reflect.ownKeys(args).some(
      key => !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key), 'value')
    ) ||
    allowed.some(key =>
      key === 'before' ? args[key] != null && !positive(args[key]) : !Object.hasOwn(args, key) || !id(args[key])
    )
  ) {
    throw failure('REVIEW_RECOVERY_ARGUMENTS');
  }
  return args;
}
function sameArray(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((item, i) => item === b[i]);
}
const conversationSql = `SELECT c.id,c.role_id,c.room,c.channel,c.scene_id,c.route_json,c.audience_json,s.name,s.state
  FROM conversations c JOIN scenes s ON s.id=c.scene_id
  WHERE c.role_id=? AND c.channel IN ('desktop','qq-private') AND c.audience_verified=1
    AND s.kind='private' AND s.world_id IS NULL`;
function checkedConversation(db, row) {
  if (!row) return null;
  const route = readJson(row.route_json);
  if (route?.kind !== row.channel || route.room !== row.room) return null;
  let human = ownerPrincipal;
  if (row.channel === 'desktop') {
    if (route.owner !== ownerPrincipal || Object.keys(route).length !== 3) return null;
  } else {
    if (
      !id(route.accountId) ||
      !/^[1-9]\d{4,14}$/.test(route.selfId) ||
      !/^[1-9]\d{4,14}$/.test(route.userId) ||
      Object.keys(route).length !== 5
    )
      return null;
    human = 'human:qq:' + route.userId;
  }
  const audience = [human, 'role:' + row.role_id].sort();
  const members = prepareRead(
    db,
    "SELECT principal FROM scene_members WHERE scene_id=? AND state='active' ORDER BY principal"
  ).all(row.scene_id);
  return sameArray(readJson(row.audience_json), audience) &&
    sameArray(
      members.map(row => row.principal),
      audience
    )
    ? row
    : null;
}
function scoped(db, {roleId, conversationId}) {
  const row = prepareRead(db, conversationSql + ' AND c.id=?').get(roleId, conversationId);
  const scope = checkedConversation(db, row);
  if (!scope) throw failure('REVIEW_RECOVERY_SCOPE');
  return scope;
}
function page(rows, map) {
  const head = rows.slice(0, pageSize);
  return {items: head.map(map).filter(Boolean), nextCursor: rows.length > pageSize ? head.at(-1).position : null};
}
function effect(db, kind, target) {
  return !!prepareRead(db, 'SELECT 1 FROM withdrawal_effects WHERE kind=? AND target_id=?').get(kind, target);
}
function knownSource(db, scope, sourceId) {
  const src = prepareRead(
    db,
    `SELECT id,kind,ref_id,role_id,conversation_id,status,version,body_hash,body,audience_json,metadata_json,created
    FROM content_sources WHERE id=? AND role_id=? AND conversation_id=?`
  ).get(sourceId, scope.role_id, scope.id);
  return src?.audience_json === scope.audience_json ? src : null;
}
function sourceState(db, src) {
  if (src.status === 'retracted' || effect(db, 'source', src.id)) return 'withdrawn';
  return src.status === 'active' && readJson(src.metadata_json)?.reviewState === 'ready' ? 'archived' : 'needs_review';
}
function checkedSourceBody(db, scope, src) {
  const body = sourceBody(db, src, scope);
  if (typeof body !== 'string' || contentHash(body) !== src.body_hash) throw failure('REVIEW_RECOVERY_EVIDENCE');
  return body;
}
function history(db, scope, before) {
  const rows = prepareRead(
    db,
    `SELECT m.id,m.speaker,m.created,o.sequence AS position,s.id AS sourceId,
    sc.status AS contextState
    FROM messages m JOIN runtime_order o ON o.message_id=m.id AND o.kind='message'
    LEFT JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id AND s.role_id=m.role_id AND s.conversation_id=?
    LEFT JOIN message_derivations d ON d.message_id=m.id AND d.role_id=m.role_id
    LEFT JOIN scoped_contexts sc ON sc.id=d.context_id AND sc.role_id=m.role_id AND sc.conversation_id=? AND sc.scene_id=?
    WHERE m.role_id=? AND m.room=? AND m.speaker IN ('user','assistant')
      AND m.source NOT IN ('story-draft','memory-proposal') AND (? IS NULL OR o.sequence<?)
    ORDER BY o.sequence DESC LIMIT ?`
  ).all(scope.id, scope.id, scope.scene_id, scope.role_id, scope.room, before, before, pageSize + 1);
  return page(rows, row => {
    const source = row.sourceId && knownSource(db, scope, row.sourceId);
    let state = 'needs_review',
      body = null;
    if (source) {
      try {
        body = checkedSourceBody(db, scope, source);
        state = sourceState(db, source);
        if (state === 'archived' && row.speaker === 'assistant' && row.contextState !== 'valid') state = 'disabled';
      } catch {
        /* A changed or unbound payload stays out of the response. */
      }
    }
    return {id: row.id, speaker: row.speaker, body, created: time(row.created), state, usable: false};
  });
}
function refsFor(row) {
  const source = readJson(row.source_ids_json);
  if (!Array.isArray(source) || source.length > 128) return [];
  const counts = new Map();
  for (const ref of source) if (id(ref?.id)) counts.set(ref.id, (counts.get(ref.id) || 0) + 1);
  return source.filter(
    ref =>
      object(ref) &&
      counts.get(ref.id) === 1 &&
      positive(ref.version) &&
      typeof ref.hash === 'string' &&
      sha256.test(ref.hash)
  );
}
const memorySql = `SELECT m.id AS memoryId,m.status AS memoryStatus,v.id AS versionId,v.number,v.rowid AS position,
  v.content,v.status,v.created,v.claim_json,v.source_ids_json,h.version_id AS head
  FROM memories m JOIN memory_versions v ON v.memory_id=m.id
  JOIN memory_heads h ON h.memory_id=m.id
  WHERE m.role_id=? AND m.room=? AND v.scene_id=? AND v.audience_json=?`;
const memoryScope = scope => [scope.role_id, scope.room, scope.scene_id, scope.audience_json];
function memoryState(db, row, claim) {
  if (row.status === 'retracted' || row.memoryStatus === 'retracted' || effect(db, 'memory_version', row.versionId))
    return 'withdrawn';
  if (row.head !== row.versionId) return 'superseded';
  return claim?.reviewState === 'ready' ? 'archived' : 'needs_review';
}
function memories(db, scope, before) {
  const rows = prepareRead(db, memorySql + ' AND (? IS NULL OR v.rowid<?) ORDER BY v.rowid DESC LIMIT ?').all(
    ...memoryScope(scope),
    before,
    before,
    pageSize + 1
  );
  return page(rows, row => {
    const claim = readJson(row.claim_json);
    const sources = refsFor(row).flatMap(ref => {
      const source = knownSource(db, scope, ref.id);
      return source ? [{id: ref.id, version: ref.version, kind: publicSourceKind(source.kind)}] : [];
    });
    return {
      memoryId: row.memoryId,
      versionId: row.versionId,
      number: row.number,
      body: row.content,
      kind: MEMORY_KINDS.includes(claim?.kind) ? claim.kind : null,
      created: time(row.created),
      current: row.head === row.versionId,
      state: memoryState(db, row, claim),
      usable: false,
      sources,
    };
  });
}
function publicSourceKind(kind) {
  return ['message', 'owner_note', 'external', 'persona', 'model_operation', 'role_choice_proposal'].includes(kind)
    ? kind
    : 'other';
}
function memorySource(db, scope, {memoryId, versionId, sourceId}) {
  const row = prepareRead(db, memorySql + ' AND m.id=? AND v.id=?').get(...memoryScope(scope), memoryId, versionId);
  const refs = row ? refsFor(row).filter(ref => ref.id === sourceId) : [];
  const src = refs.length === 1 && knownSource(db, scope, sourceId);
  if (!src) throw failure('REVIEW_RECOVERY_SCOPE');
  const sourceStatus = sourceState(db, src);
  const parentState = memoryState(db, row, readJson(row.claim_json));
  const kind = publicSourceKind(src.kind);
  const result = {
    id: sourceId,
    version: refs[0].version,
    kind,
    created: time(src.created),
    body: null,
    state: sourceStatus !== 'archived' ? sourceStatus : parentState,
    usable: false,
  };
  if (src.version !== refs[0].version || src.body_hash !== refs[0].hash) {
    return {...result, state: sourceStatus === 'withdrawn' ? 'withdrawn' : 'changed'};
  }
  try {
    const body = checkedSourceBody(db, scope, src);
    const meta = readJson(src.metadata_json);
    if (meta?.storyProgress) {
      const evidence = storyProgressEvidence(db, meta.storyProgress.taskId);
      const receipt = checkedStory(db, scope, evidence.storyId, evidence.taskId);
      if (
        kind !== 'external' ||
        evidence.receiptHash !== meta.storyProgress.receiptHash ||
        evidence.storyId !== meta.storyProgress.storyId ||
        evidence.id !== src.ref_id ||
        body !== operationObservation(evidence)
      ) {
        throw failure('REVIEW_RECOVERY_EVIDENCE');
      }
      if (receipt.state !== 'archived' && result.state === 'archived') result.state = receipt.state;
    }
    return {...result, body, ...(kind === 'message' ? {messageId: src.ref_id} : {})};
  } catch {
    return {...result, state: sourceStatus === 'withdrawn' ? 'withdrawn' : 'needs_review'};
  }
}
function checkedStory(db, scope, storyId, taskId) {
  const receipt = storyReceipt(db, taskId);
  const {event, task} = receipt;
  if (
    scope.channel !== 'desktop' ||
    scope.room !== 'desktop' ||
    event.storyId !== storyId ||
    event.roleId !== scope.role_id ||
    event.sceneId !== scope.scene_id ||
    event.conversationId !== scope.id ||
    task.route_json !== scope.route_json
  ) {
    throw failure('REVIEW_RECOVERY_SCOPE');
  }
  const context = prepareRead(
    db,
    `SELECT status FROM scoped_contexts
    WHERE id=? AND role_id=? AND conversation_id=? AND scene_id=? AND route_json=? AND audience_json=?`
  ).get(event.contextId, scope.role_id, scope.id, scope.scene_id, scope.route_json, scope.audience_json);
  if (!context) throw failure('REVIEW_RECOVERY_EVIDENCE');
  let exact = true,
    withdrawn = false,
    needsReview = false;
  for (const binding of receipt.bindings) {
    const source = knownSource(db, scope, binding.sourceId);
    if (!source || source.kind !== 'message' || source.ref_id !== binding.messageId)
      throw failure('REVIEW_RECOVERY_EVIDENCE');
    const status = sourceState(db, source);
    if (source.version !== binding.version || source.body_hash !== binding.hash) exact = false;
    if (status === 'withdrawn') withdrawn = true;
    if (status === 'needs_review') needsReview = true;
  }
  let state = 'archived';
  if (withdrawn) state = 'withdrawn';
  else if (!exact) state = 'changed';
  else if (needsReview) state = 'needs_review';
  else if (context.status !== 'valid') state = 'disabled';
  return {...receipt, state, exact};
}
function checkedDraft(db, scope, storyId, taskId, expectedMessageId = null) {
  const receipt = checkedStory(db, scope, storyId, taskId);
  const {event, draft} = receipt;
  if (
    !draft ||
    !positive(event.draft.number) ||
    event.draft.number > receipt.work.draftCount ||
    time(event.created) === null ||
    (expectedMessageId !== null && expectedMessageId !== draft.id)
  ) {
    throw failure('REVIEW_RECOVERY_EVIDENCE');
  }
  const source = knownSource(db, scope, event.draft.sourceId);
  // Verify that the draft's actual body is still the one in its saved receipt.
  const body = receipt.exact ? checkedSourceBody(db, scope, source) : null;
  return {
    storyId,
    taskId,
    number: event.draft.number,
    title: event.planAfter.title,
    created: event.created,
    state: receipt.state,
    usable: false,
    body,
  };
}
function stories(db, scope, before) {
  if (scope.room !== 'desktop' || scope.channel !== 'desktop') return page([], () => null);
  const rows = prepareRead(
    db,
    `SELECT m.id AS messageId,t.id AS taskId,t.input_json,o.sequence AS position
    FROM messages m JOIN runtime_order o ON o.message_id=m.id AND o.kind='message'
    JOIN task_messages tm ON tm.message_id=m.id AND tm.phase='output'
    JOIN runtime_tasks t ON t.id=tm.task_id AND t.role_id=m.role_id AND t.room=m.room
    WHERE m.role_id=? AND m.room=? AND m.speaker='assistant' AND m.source='story-draft'
      AND t.conversation_id=? AND t.scene_id=? AND (? IS NULL OR o.sequence<?)
    ORDER BY o.sequence DESC LIMIT ?`
  ).all(scope.role_id, scope.room, scope.id, scope.scene_id, before, before, pageSize + 1);
  return page(rows, row => {
    const storyId = readJson(row.input_json)?.story?.id;
    if (!id(storyId)) return null;
    try {
      const {body, ...item} = checkedDraft(db, scope, storyId, row.taskId, row.messageId);
      return item;
    } catch {
      return null;
    }
  });
}
function project(db, isolation, action, args, daily = false) {
  if (action === 'recovery.status') {
    const {restoreId, backupId, restoredAt} = isolation;
    return {
      isolated: true,
      readOnly: true,
      verified: true,
      restoreId,
      backupId,
      restoredAt,
      schemaVersion: SCHEMA_VERSION,
      revocationHistoryVerified: false,
      ...(daily ? {daily: true} : {}),
    };
  }
  if (action === 'recovery.homeAway') return readHomeAwayArchive(db);
  if (action === 'recovery.roles')
    return prepareRead(db, 'SELECT id,name FROM roles ORDER BY created,id')
      .all()
      .map(row => ({...row}));
  if (action === 'recovery.conversations') {
    if (!prepareRead(db, 'SELECT 1 FROM roles WHERE id=?').get(args.roleId)) throw failure('REVIEW_RECOVERY_SCOPE');
    return prepareRead(db, conversationSql + " ORDER BY c.room<>'desktop',c.created,c.id")
      .all(args.roleId)
      .filter(row => checkedConversation(db, row))
      .map(({id, name, channel, state, room}) => ({
        id,
        name,
        channel,
        state,
        ...(daily && channel === 'desktop' ? {room} : {}),
      }));
  }
  const scope = scoped(db, args),
    before = args.before ?? null;
  switch (action) {
    case 'recovery.history':
      return history(db, scope, before);
    case 'recovery.memories':
      return memories(db, scope, before);
    case 'recovery.source':
      return memorySource(db, scope, args);
    case 'recovery.stories':
      return stories(db, scope, before);
    case 'recovery.draft':
      return checkedDraft(db, scope, args.storyId, args.taskId);
    default:
      throw failure('REVIEW_RECOVERY_ACTION');
  }
}
