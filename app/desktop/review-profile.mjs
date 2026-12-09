import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import '../core/features/index.mjs';
import {Studio} from '../core/service.mjs';
import {beginBoot, autoSafeModeIfNeeded, isUnseededBootResidue} from '../core/safe-mode.mjs';
import {databaseVersion, SCHEMA_VERSION, TABLE_COLUMNS, validateSchema} from '../core/schema.mjs';
import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {transaction} from '../core/role-models.mjs';
import {enrollmentSetting, withdrawalPaths} from '../core/withdrawal-ledger.mjs';
import {createProtectedVault} from './credential-vault.mjs';

const rootName = 'CoNestReview';
const friendRootName = 'CoNestFriendTest';
const standaloneRootName = 'CoNest';
const dailyRootName = 'CoNestDailyCandidate';
const coreRootName = 'CoNestCoreInitial';
const originalRootName = 'CoNestOriginTrial';
const markerName = 'conest-review-profile.json';
const profileKey = 'review.profile.v1';
const libraryKey = 'p1b.libraryIdentity';
const databaseName = 'life.sqlite';
const lockName = '.cohabit-executor.sqlite';
const bundleMarkers = ['BACKUP_BUNDLE.json', 'RESTORE_INCOMPLETE.json', 'INCOMPLETE.json'];
const foreignSettings = [
  'p0.restoreIsolation',
  'offline.profile',
  'friendTrial.profile.v1',
  'desktop.integration.sample.version',
];
const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const isIdentity = value => typeof value === 'string' && /^\d+:\d+$/u.test(value);
const samePath = (a, b) =>
  typeof a === 'string' && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const badProfile = () =>
  Object.assign(new Error('评审档只打开自己登记的独立资料。请保留当前文件，程序不会导入或迁移它们。'), {
    code: 'REVIEW_PROFILE',
  });
const noConnector = () => {
  throw Object.assign(new Error('本次评审未开放 QQ / OneBot 接入。'), {code: 'REVIEW_QQ_DISABLED'});
};

function absolute(value) {
  // On Windows a rooted path like \Temp is still relative to the current drive.
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    path.isAbsolute(value) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/iu.test(value))
  );
}

function entry(file, {directory = false, paired = false} = {}) {
  const stat = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  if (!stat) return null;
  const ordinary = directory
    ? stat.isDirectory()
    : stat.isFile() && (stat.nlink === 1n || (paired && stat.nlink === 2n));
  if (!ordinary || stat.isSymbolicLink() || !samePath(fs.realpathSync.native(file), file)) throw badProfile();
  return stat;
}

function requireDirectory(directory, create) {
  if (!entry(directory, {directory: true})) {
    if (!create) throw badProfile();
    try {
      fs.mkdirSync(directory);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!entry(directory, {directory: true})) throw badProfile();
  }
  return directory;
}

function pathsAt(localAppData, create, {friend, standalone, daily, coreEdition, originalTrial}) {
  if (
    !absolute(localAppData) ||
    (standalone && !friend) ||
    (daily && !standalone) ||
    (coreEdition && !daily) ||
    (originalTrial && !coreEdition)
  )
    throw badProfile();
  const base = requireDirectory(path.resolve(localAppData), false);
  const editionRoot = originalTrial
    ? originalRootName
    : coreEdition
      ? coreRootName
      : daily
        ? dailyRootName
        : standalone
          ? standaloneRootName
          : friend
            ? friendRootName
            : rootName;
  const root = requireDirectory(path.join(base, editionRoot), create);
  const profile = requireDirectory(path.join(root, 'profile'), create);
  const windowData = requireDirectory(path.join(profile, 'window'), create);
  const library = path.join(profile, 'library');
  entry(library, {directory: true});
  return {profile, windowData, library};
}

export function prepareReviewPaths(
  localAppData,
  {friend = false, standalone = false, daily = false, coreEdition = false, originalTrial = false} = {}
) {
  // A pre-existing library directory, even if empty, must not be claimed here.
  return Object.freeze(pathsAt(localAppData, true, {friend, standalone, daily, coreEdition, originalTrial}));
}

