// AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.
// Source of truth: app/desktop/ipc/catalog.mjs
// Regenerate via: npm run ipc:types (inside app/)

export type IpcRecord = Record<string, unknown>;
export type EmptyArgs = Record<string, never>;

export type StudioIpcDomain =
  'chat' | 'roles' | 'memory' | 'family' | 'story' | 'home' | 'social' | 'study' | 'runtime';
export type StudioIpcSurface = 'core' | 'host';
export type StudioIpcAccess = 'read' | 'write' | 'control';
export type StudioSafeModePolicy = 'read' | 'stop_or_backup' | 'blocked' | 'conditional';

export interface StudioOk<T = unknown> {
  ok: true;
  value: T;
}

export interface StudioErr {
  ok: false;
  code?: string;
  error: string;
}

export type StudioResult<T = unknown> = StudioOk<T> | StudioErr;

export interface RoleScopeArgs {
  roleId: string;
}

export interface OptionalRoleScopeArgs {
  roleId?: string | null;
}

export interface RoomScopeArgs {
  roleId: string;
  room?: string;
}

export interface PrivateScopeArgs {
  roleId: string;
  room: string;
  conversationId: string;
}

export interface IdArgs {
  id: string;
}

export interface OptionalIdArgs {
  id?: string | null;
}

export interface KeyArgs {
  key: string;
}

export interface CursorArgs {
  before?: string | number | null;
}

export interface RoleCursorArgs extends RoleScopeArgs, CursorArgs {}

export interface RoleTaskArgs extends RoleScopeArgs {
  taskId: string;
}

export interface SceneScopeArgs {
  sceneId: string;
}

export interface SceneRoleArgs extends SceneScopeArgs {
  roleId: string;
}

export interface SceneIdArgs extends SceneScopeArgs {
  id: string;
}

export interface ReviewHashArgs {
  id: string;
  reviewHash: string;
}

export interface HistoryArgs extends RoomScopeArgs {
  decisionSummaries?: boolean;
}

export interface HistoryResult {
  messages: IpcRecord[];
  rooms: IpcRecord[];
  memories: IpcRecord[];
  conversation: IpcRecord;
  decisionSummaries?: IpcRecord[];
  recallMessageIds?: string[];
}

export interface ConversationCreateArgs extends RoleScopeArgs {
  name: string;
  kind?: string;
  includePersona?: boolean;
  personaApproval?: IpcRecord;
}

export interface ConversationUpdateArgs extends RoleScopeArgs {
  sceneId: string;
  state: string;
}

export interface ConversationPersonaArgs extends RoleScopeArgs {
  sceneId: string;
  enabled: boolean;
  approval?: IpcRecord;
}

export interface ChatSendArgs extends RoomScopeArgs {
  content: string;
  storyId?: string | null;
  attachments?: string[];
  memoryCandidate?: boolean;
  draftRevision?: string;
  draftConversationId?: string;
  withReceipt?: true;
}

export interface ChatSendReceipt {
  accepted: true;
  replyState: 'completed' | 'failed' | 'unknown' | 'cancelled';
  detail?: string;
}

export interface AttachmentItem {
  id: string;
  name: string;
}

export interface TurnSubmitArgs {
  submissionId: string;
  text: string;
  /** null sends an ordinary conversation turn. A story ID explicitly continues that work. */
  storyId?: string | null;
}

export interface TurnStatusArgs {
  turnId?: string;
  submissionId?: string;
}

export interface TurnReadArgs {
  turnId: string;
}

export interface TurnState {
  turnId: string;
  submissionId: string;
  state: string;
}

export interface TurnReceipt extends TurnState {
  reused: boolean;
}

export interface TurnReadResult {
  turnId: string;
  state: string;
  reply: {status: string; messageId?: string; text?: string};
  draft: {status: string; storyId?: string; version?: number; text?: string};
}

export interface ReviewTurnSubmitArgs extends PrivateScopeArgs, TurnSubmitArgs {
  draftRevision?: string;
}

export interface DesktopTurnSubmitArgs extends ReviewTurnSubmitArgs {
  attachments?: string[];
  memoryCandidate?: boolean;
}

export interface ReviewTurnStatusArgs extends PrivateScopeArgs, TurnStatusArgs {}

export interface ReviewTurnReadArgs extends PrivateScopeArgs, TurnReadArgs {}

