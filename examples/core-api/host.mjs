import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
  DEFAULT_PROFILE, LocalError, REQUEST_BYTES, RESPONSE_BYTES,
  failure, hasOnly, isRecord, readFrames, takeProfile, turnParams, validId, writeFrame,
} from './protocol.mjs';

const profileRoot = fileURLToPath(new URL('../../profiles', import.meta.url));
const uninitialized = () => new LocalError('PROFILE_NOT_INITIALIZED', '资料尚未登记为核心回合演练档，请保留原资料。');
const unsafePath = () => new LocalError('PROFILE_PATH', '演练资料库须使用整合版自身的目录与普通文件。');
const startupFailure = () => new LocalError('HOST_START_FAILED', '本机演练未能启动，请核对 Node 版本和整合版组件。');
const pipeFailure = () => new LocalError('PIPE_ERROR', '本机演练的输入或输出管道已断开。');
const validRequestId = value => validId(value) || Number.isSafeInteger(value) && value >= 0;

function verifiedPath(file, directory) {
  let stat;
  try {
    stat = fs.lstatSync(file, {bigint: true});
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      path.relative(file, fs.realpathSync.native(file)) !== '') throw unsafePath();
  return stat;
}

function locations(name) {
  if (!verifiedPath(profileRoot, true)) {
    if (name !== DEFAULT_PROFILE) throw uninitialized();
    fs.mkdirSync(profileRoot);
    verifiedPath(profileRoot, true);
  }
  const profile = path.join(profileRoot, name);
  const directory = path.join(profile, 'library');
  const file = path.join(directory, 'life.sqlite');
  const existing = verifiedPath(profile, true);
  if (!existing) {
    if (name !== DEFAULT_PROFILE) throw uninitialized();
    fs.mkdirSync(profile);
    fs.mkdirSync(directory);
  }
  return {directory, file, fresh: !existing};
}

function checkLocation({directory, file}) {
  if (!verifiedPath(directory, true)) throw uninitialized();
  for (const sqlite of [file, path.join(directory, '.cohabit-executor.sqlite')]) {
    for (const suffix of ['-wal', '-shm', '-journal']) verifiedPath(sqlite + suffix, false);
  }
  verifiedPath(path.join(directory, '.cohabit-executor.sqlite'), false);
  return verifiedPath(file, false);
}

function checkMarker(file, marker, {SCHEMA_VERSION, validateSchema}, {immutable}) {
  // A normal read-only WAL connection may create shared-memory sidecars. Before
  // we have the lock, consult the last checkpoint without modifying any files.
  const url = pathToFileURL(file);
  if (immutable) url.searchParams.set('immutable', '1');
  let db;
  try {
    db = new DatabaseSync(immutable ? url.href : file, {readOnly: true});
    if (validateSchema(db) !== SCHEMA_VERSION ||
        db.prepare('SELECT value FROM settings WHERE key=?').get(marker)?.value !== 'true') throw uninitialized();
    const restore = db.prepare('SELECT value FROM settings WHERE key=?').get('p0.restoreIsolation');
    if (restore && JSON.parse(restore.value)?.isolated === true) throw uninitialized();
  } catch {
    throw uninitialized();
  } finally {
    db?.close();
  }
}

function coreFailure(error) {
  const known=new Set(['SUBMISSION_CONFLICT','TURN_ARGUMENTS','TURN_SCOPE','TURN_RECORD_INVALID','TURN_TRANSACTION','MODEL_CONFIGURATION','RUNTIME_STOPPED','SCENE_CLOSED','QUEUE_FULL']);
  if(typeof error?.code==='string'&&known.has(error.code))return new LocalError(error.code,error.message.slice(0,160));
  return new LocalError('TURN_ERROR','核心回合请求未完成，请核对演练资料。');
}

