import {IPC_DOMAINS} from './catalog.mjs';

export const CORE_TYPE_DEFINITIONS = `export type IpcRecord = Record<string, unknown>;
export type EmptyArgs = Record<string, never>;

export type StudioIpcDomain =
  ${IPC_DOMAINS.map(domain => `'${domain}'`).join(' | ')};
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
}`;
