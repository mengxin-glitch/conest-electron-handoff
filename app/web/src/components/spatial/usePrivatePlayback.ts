import {onBeforeUnmount, ref, watch, type ComputedRef} from 'vue';
import {invokeStudio, StudioClientError} from '@/api/studio';
import {errorMessage} from '@/utils/format';
import type {VoiceScopeArgs} from '../../../../desktop/ipc/studio-api';

export function usePrivatePlayback(scope: ComputedRef<VoiceScopeArgs | null>, report: (text: string) => void) {
  const playingId = ref<string | null>(null);
  const stopping = ref(false);
  let revision = 0;

  async function stop(silent = false) {
    if (!playingId.value || stopping.value) return;
    revision++;
    stopping.value = true;
    try {
      await invokeStudio('private.voice.stop', {});
    } catch (error) {
      if (!silent) report(errorMessage(error, '暂时无法停止语音'));
    } finally {
      playingId.value = null;
      stopping.value = false;
    }
  }

  async function toggle(messageId: string) {
    if (stopping.value) return;
    if (playingId.value === messageId) return stop();
    const target = scope.value;
    if (!target || playingId.value) return;
    const requestRevision = ++revision;
    playingId.value = messageId;
    try {
      await invokeStudio('private.voice.speak', {...target, messageId});
    } catch (error) {
      if (requestRevision !== revision) return;
      if (error instanceof StudioClientError && error.code === 'VOICE_STOPPED') return;
      report(errorMessage(error, '这条语音暂时播不了'));
    } finally {
      if (requestRevision === revision) playingId.value = null;
    }
  }

  watch(
    [() => scope.value?.roleId, () => scope.value?.conversationId],
    () => void stop(true),
    {flush: 'sync'}
  );
  onBeforeUnmount(() => void stop(true));
  return {playingId, stopping, toggle, stop};
}