export interface PrivateHistoryPageArgs extends PrivateScopeArgs {
  before?: string | number | null;
  limit?: number;
}

export interface PrivateHistorySearchArgs extends PrivateScopeArgs {
  query: string;
  before?: string | null;
}

export interface PrivateHistoryAroundArgs extends PrivateScopeArgs {
  messageId: string;
}

export interface PrivateHistoryMessage {
  id: string;
  speaker: string;
  content: string;
  created: number;
  recallState: 'available' | 'needs_review' | 'unavailable';
}

export interface PrivateHistoryPageResult {
  messages: PrivateHistoryMessage[];
  older: string | null;
}

export interface PrivateHistoryAroundResult extends PrivateHistoryPageResult {
  newer: string | null;
}

export interface PrivateHistoryMatch {
  id: string;
  speaker: string;
  created: number;
  snippet: string;
}

export interface PrivateHistorySearchResult {
  results: PrivateHistoryMatch[];
  older: string | null;
}

export interface PrivateResumePreference {
  scope: PrivateScopeArgs | null;
}

export interface HomeAwayLeaveArgs {
  expectedRevision: number;
}

export interface HomeAwayVisitArgs {
  visitId: string;
}

export interface HomeAwayVisitSummary {
  id: string;
  roleId: string;
  roleName: string;
  startedAt: string;
  endedAt: string | null;
  days: number;
  elapsedMinutes: number;
  liveCount: number;
  catchupCount: number;
  truncated: boolean;
  hadClockIssue: boolean;
}

export interface HomeAwayStatus {
  revision: number;
  active: HomeAwayVisitSummary | null;
  recent: HomeAwayVisitSummary[];
  paused: boolean;
  clockIssue: boolean;
  canLeave: boolean;
  roleName: string | null;
  available?: boolean;
  warning: string | null;
}

export interface HomeAwayEvent {
  id: string;
  at: string;
  filledAt: string;
  source: 'live' | 'catchup';
  room: string;
  title: string;
  text: string;
}

export type HomeAwayActivity = Pick<HomeAwayEvent, 'title' | 'room' | 'at' | 'source'> & {roleId: string};

export interface HomeAwayVisit extends HomeAwayVisitSummary {
  events: HomeAwayEvent[];
  bookmark: {title: string; page: number; text: string} | null;
}

export interface PrivateDraftPutArgs extends PrivateScopeArgs {
  text: string;
  revision?: string | null;
}

export interface DraftCloseReadyArgs {
  nonce: string;
  ok: boolean;
}

export interface RoleSaveArgs {
  id?: string;
  name: string;
  persona?: string;
  color?: string;
  dailyLimit?: number;
  personaApproval?: IpcRecord;
}

export interface PersonaRevisionArgs extends RoleScopeArgs {
  version: number;
}

export interface PortraitTargetArgs {
  kind: 'role' | 'brand';
  roleId?: string;
}

export interface PortraitSaveArgs extends PortraitTargetArgs {
  token: string;
}

export interface PortraitDiscardArgs {
  token: string;
}

export interface MemoryCandidateListArgs extends RoomScopeArgs {
  before?: number;
}

export interface MemoryCandidateSourceArgs extends RoomScopeArgs {
  id: string;
}

export interface MemoryCandidateReviewArgs extends MemoryCandidateSourceArgs {
  expectedVersion: number;
  reviewHash: string;
  decision: 'accepted' | 'rejected';
}

export interface MemoryCandidateRecord {
  id: string;
  roleId: string;
  status: string;
  version: number;
  reviewHash: string | null;
  usable: boolean;
  content?: string | null;
  reason?: string | null;
  sourceId?: string;
  notice?: string | null;
}

export interface MemorySaveArgs extends RoomScopeArgs {
  content: string;
  kind?: string;
  origin?: string | null;
  sourceId?: string | null;
}

export interface MemoryReviseArgs extends RoomScopeArgs {
  id: string;
  content?: string;
  status?: string;
  kind?: string;
  origin?: string | null;
  expectedVersionId?: string;
}

export interface MemorySourceArgs extends RoomScopeArgs {
  id: string;
}

export interface MemoryOperationArgs extends RoomScopeArgs {
  requestId: string;
}

