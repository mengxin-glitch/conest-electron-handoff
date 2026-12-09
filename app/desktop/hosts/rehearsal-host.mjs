import {app, BrowserWindow, ipcMain, dialog, protocol, net, powerMonitor, session} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import '../../core/features/index.mjs';
import {Studio} from '../../core/service.mjs';
import {createCoreTurnApi} from '../../core/core-turn-api.mjs';
import {inspectDatabase} from '../../core/schema.mjs';
import {acquireExecutionLock} from '../../core/executor-lock.mjs';
import {DesktopPets} from '../pets.mjs';
import {ownedFrame} from '../pet-policy.mjs';
import {createCommandDispatcher} from '../commands.mjs';
import {IntegrationState} from '../integration-state.mjs';
import {isHomeAwayCommand, mountHomeAway} from '../home-away-host.mjs';
import {allowsCommand, integrationProfile, prepareRehearsal, rehearsalModel} from '../integration-profile.mjs';
import {archiveStoryStop, archiveStoryView} from '../integration-archive.mjs';
import {
  candidateAuthority,
  candidateVault,
  prepareDailyCandidate,
  preflightDailyCandidate,
} from '../daily-candidate.mjs';
import {assertSafeModeCommand} from '../../core/safe-mode.mjs';
import {RecallLab} from '../../core/recall-lab.mjs';
import {createAdapterRegistry, createUnavailableAdapter} from '../adapters/index.mjs';
import {createMediaAdapter} from '../adapters/media-adapter.mjs';
import {createRecallAdapter} from '../adapters/recall-adapter.mjs';
import {prepareRecallLab, recallRehearsalModel} from '../integration-recall.mjs';
import {prepareCoreTurnLab, bindCoreTurnLab, describeCoreTurnLab} from '../integration-core-turn.mjs';
import {preflightCoreShareLibrary, prepareCoreShareLab, createCoreShareControl} from '../integration-core-share.mjs';
import {
  WINDOWS_APP_ICON,
  createWebPreferences,
  installRendererSecurity,
  lockWindow,
  resolveWebTarget,
} from '../window-shell.mjs';
import {describeWorkspaceCapabilities} from '../ipc/catalog.mjs';

const coreTurnMethods = Object.freeze({
  'core.turn.submit': 'submit',
  'core.turn.status': 'status',
  'core.turn.read': 'read',
});
const coreShareMethods = Object.freeze({
  'core.share.state': 'state',
  'core.share.open': 'open',
  'core.share.stop': 'stop',
});
const vault = Object.freeze({
  async get() {
    return '';
  },
});

const failed = error => ({ok: false, error: String(error.message || error).slice(0, 240)});
const ok = value => ({ok: true, value});

function resolveLabFlags(profile, argv) {
  const checkPhase = argv.find(arg => arg.startsWith('--integration-check='))?.split('=')[1];
  const coreTurnPhase = ['core-turn-submit', 'core-turn-reopen'].includes(checkPhase);
  const coreSharePhase = ['core-share-live', 'core-share-reopen'].includes(checkPhase);
  const candidatePhase = ['candidate-first', 'candidate-reopen'].includes(checkPhase);
  if (checkPhase) {
    if (
      !profile.smoke ||
      profile.candidate !== candidatePhase ||
      !(
        candidatePhase ||
        coreTurnPhase ||
        coreSharePhase ||
        ['before-restart', 'after-restart', 'archive', 'recall-lab', 'recall-lab-reopen'].includes(checkPhase)
      )
    ) {
      throw Error('验收资料入口无效。');
    }
    profile.archive = checkPhase === 'archive';
  }
  const withRecallLab =
    !profile.archive && (profile.candidate || profile.name === 'recall-lab' || checkPhase?.startsWith('recall-lab'));
  const withCoreShare = !profile.archive && (profile.name === 'core-share-lab' || coreSharePhase);
  const withCoreTurnLab = !profile.archive && (profile.name === 'core-api-lab' || coreTurnPhase || withCoreShare);
  return {checkPhase, withRecallLab, withCoreShare, withCoreTurnLab};
}

function buildWindowTitle(profile, {withCoreShare, withRecallLab}) {
  if (profile.candidate) return '共栖 · 整合版 · 自用候选（合成）';
  if (profile.archive) return '共栖 · 整合版 · 原档副本';
  if (withCoreShare) return '共栖 · 整合版 · 本机共享演练';
  if (withRecallLab) return '共栖 · 整合版 · 记忆召回演练';
  return '共栖 · 整合版 · 本地演练';
}

