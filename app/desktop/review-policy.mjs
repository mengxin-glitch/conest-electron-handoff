import path from 'node:path';
import {createCommandDispatcher} from './commands.mjs';
import {assertSafeModeCommand, safeModeStatus} from '../core/safe-mode.mjs';
import {isHomeAwayCommand} from './home-away-host.mjs';
import {FRIEND_DEMO_ID, friendDemoSettings, isFriendDemo, isFriendDemoAddress} from './friend-model.mjs';
import {modelBase} from '../core/model.mjs';
import {createContinuityService, PRIVATE_READ_METHODS} from './continuity-service.mjs';
import {createPortraitService} from './portrait-service.mjs';
import {latestRegisteredReviewRestore, registeredReviewRestoreFile} from './review-recovery.mjs';
import {createAdapterRegistry} from './adapters/index.mjs';
import {createMediaAdapter} from './adapters/media-adapter.mjs';
import {describeWorkspaceCapabilities} from './ipc/catalog.mjs';

const FALLTHROUGH = Symbol('fallthrough');
const continuityMethods = new Map([...Object.entries(PRIVATE_READ_METHODS), ['private.draft.put', 'putDraft']]);
const standaloneHistoryActions = new Set(['private.history.page', 'private.history.search', 'private.history.around']);
const originalTrialReads = new Set(
  `
  snapshot history family.view family.notes family.note.view family.note.source
  group.list group.view group.participant.ownerInfo group.share.ownerList
  story.view story.homeResume story.draft memory.source memory.candidates memory.candidate.source
  home.snapshot home.events home.memory home.digest home.away.status home.away.read
  life.state.view life.memory.view
  integration.view pets.status portraits.read adapters.health model.requests recall.mode recall.basis recall.source
  runtime.status maintenance.status maintenance.withdrawals.status safe.status
`
    .trim()
    .split(/\s+/u)
);
// 带角色参数的读必须先核对绑定归属：原档试接只允许读绑定角色自己的回顾。
const originalTrialScopedReads = new Set(['life.days.view']);
const originalTrialControls = new Set([
  'home.away.leave',
  'home.away.return',
  'integration.move',
  'pets.open',
  'pets.legacy',
  'pets.close',
  'pets.restore',
  'pets.hideMain',
  'safe.enter',
  'safe.exit',
]);
const originalTrialEdits = new Set([
  'private.draft.put',
  'turn.submit',
  'turn.read',
  'turn.status',
  'turn.stop',
  'review.turn.submit',
  'review.turn.read',
  'review.turn.status',
  'memory.save',
  'memory.revise',
  'memory.source.retract',
  'chat.stop',
  'story.control',
  'life.state.change',
  'life.memory.configure',
  'life.memory.review',
  'life.memory.forget',
]);

function allowedOriginalTrial(action, args, binding) {
  if (action === 'recall.mode') return empty(args);
  if (originalTrialScopedReads.has(action)) return args.roleId === binding.roleId;
  if (originalTrialReads.has(action) || Object.hasOwn(PRIVATE_READ_METHODS, action)) return true;
  if (action === 'integration.move') return args.roleId === binding.roleId;
  if (originalTrialControls.has(action)) return true;
  if (
    !originalTrialEdits.has(action) ||
    args.roleId !== binding.roleId ||
    (args.room !== undefined && args.room !== 'desktop') ||
    (args.conversationId !== undefined && args.conversationId !== binding.conversationId)
  )
    return false;
  if (action === 'story.control') return args.storyId === binding.storyId && args.allowMemory !== true;
  if (turnMethods.get(action) === 'submitScoped' || action === 'turn.submit') {
    if (args.storyId != null && args.storyId !== binding.storyId) return false;
  }
  if (action === 'turn.submit') return !Object.hasOwn(args, 'attachments') && !Object.hasOwn(args, 'memoryCandidate');
  return true;
}

const portraitMethods = new Map(
  ['read', 'pick', 'save', 'restore', 'discard'].map(method => ['portraits.' + method, method])
);

