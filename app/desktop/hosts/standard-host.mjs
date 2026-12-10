import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  powerMonitor,
  safeStorage,
  session,
  protocol,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import '../../core/features/index.mjs';
import {DesktopPets} from '../pets.mjs';
import {ownedFrame} from '../pet-policy.mjs';
import {IntegrationState} from '../integration-state.mjs';
import {mountHomeAway} from '../home-away-host.mjs';
import {openReviewProfile, prepareReviewPaths} from '../review-profile.mjs';
import {prepareOriginalTrial} from '../original-trial-import.mjs';
import {openOriginalTrialProfile} from '../original-trial-profile.mjs';
import {friendComplete, friendDemoSettings} from '../friend-model.mjs';
import {RecallLab} from '../../core/recall-lab.mjs';
import {createHomeAwayChat, createHomeAwayContact} from '../../core/home-away-chat.mjs';
import {createCoreLife, createLifeReads} from '../../core/life-service.mjs';
import {createAdapterRegistry, createUnavailableAdapter} from '../adapters/index.mjs';
import {createMediaAdapter} from '../adapters/media-adapter.mjs';
import {createRecallAdapter} from '../adapters/recall-adapter.mjs';
import {createDraftCloseGate} from '../draft-close-gate.mjs';
import {ContactNotifications} from '../contact-notifications.mjs';
import {createPrivateVoice} from '../private-voice.mjs';
import {createReviewDispatcher} from '../review-policy.mjs';
import {openRegisteredReviewRestore, registerReviewRestore} from '../review-recovery.mjs';
import {
  REVIEW_EXTRA_UI_FILES,
  WINDOWS_APP_ICON,
  createWebPreferences,
  installRendererSecurity,
  lockWindow,
  resolveWebTarget,
} from '../window-shell.mjs';

const recoveryUrl = 'cohabit://app/review-recovery.html';
const channel = 'studio:command';

function resolveVerificationRoot(root, verification) {
  if (!verification) return null;
  const base = path.resolve(root, '..', 'profiles', 'verify-review');
  const data = path.resolve(process.env.LOCALAPPDATA ?? '');
  const normalized = fs.realpathSync.native(data);
  if (
    normalized.toLowerCase() !== data.toLowerCase() ||
    path.dirname(data).toLowerCase() !== base.toLowerCase() ||
    !/^test-[a-zA-Z0-9_-]{6,40}$/u.test(path.basename(data))
  ) {
    throw Error('自动验收需要专用新建资料目录。');
  }
  return data;
}

async function resolveExtensionsFactory(root, capabilities, explicitFactory) {
  if (typeof explicitFactory === 'function') return explicitFactory;
  if (!capabilities.completeFriend) return null;
  const file = path.join(root, 'desktop', 'hosts', 'complete-extensions.mjs');
  const mod = await import(pathToFileURL(file).href);
  return mod.createCompleteFriendExtensions;
}

