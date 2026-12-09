import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {SCHEMA_VERSION, validateSchema} from '../core/schema.mjs';
import {enrollmentSetting, withdrawalFileIdentity, withdrawalPaths} from '../core/withdrawal-ledger.mjs';
import {PRIVATE_CANDIDATE} from '../core/offline-environment.mjs';
import {MemoryStore} from '../core/memory-store.mjs';
import {normalizeModelSettings, publishRoleModel, transaction} from '../core/role-models.mjs';
import {readStoryWork, storyHash, storyKeys, storyReceipt, storySetting} from '../core/story-evidence.mjs';
import {turnOrderStatus} from '../core/turn-order.mjs';
import {friendDemoSettings} from './friend-model.mjs';

const MARKER = 'original.trial.v1';
const READY = 'original-trial-ready.json';
const LIBRARY_ID = 'p1b.libraryIdentity';
const MAX_BYTES = 128 * 1024 * 1024;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const error = (code, message) => Object.assign(Error(message), {code});
const invalid = () => error('ORIGINAL_TRIAL_BINDING', '原档或试接副本的资料、原私聊和稿件绑定核对失败。');
const sourceBusy = () =>
  error('ORIGINAL_TRIAL_SOURCE_BUSY', '原资料仍在写入或含待处理任务。请退出日用版，再建立试接副本。');
