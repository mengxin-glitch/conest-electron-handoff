import {createFriendVoice, FRIEND_VOICE_MAX_TEXT} from '../friend-voice.mjs';
import {normalizeAdapterHealth} from './index.mjs';

export {FRIEND_VOICE_MAX_TEXT};

function mapVoiceHealth(status) {
  const hasRec = status.recognition === 'available';
  const hasSynth = status.synthesis === 'available';
  const unchecked = status.recognition === 'unchecked' && status.synthesis === 'unchecked';
  const available = hasRec || hasSynth;
  const state = unchecked ? 'unchecked' : available ? (hasRec && hasSynth ? 'available' : 'degraded') : 'unavailable';
  return normalizeAdapterHealth('voice', {
    available,
    status: state,
    detail: status.reason || (unchecked ? '本机语音按需探测，未启用时不占用系统组件。' : null),
    capabilities: {
      recognition: status.recognition,
      synthesis: status.synthesis,
      recognitionLocale: status.recognitionLocale ?? null,
      synthesisLocale: status.synthesisLocale ?? null,
      workerState: status.state,
    },
  });
}

/**
 * Standard IVoiceAdapter wrapping the isolated Windows SAPI voice worker.
 * Coalesces concurrent probe calls to avoid redundant cold PowerShell startups
 * and degrades gracefully on non-Windows hosts or missing speech packs.
 */
export function createVoiceAdapter(options = {}) {
  const {voiceFactory = createFriendVoice, ...voiceOptions} = options || {};
  let inner = null;
  let initReason = null;
  try {
    inner = voiceFactory(voiceOptions);
  } catch (error) {
    initReason = String(error?.message || '本机语音初始化失败').slice(0, 200);
  }

  let pendingProbe = null;

  const fallbackStatus = () =>
    Object.freeze({
      state: 'idle',
      recognition: 'unavailable',
      synthesis: 'unavailable',
      recognitionLocale: null,
      synthesisLocale: null,
      reason: initReason || '本机语音组件不可用。',
    });

  const status = () => (inner ? inner.status() : fallbackStatus());
  const health = () => mapVoiceHealth(status());

  async function probe() {
    if (!inner) return fallbackStatus();
    if (pendingProbe) return pendingProbe;
    pendingProbe = Promise.resolve()
      .then(() => inner.probe())
      .finally(() => {
        pendingProbe = null;
      });
    return pendingProbe;
  }

  const unavailableError = () =>
    Object.assign(new Error(initReason || '本机语音组件不可用。'), {code: 'VOICE_UNAVAILABLE'});

  return Object.freeze({
    id: 'voice',
    get available() {
      const current = status();
      return current.recognition === 'available' || current.synthesis === 'available';
    },
    status,
    health,
    probe,
    listen: () => (inner ? inner.listen() : Promise.reject(unavailableError())),
    speak: args => (inner ? inner.speak(args) : Promise.reject(unavailableError())),
    stop: () => (inner ? inner.stop() : Promise.resolve(fallbackStatus())),
    close: () => (inner ? inner.close() : Promise.resolve(fallbackStatus())),
  });
}
