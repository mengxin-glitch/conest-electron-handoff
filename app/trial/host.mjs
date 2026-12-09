import {app, BrowserWindow, dialog, ipcMain, session} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {openTrialSession, prepareTrialWindowData, PROFILE_ROOT} from './session.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const scheme = 'cohabit-trial';
const prefix = scheme + '://app';
const entry = prefix + '/ui/index.html';
const channel = 'cohabit-trial:invoke';
const assets = new Map(
  [
    ['/ui/index.html', ['ui/index.html', 'text/html; charset=utf-8']],
    ['/ui/style.css', ['ui/style.css', 'text/css; charset=utf-8']],
    ['/ui/app.js', ['ui/app.js', 'text/javascript; charset=utf-8']],
    ['/art/whale.png', ['ui/art/whale.png', 'image/png']],
    ['/art/living.webp', ['ui/art/living.webp', 'image/webp']],
  ].map(([url, data]) => [prefix + url, data])
);
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
  "connect-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function testRoot() {
  const value = process.env.COHABIT_TRIAL_TEST_ROOT;
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) throw Error('试玩验收目录无效。');
  const root = path.resolve(value);
  const parent = fs.realpathSync.native(os.tmpdir());
  if (
    path.dirname(root).toLowerCase() !== parent.toLowerCase() ||
    !/^cohabit-friend-trial-test-[a-z0-9]{6}$/iu.test(path.basename(root))
  ) {
    throw Error('试玩验收须在独立临时目录运行。');
  }
  return root;
}

function bindResources(isolated, testMode) {
  isolated.protocol.handle(scheme, async request => {
    const asset = request.method === 'GET' && assets.get(request.url);
    if (!asset) return new Response(null, {status: 404});
    try {
      const packagedFile = path.join(here, asset[0]);
      const file =
        testMode && request.url.startsWith(prefix + '/art/') && !fs.existsSync(packagedFile)
          ? path.join(here, '..', 'ui', 'integration-art', path.basename(packagedFile))
          : packagedFile;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return new Response(null, {status: 404});
      return new Response(await fs.promises.readFile(file), {
        headers: {
          'Content-Type': asset[1],
          'Content-Security-Policy': csp,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      return new Response(null, {status: 404});
    }
  });
  isolated.webRequest.onBeforeRequest((details, callback) =>
    callback({cancel: !assets.has(details.url) || details.method !== 'GET'})
  );
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.on('will-download', event => event.preventDefault());
}

function openWindow(webSession, testMode, onClosed) {
  const win = new BrowserWindow({
    show: false,
    width: 1180,
    height: 800,
    minWidth: 720,
    minHeight: 550,
    autoHideMenuBar: true,
    title: '小鲸鱼的小屋 · 朋友试玩',
    backgroundColor: '#edf4ef',
    webPreferences: {
      session: webSession,
      preload: path.join(here, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      devTools: testMode,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  for (const policy of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    win.webContents.on(policy, event => event.preventDefault());
  }
  win.on('closed', onClosed);
  return win;
}

export function startTrialHost({hostProfile, driver = null, loadDriver = null} = {}) {
  const testMode = Boolean(hostProfile?.verification);
  app.setName(PROFILE_ROOT);
  for (const flag of [
    'disable-background-networking',
    'disable-component-update',
    'disable-sync',
    'no-pings',
    'no-default-browser-check',
  ]) {
    app.commandLine.appendSwitch(flag);
  }
  for (const flag of ['remote-debugging-port', 'remote-debugging-pipe']) app.commandLine.removeSwitch(flag);

  let window, trial;

  function bootError(error) {
    const code = typeof error?.code === 'string' && /^TRIAL_[A-Z_]+$/u.test(error.code) ? error.code : 'TRIAL_STARTUP';
    if (testMode) process.stderr.write(JSON.stringify({ok: false, error: code}) + '\n');
    else {
      dialog.showErrorBox(
        '小鲸鱼的小屋',
        code === 'TRIAL_PROFILE' ? error.message : '本机试玩未能打开。原资料不会迁移，请保留现有文件。'
      );
    }
    app.exit(1);
  }

  function clean() {
    ipcMain.removeHandler(channel);
    trial?.close();
    trial = undefined;
  }

  async function boot(localAppData) {
    trial = openTrialSession({localAppData});
    const isolated = session.fromPartition('cohabit-friend-trial', {cache: false});
    isolated.setSpellCheckerEnabled(false);
    bindResources(isolated, testMode);
    window = openWindow(isolated, testMode, () => {
      window = null;
    });
    ipcMain.handle(channel, (event, action, args) => {
      const web = window?.webContents;
      const sender = event.senderFrame;
      if (!web || event.sender !== web || !sender || sender !== web.mainFrame || sender.url !== entry) {
        return {ok: false, code: 'TRIAL_COMMAND', error: '这个页面没有本机试玩权限。'};
      }
      return trial.invoke(action, args);
    });
    await window.loadURL(entry);
    const activeDriver = driver ?? (typeof loadDriver === 'function' ? await loadDriver() : null);
    if (activeDriver) {
      await activeDriver({window, app, root: localAppData});
      app.quit();
    } else window.show();
  }

  app.once('before-quit', clean);
  app.on('window-all-closed', () => app.quit());
  try {
    const localAppData = testMode ? testRoot() : process.env.LOCALAPPDATA;
    const windowData = prepareTrialWindowData(localAppData);
    app.setPath('userData', windowData);
    app.setPath('sessionData', windowData);
    app.setPath('crashDumps', windowData);
    app.setAppLogsPath(windowData);
    if (!app.requestSingleInstanceLock()) app.quit();
    else {
      app.on('second-instance', () => {
        if (window && !testMode) {
          if (window.isMinimized()) window.restore();
          window.show();
          window.focus();
        }
      });
      app
        .whenReady()
        .then(() => boot(localAppData))
        .catch(error => {
          try {
            clean();
          } finally {
            bootError(error);
          }
        });
    }
  } catch (error) {
    bootError(error);
  }
}
