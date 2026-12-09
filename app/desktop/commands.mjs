import {createIpcDispatcher, createStudioIpcRegistry} from './ipc/registry.mjs';

// Native main validates frame origin and argument limits before dispatch.
export function createCommandDispatcher({studio, dialog, window, bili, continuity = null}) {
  const registry = createStudioIpcRegistry({studio, dialog, window, bili, continuity});
  return createIpcDispatcher({studio, registry});
}
