import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createFriendWorldBridge, FRIEND_WORLD_SESSION_ENV} from './friend-world.mjs';

const worldDirectoryName = 'world';
const worldExecutable = 'CoNestWorld.exe';
const worldPack = 'CoNestWorld.pck';
const userDirectoryName = 'world-client';
const godotDataName = 'CoNestWorld';
const failure = (code, message) => Object.assign(new Error(message), {code});
const unavailable = () => failure('WORLD_UNAVAILABLE', '这个安装包缺少小屋世界。');
const closedError = () => failure('WORLD_CLOSED', '共栖小屋正在关闭。');
const pathError = () => failure('WORLD_PATH', '请从共栖的独立安装目录和资料档打开小屋。');

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function absolute(value) {
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    path.isAbsolute(value) &&
    (process.platform !== 'win32' || /^[A-Za-z]:[\\/][^:]*$/u.test(value))
  );
}

function ordinary(file, directory, allowEmpty = false) {
  const stat = fs.lstatSync(file);
  if (
    stat.isSymbolicLink() ||
    !samePath(fs.realpathSync.native(file), file) ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || (!allowEmpty && stat.size === 0))
  )
    throw pathError();
}

function optionalOrdinary(file, directory) {
  if (fs.lstatSync(file, {throwIfNoEntry: false})) ordinary(file, directory, true);
}

function worldFiles(resourcesPath) {
  ordinary(resourcesPath, true);
  const world = path.join(resourcesPath, worldDirectoryName);
  ordinary(world, true);
  const exe = path.join(world, worldExecutable);
  ordinary(exe, false);
  ordinary(path.join(world, worldPack), false);
  return {world, exe};
}

