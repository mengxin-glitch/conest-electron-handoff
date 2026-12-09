import type {CompanionState, CompanionsApi} from '@/types/companions';
import type {StudioResult} from '../../../desktop/ipc/studio-api';

export class CompanionClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompanionClientError';
  }
}

export function hasCompanionsBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.companions?.read === 'function';
}

function requireCompanions(): CompanionsApi {
  if (!hasCompanionsBridge() || !window.companions) {
    throw new CompanionClientError('未连接到桌面伙伴宿主，请从共栖主窗口打开桌面伙伴。');
  }
  return window.companions;
}

async function unwrap<T>(call: () => Promise<StudioResult<T>>): Promise<T> {
  const result = await call();
  if (!result || typeof result !== 'object') {
    throw new CompanionClientError('桌面伙伴宿主返回了无效结果。');
  }
  if (!result.ok) {
    throw new CompanionClientError(result.error || '操作未完成。');
  }
  return result.value;
}

export const companionsClient = {
  read: (): Promise<CompanionState> => unwrap(() => requireCompanions().read()),
  select: (roleId: string): Promise<boolean> => unwrap(() => requireCompanions().select(roleId)),
  privateChat: (roleId: string): Promise<boolean> => unwrap(() => requireCompanions().privateChat(roleId)),
  company: (roleId: string | null): Promise<CompanionState> => unwrap(() => requireCompanions().company(roleId)),
  home: (): Promise<boolean> => unwrap(() => requireCompanions().home()),
  pause: (): Promise<boolean> => unwrap(() => requireCompanions().pause()),
  hide: (): Promise<unknown> => unwrap(() => requireCompanions().hide()),
  close: (): Promise<unknown> => unwrap(() => requireCompanions().close()),
  quit: (): Promise<boolean> => unwrap(() => requireCompanions().quit()),
  drag: (
    phase: 'start' | 'move' | 'end',
    x: number | null,
    y: number | null,
    token?: string
  ): Promise<{token?: string} | boolean | undefined> => unwrap(() => requireCompanions().drag(phase, x, y, token)),
  onChange(callback: () => void): () => void {
    if (!hasCompanionsBridge() || !window.companions) return () => {};
    return window.companions.onChange(callback);
  },
};