export interface MemoryExportResult {
  cancelled?: boolean;
  count?: number;
  excluded?: number;
  directory?: string;
}

export interface RecallModeArgs {
  mode?: string;
}

export interface RecallLookupArgs extends RoleScopeArgs {
  room: string;
  messageId: string;
}

export interface RecallSourceArgs extends RecallLookupArgs {
  sourceId: string;
}

export interface RecallSourceReference {
  id: string;
  version: number;
}

export type RecallEvidenceState = 'current' | 'superseded' | 'withdrawn' | 'unavailable';

export interface RecallEvidenceItem {
  label: string;
  version: number;
  method: 'text' | 'concept' | 'embedding' | 'background' | 'time' | 'home';
  state: RecallEvidenceState;
  content?: string;
  sources: RecallSourceReference[];
}

export interface RecallBasisResult {
  mode: 'classic' | 'hybrid';
  engine: 'concept' | 'embedding';
  decision: 'matched' | 'clarify' | 'background';
  reason: 'matched' | 'no-match' | 'unknown-detail' | 'ambiguous' | 'recent' | 'scoped-history';
  items: RecallEvidenceItem[];
}

export type RecallSourceResult =
  | {state: 'current'; version: number; kind: string; body: string}
  | {state: Exclude<RecallEvidenceState, 'current'>; version: number};

export interface AdapterHealth {
  id: string;
  available: boolean;
  status: 'available' | 'degraded' | 'unavailable' | 'unchecked';
  detail?: string;
  capabilities: IpcRecord;
}

export interface AdapterRegistryHealth {
  adapters: Record<string, AdapterHealth>;
  available: string[];
  degraded: string[];
  unavailable: string[];
}

export interface FamilyViewArgs {
  mode?: string;
  before?: string | number | null;
}

export interface FamilySetupArgs {
  mode?: string;
  choices: IpcRecord;
}

export interface FamilyModeArgs {
  mode: string;
}

export interface FamilySendArgs {
  mode?: string;
  content: string;
  targetRoleId?: string | null;
  limit?: number;
  requestId?: string;
  expectedModels?: IpcRecord;
}

export interface FamilyNoteRemoveArgs extends IdArgs {
  expectedVersionId?: string;
}

export interface IntegrationMoveArgs extends RoleScopeArgs {
  location: string;
  revision?: number;
}

export interface HomeEventsArgs extends RoleScopeArgs {
  after?: string | number | null;
  limit?: number;
}

export interface HomeDigestArgs extends RoleScopeArgs {
  days?: number;
  perDay?: number;
}

export type LifeDaysPeriod = 'week' | 'month' | 'year';

export type LifeItemKind = 'chat' | 'memory' | 'home' | 'story' | 'simulation';

export interface LifeDaysArgs extends RoleScopeArgs {
  period: LifeDaysPeriod;
  offset?: number;
}

/** One verifiable record. sourceId/messageId keep the origin and private-chat markers. */
export interface LifeDaysItem extends IpcRecord {
  id: string;
  kind: LifeItemKind;
  at: number;
  title: string;
  text?: string;
  sourceId?: string;
  messageId?: string;
  conversationId?: string;
  room?: string;
  storyId?: string;
  taskId?: string;
  visitId?: string;
}

/** Why a list is empty: closed/isolated, unverified origin, or a failed check. */
export interface LifeViewReason {
  code: 'LIFE_VIEW_ISOLATED' | 'LIFE_VIEW_SCOPE' | 'LIFE_VIEW_UNVERIFIED';
  message: string;
}

export interface LifeDaysView {
  period: LifeDaysPeriod;
  offset: number;
  label: string;
  items: LifeDaysItem[];
  chronicle: string[];
  hasOlder: boolean;
  reason: LifeViewReason | null;
}

/** Rebuilt from the 小屋 snapshot; outdoor places carry no indoor room. */
export interface LifeWhereabouts {
  place: string | null;
  placeName: string | null;
  room: string | null;
  roomName: string | null;
  inside: boolean | null;
  known: boolean;
}

/** counts samples at most countLimit records per kind, never a yearly total. */
export interface LifeJourneyYear {
  year: number;
  label: string;
  counts: Record<LifeItemKind, number>;
  highlights: string[];
  empty: boolean;
}