// The renderer can invoke only the owner-facing surfaces present in this build.
const supported = new Set(
  `
  snapshot history role.save roles.import
  conversation.create conversation.update conversation.persona
  chat.send chat.stop turn.submit turn.status turn.read turn.stop image.choose
  model.save model.list model.template model.requests model.checkCredential
  home.snapshot home.apply home.events home.memory home.digest
  plugins.list plugins.enable plugins.disable plugins.status plugins.run
  safe.status safe.enter safe.exit diag.snapshot home.audit
  memory.save memory.revise memory.source memory.source.retract memory.export memory.operation
  memory.candidates memory.candidate.source memory.candidate.review
  story.start story.view story.homeResume story.control story.draft
  family.view family.setup family.mode family.send family.stop
  family.notes family.note.view family.note.source family.note.save family.note.remove
  group.list group.create group.view group.send group.update group.participant.ownerInfo
  group.intro.preview group.intro.publish group.participant group.post.withdraw
  group.share.propose group.share.approve group.share.revoke group.share.ownerList
  runtime.status runtime.stop runtime.resume runtime.budget runtime.review runtime.circuit.reset
  maintenance.status maintenance.backup maintenance.restore maintenance.withdrawals.status
  maintenance.withdrawals.recheck maintenance.turnRepair.status maintenance.turnRepair.preview maintenance.turnRepair.apply
  contact.status contact.budget contact.save contact.dnd contact.review
`
    .trim()
    .split(/\s+/u)
);
// Read-only life views are mounted by the standard and daily editions too; the
// writable life services stay exclusive to the core edition.
const lifeReadMethods = new Map([
  ['life.days.view', ['days', 'view']],
  ['life.journey.view', ['days', 'journey']],
  ['life.today.view', ['today', 'view']],
]);
const lifeCoreMethods = new Map([
  ['life.state.view', ['state', 'view']],
  ['life.state.change', ['state', 'change']],
  ['life.memory.view', ['memory', 'view']],
  ['life.memory.configure', ['memory', 'configure']],
  ['life.memory.review', ['memory', 'review']],
  ['life.memory.forget', ['memory', 'forget']],
]);
const lifeOverviewActions = new Set(['life.days.view', 'life.journey.view', 'life.today.view']);
const turnMethods = new Map([
  ['review.turn.submit', 'submitScoped'],
  ['review.turn.status', 'statusScoped'],
  ['review.turn.read', 'readScoped'],
]);
const ok = value => ({ok: true, value});
const fail = (code, message) => ({ok: false, code, error: message});
const unlabeled = () => fail('REVIEW_COMMAND', '评审版入口未开放此命令。');
const argumentError = () => fail('REVIEW_ARGUMENTS', '请求参数有误，请刷新后再试。');

function reviewArguments(args) {
  return (
    args !== null &&
    typeof args === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(args)) &&
    Reflect.ownKeys(args).every(
      key => typeof key === 'string' && Object.hasOwn(Object.getOwnPropertyDescriptor(args, key), 'value')
    )
  );
}

function empty(args) {
  return Reflect.ownKeys(args).length === 0;
}

function checkReviewAccess(action, args, {originalBinding, previewScene, friend, extensions}) {
  if (originalBinding && !allowedOriginalTrial(action, args, originalBinding)) {
    return fail('ORIGINAL_TRIAL_COMMAND', '原档试接仅在绑定的原私聊和原作品中使用本机示例。');
  }
  if (args.sceneId && args.sceneId === previewScene()) return unlabeled();
  if ((action === 'family.mode' || action === 'family.send') && args.mode !== 'model') return unlabeled();
  if (friend && action.startsWith('plugins.')) return unlabeled();
  // Household events shown as real have a trusted desktop/world source.
  // Full-candidate renderer writes go through room controls or bundled activities.
  if (friend && extensions && action === 'home.apply') return unlabeled();
  return null;
}

const contactActions = new Set(['contact.status', 'contact.budget', 'contact.save', 'contact.dnd', 'contact.review']);

function exposesWorkspaceAction(action, {originalBinding, friend, standalone, privateVoice}) {
  if (originalBinding) return originalTrialReads.has(action) || originalTrialScopedReads.has(action);
  if (privateVoice?.handles(action)) return true;
  if (contactActions.has(action) && !standalone) return false;
  return supported.has(action) || (friend && action === 'friend.demo.enable');
}

function markLocalDemo(role) {
  const config = role.modelConfig;
  return config?.settings && isFriendDemo(config.settings)
    ? {...role, modelConfig: {...config, localDemo: true}}
    : role;
}

