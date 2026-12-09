import type {HomeAwayActivity, StudioResult} from '../../../desktop/ipc/studio-api';

export interface CompanionMember {
  id: string;
  key: 'mom' | 'dragon' | 'fish' | string;
  name: string;
  ready: boolean;
  paused: boolean;
  busy: boolean;
}

export interface CompanionResidentLocation {
  roleId: string;
  location: string;
}

export interface CompanionState {
  mode: 'preview' | 'model';
  members: CompanionMember[];
  needsSetup: boolean;
  speakerId: string | null;
  paused: boolean;
  roomStopped: boolean;
  restricted: boolean;
  open: boolean;
  visible: boolean;
  mainVisible: boolean;
  companyRoleId: string | null;
  version: string;
  homeActivity?: HomeAwayActivity;
  integration?: {
    whale?: boolean;
    residents?: CompanionResidentLocation[];
  };
}

export interface CompanionsApi {
  read(): Promise<StudioResult<CompanionState>>;
  select(roleId: string): Promise<StudioResult<boolean>>;
  privateChat(roleId: string): Promise<StudioResult<boolean>>;
  company(roleId: string | null): Promise<StudioResult<CompanionState>>;
  home(): Promise<StudioResult<boolean>>;
  pause(): Promise<StudioResult<boolean>>;
  hide(): Promise<StudioResult<unknown>>;
  close(): Promise<StudioResult<unknown>>;
  drag(
    phase: 'start' | 'move' | 'end',
    x: number | null,
    y: number | null,
    token?: string
  ): Promise<StudioResult<{token?: string} | boolean | undefined>>;
  quit(): Promise<StudioResult<boolean>>;
  onChange(callback: () => void): () => void;
}

declare global {
  interface Window {
    companions?: CompanionsApi;
  }
}
