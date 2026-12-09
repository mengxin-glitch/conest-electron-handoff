import {createFriendCoreShare} from './friend-core-share.mjs';
import {createPrivateVoice, exactExtensionArgs as exact} from './private-voice.mjs';

const actions = new Set([
  'core.share.state',
  'core.share.open',
  'core.share.stop',
  'friend.world.start',
  'friend.world.stop',
]);
const petActions = new Set(['pets.status', 'pets.open', 'pets.legacy', 'pets.restore', 'pets.hideMain', 'pets.close']);
const qqActions = new Map([
  ['qq.status', 'status'],
  ['qq.inbox', 'inbox'],
  ['qq.save', 'save'],
  ['qq.connect', 'connect'],
  ['qq.disconnect', 'disconnect'],
  ['qq.reply', 'reply'],
]);
const failure = (code, message) => Object.assign(Error(message), {code});

/** All services borrow Studio's existing execution lock and conversation identities. */
export function createFriendExtensions({
  studio,
  voiceFactory,
  worldFactory = null,
  resourcesPath = process.resourcesPath,
  profileDirectory,
  pets = null,
  activitiesFactory,
  qqFactory,
  recallWorker,
  adapters = null,
} = {}) {
  const world = worldFactory?.(studio, {resourcesPath, profileDirectory});
  const activities = activitiesFactory?.(studio),
    qq = qqFactory?.(studio);
  // A previously closed primary conversation must not prevent the app from starting.
  let share;
  try {
    share = createFriendCoreShare(studio);
  } catch (error) {
    if (!['CORE_SHARE_SCOPE', 'TURN_SCOPE'].includes(error.code)) throw error;
  }

  const voice = createPrivateVoice({studio, voiceFactory});
  let closed = false;
  if (adapters) {
    adapters.register(voice.adapter);
    if (world && typeof world.health === 'function') adapters.register(world);
    if (qq && typeof qq.health === 'function') adapters.register(qq);
    if (recallWorker && typeof recallWorker.health === 'function') adapters.register(recallWorker);
  }

  function petState() {
    if (!pets) return null;
    const status = pets.status();
    return {
      ...status,
      selected: 'desktop',
      active: status.visible ? 'desktop' : null,
      available: {desktop: true},
    };
  }

  function state() {
    return {
      voice: voice.status(),
      share: share?.state() ?? null,
      shareScope: share?.scope ?? null,
      world: world?.status() ?? null,
      pets: petState(),
      activities: activities?.status() ?? null,
      qq: qq?.status() ?? null,
      recall: recallWorker ? {available: recallWorker.available} : null,
    };
  }

  return Object.freeze({
    handles: action =>
      actions.has(action) ||
      voice.handles(action) ||
      (!!pets && petActions.has(action)) ||
      (!!qq && qqActions.has(action)) ||
      !!activities?.handles(action),
    state,
    async invoke(action, args) {
      if (closed) throw failure('EXTENSION_CLOSED', '当前接入已经停止。');
      if (voice.handles(action)) return voice.invoke(action, args);
      if (activities?.handles(action)) return activities.invoke(action, args);
      if (qq && qqActions.has(action)) {
        const method = qqActions.get(action);
        if (method === 'save') return qq.save(args);
        exact(args, method === 'reply' ? ['messageId'] : []);
        return method === 'reply' ? qq.reply(args) : qq[method]();
      }
      if (pets && petActions.has(action)) {
        exact(args, []);
        if (action === 'pets.status') return petState();
        if (action === 'pets.close') return pets.close();
        if (action === 'pets.restore') return pets.restore();
        if (action === 'pets.hideMain') return pets.hideMain();
        return pets.open();
      }
      switch (action) {
        case 'core.share.state':
          exact(args, []);
          if (share) return share.state();
          break;
        case 'core.share.open':
          exact(args, []);
          if (share) return share.open();
          break;
        case 'core.share.stop':
          exact(args, []);
          if (share) return share.stop();
          break;
        case 'friend.world.start':
          exact(args, []);
          if (world) return world.start();
          break;
        case 'friend.world.stop':
          exact(args, []);
          if (world) return world.stop();
          break;
      }
      throw failure('EXTENSION_UNAVAILABLE', '当前资料没有可共享的原私聊。');
    },
    stopVoice: voice.stopActive,
    async close() {
      closed = true;
      const results = await Promise.allSettled(
        [voice, share, world, activities, qq, recallWorker].map(service =>
          Promise.resolve().then(() => service?.close())
        )
      );
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  });
}
