export const DOMAIN_TYPE_DEFINITIONS = `export interface FamilyViewArgs {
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

export type StudioUnsubscribe = () => void;`;
