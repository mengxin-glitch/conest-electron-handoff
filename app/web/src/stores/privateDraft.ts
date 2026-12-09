import {invokeStudio} from '@/api/studio';
import {errorMessage} from '@/utils/format';
import type {PrivateScopeArgs} from '../../../desktop/ipc/studio-api';

const AUTOSAVE_IDLE_MS = 400;

export interface PrivateDraftBuffer {
  text: string;
  sending: boolean;
  savedScope?: PrivateScopeArgs;
  syncedDraft?: string;
  draftRevision?: string;
  draftEditable?: boolean;
  draftEdited?: boolean;
  draftError?: string;
  pending?: {text: string};
}

export function createPrivateDraftWrites(allowed: () => boolean) {
  const timers = new WeakMap<PrivateDraftBuffer, number>();
  const writes = new WeakMap<PrivateDraftBuffer, Promise<string | undefined>>();

  function cancel(buffer: PrivateDraftBuffer) {
    window.clearTimeout(timers.get(buffer));
    timers.delete(buffer);
  }

  function sync(scope: PrivateScopeArgs, buffer: PrivateDraftBuffer, text: string) {
    cancel(buffer);
    async function save() {
      const saved = await invokeStudio('private.draft.put', {...scope, text});
      const revision = typeof saved.revision === 'string' ? saved.revision : undefined;
      if (text && !revision) throw new Error('草稿未保存，请检查后重试。');
      buffer.syncedDraft = text;
      buffer.draftRevision = revision;
      buffer.draftError = '';
      return revision;
    }

    // Let a newer edit or an explicit send proceed after a failed older write.
    const previous = writes.get(buffer);
    const write = (previous ? previous.then(save, save) : save()).finally(() => {
      if (writes.get(buffer) === write) writes.delete(buffer);
    });
    writes.set(buffer, write);
    return write;
  }

  async function wait(buffer: PrivateDraftBuffer) {
    await writes.get(buffer)?.then(
      () => undefined,
      () => undefined
    );
  }

  function nextScope(buffer: PrivateDraftBuffer) {
    return allowed() &&
      buffer.draftEditable &&
      !buffer.sending &&
      (buffer.text !== buffer.syncedDraft || writes.has(buffer)) &&
      buffer.pending?.text !== buffer.text.trim()
      ? buffer.savedScope
      : undefined;
  }

  function schedule(buffer: PrivateDraftBuffer) {
    cancel(buffer);
    if (!nextScope(buffer)) return;
    timers.set(
      buffer,
      window.setTimeout(() => {
        timers.delete(buffer);
        const scope = nextScope(buffer);
        if (!scope) return;
        const text = buffer.text;
        void sync(scope, buffer, text).catch(error => {
          if (buffer.text === text) buffer.draftError = errorMessage(error, '草稿暂未保存');
        });
      }, AUTOSAVE_IDLE_MS)
    );
  }

  return {cancel, sync, wait, schedule};
}
