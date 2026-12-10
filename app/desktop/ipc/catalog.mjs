// Single source of truth for all renderer-to-main `studio:command` IPC actions.
// Used by the runtime IPC registry (`registry.mjs`), type generator (`typegen.mjs`),
// and contract drift tests (`app/test/ipc-registry.test.mjs`).

const R = 'read';
const W = 'write';
const C = 'control';
const S_READ = 'read';
const S_STOP = 'stop_or_backup';
const S_BLOCK = 'blocked';
const S_COND = 'conditional';

export const IPC_DOMAINS = Object.freeze([
  'chat',
  'roles',
  'memory',
  'family',
  'story',
  'home',
  'social',
  'study',
  'runtime',
]);

export const IPC_EVENT_CHANNELS = Object.freeze([
  Object.freeze({
    method: 'onDraftClose',
    channel: 'studio:drafts-before-close',
    callbackType: '(nonce: string) => void',
  }),
  Object.freeze({
    method: 'onNavigate',
    channel: 'studio:navigate',
    callbackType: '(target: StudioNavigateEvent) => void',
  }),
  Object.freeze({
    method: 'onChange',
    channel: 'studio:change',
    callbackType: '() => void',
  }),
  Object.freeze({
    method: 'onTurnEvent',
    channel: 'studio:turn-event',
    callbackType: '(event: StudioTurnStreamEvent) => void',
  }),
]);