function buildReviewSnapshot(
  args,
  {
    studio,
    portraits,
    previewScene,
    friend,
    standalone,
    daily,
    coreEdition,
    originalBinding,
    extensions,
    privateVoice,
    homeAway,
    adapters,
    openRestore,
    projection,
  }
) {
  if (!empty(args)) return argumentError();
  const value = studio.snapshot();
  const connected = friend ? extensions?.state() : null;
  const away = homeAway?.status() ?? null;
  const lifeViews = studio.coreLife ?? studio.lifeReads ?? null;
  const exposes = action =>
    exposesWorkspaceAction(action, {originalBinding, friend, standalone, privateVoice}) ||
    (!originalBinding && !!lifeViews && lifeOverviewActions.has(action));
  return ok({
    ...value,
    roles: friend ? value.roles.map(markLocalDemo) : value.roles,
    ...(portraits ? {portraits: portraits.summary()} : {}),
    groups: value.groups.filter(group => group.scene_id !== previewScene()),
    integration: {
      review: true,
      portablePets: true,
      recoveryViewer: !originalBinding && typeof openRestore === 'function',
      workspaceCapabilities: describeWorkspaceCapabilities(value.capabilities, exposes),
      roomLayout: projection(),
      archive: false,
      ...(daily ? {daily: true} : {}),
      ...(coreEdition ? {coreEdition: true} : {}),
      ...(originalBinding
        ? {
            originalTrial: {
              roleId: originalBinding.roleId,
              conversationId: originalBinding.conversationId,
              storyId: originalBinding.storyId,
              draftCount: originalBinding.draftCount,
            },
          }
        : {}),
      coreTurn: connected?.shareScope ?? null,
      coreShare: !!connected?.share,
      ...(connected ? {extensions: connected} : {}),
      ...(friend ? {friend: true, recallLab: !!studio.recallLab} : {}),
      ...(standalone ? {standalone: true} : {}),
      homeAway: away,
      ...(standalone && !originalBinding ? {homeActivity: homeAway?.recentActivity(away) ?? null} : {}),
      adapters: adapters.health(),
    },
  });
}

function handleHomeAwayAction(action, args, {studio, homeAway, life}) {
  if (!homeAway) return unlabeled();
  const returning = life && action === 'home.away.return' ? homeAway.status()?.active?.id : null;
  const result = homeAway.invoke(action, args);
  if (returning && !result.active && result.recent?.some(visit => visit.id === returning)) {
    life.afterReturn(returning);
    studio.update();
  }
  return ok(result);
}

function canDiscoverLocalModels(args, requested) {
  if (!requested || args.authMode !== 'none' || (args.key !== undefined && args.key !== '')) return false;
  const {protocol, hostname, pathname} = new URL(requested);
  return (
    protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(hostname) &&
    pathname === '/v1' &&
    !isFriendDemoAddress(requested)
  );
}

async function handleModelList(args, {studio, friend, dispatch}) {
  if (!friend) return FALLTHROUGH;
  const {settings} = studio.db.modelConfig(args.roleId) ?? {};
  if (args.baseUrl !== undefined && (typeof args.baseUrl !== 'string' || args.baseUrl.length > 500)) {
    return argumentError();
  }
  const requested = args.baseUrl === undefined ? null : modelBase(args.baseUrl.trim());
  if (settings && canDiscoverLocalModels(args, requested)) {
    return dispatch('model.list', {roleId: args.roleId, baseUrl: requested, authMode: 'none'});
  }
  if (!settings?.baseUrl || isFriendDemoAddress(settings.baseUrl)) {
    return fail('FRIEND_MODEL_LOCAL', '可先读取本机免密模型列表。其他接口请填写模型名并保存配置后再读取。');
  }
  if (
    (requested && requested !== modelBase(settings.baseUrl)) ||
    (args.authMode !== undefined && args.authMode !== settings.authMode) ||
    (args.key !== undefined && args.key !== '')
  ) {
    return fail('FRIEND_MODEL_ADDRESS', '请先保存当前接口配置，再读取可用模型。');
  }
  return await dispatch('model.list', {roleId: args.roleId});
}

async function handleModelSave(args, {friend, dispatch}) {
  const settings = args.settings ?? args;
  if (!reviewArguments(settings) || typeof settings.baseUrl !== 'string' || settings.baseUrl.length > 500) {
    return argumentError();
  }
  if (
    friend &&
    (isFriendDemoAddress(settings.baseUrl.trim()) ||
      settings.provider === FRIEND_DEMO_ID ||
      settings.model === FRIEND_DEMO_ID)
  ) {
    return fail('FRIEND_MODEL_LOCAL', '本机示例可通过「切回本机示例」按钮启用。接入服务商时请填写实际地址和模型名。');
  }
  return await dispatch('model.save', args);
}

