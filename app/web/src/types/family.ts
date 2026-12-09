interface FamilyMemberItem {
  key: string;
  id: string;
  name: string;
  ready?: boolean;
  configId?: string | null;
  paused?: boolean;
}

export interface FamilyPostItem {
  id: string;
  number: number;
  actor: string;
  actor_label: string;
  body: string;
  status: string;
  created: number;
  replyTo?: string | null;
}

export interface FamilyViewState {
  mode: 'preview' | 'model';
  sceneId: string | null;
  members: FamilyMemberItem[];
  posts: FamilyPostItem[];
  nextBefore: number | null;
  rootCap: number | null;
  roomStopped: boolean;
  busy: boolean;
  speaker: string | null;
  speakerId: string | null;
  outcome: string | null;
  limit: number;
  isolated: boolean;
}

export interface FamilyNoteItem {
  id: string;
  content: string;
  versionId: string;
  version: number;
  created: number;
  eventTime?: string;
  status: string;
  usable: boolean;
}

export interface FamilyNotesState {
  sceneId: string;
  binding: string;
  names: string[];
  notes: FamilyNoteItem[];
  nextBefore: number | null;
}