function handle(frame, methods) {
  if (frame.error) return failure(null, frame.error);
  const request = frame.value;
  const id = isRecord(request) && validRequestId(request.id) ? request.id : null;
  if (id === null || !hasOnly(request, ['id', 'method', 'params']) || typeof request.method !== 'string' || !Object.hasOwn(request, 'params')) {
    return failure(id, new LocalError('BAD_REQUEST', '请求须包含 id、method 和 params。'));
  }
  const method = methods.get(request.method);
  if (!method) return failure(id, new LocalError('METHOD_NOT_ALLOWED', '仅接受 turn.submit、turn.status 和 turn.read。'));
  let params;
  try {
    params = turnParams(request.method, request.params);
  } catch (error) {
    if (!(error instanceof LocalError)) throw error;
    return failure(id, error);
  }
  try {
    const value = method(params);
    if (value === undefined || value?.then) throw Error('non-synchronous method');
    return {id, ok: true, value};
  } catch (error) {
    return failure(id, coreFailure(error));
  }
}

const abort = new AbortController();
let studio, lock;
let exit = 0;
function interrupt(code) {
  if (abort.signal.aborted) return;
  exit = code;
  abort.abort(pipeFailure());
  process.stdin.destroy();
  process.stdout.destroy();
}
process.on('SIGINT', () => interrupt(130));
process.on('SIGTERM', () => interrupt(143));
process.stdin.on('error', () => interrupt(1));
process.stdout.on('error', () => interrupt(1));

async function main() {
  try {
    const args = process.argv.slice(2);
    const name = takeProfile(args);
    if (args.length) throw new LocalError('USAGE', '用法为 node host.mjs [--profile=名称]。');
    const [_, {Studio}, {acquireExecutionLock}, schema, fixture, {rehearsalModel}] = await Promise.all([
      import('../../app/core/features/index.mjs'),
      import('../../app/core/service.mjs'),
      import('../../app/core/executor-lock.mjs'),
      import('../../app/core/schema.mjs'),
      import('../../app/desktop/integration-core-turn.mjs'),
      import('../../app/desktop/integration-profile.mjs'),
    ]);
    abort.signal.throwIfAborted();
    const files = locations(name);
    const before = checkLocation(files);
    if (files.fresh ? before !== null : before === null) throw uninitialized();
    if (before) checkMarker(files.file, fixture.CORE_TURN_LAB_MARKER, schema, {immutable: true});
    lock = acquireExecutionLock(files.directory);
    const after = checkLocation(files);
    if (before?.ino !== after?.ino || before?.dev !== after?.dev) throw uninitialized();
    if (after) checkMarker(files.file, fixture.CORE_TURN_LAB_MARKER, schema, {immutable: false});

    const vault = Object.freeze({async get() { return ''; }});
    studio = new Studio({directory: files.directory, executionLock: lock, autoEnrollNewWithdrawals: true,
      vault, model: rehearsalModel, connectorFactory() { throw Error('演练档使用本机模型，不连接 QQ。'); }});
    if (files.fresh) await fixture.prepareCoreTurnLab(studio);
    const api = fixture.bindCoreTurnLab(studio);
    const methods = new Map([
      ['turn.submit', params => api.submit(params)],
      ['turn.status', params => api.status(params)],
      ['turn.read', params => api.read(params)],
    ]);
    for await (const frame of readFrames(process.stdin, REQUEST_BYTES)) {
      abort.signal.throwIfAborted();
      const result = handle(frame, methods);
      try {
        await writeFrame(process.stdout, result, RESPONSE_BYTES, abort.signal);
      } catch (error) {
        if (error.code !== 'LINE_TOO_LONG') throw error;
        await writeFrame(process.stdout, failure(result.id, error), RESPONSE_BYTES, abort.signal);
      }
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      const safe = error instanceof LocalError ? error : error?.code === 'EXECUTOR_BUSY'
        ? new LocalError('EXECUTOR_BUSY', '这份演练资料正在使用，请先关闭桌面窗口或另一个客户端。')
        : startupFailure();
      exit = ['USAGE', 'PROFILE_NOT_ALLOWED'].includes(safe.code) ? 2 : 1;
      try {
        await writeFrame(process.stdout, failure(null, safe), RESPONSE_BYTES, abort.signal);
      } catch {
        interrupt(1);
      }
    }
  } finally {
    // Close the writer before releasing the same execution lock as the desktop.
    for (const close of [() => studio?.shutdown(), () => studio?.db.close(), () => lock?.close()]) {
      try { close(); } catch { if (!exit) exit = 1; }
    }
    process.stdin.destroy();
    process.exitCode = exit;
  }
}

await main();
