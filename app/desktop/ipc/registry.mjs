import {assertSafeModeCommand} from '../../core/safe-mode.mjs';
import {assertContactRequest} from '../../core/contact-policy.mjs';
import {assertStoryRequest} from '../../core/story-work.mjs';
import {createConversationCommands} from '../commands/conversation.mjs';
import {createSocialCommands} from '../commands/social.mjs';
import {createRuntimeModelCommands} from '../commands/runtime-model.mjs';
import {createHomePluginCommands} from '../commands/home-plugins.mjs';
import {createStudyBiliCommands} from '../commands/study-bili.mjs';
import {getIpcActionMeta, IPC_ACTIONS} from './catalog.mjs';

export function createIpcRegistry({catalog = IPC_ACTIONS, strict = true} = {}) {
  const handlers = new Map();

  function assertAllowedAction(action) {
    if (typeof action !== 'string' || !action) throw new Error('IPC 动作名无效');
    if (strict && !Object.hasOwn(catalog, action)) {
      throw new Error(`未在 IPC 契约目录中登记的动作：${action}`);
    }
  }

  function register(action, handler, {allowOverride = false} = {}) {
    assertAllowedAction(action);
    if (typeof handler !== 'function') throw new Error(`IPC 动作处理器必须是函数：${action}`);
    if (!allowOverride && handlers.has(action)) {
      throw new Error(`重复注册的 IPC 动作：${action}`);
    }
    handlers.set(action, handler);
  }

  function registerAll(map, options = {}) {
    for (const [action, handler] of Object.entries(map)) {
      register(action, handler, options);
    }
  }

  return Object.freeze({
    register,
    override(action, handler) {
      register(action, handler, {allowOverride: true});
    },
    registerAll,
    has: action => handlers.has(action),
    get: action => handlers.get(action) ?? null,
    describe: action => getIpcActionMeta(action),
    actions: () => [...handlers.keys()].sort(),
    size: () => handlers.size,
  });
}

export function createStudioIpcRegistry({studio, dialog, window, bili, continuity = null}) {
  const registry = createIpcRegistry({strict: true});
  registry.registerAll(createConversationCommands({studio, dialog, window, continuity}));
  registry.registerAll(createSocialCommands({studio}));
  registry.registerAll(createRuntimeModelCommands({studio, dialog, window}));
  registry.registerAll(createHomePluginCommands({studio}));
  registry.registerAll(createStudyBiliCommands({studio, bili}));
  return registry;
}

export function createIpcDispatcher({studio, registry}) {
  return async (action, args) => {
    try {
      const guard = () => assertSafeModeCommand(studio.db, action, args);
      guard();
      if (typeof action === 'string' && action.startsWith('contact.')) assertContactRequest(action.slice(8), args);
      if (typeof action === 'string' && action.startsWith('story.')) assertStoryRequest(action.slice(6), args);
      const handler = typeof action === 'string' ? registry.get(action) : null;
      if (!handler) throw new Error('暂不支持这个操作');
      const result = await handler(args, {guard, meta: registry.describe(action)});
      return {ok: true, value: result};
    } catch (e) {
      const code = typeof e?.code === 'string' && !e.code.startsWith('ERR_') ? e.code : null;
      return {
        ok: false,
        ...(code ? {code} : {}),
        error: String(e?.message || '操作未完成').slice(0, 300),
      };
    }
  };
}