export interface LifeJourney {
  roleId: string;
  name: string;
  bornAt: number;
  bornOn: string;
  daysTogether: number;
  countLimit: number;
  years: LifeJourneyYear[];
  hasEarlier: boolean;
  reason: LifeViewReason | null;
}

export interface LifeToday {
  roleId: string;
  date: string;
  period: {id: 'night' | 'morning' | 'forenoon' | 'noon' | 'afternoon' | 'evening'; label: string; hour: number};
  whereabouts: LifeWhereabouts;
  away: {id: string; startedAt: string; days: number} | null;
  items: LifeDaysItem[];
  /** 记录多于上限时只保留最近若干条；界面必须说明这不是今天的全部。 */
  truncated: boolean;
  empty: boolean;
  reason: LifeViewReason | null;
}

export type ContactTrigger = 'allowed_interval' | 'home_activity';

export interface ContactRules {
  timeZone: string;
  start: string;
  end: string;
  minIntervalMinutes: number;
  dailyLimit: number;
  trigger?: ContactTrigger;
}

export interface ContactBudgetArgs extends RoleScopeArgs {
  expectedBudgetId: string | null;
}

export interface ContactSaveArgs extends ContactBudgetArgs {
  expectedVersion: number;
  expectedConfigId: string | null;
  enabled: boolean;
  rules: ContactRules;
}

export interface ContactEventSummary {
  id: string;
  roleId: string;
  state: string;
  decision: string;
  origin: ContactTrigger;
  created: number;
  reason: string | null;
  usable: boolean;
  body: string | null;
  activity?: {visitId: string; title: string; room: string; text: string; at: number} | null;
}

export interface ContactStatusResult {
  roleId: string;
  policy: ContactRules & {enabled: boolean; version: number; dndUntil: number};
  now: number;
  reason: string | null;
  enableReason: string | null;
  modelId: string | null;
  budgetId: string | null;
  supportsHomeActivity: boolean;
  events: ContactEventSummary[];
}

export interface PluginToggleResult {
  id: string;
  enabled: boolean;
}

export interface PluginRunArgs extends RoleScopeArgs {
  id: string;
  method?: string;
  args?: IpcRecord;
}

export interface SimulationMessageArgs extends SceneScopeArgs {
  senderId: string;
  content: string;
}

export interface SimulationMembersArgs extends SceneScopeArgs {
  members: IpcRecord[];
}

export interface SimulationIngressArgs extends SceneScopeArgs {
  selfId: string;
}

export interface GroupCreateArgs {
  name: string;
  roleIds: string[];
  cooldownMs?: number;
  unaddressed?: string;
}

export interface GroupSendArgs extends SceneScopeArgs {
  content: string;
  targetRoleId?: string | null;
}

export interface GroupUpdateArgs extends SceneScopeArgs {
  roleIds?: string[];
  state?: string;
}

export interface GroupIntroPreviewArgs extends SceneRoleArgs {
  body: string;
  expected?: IpcRecord;
}

export interface GroupParticipantArgs extends SceneRoleArgs {
  participating?: boolean;
  topics?: string[];
  publicIntro?: string;
}

export interface GroupShareProposeArgs extends RoleScopeArgs {
  memoryId: string;
  memoryVersionId: string;
  sceneId: string;
  summary: string;
}

export interface GroupShareApproveArgs extends ReviewHashArgs {
  revision: number;
}

export interface QqReplyArgs {
  messageId: string;
}

export interface BiliFrameArgs extends RoleTaskArgs {
  frameId: string;
}

export interface StudyDraftStatusArgs extends RoomScopeArgs {
  filter?: string;
  before?: string | number | null;
}

export interface WebTopicItem {
  room: string;
  name: string;
  state: string;
}

export interface WebViewArgs extends RoomScopeArgs {
  readId: string;
}

export interface ModelSaveArgs extends RoleScopeArgs {
  baseUrl?: string;
  model?: string;
  visionModel?: string;
  provider?: string;
  authMode?: 'bearer' | 'none';
  key?: string;
  temperaturePreset?: 'steady' | 'natural' | 'lively' | '';
  temperature?: number | null;
  maxOutputTokens?: number;
  timeoutMs?: number;
  settings?: IpcRecord;
}

export interface ModelListArgs extends RoleScopeArgs {
  baseUrl?: string;
  key?: string;
  authMode?: 'bearer' | 'none';
}