function handlePetCommand(pets, action) {
  if (action === 'pets.status') return {...pets.status(), renderMode: pets.status().visible ? 'desktop' : null};
  if (action === 'pets.close') return pets.close();
  if (action === 'pets.restore') return pets.restore();
  if (action === 'pets.hideMain') return pets.hideMain();
  if (action === 'pets.open' || action === 'pets.legacy') return pets.open();
  return undefined;
}

async function invokeCoreShare(coreShare, action, args = {}) {
  if (!coreShare) return {ok: false, code: 'CORE_SHARE_LAB_ONLY', error: '请从本机共享演练档打开共享。'};
  if (Reflect.ownKeys(args).length) return {ok: false, code: 'TURN_ARGUMENTS', error: '共享命令不接受外部会话或地址。'};
  return ok(await coreShare[coreShareMethods[action]]());
}

function invokeCoreTurn(coreTurn, action, args) {
  if (!coreTurn) return {ok: false, code: 'CORE_TURN_LAB_ONLY', error: '请从接口演练档打开回合接口。'};
  return ok(coreTurn[coreTurnMethods[action]](args));
}

function createRehearsalIpcHandler({
  window,
  studio,
  profile,
  integration,
  pets,
  homeAway,
  coreShare,
  withRecallLab,
  dispatch,
  coreTurn,
  coreTurnScope,
  candidateIdentity,
  adapters,
  allowedOrigin,
}) {
  const projection = () => ({...integration.view(), whale: integration.appearance().whale});
  const specials = Object.assign(Object.create(null), {
    'adapters.health': () => ok(adapters.health()),
    'integration.view': () => ok(projection()),
    'integration.move': args => {
      integration.move(args);
      return ok(projection());
    },
    'integration.appearance': args => {
      integration.appearance(args);
      return ok(projection());
    },
    'recall.mode': args =>
      withRecallLab && studio.recallLab
        ? ok(studio.recallLab.mode(args.mode))
        : failed(Error('记忆召回对照可在独立演练档打开。')),
    'recall.basis': args =>
      withRecallLab && studio.recallLab
        ? ok(studio.recallLab.basis(args))
        : failed(Error('记忆召回对照可在独立演练档打开。')),
    'recall.source': args =>
      withRecallLab && studio.recallLab
        ? ok(studio.recallLab.source(args))
        : failed(Error('记忆召回对照可在独立演练档打开。')),
    'core.turn.submit': args => invokeCoreTurn(coreTurn, 'core.turn.submit', args),
    'core.turn.status': args => invokeCoreTurn(coreTurn, 'core.turn.status', args),
    'core.turn.read': args => invokeCoreTurn(coreTurn, 'core.turn.read', args),
    snapshot: () => {
      const value = studio.snapshot();
      return ok({
        ...value,
        integration: {
          archive: profile.archive,
          roomLayout: projection(),
          workspaceCapabilities: describeWorkspaceCapabilities(value.capabilities, action =>
            allowsCommand(profile, action, {mode: 'preview'})
          ),
          recallLab: !!withRecallLab,
          candidate: candidateIdentity,
          coreTurn: coreTurnScope,
          coreShare: !!coreShare,
          homeAway: homeAway?.status() ?? null,
          adapters: adapters.health(),
        },
      });
    },
  });

  return async (event, action, args) => {
    if (!ownedFrame(event, window, 'app', {allowedOrigin})) throw Error('请求来源不匹配。');
    if (
      typeof action !== 'string' ||
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      JSON.stringify(args).length > 50000
    ) {
      return failed(Error('请求参数无效。'));
    }
    try {
      assertSafeModeCommand(studio.db, action, args);
      if (isHomeAwayCommand(action)) {
        return homeAway ? ok(homeAway.invoke(action, args)) : failed(Error('小屋日常仅在已接通的本机入口使用。'));
      }
      const petResult = handlePetCommand(pets, action);
      if (petResult !== undefined) return ok(await petResult);
      if (Object.hasOwn(coreShareMethods, action)) return await invokeCoreShare(coreShare, action, args);
      if (action in specials && action !== 'snapshot') return await specials[action](args);
      if (!allowsCommand(profile, action, args)) return failed(Error('当前入口保留历史查阅和本地功能。'));
      if (profile.archive && ['history', 'story.view'].includes(action)) {
        const existing = studio.db.db
          .prepare('SELECT 1 FROM conversations WHERE role_id=? AND room=?')
          .get(args.roleId, args.room || 'desktop');
        if (!existing) return failed(Error('这份副本里没有对应的原会话。'));
      }
      if (profile.archive && action === 'story.homeResume') return ok(archiveStoryStop(studio, args));
      if (profile.archive && action === 'story.view') return ok(archiveStoryView(studio, args));
      if (action === 'persona.revision' && profile.candidate) {
        return ok(studio.db.personaRevision(args.roleId, args.version));
      }
      if (action === 'snapshot') return specials.snapshot(args);
      const result = await dispatch(action, args);
      if (action === 'history' && withRecallLab && result.ok && (!args.room || args.room === 'desktop')) {
        result.value.recallMessageIds = studio.recallLab.ids(args.roleId, 'desktop', result.value.messages);
      }
      return result;
    } catch (error) {
      if (Object.hasOwn(coreShareMethods, action) || Object.hasOwn(coreTurnMethods, action)) {
        return {...failed(error), code: typeof error.code === 'string' ? error.code : 'CORE_TURN_FAILED'};
      }
      return {...failed(error), ...(typeof error.code === 'string' ? {code: error.code} : {})};
    }
  };
}

