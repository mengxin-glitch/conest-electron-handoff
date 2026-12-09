import {app, dialog, protocol} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {resolveEarlyWindowData, resolveHostProfile} from './host-profile.mjs';

const selfPath = fileURLToPath(import.meta.url);
const defaultRoot = path.resolve(path.dirname(selfPath), '..');

const HOST_MODULES = Object.freeze({
  standard: Object.freeze({segments: ['desktop', 'hosts', 'standard-host.mjs'], starter: 'startStandardHost'}),
  rehearsal: Object.freeze({segments: ['desktop', 'hosts', 'rehearsal-host.mjs'], starter: 'startRehearsalHost'}),
  trial: Object.freeze({segments: ['trial', 'host.mjs'], starter: 'startTrialHost'}),
});

const registeredSchemes = new Set();
let started = false;

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readPackageName(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name || 'cohabit-studio';
  } catch {
    return 'cohabit-studio';
  }
}

function hasNoSymlinkAncestor(targetPath) {
  let current = path.resolve(targetPath);
  for (;;) {
    const stat = fs.lstatSync(current, {throwIfNoEntry: false});
    if (stat?.isSymbolicLink()) return false;
    const parent = path.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

function configurePreReadyElectron(root, hostProfile, env) {
  if (!registeredSchemes.has(hostProfile.scheme)) {
    protocol.registerSchemesAsPrivileged([
      {scheme: hostProfile.scheme, privileges: {standard: true, secure: true, supportFetchAPI: true}},
    ]);
    registeredSchemes.add(hostProfile.scheme);
  }
  app.setName(hostProfile.appName);
  if (hostProfile.appUserModelId) app.setAppUserModelId(hostProfile.appUserModelId);
  for (const option of ['disable-background-networking', 'disable-component-update', 'disable-sync', 'no-pings']) {
    app.commandLine.appendSwitch(option);
  }
  if (hostProfile.runtime === 'trial') app.commandLine.appendSwitch('no-default-browser-check');
  for (const option of ['remote-debugging-port', 'remote-debugging-pipe']) app.commandLine.removeSwitch(option);
  const earlyWindowData = resolveEarlyWindowData({root, hostProfile, env});
  if (earlyWindowData && hasNoSymlinkAncestor(earlyWindowData)) {
    app.setPath('userData', earlyWindowData);
    app.setPath('sessionData', earlyWindowData);
  }
}

function isDirectLaunch(argv = process.argv) {
  if (app.isPackaged) return true;
  const entry = argv[1];
  if (!entry) return false;
  return samePath(entry, selfPath) || samePath(entry, defaultRoot);
}

export function startDesktopHost({
  appRoot = defaultRoot,
  argv = process.argv,
  env = process.env,
  edition = null,
  createExtensions = null,
  driver = null,
  loadDriver = null,
} = {}) {
  if (started) throw Error('CoNest 桌面宿主已在运行，不可重复启动。');
  started = true;
  const root = path.resolve(appRoot);
  const packageName = edition || readPackageName(root);
  const hostProfile = resolveHostProfile({
    packageName,
    argv,
    env,
    isDefaultApp: process.defaultApp === true,
    isPackaged: app.isPackaged,
  });
  configurePreReadyElectron(root, hostProfile, env);

  const spec = HOST_MODULES[hostProfile.runtime];
  const hostFile = path.join(root, ...spec.segments);
  if (!fs.existsSync(hostFile)) {
    const reason = `当前安装包不包含 ${hostProfile.runtime} 启动宿主模块。`;
    dialog.showErrorBox(hostProfile.displayName, reason);
    app.exit(1);
    return Promise.resolve();
  }

  return import(pathToFileURL(hostFile).href)
    .then(mod => {
      const start = mod[spec.starter];
      if (typeof start !== 'function') throw Error(`宿主模块缺少入口函数 ${spec.starter}。`);
      return start({root, hostProfile, argv, createExtensions, driver, loadDriver});
    })
    .catch(error => {
      const reason = String(error?.message || error || '启动失败。').slice(0, 300);
      if (hostProfile.verification) process.stderr.write(`宿主启动失败 ${reason}\n`);
      else dialog.showErrorBox(hostProfile.displayName, reason);
      app.exit(1);
    });
}

if (isDirectLaunch(process.argv)) {
  void startDesktopHost();
}