// Tuple layout: [action, access, safeMode, argsType, resultType]
const DOMAIN_SPECS = {
  chat: {
    core: [
      ['history', R, S_READ, 'HistoryArgs', 'HistoryResult'],
      ['conversation.create', W, S_BLOCK, 'ConversationCreateArgs', 'IpcRecord'],
      ['conversation.update', W, S_BLOCK, 'ConversationUpdateArgs', 'IpcRecord'],
      ['conversation.persona', W, S_BLOCK, 'ConversationPersonaArgs', 'boolean'],
      ['chat.send', W, S_BLOCK, 'ChatSendArgs', 'string | ChatSendReceipt'],
      ['chat.stop', C, S_STOP, 'RoomScopeArgs', 'boolean'],
      ['turn.submit', W, S_BLOCK, 'DesktopTurnSubmitArgs', 'TurnReceipt'],
      ['turn.status', R, S_READ, 'ReviewTurnStatusArgs', 'TurnState | null'],
      ['turn.read', R, S_READ, 'ReviewTurnReadArgs', 'TurnReadResult | null'],
      ['turn.stop', C, S_STOP, 'RoomScopeArgs', 'boolean'],
      ['image.choose', W, S_BLOCK, 'RoomScopeArgs', 'AttachmentItem[]'],
    ],
    host: [
      ['core.turn.submit', W, S_BLOCK, 'TurnSubmitArgs', 'TurnReceipt'],
      ['core.turn.status', R, S_READ, 'TurnStatusArgs', 'TurnState | null'],
      ['core.turn.read', R, S_READ, 'TurnReadArgs', 'TurnReadResult | null'],
      ['review.turn.submit', W, S_BLOCK, 'ReviewTurnSubmitArgs', 'TurnReceipt'],
      ['review.turn.status', R, S_READ, 'ReviewTurnStatusArgs', 'TurnState | null'],
      ['review.turn.read', R, S_READ, 'ReviewTurnReadArgs', 'TurnReadResult | null'],
      ['private.history.page', R, S_READ, 'PrivateHistoryPageArgs', 'PrivateHistoryPageResult'],
      ['private.history.search', R, S_READ, 'PrivateHistorySearchArgs', 'PrivateHistorySearchResult'],
      ['private.history.around', R, S_READ, 'PrivateHistoryAroundArgs', 'PrivateHistoryAroundResult'],
      ['private.history.recap', R, S_READ, 'PrivateScopeArgs', 'IpcRecord'],
      ['private.resume.get', R, S_READ, 'EmptyArgs', 'PrivateResumePreference | null'],
      ['private.resume.put', W, S_BLOCK, 'PrivateResumePreference', 'PrivateResumePreference'],
      ['private.draft.get', R, S_READ, 'PrivateScopeArgs', 'IpcRecord'],
      ['private.draft.put', W, S_BLOCK, 'PrivateDraftPutArgs', 'IpcRecord'],
      ['private.draft.closeReady', C, S_BLOCK, 'DraftCloseReadyArgs', 'null'],
      ['private.voice.speak', C, S_BLOCK, 'VoiceSpeakArgs', 'IpcRecord'],
      ['private.voice.stop', C, S_STOP, 'EmptyArgs', 'IpcRecord'],
    ],
  },
  roles: {
    core: [
      ['role.save', W, S_BLOCK, 'RoleSaveArgs', 'IpcRecord'],
      ['roles.import', W, S_BLOCK, 'EmptyArgs', 'IpcRecord[]'],
    ],
    host: [
      ['persona.revision', R, S_READ, 'PersonaRevisionArgs', 'IpcRecord'],
      ['portraits.read', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['portraits.pick', W, S_BLOCK, 'PortraitTargetArgs', 'IpcRecord'],
      ['portraits.save', W, S_BLOCK, 'PortraitSaveArgs', 'IpcRecord'],
      ['portraits.restore', W, S_BLOCK, 'PortraitTargetArgs', 'IpcRecord'],
      ['portraits.discard', W, S_BLOCK, 'PortraitDiscardArgs', 'IpcRecord'],
    ],
  },
  memory: {
    core: [
      ['memory.candidates', R, S_READ, 'MemoryCandidateListArgs', 'MemoryCandidateRecord[]'],
      ['memory.candidate.source', R, S_READ, 'MemoryCandidateSourceArgs', 'IpcRecord'],
      ['memory.candidate.review', W, S_BLOCK, 'MemoryCandidateReviewArgs', 'IpcRecord'],
      ['memory.save', W, S_BLOCK, 'MemorySaveArgs', 'IpcRecord'],
      ['memory.revise', W, S_BLOCK, 'MemoryReviseArgs', 'IpcRecord'],
      ['memory.source', R, S_READ, 'MemorySourceArgs', 'IpcRecord'],
      ['memory.source.retract', W, S_BLOCK, 'MemorySourceArgs', 'IpcRecord'],
      ['memory.operation', W, S_BLOCK, 'MemoryOperationArgs', 'string'],
      ['memory.export', R, S_READ, 'RoomScopeArgs', 'MemoryExportResult'],
    ],
    host: [
      ['recall.mode', C, S_COND, 'RecallModeArgs', 'IpcRecord'],
      ['recall.basis', R, S_READ, 'RecallLookupArgs', 'RecallBasisResult'],
      ['recall.source', R, S_READ, 'RecallSourceArgs', 'RecallSourceResult'],
    ],
  },
  family: {
    core: [
      ['family.view', R, S_READ, 'FamilyViewArgs', 'IpcRecord'],
      ['family.setup', W, S_BLOCK, 'FamilySetupArgs', 'IpcRecord'],
      ['family.mode', W, S_BLOCK, 'FamilyModeArgs', 'IpcRecord'],
      ['family.send', W, S_BLOCK, 'FamilySendArgs', 'IpcRecord'],
      ['family.stop', C, S_STOP, 'EmptyArgs', 'unknown'],
      ['family.notes', R, S_READ, 'CursorArgs', 'IpcRecord'],
      ['family.note.view', R, S_READ, 'OptionalIdArgs', 'IpcRecord'],
      ['family.note.source', R, S_READ, 'IdArgs', 'IpcRecord'],
      ['family.note.save', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['family.note.remove', W, S_BLOCK, 'FamilyNoteRemoveArgs', 'IpcRecord'],
    ],
    host: [
      ['integration.view', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['integration.move', W, S_BLOCK, 'IntegrationMoveArgs', 'IpcRecord'],
      ['integration.appearance', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
    ],
  },
  story: {
    core: [
      ['story.view', R, S_READ, 'RoomScopeArgs', 'IpcRecord'],
      ['story.homeResume', R, S_READ, 'RoomScopeArgs', 'IpcRecord'],
      ['story.start', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['story.control', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['story.draft', R, S_READ, 'IpcRecord', 'IpcRecord'],
    ],
    host: [],
  },
  home: {
    core: [
      ['home.snapshot', R, S_READ, 'RoleScopeArgs', 'IpcRecord'],
      ['home.apply', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['home.events', R, S_READ, 'HomeEventsArgs', 'IpcRecord'],
      ['home.memory', R, S_READ, 'HomeEventsArgs', 'IpcRecord'],
      ['home.digest', R, S_READ, 'HomeDigestArgs', 'IpcRecord'],
      ['home.audit', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['contact.status', R, S_READ, 'RoleScopeArgs', 'ContactStatusResult'],
      ['contact.budget', W, S_BLOCK, 'ContactBudgetArgs', 'ContactStatusResult'],
      ['contact.save', W, S_BLOCK, 'ContactSaveArgs', 'ContactStatusResult'],
      ['contact.dnd', W, S_BLOCK, 'IpcRecord', 'ContactStatusResult'],
      ['contact.review', W, S_BLOCK, 'IpcRecord', 'ContactEventSummary'],
      ['plugins.list', R, S_READ, 'EmptyArgs', 'IpcRecord[]'],
      ['plugins.enable', W, S_BLOCK, 'IdArgs', 'PluginToggleResult'],
      ['plugins.disable', W, S_BLOCK, 'IdArgs', 'PluginToggleResult'],
      ['plugins.status', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['plugins.run', W, S_BLOCK, 'PluginRunArgs', 'unknown'],
    ],
    host: [
      ['home.away.status', R, S_READ, 'EmptyArgs', 'HomeAwayStatus | null'],
      ['home.away.leave', W, S_BLOCK, 'HomeAwayLeaveArgs', 'HomeAwayStatus'],
      ['home.away.return', W, S_BLOCK, 'HomeAwayVisitArgs', 'HomeAwayStatus'],
      ['home.away.read', R, S_READ, 'HomeAwayVisitArgs', 'HomeAwayVisit | null'],
      ['life.state.view', R, S_READ, 'RoleScopeArgs', 'IpcRecord'],
      ['life.state.change', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['life.memory.view', R, S_READ, 'RoleScopeArgs', 'IpcRecord'],
      ['life.memory.configure', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['life.memory.review', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['life.memory.forget', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['life.days.view', R, S_READ, 'LifeDaysArgs', 'LifeDaysView'],
      ['life.journey.view', R, S_READ, 'RoleScopeArgs', 'LifeJourney'],
      ['life.today.view', R, S_READ, 'RoleScopeArgs', 'LifeToday'],
      ['pets.status', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['pets.open', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['pets.legacy', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['pets.restore', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['pets.hideMain', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['pets.close', C, S_STOP, 'EmptyArgs', 'unknown'],
      ['friend.world.start', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['friend.world.stop', C, S_STOP, 'EmptyArgs', 'IpcRecord'],
      ['activities.journal', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['activities.nudges.set', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['activities.nudges.dismiss', C, S_STOP, 'IpcRecord', 'IpcRecord'],
      ['activities.plugin.set', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['activities.plugin.run', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
    ],
  },
  social: {
    core: [
      ['simulation.status', R, S_READ, 'SceneScopeArgs', 'IpcRecord'],
      ['simulation.message', W, S_BLOCK, 'SimulationMessageArgs', 'IpcRecord'],
      ['simulation.members', W, S_BLOCK, 'SimulationMembersArgs', 'IpcRecord'],
      ['simulation.ingress', W, S_BLOCK, 'SimulationIngressArgs', 'IpcRecord'],
      ['group.list', R, S_READ, 'EmptyArgs', 'IpcRecord[]'],
      ['group.create', W, S_BLOCK, 'GroupCreateArgs', 'IpcRecord'],
      ['group.view', R, S_READ, 'SceneScopeArgs', 'IpcRecord'],
      ['group.send', W, S_BLOCK, 'GroupSendArgs', 'IpcRecord'],
      ['group.update', W, S_BLOCK, 'GroupUpdateArgs', 'IpcRecord'],
      ['group.participant.ownerInfo', R, S_READ, 'SceneRoleArgs', 'IpcRecord'],
      ['group.intro.preview', W, S_BLOCK, 'GroupIntroPreviewArgs', 'IpcRecord'],
      ['group.intro.publish', W, S_BLOCK, 'ReviewHashArgs', 'IpcRecord'],
      ['group.participant', W, S_BLOCK, 'GroupParticipantArgs', 'IpcRecord'],
      ['group.post.withdraw', W, S_BLOCK, 'SceneIdArgs', 'IpcRecord'],
      ['group.share.propose', W, S_BLOCK, 'GroupShareProposeArgs', 'IpcRecord'],
      ['group.share.approve', W, S_BLOCK, 'GroupShareApproveArgs', 'IpcRecord'],
      ['group.share.revoke', W, S_BLOCK, 'IdArgs', 'IpcRecord'],
      ['group.share.ownerList', R, S_READ, 'SceneScopeArgs', 'IpcRecord[]'],
      ['account.save', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['account.connect', C, S_BLOCK, 'IdArgs', 'IpcRecord'],
      ['account.disconnect', C, S_STOP, 'IdArgs', 'boolean'],
    ],
    host: [
      ['qq.status', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['qq.inbox', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['qq.save', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['qq.connect', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['qq.disconnect', C, S_STOP, 'EmptyArgs', 'IpcRecord'],
      ['qq.reply', W, S_BLOCK, 'QqReplyArgs', 'IpcRecord'],
    ],
  },
  study: {
    core: [
      ['bili.feedback.list', R, S_READ, 'RoleCursorArgs', 'IpcRecord'],
      ['bili.feedback.view', R, S_READ, 'RoleTaskArgs', 'IpcRecord'],
      ['bili.feedback.frame', R, S_READ, 'BiliFrameArgs', 'IpcRecord'],
      ['bili.status', R, S_READ, 'RoleScopeArgs', 'IpcRecord'],
      ['bili.open', C, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.mode', C, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.navigate', C, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.observe', C, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.close', C, S_STOP, 'IpcRecord', 'IpcRecord'],
      ['bili.capture', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.preview', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.feedback', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.publish.prepare', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.publish.confirm', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['bili.publish.status', R, S_READ, 'IpcRecord', 'IpcRecord'],
      ['draft.status', R, S_READ, 'StudyDraftStatusArgs', 'IpcRecord'],
      ['draft.grant', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['draft.review', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['web.read', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['web.list', R, S_READ, 'RoomScopeArgs', 'IpcRecord[]'],
      ['web.topics', R, S_READ, 'RoleScopeArgs', 'WebTopicItem[]'],
      ['web.view', R, S_READ, 'WebViewArgs', 'IpcRecord'],
      ['web.summarize', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['web.save', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['web.withdraw', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['plan.status', R, S_READ, 'RoomScopeArgs', 'IpcRecord'],
      ['plan.save', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['plan.pause', C, S_STOP, 'IpcRecord', 'IpcRecord'],
    ],
    host: [],
  },
  runtime: {
    core: [
      ['snapshot', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['model.save', W, S_BLOCK, 'ModelSaveArgs', 'IpcRecord'],
      ['model.list', R, S_BLOCK, 'ModelListArgs', 'ModelListResult'],
      ['model.template', W, S_BLOCK, 'RoleScopeArgs', 'IpcRecord'],
      ['model.requests', R, S_READ, 'RoleScopeArgs', 'IpcRecord[]'],
      ['model.checkCredential', R, S_READ, 'RoleScopeArgs', 'IpcRecord'],
      ['runtime.status', R, S_READ, 'OptionalRoleScopeArgs', 'IpcRecord'],
      ['runtime.stop', C, S_STOP, 'RuntimeScopeArgs', 'IpcRecord'],
      ['runtime.resume', C, S_BLOCK, 'RuntimeScopeArgs', 'IpcRecord'],
      ['runtime.budget', W, S_BLOCK, 'RuntimeBudgetArgs', 'IpcRecord'],
      ['runtime.review', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['runtime.retry', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['runtime.primary', W, S_BLOCK, 'IpcRecord', 'IpcRecord'],
      ['runtime.circuit.reset', C, S_BLOCK, 'KeyArgs', 'IpcRecord'],
      ['maintenance.status', R, S_READ, 'EmptyArgs', 'MaintenanceStatusResult'],
      ['maintenance.withdrawals.status', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['maintenance.withdrawals.enable', W, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['maintenance.withdrawals.recheck', W, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['maintenance.turnRepair.status', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['maintenance.turnRepair.preview', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['maintenance.turnRepair.apply', W, S_BLOCK, 'ReviewHashArgs', 'IpcRecord'],
      ['maintenance.backup', C, S_STOP, 'EmptyArgs', 'BackupResult'],
      ['maintenance.restore', W, S_BLOCK, 'EmptyArgs', 'RestoreResult'],
      ['diag.snapshot', R, S_READ, 'OptionalRoleScopeArgs', 'IpcRecord'],
      ['safe.status', R, S_READ, 'EmptyArgs', 'SafeModeStatusResult'],
      ['safe.enter', C, S_STOP, 'SafeEnterArgs', 'SafeModeStatusResult'],
      ['safe.exit', C, S_STOP, 'EmptyArgs', 'SafeModeStatusResult'],
    ],
    host: [
      ['adapters.health', R, S_READ, 'EmptyArgs', 'AdapterRegistryHealth'],
      ['friend.demo.enable', W, S_BLOCK, 'RoleScopeArgs', 'IpcRecord'],
      ['review.backup.open', R, S_READ, 'ReviewBackupOpenArgs', 'ReviewBackupOpenResult'],
      ['core.share.state', R, S_READ, 'EmptyArgs', 'IpcRecord'],
      ['core.share.open', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['core.share.stop', C, S_STOP, 'EmptyArgs', 'IpcRecord'],
      ['friend.voice.enable', C, S_BLOCK, 'EmptyArgs', 'IpcRecord'],
      ['friend.voice.stop', C, S_STOP, 'EmptyArgs', 'IpcRecord'],
      ['friend.voice.disable', C, S_STOP, 'EmptyArgs', 'IpcRecord'],
      ['friend.voice.listen', C, S_BLOCK, 'VoiceScopeArgs', 'IpcRecord'],
      ['friend.voice.speak', C, S_BLOCK, 'VoiceSpeakArgs', 'IpcRecord'],
    ],
  },
};

function buildCatalog() {
  const entries = Object.create(null);
  for (const domain of IPC_DOMAINS) {
    const spec = DOMAIN_SPECS[domain];
    for (const surface of ['core', 'host']) {
      for (const [action, access, safeMode, argsType, resultType] of spec[surface]) {
        if (Object.hasOwn(entries, action)) {
          throw new Error(`重复定义的 IPC 动作：${action}`);
        }
        entries[action] = Object.freeze({action, domain, surface, access, safeMode, argsType, resultType});
      }
    }
  }
  return Object.freeze(entries);
}

export const IPC_ACTIONS = buildCatalog();

export const IPC_ACTION_LIST = Object.freeze(
  Object.keys(IPC_ACTIONS)
    .sort()
    .map(name => IPC_ACTIONS[name])
);

export function getIpcActionMeta(action) {
  return typeof action === 'string' && Object.hasOwn(IPC_ACTIONS, action) ? IPC_ACTIONS[action] : null;
}

// A mounted feature can expose a smaller surface in a particular desktop profile.
const workspaceFeatures = [
  ['bili', 'bili', ['bili.status', 'bili.feedback.list', 'bili.open', 'bili.close']],
  ['web-study', 'web-study', ['web.list', 'web.read', 'web.withdraw']],
  [
    'proactive-contact',
    'proactive-contact',
    ['contact.status', 'contact.budget', 'contact.save', 'contact.dnd', 'contact.review'],
  ],
  ['qq-onebot', 'qq-onebot', ['account.save']],
  ['groups', 'groups', ['group.view']],
  ['group-edit', 'groups', ['group.create', 'group.send', 'group.post.withdraw']],
  ['family-chat', 'family', ['family.send', 'family.stop']],
  ['model-config', null, ['model.save']],
  ['local-model-demo', null, ['friend.demo.enable']],
  ['voice-playback', null, ['private.voice.speak', 'private.voice.stop']],
  // One read-only daily overview: today, the whole journey and the period review.
  ['life-overview', null, ['life.days.view', 'life.journey.view', 'life.today.view']],
];

export function describeWorkspaceCapabilities(features, exposes) {
  return Object.fromEntries(
    workspaceFeatures.map(([id, slice, actions]) => [
      id,
      (!slice || features[slice] === true) && actions.every(exposes),
    ])
  );
}