function checkedPaths(paths, edition) {
  if (!absolute(paths?.profile)) throw badProfile();
  const expected = pathsAt(path.dirname(path.dirname(path.resolve(paths.profile))), false, edition);
  if (Object.keys(expected).some(key => !samePath(paths[key], expected[key]))) throw badProfile();
  return expected;
}

function identity(stat) {
  if (!stat || stat.ino === 0n) throw badProfile();
  return `${stat.dev}:${stat.ino}`;
}

function sqliteFiles(file, options) {
  const stat = entry(file, options);
  const wal = entry(file + '-wal');
  const shm = entry(file + '-shm');
  const journal = entry(file + '-journal');
  if (!stat && (wal || shm || journal)) throw badProfile();
  return {stat, wal, shm, journal};
}

function rejectBundle(directory) {
  if (bundleMarkers.some(name => entry(path.join(directory, name)))) throw badProfile();
}

function checkLock(directory) {
  const {stat, wal, shm} = sqliteFiles(path.join(directory, lockName));
  // An exclusive transaction on the empty lock file can leave a rollback journal.
  if (wal || shm || (stat && stat.size !== 0n)) throw badProfile();
}

function readMarker(profile) {
  const file = path.join(profile, markerName);
  const stat = entry(file);
  if (!stat) return null;
  if (stat.size > 1024n) throw badProfile();
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw badProfile();
  }
  if (
    marker?.format !== 1 ||
    !isUuid(marker.instanceId) ||
    !['initializing', 'ready'].includes(marker.state) ||
    Object.keys(marker).some(key => !['format', 'state', 'instanceId', 'database', 'libraryId'].includes(key)) ||
    (marker.database !== undefined && !isIdentity(marker.database)) ||
    (marker.state === 'initializing' ? marker.libraryId !== undefined : !marker.database || !isUuid(marker.libraryId))
  )
    throw badProfile();
  return marker;
}

function publishMarker(profile, marker) {
  const temporary = path.join(profile, '.conest-review-marker-' + randomUUID());
  fs.writeFileSync(temporary, JSON.stringify(marker) + '\n', {flag: 'wx', mode: 0o600, flush: true});
  try {
    fs.renameSync(temporary, path.join(profile, markerName));
  } finally {
    if (entry(temporary)) fs.unlinkSync(temporary);
  }
}

function scope({profile, library}, marker) {
  const initializing = marker?.state === 'initializing';
  const paired = initializing && !!marker.database;
  const directory = entry(library, {directory: true});
  const file = path.join(library, databaseName);
  const sqlite = sqliteFiles(file, {paired});
  const allocation = initializing ? path.join(library, '.conest-review-allocate-' + marker.instanceId) : null;
  const allocated = allocation ? entry(allocation, {paired}) : null;
  const withdrawals = withdrawalPaths(library);
  const ledgerRoot = entry(withdrawals.root, {directory: true});
  const ledger = sqliteFiles(withdrawals.file).stat;
  const witness = sqliteFiles(withdrawals.witness, {paired}).stat;
  rejectBundle(profile);
  rejectBundle(library);
  if (sqliteFiles(path.join(profile, databaseName)).stat) throw badProfile();
  checkLock(profile);
  checkLock(library);
  const assets = entry(path.join(library, 'assets'), {directory: true});

  if (!marker) {
    if (directory || ledgerRoot || witness || sqlite.stat) throw badProfile();
  } else if (sqlite.stat) {
    if (identity(sqlite.stat) !== marker.database || (ledgerRoot && !witness)) throw badProfile();
    if (allocated && (sqlite.stat.nlink !== 2n || identity(allocated) !== marker.database || sqlite.stat.size !== 0n))
      throw badProfile();
    if (sqlite.stat.nlink === 2n && !allocated) throw badProfile();
    if (!initializing && (!ledger || !witness)) throw badProfile();
  } else {
    if (!initializing || ledgerRoot || witness || (marker.database && identity(allocated) !== marker.database))
      throw badProfile();
    if (directory && fs.readdirSync(library).some(name => name !== path.basename(allocation))) throw badProfile();
    if (allocated && (allocated.size !== 0n || allocated.nlink !== 1n)) throw badProfile();
  }
  return {directory, file, sqlite, allocation, allocated, sideData: !!(ledgerRoot || witness || assets)};
}