const occupied = () => error('ORIGINAL_TRIAL_OCCUPIED', '试接资料位置已有内容，请保留现有副本。');
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
function ordinary(file, directory = false) {
  if (
    !path.isAbsolute(file) ||
    file !== path.normalize(file) ||
    path.relative(file, fs.realpathSync.native(file)) !== ''
  )
    throw invalid();
  return withdrawalFileIdentity(file, {directory});
}
function optional(file, directory = false) {
  return fs.lstatSync(file, {throwIfNoEntry: false}) ? ordinary(file, directory) : null;
}
function snapshotTraits(directory) {
  const file = path.join(directory, 'life.sqlite');
  const physical = {
    sourceDirectory: directory,
    sourceDirectoryIdentity: ordinary(directory, true),
    sourceDatabaseIdentity: ordinary(file),
  };
  const info = fs.statSync(file, {bigint: true});
  if (info.size < 512n || info.size > BigInt(MAX_BYTES)) throw invalid();
  if (optional(file + '-journal') || (optional(file + '-wal') && fs.statSync(file + '-wal').size)) throw sourceBusy();
  optional(file + '-shm');
  const ledger = withdrawalPaths(directory);
  if (fs.lstatSync(ledger.root, {throwIfNoEntry: false}) || fs.lstatSync(ledger.witness, {throwIfNoEntry: false}))
    throw invalid();
  return {file, physical, size: String(info.size), modified: String(info.mtimeNs)};
}
function sameSource(before, bytesHash) {
  const now = snapshotTraits(before.physical.sourceDirectory);
  if (
    !same(before, now) ||
    digest(fs.readFileSync(now.file)) !== bytesHash ||
    !same(now, snapshotTraits(now.physical.sourceDirectory))
  )
    throw sourceBusy();
}
function readOnly(file) {
  ordinary(file);
  if (optional(file + '-journal')) throw invalid();
  const wal = optional(file + '-wal') && fs.statSync(file + '-wal').size;
  optional(file + '-shm');
  const uri =
    pathToFileURL(file).href +
    (wal ? '?mode=ro&vfs=' + (process.platform === 'win32' ? 'win32-none' : 'unix-none') : '?mode=ro&immutable=1');
  const db = new DatabaseSync(uri, {readOnly: true});
  try {
    if (wal) db.exec('PRAGMA locking_mode=EXCLUSIVE');
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
function found(db, sql, ...args) {
  return !!db.prepare(sql).get(...args);
}
function setting(db, key) {
  return storySetting(db, key);
}
function turnScope(db) {
  const row = db
    .prepare(
      `SELECT c.id AS conversationId,c.role_id AS roleId,c.scene_id AS sceneId,
    c.route_json AS route,c.audience_json AS audience,s.version AS sceneVersion
    FROM family_home f JOIN conversations c ON c.role_id=f.fish JOIN scenes s ON s.id=c.scene_id
    WHERE f.id=1 AND c.room='desktop' AND c.channel='desktop' AND c.audience_verified=1
      AND s.kind='private' AND s.world_id IS NULL AND s.state='active'`
    )
    .get();
  if (!row || ![row.conversationId, row.roleId, row.sceneId].every(uuid)) throw invalid();
  const expected = ['human:local-owner', `role:${row.roleId}`].sort();
  const members = db
    .prepare("SELECT principal FROM scene_members WHERE scene_id=? AND state='active' ORDER BY principal")
    .all(row.sceneId)
    .map(item => item.principal);
  if (
    !same(JSON.parse(row.audience), expected) ||
    !same(members, expected) ||
    !same(JSON.parse(row.route), {kind: 'desktop', room: 'desktop', owner: 'human:local-owner'})
  )
    throw invalid();
  const storyId = setting(db, storyKeys.head(row.conversationId));
  if (!uuid(storyId)) throw invalid();
  const work = readStoryWork(db, storyId);
  if (
    work.roleId !== row.roleId ||
    work.conversationId !== row.conversationId ||
    work.sceneId !== row.sceneId ||
    work.sceneVersion !== row.sceneVersion ||
    work.systemHold ||
    work.draftCount < 1
  )
    throw invalid();
  return {roleId: row.roleId, conversationId: row.conversationId, sceneId: row.sceneId, work};
}
function verifyDrafts(db, scope, profile) {
  const {work, roleId} = scope;
  if (work.profile !== profile || work.draftCount > 500) throw invalid();
  const rows = db
    .prepare(
      `SELECT key,value FROM settings WHERE key GLOB 'story.turn.v1:*'
    AND CASE WHEN json_valid(value) THEN json_extract(value,'$.storyId')=?
      AND json_extract(value,'$.draft.number') IS NOT NULL ELSE 0 END
    ORDER BY json_extract(value,'$.draft.number') LIMIT 501`
    )
    .all(work.id);
  if (rows.length !== work.draftCount) throw invalid();
  const memory = new MemoryStore(db);
  memory.ownerDecisionProfile = () => profile;
  const checkBindings = receipt => {
    for (const ref of receipt.bindings) {
      const row = db.prepare('SELECT version,body_hash FROM content_sources WHERE id=?').get(ref.sourceId);
      if (row?.version !== ref.version || row.body_hash !== ref.hash) throw invalid();
      memory.readSourceForContext(roleId, 'desktop', ref.sourceId);
    }
  };
  for (const [index, row] of rows.entries()) {
    const saved = JSON.parse(row.value);
    if (row.key !== storyKeys.turn(saved.taskId)) throw invalid();
    const receipt = storyReceipt(db, saved.taskId);
    if (receipt.event.storyId !== work.id || receipt.event.draft?.number !== index + 1) throw invalid();
    if (index + 1 === rows.length && receipt.event.taskId !== work.latestDraftTaskId) throw invalid();
    checkBindings(receipt);
  }
  const last = storyReceipt(db, work.lastTurnId);
  if (
    last.event.storyId !== work.id ||
    last.event.draftCountAfter !== work.draftCount ||
    last.event.latestDraftTaskId !== work.latestDraftTaskId ||
    last.event.fields.decision !== work.lastChoice ||
    last.event.fields.reason !== work.lastReason ||
    !same(last.event.planAfter, work.plan)
  )
    throw invalid();
  checkBindings(last);
}
function verifyLibrary(db) {
  if (
    validateSchema(db) !== SCHEMA_VERSION ||
    db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw invalid();
  for (const table of ['accounts', 'attachments', 'withdrawal_state', 'withdrawal_effects']) {
    if (found(db, `SELECT 1 FROM ${table} LIMIT 1`)) throw invalid();
  }
  for (const key of [
    enrollmentSetting,
    'p0.restoreIsolation',
    'review.profile.v1',
    'friendTrial.profile.v1',
    'desktop.integration.sample.version',
  ]) {
    if (found(db, 'SELECT 1 FROM settings WHERE key=?', key)) throw invalid();
  }
}
function localModels(db) {
  const rows = db
    .prepare(
      `SELECT r.id,c.settings_json,c.credential_ref,c.status FROM roles r
    LEFT JOIN role_model_heads h ON h.role_id=r.id LEFT JOIN model_configs c ON c.id=h.config_id AND c.role_id=r.id`
    )
    .all();
  return (
    rows.length > 0 &&
    rows.every(
      row =>
        row.status === 'configured' &&
        row.credential_ref === null &&
        same(JSON.parse(row.settings_json), normalizeModelSettings(friendDemoSettings(row.id)))
    )
  );
}
function physicalAt(directory, file) {
  return {
    sourceDirectory: directory,
    sourceDirectoryIdentity: ordinary(directory, true),
    sourceDatabaseIdentity: ordinary(file),
  };
}
const profileHash = (physical, libraryId) => storyHash({physical, libraryId, restoreId: null});

export function preflightOriginalTrial(profileDirectory) {
  let db;
  try {
    ordinary(profileDirectory, true);
    const library = path.join(profileDirectory, 'library');
    const file = path.join(library, 'life.sqlite');
    const physical = physicalAt(library, file);
    const ready = path.join(library, READY);
    ordinary(ready);
    if (fs.statSync(ready).size > 4096) throw invalid();
    const marker = JSON.parse(fs.readFileSync(ready, 'utf8'));
    const ledger = withdrawalPaths(library);
    if (fs.lstatSync(ledger.root, {throwIfNoEntry: false}) || fs.lstatSync(ledger.witness, {throwIfNoEntry: false}))
      throw invalid();
    db = readOnly(file);
    db.exec('BEGIN');
    verifyLibrary(db);
    const scope = turnScope(db);
    if (
      marker?.format !== 1 ||
      !uuid(marker.realmId) ||
      !uuid(marker.libraryId) ||
      !same(marker, setting(db, MARKER)) ||
      marker.libraryId !== setting(db, LIBRARY_ID) ||
      !same(setting(db, 'offline.profile'), {kind: PRIVATE_CANDIDATE, realmId: marker.realmId}) ||
      marker.libraryDirectory !== library ||
      marker.directoryIdentity !== physical.sourceDirectoryIdentity ||
      marker.fileIdentity !== physical.sourceDatabaseIdentity ||
      marker.roleId !== scope.roleId ||
      marker.conversationId !== scope.conversationId ||
      marker.sceneId !== scope.sceneId ||
      marker.storyId !== scope.work.id ||
      !Number.isSafeInteger(marker.draftCount) ||
      marker.draftCount < 1 ||
      scope.work.draftCount < marker.draftCount ||
      scope.work.profile !== profileHash(physical, marker.libraryId) ||
      scope.work.allowMemory ||
      found(db, "SELECT 1 FROM settings WHERE key GLOB 'secret:*' LIMIT 1") ||
      !localModels(db)
    )
      throw invalid();
    return marker;
  } catch {
    throw invalid();
  } finally {
    db?.close();
  }
}

export function prepareOriginalTrial({sourceDirectory, profileDirectory}) {
  let db,
    target,
    targetIdentity,
    published = false;
  const ownedFiles = new Map();
  const remember = (file, links = 1n) => ownedFiles.set(file, withdrawalFileIdentity(file, {links}));
  try {
    ordinary(path.dirname(profileDirectory), true);
    if (fs.lstatSync(profileDirectory, {throwIfNoEntry: false})) ordinary(profileDirectory, true);
    if (inside(sourceDirectory, profileDirectory) || inside(profileDirectory, sourceDirectory)) throw invalid();
    const before = snapshotTraits(sourceDirectory);
    const bytes = fs.readFileSync(before.file);
    const bytesHash = digest(bytes);
    sameSource(before, bytesHash);
    if (!fs.lstatSync(profileDirectory, {throwIfNoEntry: false})) fs.mkdirSync(profileDirectory);
    ordinary(profileDirectory, true);
    const library = path.join(profileDirectory, 'library');
    try {
      fs.mkdirSync(library);
    } catch (cause) {
      if (cause.code === 'EEXIST') throw occupied();
      throw cause;
    }
    target = library;
    targetIdentity = ordinary(target, true);
    const pending = path.join(target, '.original-trial-pending.sqlite');
    fs.writeFileSync(pending, bytes, {flag: 'wx', mode: 0o600});
    remember(pending);
    db = new DatabaseSync(pending);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON');
    verifyLibrary(db);
    if (
      found(db, "SELECT 1 FROM settings WHERE key IN ('offline.profile','original.trial.v1')") ||
      setting(db, 'safe.mode')?.active ||
      turnOrderStatus(db).externalBlocked
    )
      throw invalid();
    if (found(db, "SELECT 1 FROM runtime_tasks WHERE state IN ('queued','running','ready','sending') LIMIT 1"))
      throw sourceBusy();
    const scope = turnScope(db);
    const oldId = setting(db, LIBRARY_ID);
    if (!uuid(oldId)) throw invalid();
    verifyDrafts(db, scope, profileHash(before.physical, oldId));
    const put = db.prepare(
      'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    );
    transaction(db, () => {
      db.exec(
        "DELETE FROM settings WHERE key GLOB 'secret:*' OR key IN ('model','modelTemplateSource','review.restores.v1') OR key GLOB 'boot.*'"
      );
      for (const {id: roleId} of db.prepare('SELECT id FROM roles').all()) {
        publishRoleModel(db, {roleId, settings: friendDemoSettings(roleId), clearCredential: true});
      }
    });
    // Remove deleted pages in this new copy before publishing it.
    db.exec('VACUUM');
    const id = randomUUID();
    const physical = physicalAt(target, pending);
    const marker = {
      format: 1,
      realmId: randomUUID(),
      libraryId: id,
      roleId: scope.roleId,
      conversationId: scope.conversationId,
      sceneId: scope.sceneId,
      storyId: scope.work.id,
      draftCount: scope.work.draftCount,
      libraryDirectory: target,
      directoryIdentity: physical.sourceDirectoryIdentity,
      fileIdentity: physical.sourceDatabaseIdentity,
    };
    transaction(db, () => {
      put.run(LIBRARY_ID, JSON.stringify(id));
      put.run('offline.profile', JSON.stringify({kind: PRIVATE_CANDIDATE, realmId: marker.realmId}));
      const newProfile = profileHash(physical, id);
      put.run(storyKeys.work(scope.work.id), JSON.stringify({...scope.work, profile: newProfile, allowMemory: false}));
      verifyDrafts(db, turnScope(db), newProfile);
      put.run(MARKER, JSON.stringify(marker));
    });
    db.close();
    db = null;
    sameSource(before, bytesHash);
    const readyPending = path.join(library, '.original-trial-ready-pending.json');
    fs.writeFileSync(readyPending, JSON.stringify(marker) + '\n', {flag: 'wx', mode: 0o600, flush: true});
    remember(readyPending);
    // Exclusive hard-link publication applies only to the newly written local copy.
    const finalFile = path.join(library, 'life.sqlite');
    const finalReady = path.join(library, READY);
    fs.linkSync(pending, finalFile);
    remember(finalFile, 2n);
    fs.unlinkSync(pending);
    fs.linkSync(readyPending, finalReady);
    remember(finalReady, 2n);
    fs.unlinkSync(readyPending);
    preflightOriginalTrial(profileDirectory);
    published = true;
    return {
      directory: library,
      roleId: marker.roleId,
      conversationId: marker.conversationId,
      sceneId: marker.sceneId,
      storyId: marker.storyId,
      draftCount: marker.draftCount,
      realmId: marker.realmId,
    };
  } catch (cause) {
    if (['ORIGINAL_TRIAL_SOURCE_BUSY', 'ORIGINAL_TRIAL_OCCUPIED'].includes(cause.code)) throw cause;
    throw invalid();
  } finally {
    db?.close();
    if (target && targetIdentity && !published) {
      try {
        if (ordinary(target, true) === targetIdentity) {
          for (const [file, expected] of ownedFiles) {
            const entry = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
            if (entry?.isFile() && !entry.isSymbolicLink() && `${entry.dev}:${entry.ino}` === expected)
              fs.unlinkSync(file);
          }
          fs.rmdirSync(target);
        }
      } catch {
        /* Unfinished locations never open as a trial. */
      }
    }
  }
}