export function startRehearsalHost({root, argv = process.argv, driver = null, loadDriver = null} = {}) {
  const profile = integrationProfile(root, argv);
  const flags = resolveLabFlags(profile, argv);
  const {checkPhase, withRecallLab, withCoreShare, withCoreTurnLab} = flags;
  const diagnostic = path.join(profile.directory, 'integration-startup-error.txt');

  app.setName('CoNestIntegrated');
  app.setPath('userData', profile.directory);
  app.setPath('sessionData', profile.directory);
  fs.mkdirSync(path.join(profile.directory, 'crash'), {recursive: true});
  app.setPath('crashDumps', path.join(profile.directory, 'crash'));
  app.setAppLogsPath(path.join(profile.directory, 'logs'));
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');

  let window, studio, executionLock, pets, integration, coreShare, homeAway;
  let cleaned = false;

  function fileIsLocal(file) {
    const relative = path.relative(profile.directory, fs.realpathSync.native(file));
    return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  }

  function shutdown() {
    if (cleaned) return;
    cleaned = true;
    try {
      homeAway?.close();
    } catch {}
    try {
      void coreShare?.close().catch(() => {});
    } catch {}
    try {
      studio?.recallLab?.close();
    } catch {}
    try {
      pets?.dispose();
    } finally {
      try {
        studio?.shutdown();
        studio?.db.close();
      } finally {
        executionLock?.close();
      }
    }
  }

  async function prepareProfileStudio(checkedShare, adapters) {
    let coreTurn = null,
      coreTurnScope = null,
      candidateIdentity = null;
    if (profile.candidate) {
      const fish = prepareDailyCandidate(studio).members.find(member => member.key === 'fish');
      candidateIdentity = coreTurnScope = {roleId: fish.roleId, conversationId: fish.conversationId};
      coreTurn = createCoreTurnApi(studio, {...candidateIdentity, principal: 'human:local-owner'});
      const recall = createRecallAdapter(path.dirname(root));
      studio.recallLab = new RecallLab(studio.db, recall);
      adapters.register(recall);
    } else if (profile.archive) {
      if (studio.db.recoveryStatus()?.isolated !== true) throw Error('请通过原版恢复流程准备隔离的查阅副本。');
    } else if (withCoreTurnLab) {
      if (withCoreShare) await prepareCoreShareLab(studio, {fresh: checkedShare === null});
      else await prepareCoreTurnLab(studio);
      coreTurnScope = describeCoreTurnLab(studio);
      coreTurn = bindCoreTurnLab(studio);
      if (withCoreShare) {
        const guarded = Object.freeze(
          Object.fromEntries(
            ['submit', 'status', 'read'].map(method => [
              method,
              args => {
                assertSafeModeCommand(studio.db, 'core.turn.' + method, args);
                return coreTurn[method](args);
              },
            ])
          )
        );
        coreShare = createCoreShareControl(guarded, {
          beforeOpen() {
            studio.db.assertExternalAllowed();
            coreTurn.status({});
          },
        });
      }
    } else if (withRecallLab) {
      await prepareRecallLab(studio);
      const recall = createRecallAdapter(path.dirname(root));
      studio.recallLab = new RecallLab(studio.db, recall);
      adapters.register(recall);
    } else {
      await prepareRehearsal(studio);
    }
    return {coreTurn, coreTurnScope, candidateIdentity};
  }

  async function boot() {
    const directory = path.join(profile.directory, 'library');
    const file = path.join(directory, 'life.sqlite');
    if (profile.archive && !fs.existsSync(file)) throw Error('未找到已核对的日用资料副本。');
    fs.mkdirSync(directory, {recursive: true});
    if (!fileIsLocal(directory) || (fs.existsSync(file) && (!fileIsLocal(file) || !fs.lstatSync(file).isFile()))) {
      throw Error('请在整合版自身目录使用资料库。');
    }
    const checkedShare = withCoreShare ? preflightCoreShareLibrary(directory) : null;
    const checkedCandidate = profile.candidate ? preflightDailyCandidate(directory) : null;
    if (!withCoreShare && !profile.candidate && fs.existsSync(file)) {
      const probe = inspectDatabase(file);
      if (!probe.canOpen || probe.migrationRequired) throw Error('资料格式需要核对。整合版保持现有文件原样。');
    }
    executionLock = acquireExecutionLock(directory);
    if (withCoreShare && preflightCoreShareLibrary(directory) !== checkedShare) {
      throw Error('共享演练资料在取得执行权时发生变化。');
    }
    if (profile.candidate && JSON.stringify(preflightDailyCandidate(directory)) !== JSON.stringify(checkedCandidate)) {
      throw Error('自用候选在取得执行权时发生变化。');
    }
    studio = new Studio({
      directory,
      vault: profile.candidate ? candidateVault : vault,
      executionLock,
      privateCandidate: profile.candidate ? candidateAuthority(directory, checkedCandidate) : undefined,
      trackBoot: profile.candidate && checkedCandidate?.ready === true,
      autoEnrollNewWithdrawals: !profile.archive,
      model: profile.archive
        ? async () => {
            throw Error('历史副本仅供查阅。');
          }
        : withRecallLab
          ? recallRehearsalModel
          : rehearsalModel,
      connectorFactory: () => {
        throw Error('整合候选使用本地窗口。');
      },
    });
    const adapters = createAdapterRegistry([
      createMediaAdapter(),
      createUnavailableAdapter('recall', '当前模式未启用本地向量召回，使用概念与词匹配召回。', {
        semantic: false,
        conceptFallback: true,
      }),
      createUnavailableAdapter('voice', '演练模式未挂载本机语音适配器。'),
      createUnavailableAdapter('world', '演练模式未挂载小屋世界客户端。'),
      createUnavailableAdapter('qq', '演练模式保持本机离线，不连接 QQ。'),
    ]);
    const {coreTurn, coreTurnScope, candidateIdentity} = await prepareProfileStudio(checkedShare, adapters);
    integration = new IntegrationState(studio, {coreHome: profile.candidate});
    if (!profile.archive && (profile.candidate || profile.name === 'rehearsal')) {
      homeAway = mountHomeAway(studio, integration, {power: powerMonitor});
    }
    if (!profile.archive && !studio.db.setting('safe.mode', null)?.active && integration.view().revision === 0) {
      integration.appearance({whale: true, revision: 0});
    }
    const webTarget = resolveWebTarget({appRoot: root, isPackaged: app.isPackaged, hash: '#family'});
    installRendererSecurity({protocol, session, target: webTarget, net});
    window = new BrowserWindow({
      width: 1240,
      height: 840,
      minWidth: 920,
      minHeight: 650,
      show: false,
      backgroundColor: '#f5f3ed',
      title: buildWindowTitle(profile, flags),
      icon: WINDOWS_APP_ICON,
      autoHideMenuBar: true,
      webPreferences: createWebPreferences(path.join(root, 'desktop', 'preload.cjs')),
    });
    lockWindow(window, {allowedOrigin: webTarget.devOrigin});
    if (coreShare) {
      window.webContents.on('render-process-gone', () => {
        void coreShare.stop().catch(() => {});
      });
    }
    pets = new DesktopPets(studio, window, root, {integrationState: integration});
    studio.on('turn:event', payload => {
      if (window && !window.isDestroyed()) window.webContents.send('studio:turn-event', payload);
    });
    const dispatch = createCommandDispatcher({studio, dialog, window, bili: null});
    ipcMain.handle(
      'studio:command',
      createRehearsalIpcHandler({
        window,
        studio,
        profile,
        integration,
        pets,
        homeAway,
        coreShare,
        withRecallLab,
        dispatch,
        coreTurn,
        coreTurnScope,
        candidateIdentity,
        adapters,
        allowedOrigin: webTarget.devOrigin,
      })
    );
    window.on('closed', () => app.quit());
    await window.loadURL(webTarget.url);
    window.show();
    const activeDriver = driver ?? (typeof loadDriver === 'function' ? await loadDriver() : null);
    if (activeDriver) {
      await activeDriver({
        app,
        window,
        studio,
        pets,
        integration,
        profile,
        phase: checkPhase,
        identity: candidateIdentity,
      });
      app.quit();
    }
  }

  app.on('before-quit', shutdown);
  app.on('window-all-closed', () => app.quit());
  app.on('second-instance', () => {
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  });
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    app
      .whenReady()
      .then(boot)
      .catch(error => {
        try {
          fs.writeFileSync(diagnostic, String(error.stack || error), 'utf8');
        } catch {}
        try {
          shutdown();
        } catch {}
        if (!profile.smoke) dialog.showErrorBox('共栖整合版启动未完成', String(error.message || error));
        app.exit(1);
      });
  }
}
