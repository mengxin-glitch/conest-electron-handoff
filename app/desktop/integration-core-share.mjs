import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SCHEMA_VERSION, validateSchema} from '../core/schema.mjs';
export {createCoreShareControl} from '../local-ipc/core-share-control.mjs';
import {CORE_TURN_LAB_MARKER, prepareCoreTurnLab} from './integration-core-turn.mjs';

export const CORE_SHARE_LAB_MARKER = 'desktop.integration.core-share.fixture.v1';
const profileError = () =>
  Object.assign(new Error('本机共享只使用单独登记的合成演练档。'), {code: 'CORE_SHARE_PROFILE'});
const pathError = () =>
  Object.assign(new Error('共享演练资料须保存在整合版自己的普通目录和文件中。'), {code: 'CORE_SHARE_PATH'});

function localEntry(file, {directory = false} = {}) {
  let stat;
  try {
    stat = fs.lstatSync(file, {bigint: true});
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
    path.relative(file, fs.realpathSync.native(file)) !== ''
  )
    throw pathError();
  return stat;
}

// Existing data must prove it is the separate synthetic fixture before writable Studio recovery.
export function preflightCoreShareLibrary(directory) {
  if (!localEntry(directory, {directory: true})) throw pathError();
  const file = path.join(directory, 'life.sqlite'),
    lock = path.join(directory, '.cohabit-executor.sqlite');
  const record = localEntry(file);
  localEntry(lock);
  for (const base of [file, lock]) for (const suffix of ['-wal', '-shm', '-journal']) localEntry(base + suffix);
  if (!record) {
    const allowed = new Set([path.basename(lock), path.basename(lock) + '-journal']);
    if (fs.readdirSync(directory).some(entry => !allowed.has(entry))) throw profileError();
    return null;
  }
  let db;
  try {
    db = new DatabaseSync(file, {readOnly: true});
    if (validateSchema(db) !== SCHEMA_VERSION) throw profileError();
    const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    if (
      get(CORE_SHARE_LAB_MARKER) !== 'true' ||
      get(CORE_TURN_LAB_MARKER) !== 'true' ||
      JSON.parse(get('p0.restoreIsolation') ?? 'null')?.isolated ||
      get('offline.profile') != null
    )
      throw profileError();
  } catch {
    throw profileError();
  } finally {
    db?.close();
  }
  return `${record.dev}:${record.ino}`;
}

export async function prepareCoreShareLab(studio, {fresh}) {
  if (!fresh && studio.db.setting(CORE_SHARE_LAB_MARKER) !== true) throw profileError();
  await prepareCoreTurnLab(studio);
  if (fresh) studio.db.setSetting(CORE_SHARE_LAB_MARKER, true);
}
