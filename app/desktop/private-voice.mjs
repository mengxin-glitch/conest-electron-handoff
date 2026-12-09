import {prepareRead} from '../core/read-statement.mjs';
import {createVoiceAdapter, FRIEND_VOICE_MAX_TEXT} from './adapters/voice-adapter.mjs';

const playbackActions = new Map([
  ['private.voice.speak', 'speak'],
  ['private.voice.stop', 'stop'],
]);
const extensionActions = new Map([
  ['friend.voice.enable', 'enable'],
  ['friend.voice.disable', 'disable'],
  ['friend.voice.listen', 'listen'],
  ['friend.voice.speak', 'speak'],
  ['friend.voice.stop', 'stop'],
]);
const id = value => typeof value === 'string' && /^[a-f\d-]{36}$/iu.test(value);
const failure = (code, message) => Object.assign(Error(message), {code});
const wrongScope = () => failure('VOICE_SCOPE', '请在伙伴自己的原私聊里使用语音。');

export function exactExtensionArgs(args, fields) {
  if (
    !args ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Reflect.ownKeys(args).length !== fields.length ||
    !fields.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(args, key) ?? {}, 'value'))
  )
    throw failure('EXTENSION_ARGUMENTS', '接入操作的参数无效。');
}

export function createPrivateVoice({studio, voiceFactory, playbackOnly = false}) {
  const store = studio.db;
  const actions = playbackOnly ? playbackActions : extensionActions;
  let closed = false,
    enabled = false,
    epoch = 0,
    activity = null;
  const notify = () => {
    if (!closed && !studio.closed) studio.update();
  };
  const adapter = createVoiceAdapter({voiceFactory, onChange: notify});
  const conversation = prepareRead(
    store.db,
    `SELECT c.scene_id,s.state FROM conversations c JOIN scenes s ON s.id=c.scene_id
    WHERE c.role_id=? AND c.id=? AND c.channel='desktop' AND c.room='desktop' AND s.kind='private'`
  );
  const messageSource = prepareRead(
    store.db,
    `SELECT s.id FROM messages m JOIN content_sources s
    ON s.ref_id=m.id AND s.kind='message' AND s.role_id=m.role_id
    WHERE m.id=? AND m.role_id=? AND m.room='desktop' AND m.speaker='assistant'
      AND m.source NOT IN ('memory-proposal','story-draft') AND s.conversation_id=?`
  );
  const status = () => ({...adapter.status(), enabled});

  function scopeFor({roleId, conversationId}) {
    if (!id(roleId) || !id(conversationId)) throw wrongScope();
    const scope = conversation.get(roleId, conversationId);
    if (!scope || scope.state !== 'active') throw wrongScope();
    const verified = store.memory.scope(roleId, 'desktop');
    if (
      !verified.verifiedAudience ||
      verified.sceneState !== 'active' ||
      verified.scene.kind !== 'private' ||
      verified.conversation.id !== conversationId
    )
      throw wrongScope();
    try {
      studio.turns.bind({roleId, conversationId});
    } catch (error) {
      if (error.code === 'TURN_SCOPE') throw wrongScope();
      throw error;
    }
    return scope;
  }

  function assertAllowed(job) {
    if (closed || studio.closed) throw failure('EXTENSION_CLOSED', '当前接入已经停止。');
    store.assertExternalAllowed();
    if (!job.scope) return;
    const scope = scopeFor(job.scope);
    const runtime = store.runtime;
    if (
      runtime.control('platform', 'all').paused ||
      runtime.control('role', job.scope.roleId).paused ||
      runtime.control('scene', scope.scene_id).paused
    )
      throw failure('VOICE_PAUSED', '先恢复当前会话的运行，再使用语音。');
    if (job.kind !== 'speak') return;
    const {roleId, conversationId} = job.scope;
    const found = messageSource.get(job.messageId, roleId, conversationId);
    if (!found) throw wrongScope();
    const line = store.memory.readSourceForContext(roleId, 'desktop', found.id);
    if (line.kind !== 'message' || line.speaker !== 'role:' + roleId) throw wrongScope();
    const text = [...line.body.trim()].slice(0, FRIEND_VOICE_MAX_TEXT).join('');
    if (!text) throw wrongScope();
    return text;
  }

  async function stop(disable = false) {
    epoch++;
    if (disable) enabled = false;
    try {
      await adapter.stop();
      return status();
    } finally {
      notify();
    }
  }

  function interrupt() {
    if (!activity || activity.invalidated || closed) return;
    activity.invalidated = true;
    void stop().catch(error => {
      process.emitWarning('本机语音未能确认停止。', {code: error?.code || 'VOICE_STOP_FAILED'});
    });
  }

  const onChange = () => {
    if (!activity || activity.invalidated || closed) return;
    try {
      assertAllowed(activity);
    } catch {
      interrupt();
    }
  };
  const stopForTurn = ({roleId, room}) => {
    if (room === 'desktop' && activity?.scope?.roleId === roleId) interrupt();
  };
  studio.on('change', onChange);
  studio.on('turn:user-activity', stopForTurn);
  studio.on('turn:stop', stopForTurn);

  async function useVoice(kind, args) {
    exactExtensionArgs(
      args,
      kind === 'enable'
        ? []
        : kind === 'speak'
          ? ['roleId', 'conversationId', 'messageId']
          : ['roleId', 'conversationId']
    );
    if (kind !== 'enable' && !enabled && !playbackOnly) {
      throw failure('VOICE_DISABLED', '先在设置的「接入」里启用本次语音。');
    }
    if (kind === 'speak' && !id(args.messageId)) throw wrongScope();
    if (activity) throw failure('VOICE_BUSY', '请等本次语音结束，或先停止。');
    const scope = kind === 'enable' ? null : {roleId: args.roleId, conversationId: args.conversationId};
    const job = {scope, kind, messageId: args.messageId};
    const text = assertAllowed(job);
    const started = epoch;
    activity = job;
    try {
      const result =
        kind === 'enable'
          ? await adapter.probe()
          : kind === 'listen'
            ? await adapter.listen()
            : await adapter.speak({text});
      if (epoch !== started || closed) throw failure('VOICE_STOPPED', '本次语音已停止。');
      assertAllowed(job);
      if (kind === 'enable') enabled = result.recognition === 'available' || result.synthesis === 'available';
      return kind === 'listen' ? result : status();
    } finally {
      activity = null;
      notify();
    }
  }

  return Object.freeze({
    adapter,
    status,
    handles: action => actions.has(action),
    async invoke(action, args) {
      const kind = actions.get(action);
      if (!kind || closed) throw failure('EXTENSION_CLOSED', '当前接入已经停止。');
      if (kind === 'stop' || kind === 'disable') {
        exactExtensionArgs(args, []);
        return stop(kind === 'disable');
      }
      return useVoice(kind, args);
    },
    stopActive: () => (activity ? stop() : Promise.resolve()),
    close() {
      if (closed) return;
      closed = true;
      enabled = false;
      epoch++;
      studio.off('change', onChange);
      studio.off('turn:user-activity', stopForTurn);
      studio.off('turn:stop', stopForTurn);
      return adapter.close();
    },
  });
}