async function openReviewBackup(args, state, {studio, window, dialog, openRestore}) {
  const byId = Object.hasOwn(args, 'restoreId');
  if (Reflect.ownKeys(args).length !== Number(byId)) return argumentError();
  if (state.openingRestore) return fail('RESTORE_BUSY', '正在打开隔离恢复副本。');
  state.openingRestore = true;
  try {
    if (byId) {
      if (typeof openRestore !== 'function') return unlabeled();
      await openRestore(registeredReviewRestoreFile(studio, args.restoreId));
      return ok({opened: true});
    }
    const selected = await dialog.showOpenDialog(window, {
      title: '打开本评审版已生成的隔离恢复副本',
      properties: ['openFile'],
      filters: [{name: '共栖资料库 life.sqlite', extensions: ['sqlite']}],
    });
    if (selected.canceled) return ok({cancelled: true});
    const file = selected.filePaths?.[0];
    if (typeof file !== 'string' || path.basename(file) !== 'life.sqlite') {
      return fail('RESTORE_FILE', '请选择已恢复目录中的 life.sqlite。');
    }
    await openRestore(file);
    return ok({opened: true});
  } finally {
    state.openingRestore = false;
  }
}

async function handleMaintenanceStatus(args, {studio, dispatch, openRestore, originalBinding}) {
  const result = await dispatch('maintenance.status', args);
  if (!result.ok || originalBinding || typeof openRestore !== 'function') return result;
  return ok({...result.value, latestRestore: latestRegisteredReviewRestore(studio)});
}

function createReviewSpecialHandlers(env, state) {
  const {studio, pets, integration, friend} = env;
  const emptyPetCall = fn => async args => (empty(args) ? ok(await fn()) : argumentError());

  return Object.assign(Object.create(null), {
    snapshot: args => buildReviewSnapshot(args, env),
    'adapters.health': args => (empty(args) ? ok(env.adapters.health()) : argumentError()),
    'integration.view': args => (empty(args) ? ok(env.projection()) : argumentError()),
    'integration.move': args => ok(integration.move(args)),
    'integration.appearance': args => ok(integration.appearance(args)),
    'friend.demo.enable': async args => {
      if (!friend || Reflect.ownKeys(args).length !== 1 || typeof args.roleId !== 'string') return unlabeled();
      return ok(await studio.saveModel(friendDemoSettings(args.roleId)));
    },
    'persona.revision': args => (friend ? ok(studio.db.personaRevision(args.roleId, args.version)) : unlabeled()),
    'recall.mode': args => (friend && studio.recallLab ? ok(studio.recallLab.mode(args.mode)) : unlabeled()),
    'recall.basis': args => (friend && studio.recallLab ? ok(studio.recallLab.basis(args)) : unlabeled()),
    'recall.source': args => (friend && studio.recallLab ? ok(studio.recallLab.source(args)) : unlabeled()),
    'private.resume.get': args => {
      if (!env.standalone || env.originalBinding) return unlabeled();
      return empty(args) ? ok(env.continuity.getResume()) : argumentError();
    },
    'private.resume.put': args => {
      if (!env.standalone || env.originalBinding) return unlabeled();
      return Reflect.ownKeys(args).length === 1 && Object.hasOwn(args, 'scope')
        ? ok(env.continuity.putResume(args.scope))
        : argumentError();
    },
    'model.list': args => handleModelList(args, env),
    'model.save': args => handleModelSave(args, env),
    'runtime.budget': args => (args.policy?.automatic !== false ? argumentError() : FALLTHROUGH),
    'pets.status': args => (empty(args) ? ok(pets.status()) : argumentError()),
    'pets.open': emptyPetCall(() => pets.open()),
    'pets.legacy': emptyPetCall(() => pets.open()),
    'pets.restore': emptyPetCall(() => pets.restore()),
    'pets.hideMain': emptyPetCall(() => pets.hideMain()),
    'pets.close': emptyPetCall(() => pets.close()),
    'maintenance.status': args => handleMaintenanceStatus(args, env),
    'review.backup.open': args => openReviewBackup(args, state, env),
  });
}