function blankSchema(db) {
  return !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
}

function emptyBeforeSeed(db) {
  const originalSettings = new Set([libraryKey, enrollmentSetting]);
  const extras = db
    .prepare('SELECT key,value FROM settings')
    .all()
    .filter(row => !originalSettings.has(row.key));
  return (
    isUnseededBootResidue(extras) &&
    Object.keys(TABLE_COLUMNS).every(
      table =>
        table === 'settings' || table === 'withdrawal_state' || !db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()
    )
  );
}

function familyIds(db) {
  const row = db
    .prepare(
      `SELECT h.mom,h.dragon,h.fish,h.preview_scene,h.model_scene FROM family_home h
    JOIN roles m ON m.id=h.mom JOIN roles d ON d.id=h.dragon JOIN roles f ON f.id=h.fish
    JOIN group_spaces p ON p.scene_id=h.preview_scene JOIN group_spaces g ON g.scene_id=h.model_scene
    WHERE h.id=1`
    )
    .get();
  return row ? [row.mom, row.dragon, row.fish, row.preview_scene, row.model_scene] : [];
}

function readBinding(library, marker, files) {
  const {directory, file, sqlite, sideData} = files;
  if (!sqlite.stat) return null;
  const initializing = marker.state === 'initializing';
  let db;
  try {
    // A regular WAL reader can change or create -shm. For inspection only, use
    // the no-lock VFS with a private WAL index. No result grants write access:
    // the final inspection runs again under both cooperative executor locks.
    const wal = !!sqlite.wal?.size;
    const vfs = process.platform === 'win32' ? 'win32-none' : 'unix-none';
    const uri = pathToFileURL(file).href + (wal ? '?mode=ro&vfs=' + vfs : '?mode=ro&immutable=1');
    db = new DatabaseSync(uri, {readOnly: true});
    if (wal) db.exec('PRAGMA locking_mode=EXCLUSIVE');
    if (initializing && !sideData && databaseVersion(db) === 0 && blankSchema(db)) return null;
    if (databaseVersion(db) !== SCHEMA_VERSION || validateSchema(db) !== SCHEMA_VERSION) throw badProfile();
    const read = db.prepare('SELECT value FROM settings WHERE key=?');
    if (foreignSettings.some(key => read.get(key))) throw badProfile();
    const libraryId = JSON.parse(read.get(libraryKey)?.value ?? 'null');
    const enrollment = JSON.parse(read.get(enrollmentSetting)?.value ?? 'null');
    if (
      !isUuid(libraryId) ||
      enrollment?.format !== 1 ||
      !isUuid(enrollment.anchorId) ||
      !['pending', 'bound'].includes(enrollment.state) ||
      enrollment.libraryId !== libraryId ||
      enrollment.sourceDatabaseIdentity !== marker.database ||
      enrollment.sourceDirectoryIdentity !== identity(directory) ||
      !samePath(enrollment.sourceDirectory, library)
    )
      throw badProfile();
    const row = read.get(profileKey);
    if (!row && initializing && emptyBeforeSeed(db)) return null;
    const binding = JSON.parse(row?.value ?? 'null');
    const ids = familyIds(db);
    if (
      binding?.format !== 1 ||
      binding.instanceId !== marker.instanceId ||
      binding.libraryId !== libraryId ||
      (!initializing && marker.libraryId !== libraryId) ||
      enrollment.state !== 'bound' ||
      ids.length !== 5 ||
      !ids.every(isUuid) ||
      JSON.stringify(binding.familyIds) !== JSON.stringify(ids)
    )
      throw badProfile();
    return binding;
  } catch {
    throw badProfile();
  } finally {
    db?.close();
  }
}

function inspect(paths) {
  const marker = readMarker(paths.profile);
  const files = scope(paths, marker);
  return {marker, files, binding: readBinding(paths.library, marker, files)};
}