export interface ModelListResult {
  models: string[];
}

export interface RuntimeScopeArgs {
  scope: IpcRecord;
}

export interface RuntimeBudgetArgs {
  policy: IpcRecord;
}

export interface MaintenanceStatusResult {
  appVersion: string;
  schemaVersion: number;
  recovery: IpcRecord | null;
  integrity: IpcRecord;
  directory: string;
  turnRepair: IpcRecord | null;
  withdrawals: IpcRecord | null;
  latestRestore?: {restoreId: string; restoredAt: string} | null;
}

export interface BackupResult {
  cancelled?: boolean;
  directory?: string;
  backupId?: string;
  tables?: IpcRecord;
  externalAttachments?: number;
}

export interface RestoreResult {
  cancelled?: boolean;
  directory?: string;
  changes?: IpcRecord;
  verified?: boolean;
  isolated?: boolean;
  withdrawals?: IpcRecord;
}

export interface SafeModeStatusResult {
  active: boolean;
  reason: string | null;
  since: number | null;
}

export interface SafeEnterArgs {
  reason?: string;
}

export interface ReviewBackupOpenArgs {
  restoreId?: string;
}

export interface ReviewBackupOpenResult {
  cancelled?: boolean;
  opened?: boolean;
}

export interface VoiceScopeArgs {
  roleId: string;
  conversationId: string;
}

export interface VoiceSpeakArgs extends VoiceScopeArgs {
  messageId: string;
}

export interface StudioNavigateEvent {
  page?: string;
  roleId?: string;
  room?: string;
  contactEventId?: string;
  [key: string]: unknown;
}

export type StudioTurnStreamEvent =
  | {type: 'turn:start'; turnId: string; roleId: string; room: string}
  | {type: 'turn:delta'; turnId: string; text: string}
  | {type: 'turn:done'; turnId: string; message: IpcRecord}
  | {type: 'turn:error'; turnId: string; code?: string; error: string};

export type StudioUnsubscribe = () => void;