async function openProfileInstance(paths, capabilities, {verifyRoot, awayClock}) {
  const {friend, standalone, daily, coreEdition, originalTrial} = capabilities;
  if (originalTrial) {
    if (!fs.existsSync(paths.library)) {
      if (!verifyRoot) {
        const answer = await dialog.showMessageBox({
          type: 'question',
          title: '从原日用资料建立试接副本',
          message: '在独立资料目录中试读原私聊并续写原来的作品。',
          detail: '需先退出正在使用原资料的日用版。副本保留原角色、聊天、记忆和稿件，试接只使用本机示例。',
          buttons: ['建立试接副本', '退出'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (answer.response !== 0) {
          app.exit(0);
          return null;
        }
      }
      const roaming = verifyRoot ? path.join(verifyRoot, 'roaming') : app.getPath('appData');
      await prepareOriginalTrial({
        sourceDirectory: path.join(roaming, 'CohabitStudio', 'library'),
        profileDirectory: paths.profile,
      });
    }
    return openOriginalTrialProfile(paths);
  }
  return openReviewProfile(
    paths,
    friend
      ? {
          storage: safeStorage,
          friend,
          standalone,
          daily,
          coreEdition,
          model: friendComplete,
          initialModel: friendDemoSettings,
          now: coreEdition ? awayClock?.now : undefined,
        }
      : {storage: safeStorage}
  );
}

export function startStandardHost({root, hostProfile, createExtensions = null, driver = null, loadDriver = null} = {}) {
  const {capabilities, appName, displayName, windowTitle, appUserModelId, verification} = hostProfile;
  const {friend, standalone, daily, coreEdition, originalTrial, lifeViews} = capabilities;

  app.setName(appName);
  app.setAppUserModelId(appUserModelId);
  for (const option of ['disable-background-networking', 'disable-component-update', 'disable-sync', 'no-pings']) {
    app.commandLine.appendSwitch(option);
  }
  for (const option of ['remote-debugging-port', 'remote-debugging-pipe']) app.commandLine.removeSwitch(option);

  let window, profile, pets, homeAway, extensions, drafts, contactNotifications, privateVoice;
  let closing = false,
    shutdownPromise,
    mayExit = false,
    quitPending = false;
  const restored = new Map();

  const hardened = capabilities.hardened;
  const webPreferences = () => createWebPreferences(path.join(root, 'desktop', 'preload.cjs'), {hardened});

  function showMain() {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  function shutDown() {
    if (shutdownPromise) return shutdownPromise;
    closing = true;
    shutdownPromise = Promise.resolve().then(async () => {
      for (const {win, release} of [...restored.values()]) {
        if (win.isDestroyed()) release();
        else win.destroy();
      }
      contactNotifications?.dispose();
      try {
        await privateVoice?.close();
        if (daily) await profile?.studio.recallLab?.close();
        await extensions?.close();
      } finally {
        try {
          homeAway?.close();
        } finally {
          try {
            pets?.dispose();
          } finally {
            profile?.close();
          }
        }
      }
    });
    return shutdownPromise;
  }

  async function openRecovery(studio, file) {
    if (closing) throw Error('评审窗口正在退出。');
    const view = openRegisteredReviewRestore(studio, file, {daily});
    let win;
    try {
      win = new BrowserWindow({
        show: false,
        width: 1000,
        height: 760,
        minWidth: 740,
        minHeight: 570,
        parent: window,
        title: '共栖 · 隔离恢复副本',
        icon: WINDOWS_APP_ICON,
        autoHideMenuBar: true,
        webPreferences: webPreferences(),
      });
      lockWindow(win, {hardened: true});
      const id = win.webContents.id;
      const release = () => {
        restored.delete(id);
        view.close();
      };
      restored.set(id, {win, view, release});
      win.once('closed', release);
      await win.loadURL(recoveryUrl);
      if (!win.isDestroyed()) win.show();
    } catch (error) {
      if (win && !win.isDestroyed()) win.destroy();
      else view.close();
      throw error;
    }
  }

  async function reportStartupError(error) {
    try {
      await shutDown();
    } catch {
      /* Keep the original startup failure. */
    }
    const reason = String(error.message || '启动未完成。').slice(0, 300);
    if (verification) process.stderr.write('评审启动检查失败 ' + reason + '\n');
    else dialog.showErrorBox(displayName, reason);
    app.exit(1);
  }

  async function boot(paths, verifyRoot) {
    if (standalone && process.platform === 'win32') app.setAccessibilitySupportEnabled(true);
    const activeDriver = driver ?? (typeof loadDriver === 'function' ? await loadDriver() : null);
    const awayClock = activeDriver?.fixtureAwayClock?.(verifyRoot, {coreEdition});
    profile = await openProfileInstance(paths, capabilities, {verifyRoot, awayClock});
    if (!profile) return;
    const {studio} = profile;
    const adapters = createAdapterRegistry([
      createMediaAdapter(),
      createUnavailableAdapter('recall', '当前模式未启用本地向量召回，使用概念与词匹配召回。', {
        semantic: false,
        conceptFallback: true,
      }),
      createUnavailableAdapter('voice', '当前模式未挂载本机语音适配器。'),
      createUnavailableAdapter('world', '当前模式未安装小屋世界客户端，主应用可正常运行。'),
      createUnavailableAdapter('qq', '本机 OneBot 11（QQ）为可选接入，未配置时不影响主应用运行。'),
    ]);
    if (friend) studio.recallLab = new RecallLab(studio.db);
    const assets = path.dirname(root);
    if (daily) {
      const recallAssets = verifyRoot
        ? path.join(assets, 'preview', 'friends-recall-stage', 'stage', 'resources')
        : assets;
      const recall = createRecallAdapter(recallAssets, {
        execPath: path.join(recallAssets, 'runtime', 'node', 'node.exe'),
        timeoutMs: 20000,
      });
      studio.recallLab.embedder = recall;
      adapters.register(recall);
    }
    const integration = new IntegrationState(studio, {coreHome: friend});
    if (
      !friend &&
      integration.view().revision === 0 &&
      !studio.db.setting('safe.mode', null)?.active &&
      studio.family.record()?.members.some(member => member.key === 'fish' && member.id)
    ) {
      integration.appearance({whale: true, revision: 0});
    }
    const webTarget = resolveWebTarget({
      appRoot: root,
      extraFiles: REVIEW_EXTRA_UI_FILES,
      isPackaged: app.isPackaged,
      hardened,
      hash: '#family',
    });
    installRendererSecurity({protocol, session, target: webTarget, hardened});
    window = new BrowserWindow({
      show: false,
      width: 1240,
      height: 840,
      minWidth: 900,
      minHeight: 640,
      title: windowTitle,
      icon: WINDOWS_APP_ICON,
      autoHideMenuBar: true,
      backgroundColor: '#f5f3ed',
      webPreferences: webPreferences(),
    });
    lockWindow(window, {hardened, allowedOrigin: webTarget.devOrigin});
    homeAway = mountHomeAway(studio, integration, {
      power: powerMonitor,
      clock: awayClock,
      readingChoices: daily || standalone,
      shortReading: standalone && !daily,
    });
    if (standalone) studio.recallLab.homeActivity = createHomeAwayChat(studio, homeAway, {now: awayClock?.now});
    pets = new DesktopPets(studio, window, root, {
      integrationState: integration,
      hardened,
      familyMode: 'model',
      getHomeActivity: standalone ? homeAway.recentActivity : null,
    });
    if (standalone && !originalTrial && studio.contacts?.ordinary()) {
      studio.contacts.activitySource = createHomeAwayContact(studio, homeAway);
      const notificationAdapter =
        verification && activeDriver?.fixtureContactNotification
          ? activeDriver.fixtureContactNotification()
          : Notification;
      contactNotifications = new ContactNotifications(studio, window, notificationAdapter);
      if (!verification) studio.contacts.start();
    }
    if (coreEdition) studio.coreLife = createCoreLife(studio, homeAway);
    else if (lifeViews) studio.lifeReads = createLifeReads(studio, homeAway);
    const ownerDialog = activeDriver?.fixtureDialog ? activeDriver.fixtureDialog(verifyRoot, {daily}) : dialog;
    if (daily || (standalone && webTarget.source !== 'legacy-ui')) {
      drafts = createDraftCloseGate(window, dialog);
      window.on('close', event => {
        if (mayExit) return;
        event.preventDefault();
        if (!quitPending && !closing) setImmediate(() => app.quit());
      });
    }
    const extFactory = await resolveExtensionsFactory(root, capabilities, createExtensions);
    if (extFactory) {
      extensions = extFactory({
        studio,
        window,
        root,
        paths,
        integration,
        pets,
        adapters,
        voiceFactory: activeDriver?.fixtureVoice,
      });
    } else if (capabilities.privateVoicePlayback) {
      privateVoice = createPrivateVoice({studio, voiceFactory: activeDriver?.fixtureVoice, playbackOnly: true});
      adapters.register(privateVoice.adapter);
    }
    if (extensions || privateVoice) {
      const stopVoice = privateVoice?.stopActive || extensions.stopVoice;
      window.on('blur', () => void stopVoice().catch(() => {}));
      window.webContents.on('render-process-gone', () => {
        const close = privateVoice?.close || extensions.close;
        void Promise.resolve()
          .then(close)
          .catch(() => {});
      });
    }
    studio.on('turn:event', payload => {
      if (window && !window.isDestroyed()) window.webContents.send('studio:turn-event', payload);
    });
    const invoke = createReviewDispatcher({
      studio,
      window,
      dialog: ownerDialog,
      pets,
      integration,
      homeAway,
      friend,
      standalone,
      daily,
      coreEdition,
      extensions,
      privateVoice,
      adapters,
      originalBinding: profile.binding,
      registerRestore: directory => registerReviewRestore(studio, directory),
      openRestore: file => openRecovery(studio, file),
    });
    ipcMain.handle(channel, async (event, action, args) => {
      if (closing) return {ok: false, code: 'REVIEW_EXITING', error: '评审窗口正在退出。'};
      if (ownedFrame(event, window, 'app', {allowedOrigin: webTarget.devOrigin})) {
        if (drafts && action === 'private.draft.closeReady') return drafts.reply(args);
        return invoke(action, args);
      }
      const current = restored.get(event.sender.id);
      if (
        current &&
        event.sender === current.win.webContents &&
        event.senderFrame === current.win.webContents.mainFrame &&
        event.senderFrame?.url === recoveryUrl
      ) {
        return current.view.invoke(action, args);
      }
      return {ok: false, code: 'REVIEW_FRAME', error: '请求未绑定到当前评审窗口。'};
    });
    // Keep the guarded exit response available until the renderers have closed.
    app.once('will-quit', () => ipcMain.removeHandler(channel));
    window.once('closed', () => app.quit());
    await window.loadURL(webTarget.url);
    if (activeDriver?.verifyReviewWindow) {
      await activeDriver.verifyReviewWindow({
        window,
        verifyRoot,
        studio,
        getRecovery: () => [...restored.values()].at(-1)?.win,
        getPets: () => pets.window,
        homeAway,
        awayClock,
        daily,
        coreEdition,
        originalBinding: profile.binding,
      });
      app.quit();
    } else showMain();
  }

  app.on('before-quit', event => {
    if (mayExit) return;
    event.preventDefault();
    if (quitPending || closing) return;
    quitPending = true;
    void (async () => {
      try {
        if (drafts && !(await drafts.request())) return;
        await shutDown();
        mayExit = true;
        app.quit();
      } catch (error) {
        await reportStartupError(error);
      } finally {
        quitPending = false;
      }
    })();
  });
  app.on('window-all-closed', () => app.quit());
  try {
    const verifyRoot = resolveVerificationRoot(root, verification);
    const paths = prepareReviewPaths(verifyRoot ?? process.env.LOCALAPPDATA, {
      friend,
      standalone,
      daily,
      coreEdition,
      originalTrial,
    });
    app.setPath('userData', paths.windowData);
    app.setPath('sessionData', paths.windowData);
    app.setPath('crashDumps', paths.windowData);
    app.setAppLogsPath(paths.windowData);
    if (!app.requestSingleInstanceLock()) app.quit();
    else {
      app.on('second-instance', showMain);
      app
        .whenReady()
        .then(() => boot(paths, verifyRoot))
        .catch(reportStartupError);
    }
  } catch (error) {
    void reportStartupError(error);
  }
}