function ensureUserDirectory(studio, profile) {
  ordinary(profile, true);
  const library = path.join(profile, 'library');
  ordinary(library, true);
  if (!samePath(studio.db.executionLock.directory, library)) throw pathError();
  studio.db.executionLock.assert();
  const data = path.join(profile, userDirectoryName);
  try {
    fs.mkdirSync(data, {mode: 0o700});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  ordinary(data, true);
  const userData = path.join(data, godotDataName);
  optionalOrdinary(userData, true);
  for (const name of ['home_visual_state.json', 'park_state.json']) optionalOrdinary(path.join(userData, name), false);
  const logs = path.join(userData, 'logs');
  if (fs.lstatSync(logs, {throwIfNoEntry: false})) {
    ordinary(logs, true);
    for (const name of fs.readdirSync(logs)) ordinary(path.join(logs, name), false, true);
  }
  return data;
}

function worldEnv(data, session) {
  // Godot consumes this process-only capability and keeps its per-profile
  // user:// cache here. The parent never exports its tokens or proxy settings.
  const env = Object.fromEntries(
    [
      'APPDATA',
      'LOCALAPPDATA',
      'USERPROFILE',
      'HOME',
      'XDG_DATA_HOME',
      'XDG_CONFIG_HOME',
      'XDG_CACHE_HOME',
      'TMP',
      'TEMP',
      'TMPDIR',
    ].map(name => [name, data])
  );
  if (process.platform === 'win32') {
    const system = process.env.SystemRoot || process.env.WINDIR;
    if (!absolute(system)) throw pathError();
    env.SystemRoot = env.WINDIR = system;
    env.PATH = [path.join(system, 'System32'), system].join(path.delimiter);
    env.HOMEDRIVE = data.slice(0, 2);
    env.HOMEPATH = data.slice(2);
  }
  env[FRIEND_WORLD_SESSION_ENV] = JSON.stringify(session);
  return env;
}

/** The trusted main process supplies its package resources and current profile.
 * None of the methods expose the launch environment or accept executable/argv overrides. */
export function createFriendWorldLauncher(studio, {resourcesPath, profileDirectory} = {}) {
  if (!absolute(resourcesPath) || !absolute(profileDirectory)) throw pathError();
  const resources = path.resolve(resourcesPath),
    profile = path.resolve(profileDirectory);
  const boundLibrary = studio?.db?.executionLock?.directory;
  if (typeof boundLibrary !== 'string' || !samePath(path.join(profile, 'library'), boundLibrary)) throw pathError();
  const bridge = createFriendWorldBridge(studio);
  let current = null,
    closed = false;

  function available() {
    try {
      worldFiles(resources);
      return true;
    } catch {
      return false;
    }
  }

  function status() {
    const active =
      !closed &&
      !studio.closed &&
      !!current?.spawned &&
      !current?.exited &&
      !current?.stopping &&
      bridge.status().active;
    const phase =
      closed || studio.closed
        ? 'closed'
        : current?.stopping
          ? 'stopping'
          : active
            ? 'open'
            : current
              ? 'starting'
              : 'idle';
    return {available: available(), active, phase};
  }

  function notify() {
    try {
      studio.update();
    } catch {
      /* A window can be in teardown. It does not own the bridge. */
    }
  }

  function stopChild(entry) {
    if (!entry.child?.pid || entry.exited || entry.signalled) return;
    try {
      entry.signalled = entry.child.kill();
    } catch {
      /* Wait for this exact child to report its exit. */
    }
  }

  function stopEntry(entry) {
    if (entry.ending) return entry.ending;
    entry.stopping = true;
    const revoked = closed ? bridge.close() : bridge.stop();
    entry.ending = (async () => {
      await entry.opening.catch(() => {});
      stopChild(entry);
      await Promise.all([revoked, entry.done]);
      if (current === entry) current = null;
      notify();
      return status();
    })();
    stopChild(entry);
    notify();
    return entry.ending;
  }

  async function open(entry) {
    let files;
    try {
      files = worldFiles(resources);
    } catch {
      throw unavailable();
    }
    ensureUserDirectory(studio, profile);
    const session = await bridge.start();
    if (current !== entry || closed || studio.closed || entry.stopping) throw closedError();
    // Recheck the fixed file pair after the async listener startup.
    try {
      files = worldFiles(resources);
    } catch {
      throw unavailable();
    }
    const env = worldEnv(ensureUserDirectory(studio, profile), session);
    let child;
    try {
      // CoNestWorld.exe is the GUI template, not its console wrapper. Let
      // Godot show its window; SW_HIDE can also suppress its first window.
      child = childProcess.spawn(files.exe, [], {
        cwd: files.world,
        env,
        shell: false,
        detached: false,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch {
      throw failure('WORLD_SPAWN', '小屋世界没有启动，请核对安装包。');
    }
    entry.child = child;
    entry.done = new Promise(resolve => {
      child.once('close', resolve);
    });
    child.once('exit', () => {
      entry.exited = true;
    });
    try {
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch {
      throw failure('WORLD_SPAWN', '小屋世界没有启动，请核对安装包。');
    }
    entry.spawned = true;
    void entry.done.then(() => stopEntry(entry));
    if (entry.stopping || closed || studio.closed || entry.exited) throw closedError();
    return status();
  }

  function start() {
    if (closed || studio.closed) return Promise.reject(closedError());
    if (current?.stopping || current?.exited)
      return Promise.reject(failure('WORLD_STOPPING', '上一个小屋还在收尾，请稍后再打开。'));
    if (current) return current.result;
    const entry = {child: null, spawned: false, exited: false, stopping: false, signalled: false, done: undefined};
    current = entry;
    entry.opening = open(entry);
    entry.result = entry.opening.then(
      result => {
        notify();
        return result;
      },
      async error => {
        await stopEntry(entry);
        throw error;
      }
    );
    notify();
    return entry.result;
  }

  function stop() {
    return current ? stopEntry(current) : Promise.resolve(status());
  }
  function close() {
    closed = true;
    const revoked = bridge.close();
    return Promise.all([revoked, stop()]).then(() => status());
  }

  return Object.freeze({start, stop, close, status});
}