export interface StudioIpcActionMap {
  'account.connect': {
    args: IdArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'control';
    safeMode: 'blocked';
  };
  'account.disconnect': {
    args: IdArgs;
    result: boolean;
    domain: 'social';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'account.save': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'activities.journal': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'activities.nudges.dismiss': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'activities.nudges.set': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'activities.plugin.run': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'activities.plugin.set': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'adapters.health': {
    args: EmptyArgs;
    result: AdapterRegistryHealth;
    domain: 'runtime';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'bili.capture': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'bili.close': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'bili.feedback': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'bili.feedback.frame': {
    args: BiliFrameArgs;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'bili.feedback.list': {
    args: RoleCursorArgs;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'bili.feedback.view': {
    args: RoleTaskArgs;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'bili.mode': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'control';
    safeMode: 'blocked';
  };
  'bili.navigate': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'control';
    safeMode: 'blocked';
  };
  'bili.observe': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'control';
    safeMode: 'blocked';
  };
  'bili.open': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'control';
    safeMode: 'blocked';
  };
  'bili.preview': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'bili.publish.confirm': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'bili.publish.prepare': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'bili.publish.status': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'bili.status': {
    args: RoleScopeArgs;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'chat.send': {
    args: ChatSendArgs;
    result: string | ChatSendReceipt;
    domain: 'chat';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'chat.stop': {
    args: RoomScopeArgs;
    result: boolean;
    domain: 'chat';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'contact.budget': {
    args: ContactBudgetArgs;
    result: ContactStatusResult;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'contact.dnd': {
    args: IpcRecord;
    result: ContactStatusResult;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'contact.review': {
    args: IpcRecord;
    result: ContactEventSummary;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'contact.save': {
    args: ContactSaveArgs;
    result: ContactStatusResult;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'contact.status': {
    args: RoleScopeArgs;
    result: ContactStatusResult;
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'conversation.create': {
    args: ConversationCreateArgs;
    result: IpcRecord;
    domain: 'chat';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'conversation.persona': {
    args: ConversationPersonaArgs;
    result: boolean;
    domain: 'chat';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'conversation.update': {
    args: ConversationUpdateArgs;
    result: IpcRecord;
    domain: 'chat';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'core.share.open': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'core.share.state': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'core.share.stop': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'core.turn.read': {
    args: TurnReadArgs;
    result: TurnReadResult | null;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'core.turn.status': {
    args: TurnStatusArgs;
    result: TurnState | null;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'core.turn.submit': {
    args: TurnSubmitArgs;
    result: TurnReceipt;
    domain: 'chat';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'diag.snapshot': {
    args: OptionalRoleScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'draft.grant': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'draft.review': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'draft.status': {
    args: StudyDraftStatusArgs;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'family.mode': {
    args: FamilyModeArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'family.note.remove': {
    args: FamilyNoteRemoveArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'family.note.save': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'family.note.source': {
    args: IdArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'family.note.view': {
    args: OptionalIdArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'family.notes': {
    args: CursorArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'family.send': {
    args: FamilySendArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'family.setup': {
    args: FamilySetupArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'family.stop': {
    args: EmptyArgs;
    result: unknown;
    domain: 'family';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'family.view': {
    args: FamilyViewArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'friend.demo.enable': {
    args: RoleScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'friend.voice.disable': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'friend.voice.enable': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'friend.voice.listen': {
    args: VoiceScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'friend.voice.speak': {
    args: VoiceSpeakArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'friend.voice.stop': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'friend.world.start': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'friend.world.stop': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'group.create': {
    args: GroupCreateArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.intro.preview': {
    args: GroupIntroPreviewArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.intro.publish': {
    args: ReviewHashArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.list': {
    args: EmptyArgs;
    result: IpcRecord[];
    domain: 'social';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'group.participant': {
    args: GroupParticipantArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.participant.ownerInfo': {
    args: SceneRoleArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'group.post.withdraw': {
    args: SceneIdArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.send': {
    args: GroupSendArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.share.approve': {
    args: GroupShareApproveArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.share.ownerList': {
    args: SceneScopeArgs;
    result: IpcRecord[];
    domain: 'social';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'group.share.propose': {
    args: GroupShareProposeArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.share.revoke': {
    args: IdArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.update': {
    args: GroupUpdateArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'group.view': {
    args: SceneScopeArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  history: {
    args: HistoryArgs;
    result: HistoryResult;
    domain: 'chat';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'home.apply': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'home.audit': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'home.away.leave': {
    args: HomeAwayLeaveArgs;
    result: HomeAwayStatus;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'home.away.read': {
    args: HomeAwayVisitArgs;
    result: HomeAwayVisit | null;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'home.away.return': {
    args: HomeAwayVisitArgs;
    result: HomeAwayStatus;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'home.away.status': {
    args: EmptyArgs;
    result: HomeAwayStatus | null;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'home.digest': {
    args: HomeDigestArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'home.events': {
    args: HomeEventsArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'home.memory': {
    args: HomeEventsArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'home.snapshot': {
    args: RoleScopeArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'image.choose': {
    args: RoomScopeArgs;
    result: AttachmentItem[];
    domain: 'chat';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'integration.appearance': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'family';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'integration.move': {
    args: IntegrationMoveArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'integration.view': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'family';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'life.days.view': {
    args: LifeDaysArgs;
    result: LifeDaysView;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'life.journey.view': {
    args: RoleScopeArgs;
    result: LifeJourney;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'life.memory.configure': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'life.memory.forget': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'life.memory.review': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'life.memory.view': {
    args: RoleScopeArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'life.state.change': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'life.state.view': {
    args: RoleScopeArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'life.today.view': {
    args: RoleScopeArgs;
    result: LifeToday;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'maintenance.backup': {
    args: EmptyArgs;
    result: BackupResult;
    domain: 'runtime';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'maintenance.restore': {
    args: EmptyArgs;
    result: RestoreResult;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'maintenance.status': {
    args: EmptyArgs;
    result: MaintenanceStatusResult;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'maintenance.turnRepair.apply': {
    args: ReviewHashArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'maintenance.turnRepair.preview': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'maintenance.turnRepair.status': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'maintenance.withdrawals.enable': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'maintenance.withdrawals.recheck': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'maintenance.withdrawals.status': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'memory.candidate.review': {
    args: MemoryCandidateReviewArgs;
    result: IpcRecord;
    domain: 'memory';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'memory.candidate.source': {
    args: MemoryCandidateSourceArgs;
    result: IpcRecord;
    domain: 'memory';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'memory.candidates': {
    args: MemoryCandidateListArgs;
    result: MemoryCandidateRecord[];
    domain: 'memory';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'memory.export': {
    args: RoomScopeArgs;
    result: MemoryExportResult;
    domain: 'memory';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'memory.operation': {
    args: MemoryOperationArgs;
    result: string;
    domain: 'memory';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'memory.revise': {
    args: MemoryReviseArgs;
    result: IpcRecord;
    domain: 'memory';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'memory.save': {
    args: MemorySaveArgs;
    result: IpcRecord;
    domain: 'memory';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'memory.source': {
    args: MemorySourceArgs;
    result: IpcRecord;
    domain: 'memory';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'memory.source.retract': {
    args: MemorySourceArgs;
    result: IpcRecord;
    domain: 'memory';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'model.checkCredential': {
    args: RoleScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'model.list': {
    args: ModelListArgs;
    result: ModelListResult;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'blocked';
  };
  'model.requests': {
    args: RoleScopeArgs;
    result: IpcRecord[];
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'model.save': {
    args: ModelSaveArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'model.template': {
    args: RoleScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'persona.revision': {
    args: PersonaRevisionArgs;
    result: IpcRecord;
    domain: 'roles';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'pets.close': {
    args: EmptyArgs;
    result: unknown;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'pets.hideMain': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'pets.legacy': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'pets.open': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'pets.restore': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'pets.status': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'plan.pause': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'plan.save': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'plan.status': {
    args: RoomScopeArgs;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'plugins.disable': {
    args: IdArgs;
    result: PluginToggleResult;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'plugins.enable': {
    args: IdArgs;
    result: PluginToggleResult;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'plugins.list': {
    args: EmptyArgs;
    result: IpcRecord[];
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'plugins.run': {
    args: PluginRunArgs;
    result: unknown;
    domain: 'home';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'plugins.status': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'home';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'portraits.discard': {
    args: PortraitDiscardArgs;
    result: IpcRecord;
    domain: 'roles';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'portraits.pick': {
    args: PortraitTargetArgs;
    result: IpcRecord;
    domain: 'roles';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'portraits.read': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'roles';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'portraits.restore': {
    args: PortraitTargetArgs;
    result: IpcRecord;
    domain: 'roles';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'portraits.save': {
    args: PortraitSaveArgs;
    result: IpcRecord;
    domain: 'roles';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'private.draft.closeReady': {
    args: DraftCloseReadyArgs;
    result: null;
    domain: 'chat';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'private.draft.get': {
    args: PrivateScopeArgs;
    result: IpcRecord;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'private.draft.put': {
    args: PrivateDraftPutArgs;
    result: IpcRecord;
    domain: 'chat';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'private.history.around': {
    args: PrivateHistoryAroundArgs;
    result: PrivateHistoryAroundResult;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'private.history.page': {
    args: PrivateHistoryPageArgs;
    result: PrivateHistoryPageResult;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'private.history.recap': {
    args: PrivateScopeArgs;
    result: IpcRecord;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'private.history.search': {
    args: PrivateHistorySearchArgs;
    result: PrivateHistorySearchResult;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'private.resume.get': {
    args: EmptyArgs;
    result: PrivateResumePreference | null;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'private.resume.put': {
    args: PrivateResumePreference;
    result: PrivateResumePreference;
    domain: 'chat';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'private.voice.speak': {
    args: VoiceSpeakArgs;
    result: IpcRecord;
    domain: 'chat';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'private.voice.stop': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'chat';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'qq.connect': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'host';
    access: 'control';
    safeMode: 'blocked';
  };
  'qq.disconnect': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'host';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'qq.inbox': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'qq.reply': {
    args: QqReplyArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'qq.save': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'social';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'qq.status': {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'recall.basis': {
    args: RecallLookupArgs;
    result: RecallBasisResult;
    domain: 'memory';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'recall.mode': {
    args: RecallModeArgs;
    result: IpcRecord;
    domain: 'memory';
    surface: 'host';
    access: 'control';
    safeMode: 'conditional';
  };
  'recall.source': {
    args: RecallSourceArgs;
    result: RecallSourceResult;
    domain: 'memory';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'review.backup.open': {
    args: ReviewBackupOpenArgs;
    result: ReviewBackupOpenResult;
    domain: 'runtime';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'review.turn.read': {
    args: ReviewTurnReadArgs;
    result: TurnReadResult | null;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'review.turn.status': {
    args: ReviewTurnStatusArgs;
    result: TurnState | null;
    domain: 'chat';
    surface: 'host';
    access: 'read';
    safeMode: 'read';
  };
  'review.turn.submit': {
    args: ReviewTurnSubmitArgs;
    result: TurnReceipt;
    domain: 'chat';
    surface: 'host';
    access: 'write';
    safeMode: 'blocked';
  };
  'role.save': {
    args: RoleSaveArgs;
    result: IpcRecord;
    domain: 'roles';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'roles.import': {
    args: EmptyArgs;
    result: IpcRecord[];
    domain: 'roles';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'runtime.budget': {
    args: RuntimeBudgetArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'runtime.circuit.reset': {
    args: KeyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'control';
    safeMode: 'blocked';
  };
  'runtime.primary': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'runtime.resume': {
    args: RuntimeScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'control';
    safeMode: 'blocked';
  };
  'runtime.retry': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'runtime.review': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'runtime.status': {
    args: OptionalRoleScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'runtime.stop': {
    args: RuntimeScopeArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'safe.enter': {
    args: SafeEnterArgs;
    result: SafeModeStatusResult;
    domain: 'runtime';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'safe.exit': {
    args: EmptyArgs;
    result: SafeModeStatusResult;
    domain: 'runtime';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'safe.status': {
    args: EmptyArgs;
    result: SafeModeStatusResult;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'simulation.ingress': {
    args: SimulationIngressArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'simulation.members': {
    args: SimulationMembersArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'simulation.message': {
    args: SimulationMessageArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'simulation.status': {
    args: SceneScopeArgs;
    result: IpcRecord;
    domain: 'social';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  snapshot: {
    args: EmptyArgs;
    result: IpcRecord;
    domain: 'runtime';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'story.control': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'story';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'story.draft': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'story';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'story.homeResume': {
    args: RoomScopeArgs;
    result: IpcRecord;
    domain: 'story';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'story.start': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'story';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'story.view': {
    args: RoomScopeArgs;
    result: IpcRecord;
    domain: 'story';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'turn.read': {
    args: ReviewTurnReadArgs;
    result: TurnReadResult | null;
    domain: 'chat';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'turn.status': {
    args: ReviewTurnStatusArgs;
    result: TurnState | null;
    domain: 'chat';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'turn.stop': {
    args: RoomScopeArgs;
    result: boolean;
    domain: 'chat';
    surface: 'core';
    access: 'control';
    safeMode: 'stop_or_backup';
  };
  'turn.submit': {
    args: DesktopTurnSubmitArgs;
    result: TurnReceipt;
    domain: 'chat';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'web.list': {
    args: RoomScopeArgs;
    result: IpcRecord[];
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'web.read': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'web.save': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'web.summarize': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
  'web.topics': {
    args: RoleScopeArgs;
    result: WebTopicItem[];
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'web.view': {
    args: WebViewArgs;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'read';
    safeMode: 'read';
  };
  'web.withdraw': {
    args: IpcRecord;
    result: IpcRecord;
    domain: 'study';
    surface: 'core';
    access: 'write';
    safeMode: 'blocked';
  };
}

export type StudioIpcAction = keyof StudioIpcActionMap;
export type StudioIpcArgs<K extends StudioIpcAction> = StudioIpcActionMap[K]['args'];
export type StudioIpcValue<K extends StudioIpcAction> = StudioIpcActionMap[K]['result'];

export interface StudioApi {
  invoke<K extends StudioIpcAction>(action: K, args?: StudioIpcArgs<K>): Promise<StudioResult<StudioIpcValue<K>>>;
  onDraftClose(callback: (nonce: string) => void): StudioUnsubscribe;
  onNavigate(callback: (target: StudioNavigateEvent) => void): StudioUnsubscribe;
  onChange(callback: () => void): StudioUnsubscribe;
  onTurnEvent(callback: (event: StudioTurnStreamEvent) => void): StudioUnsubscribe;
}

declare global {
  interface Window {
    studio: StudioApi;
  }
}