async function dispatchSupportedAction(action, args, {studio, friend, standalone, dispatch, registerRestore}) {
  if (!supported.has(action)) return unlabeled();
  if (contactActions.has(action) && (!friend || !standalone)) return unlabeled();
  const payload = action === 'family.view' || action === 'family.setup' ? {...args, mode: 'model'} : args;
  const result = await dispatch(action, payload);
  if (friend && studio.recallLab && action === 'history' && result.ok && (!args.room || args.room === 'desktop')) {
    result.value.recallMessageIds = studio.recallLab.ids(args.roleId, 'desktop', result.value.messages);
  }
  if (result.ok && action === 'maintenance.restore' && result.value.verified && !result.value.cancelled) {
    if (safeModeStatus(studio.db).active) {
      return fail(
        'SAFE_MODE',
        ('隔离副本已生成，但安全模式未登记到当前评审档：' + result.value.directory).slice(0, 260)
      );
    }
    await registerRestore(result.value.directory);
  }
  return result;
}

export function createReviewDispatcher({
  studio,
  window,
  dialog,
  pets,
  integration,
  homeAway,
  registerRestore,
  openRestore,
  extensions,
  privateVoice = null,
  adapters = null,
  friend = false,
  standalone = false,
  daily = false,
  coreEdition = false,
  originalBinding = null,
}) {
  const adapterRegistry = adapters ?? createAdapterRegistry([createMediaAdapter()]);
  const continuity = daily || standalone ? createContinuityService(studio) : null;
  const portraits = daily ? createPortraitService({studio, window, dialog}) : null;
  const dispatch = createCommandDispatcher({studio, window, dialog, bili: null, continuity});
  const env = {
    studio,
    window,
    dialog,
    pets,
    integration,
    homeAway,
    registerRestore,
    openRestore,
    extensions,
    privateVoice,
    adapters: adapterRegistry,
    friend,
    standalone,
    daily,
    coreEdition,
    originalBinding,
    continuity,
    portraits,
    dispatch,
    previewScene: () => studio.family.record()?.preview,
    projection: () => (integration ? {...integration.view(), whale: integration.appearance().whale} : null),
  };
  const state = {openingRestore: false};
  const specialHandlers = createReviewSpecialHandlers(env, state);

  return async (action, args) => {
    if (studio.closed || typeof action !== 'string' || !reviewArguments(args)) return argumentError();
    try {
      if (JSON.stringify(args).length > 52000) return argumentError();
      const denied = checkReviewAccess(action, args, env);
      if (denied) return denied;
      assertSafeModeCommand(studio.db, action, args);
      if (privateVoice?.handles(action)) return ok(await privateVoice.invoke(action, args));
      if (friend && extensions?.handles(action)) return ok(await extensions.invoke(action, args));

      const life = coreEdition ? studio.coreLife : null;
      const lifeReads = life ?? studio.lifeReads ?? null;
      const lifeRead = lifeReadMethods.get(action);
      if (lifeRead) {
        if (!lifeReads) return unlabeled();
        const [service, method] = lifeRead;
        return ok(lifeReads[service][method](args));
      }
      const lifeMethod = lifeCoreMethods.get(action);
      if (lifeMethod) {
        if (!life) return unlabeled();
        const [service, method] = lifeMethod;
        return ok(life[service][method](args));
      }
      if (isHomeAwayCommand(action)) return handleHomeAwayAction(action, args, {studio, homeAway, life});
      const turnMethod = turnMethods.get(action);
      if (turnMethod) {
        return ok(studio.turns[turnMethod](args, {continuity: daily ? continuity : null}));
      }
      const continuityMethod = continuityMethods.get(action);
      if (continuityMethod) {
        const available =
          daily ||
          action.startsWith('private.draft.') ||
          (standalone && !originalBinding && standaloneHistoryActions.has(action));
        return continuity && available ? ok(continuity[continuityMethod](args)) : unlabeled();
      }
      if (portraitMethods.has(action)) {
        return portraits ? ok(await portraits[portraitMethods.get(action)](args)) : unlabeled();
      }
      if (action in specialHandlers) {
        const result = await specialHandlers[action](args);
        if (result !== FALLTHROUGH) return result;
      }
      return await dispatchSupportedAction(action, args, env);
    } catch (error) {
      const code = typeof error.code === 'string' ? error.code : 'REVIEW_ACTION_FAILED';
      return fail(code, String(error.message || '操作未完成').slice(0, 260));
    }
  };
}
