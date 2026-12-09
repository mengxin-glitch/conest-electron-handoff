import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
const locks = new WeakMap();
const failure = (code, message) => Object.assign(new Error(message), {code});
function ordinaryFile(file) {
  if (!fs.existsSync(file)) return;
  const s = fs.lstatSync(file);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1)
    throw failure('UNSAFE_LIBRARY_FILE', '资料文件不能使用符号链接、硬链接或特殊文件');
}
export function acquireExecutionLock(directory) {
  const canonical = fs.realpathSync.native(directory),
    file = path.join(canonical, '.cohabit-executor.sqlite');
  ordinaryFile(file);
  ordinaryFile(path.join(canonical, 'life.sqlite'));
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    if (
      db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
      db.prepare('SELECT name FROM sqlite_master').all().length
    )
      throw failure('EXECUTOR_LOCK_FORMAT', '执行锁文件格式不支持');
    const stat = fs.statSync(file, {bigint: true}),
      state = {held: true, bound: false};
    const lock = Object.freeze({
      directory: canonical,
      id: randomUUID(),
      assert() {
        if (!state.held) throw failure('EXECUTOR_CLOSED', '执行器已关闭');
        const current = fs.statSync(file, {bigint: true});
        if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1n)
          throw failure('EXECUTOR_LOCK_CHANGED', '执行锁文件已变化');
        db.prepare('SELECT 1').get();
      },
      close() {
        if (!state.held) return;
        if (state.bound) throw failure('EXECUTOR_IN_USE', '请先关闭资料库，再释放执行权');
        state.held = false;
        try {
          db.exec('ROLLBACK');
        } finally {
          db.close();
        }
      },
    });
    locks.set(lock, state);
    return lock;
  } catch (error) {
    try {
      db?.close();
    } catch {}
    if (error.errcode === 5 || error.errcode === 6)
      throw failure('EXECUTOR_BUSY', '这份资料已在另一个窗口运行，请使用已有窗口');
    throw error;
  }
}
export function assertExecutionLock(lock, directory) {
  if (!locks.has(lock)) throw failure('EXECUTOR_INVALID', '执行权来源无效');
  lock.assert();
  if (lock.directory !== fs.realpathSync.native(directory))
    throw failure('EXECUTOR_WRONG_LIBRARY', '执行权不属于这份资料');
}
export function assertExecutionLockAvailable(lock, directory) {
  assertExecutionLock(lock, directory);
  if (locks.get(lock).bound) throw failure('EXECUTOR_IN_USE', '这份资料正在运行，不能同时升级');
}
export function bindExecutionLock(lock, directory) {
  assertExecutionLock(lock, directory);
  const state = locks.get(lock);
  if (state.bound) throw failure('EXECUTOR_IN_USE', '同一执行权只能打开一个可写资料库');
  state.bound = true;
  let bound = true;
  return () => {
    if (bound) {
      bound = false;
      state.bound = false;
    }
  };
}