function prepareInstall(paths, state) {
  const {profile, library} = paths;
  let {marker, files} = state;
  if (!marker) {
    marker = {format: 1, state: 'initializing', instanceId: randomUUID()};
    publishMarker(profile, marker);
    files = scope(paths, marker);
  }
  if (files.sqlite.stat) {
    // Resume a crash between publication of the official name and unlinking
    // the verified private name. Never unlink an unrelated hard link.
    if (files.allocated) fs.unlinkSync(files.allocation);
    return marker;
  }
  requireDirectory(library, true);
  if (!marker.database) {
    if (!files.allocated) fs.closeSync(fs.openSync(files.allocation, 'wx', 0o600));
    const stat = entry(files.allocation);
    if (stat?.size !== 0n) throw badProfile();
    marker = {...marker, database: identity(stat)};
    publishMarker(profile, marker);
  }
  const allocated = entry(files.allocation);
  if (identity(allocated) !== marker.database || allocated.size !== 0n) throw badProfile();
  // Hard-link publication retains identity and cannot overwrite a file that appeared after preflight.
  fs.linkSync(files.allocation, files.file);
  fs.unlinkSync(files.allocation);
  return marker;
}

function seed(studio, instanceId, initialModel) {
  return transaction(studio.db.db, () => {
    if (!emptyBeforeSeed(studio.db.db)) throw badProfile();
    const home = studio.family.ensure();
    if (initialModel) {
      for (const member of home.members) {
        studio.db.publishModel({roleId: member.id, settings: initialModel(member.id), clearCredential: true});
      }
    }
    studio.db.setSetting('family.lastMode', 'model');
    const binding = {
      format: 1,
      instanceId,
      libraryId: studio.db.withdrawals.libraryId,
      familyIds: [...home.members.map(member => member.id), home.preview, home.model],
    };
    studio.db.setSetting(profileKey, binding);
    return binding;
  });
}

export function openReviewProfile(
  paths,
  {storage, model, friend = false, standalone = false, daily = false, coreEdition = false, initialModel, now} = {}
) {
  if (friend && (typeof model !== 'function' || typeof initialModel !== 'function')) throw badProfile();
  const checked = checkedPaths(paths, {friend, standalone, daily, coreEdition});
  const {profile, library} = checked;
  let installLock,
    lock,
    studio,
    closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      studio?.shutdown();
    } finally {
      try {
        studio?.db.close();
      } finally {
        try {
          lock?.close();
        } finally {
          installLock?.close();
        }
      }
    }
  };
  try {
    // Check before even creating an executor file, then again with installation
    // and library locks held before allowing writable Studio startup/recovery.
    inspect(checked);
    installLock = acquireExecutionLock(profile);
    const marker = prepareInstall(checked, inspect(checked));
    const before = readBinding(library, marker, scope(checked, marker));
    lock = acquireExecutionLock(library);
    const current = readBinding(library, marker, scope(checked, marker));
    if (JSON.stringify(before) !== JSON.stringify(current)) throw badProfile();
    const initializing = marker.state === 'initializing';
    const vault = createProtectedVault(storage, () => studio.db);
    studio = new Studio({
      directory: library,
      executionLock: lock,
      vault,
      model,
      now,
      autoEnrollNewWithdrawals: initializing,
      connectorFactory: noConnector,
    });
    if (initializing && !current && studio.db.withdrawals.status().state !== 'active') studio.db.withdrawals.enroll();
    if (studio.db.withdrawals.status().state !== 'active') throw badProfile();
    if (initializing) {
      const binding = current ?? seed(studio, marker.instanceId, friend ? initialModel : null);
      publishMarker(profile, {...marker, state: 'ready', libraryId: binding.libraryId});
    }
    // A failed seed or marker publication must remain recoverable as initialization,
    // not turn into an apparent application crash or contaminate the empty database.
    studio.safe = transaction(studio.db.db, () => {
      beginBoot(studio.db);
      return autoSafeModeIfNeeded(studio.db);
    });
    studio.trackBoot = true; // Existing Studio.shutdown() owns the clean-shutdown marker.
    installLock.close();
    installLock = undefined;
    return Object.freeze({studio, close});
  } catch (error) {
    close();
    throw error;
  }
}
