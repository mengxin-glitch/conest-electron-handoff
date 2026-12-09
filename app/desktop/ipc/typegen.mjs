import {IPC_ACTION_LIST, IPC_EVENT_CHANNELS} from './catalog.mjs';
import {CORE_TYPE_DEFINITIONS} from './type-defs-core.mjs';
import {DOMAIN_TYPE_DEFINITIONS} from './type-defs-domain.mjs';

function renderActionEntry(entry) {
  const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(entry.action) ? entry.action : `'${entry.action}'`;
  return [
    `  ${key}: {`,
    `    args: ${entry.argsType};`,
    `    result: ${entry.resultType};`,
    `    domain: '${entry.domain}';`,
    `    surface: '${entry.surface}';`,
    `    access: '${entry.access}';`,
    `    safeMode: '${entry.safeMode}';`,
    '  };',
  ].join('\n');
}

function renderEventMethod(event) {
  return `  ${event.method}(callback: ${event.callbackType}): StudioUnsubscribe;`;
}

export function generateStudioApiDts(actions = IPC_ACTION_LIST) {
  const sorted = [...actions].sort((a, b) => a.action.localeCompare(b.action));
  const actionMapBody = sorted.map(renderActionEntry).join('\n');
  const eventMethods = IPC_EVENT_CHANNELS.map(renderEventMethod).join('\n');

  return [
    '// AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.',
    '// Source of truth: app/desktop/ipc/catalog.mjs',
    '// Regenerate via: npm run ipc:types (inside app/)',
    '',
    CORE_TYPE_DEFINITIONS,
    '',
    DOMAIN_TYPE_DEFINITIONS,
    '',
    'export interface StudioIpcActionMap {',
    actionMapBody,
    '}',
    '',
    'export type StudioIpcAction = keyof StudioIpcActionMap;',
    "export type StudioIpcArgs<K extends StudioIpcAction> = StudioIpcActionMap[K]['args'];",
    "export type StudioIpcValue<K extends StudioIpcAction> = StudioIpcActionMap[K]['result'];",
    '',
    'export interface StudioApi {',
    '  invoke<K extends StudioIpcAction>(action: K, args?: StudioIpcArgs<K>): Promise<StudioResult<StudioIpcValue<K>>>;',
    eventMethods,
    '}',
    '',
    'declare global {',
    '  interface Window {',
    '    studio: StudioApi;',
    '  }',
    '}',
    '',
  ].join('\n');
}
