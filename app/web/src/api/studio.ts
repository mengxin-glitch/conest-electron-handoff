import type {
  StudioApi,
  StudioIpcAction,
  StudioIpcArgs,
  StudioIpcValue,
  StudioNavigateEvent,
  StudioResult,
  StudioTurnStreamEvent,
} from '../../../desktop/ipc/studio-api';

export class StudioClientError extends Error {
  readonly code?: string;
  readonly action: string;

  constructor(action: string, message: string, code?: string) {
    super(message);
    this.name = 'StudioClientError';
    this.action = action;
    this.code = code;
  }
}

export function hasStudioBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.studio?.invoke === 'function';
}

function getBridge(): StudioApi {
  if (!hasStudioBridge()) {
    throw new StudioClientError('bridge', '未检测到 Electron 桌面宿主，请在 CoNest 桌面窗口中打开以使用真实数据。', 'NO_HOST_BRIDGE');
  }
  return window.studio;
}

export async function invokeStudio<K extends StudioIpcAction>(
  action: K,
  args?: StudioIpcArgs<K>
): Promise<StudioIpcValue<K>> {
  const bridge = getBridge();
  const response: StudioResult<StudioIpcValue<K>> = await bridge.invoke(
    action,
    (args ?? {}) as StudioIpcArgs<K>
  );
  if (response?.ok === true) return response.value;
  if (response?.ok === false && typeof response.error === 'string') {
    throw new StudioClientError(action, response.error || '操作未完成，请稍后重试。', response.code);
  }
  throw new StudioClientError(action, '桌面宿主返回了无效响应格式。', 'INVALID_RESPONSE');
}

export function subscribeStudioChange(callback: () => void): () => void {
  if (!hasStudioBridge() || typeof window.studio.onChange !== 'function') return () => {};
  return window.studio.onChange(callback);
}

export function subscribeStudioNavigate(callback: (target: StudioNavigateEvent) => void): () => void {
  if (!hasStudioBridge() || typeof window.studio.onNavigate !== 'function') return () => {};
  return window.studio.onNavigate(callback);
}

export function subscribeStudioDraftClose(callback: (nonce: string) => void): () => void {
  if (!hasStudioBridge() || typeof window.studio.onDraftClose !== 'function') return () => {};
  return window.studio.onDraftClose(callback);
}

export function subscribeTurnEvent(callback: (event: StudioTurnStreamEvent) => void): () => void {
  if (!hasStudioBridge() || typeof window.studio.onTurnEvent !== 'function') return () => {};
  return window.studio.onTurnEvent(callback);
}
