import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {IPC_ACTION_LIST, IPC_ACTIONS, IPC_DOMAINS, IPC_EVENT_CHANNELS} from '../desktop/ipc/catalog.mjs';
import {createIpcDispatcher, createIpcRegistry, createStudioIpcRegistry} from '../desktop/ipc/registry.mjs';
import {generateStudioApiDts} from '../desktop/ipc/typegen.mjs';
import {enterSafeMode} from '../core/safe-mode.mjs';
import {Store} from '../core/database.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dtsPath = path.join(appRoot, 'desktop', 'ipc', 'studio-api.d.ts');

function extractStringSet(source, varName) {
  const match = new RegExp(`const ${varName} = new Set\\(\\[([\\s\\S]*?)\\]\\);`).exec(source);
  assert.ok(match, `expected ${varName} in safe-mode.mjs`);
  return [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
}

function collectUiInvokedActions(dir, out = new Set()) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectUiInvokedActions(full, out);
    } else if (/\.(js|mjs)$/.test(entry.name) && !['review-recovery.js', 'pets.js'].includes(entry.name)) {
      const src = fs.readFileSync(full, 'utf8');
      for (const match of src.matchAll(/\b(?:invoke|call)\(\s*['"]([a-zA-Z0-9._-]+)['"]/g)) {
        const action = match[1];
        // Ignore dynamic prefix builders like 'bili.' or 'core.turn.'
        if (action.endsWith('.')) continue;
        if (action.includes('.') || ['snapshot', 'history'].includes(action)) out.add(action);
      }
    }
  }
  return out;
}

test('studio-api.d.ts is strictly in sync with runtime IPC catalog (zero drift)', () => {
  assert.equal(fs.existsSync(dtsPath), true, 'studio-api.d.ts must exist');
  const onDisk = fs.readFileSync(dtsPath, 'utf8').replace(/\r\n/g, '\n');
  const generated = generateStudioApiDts();
  assert.equal(onDisk, generated, 'studio-api.d.ts drifted from catalog.mjs; run `npm run ipc:types`');

  // Verify every named args/result type referenced by the catalog is declared in studio-api.d.ts.
  const declared = new Set([...onDisk.matchAll(/^export (?:interface|type) ([A-Za-z0-9_]+)/gm)].map(m => m[1]));
  const builtins = new Set(['unknown', 'boolean', 'string', 'number', 'null', 'void', 'never', 'Record']);
  for (const item of IPC_ACTION_LIST) {
    for (const expr of [item.argsType, item.resultType]) {
      for (const token of expr.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
        const name = token[1];
        assert.ok(declared.has(name) || builtins.has(name), `undeclared TS type "${name}" in ${item.action}`);
      }
    }
  }
});

test('runtime Studio IPC registry matches catalog core surface 1-to-1', () => {
  const registry = createStudioIpcRegistry({studio: {}, dialog: {}, window: null, bili: null, continuity: null});
  const runtimeActions = registry.actions();
  const catalogCoreActions = IPC_ACTION_LIST.filter(item => item.surface === 'core')
    .map(item => item.action)
    .sort();

  assert.deepEqual(runtimeActions, catalogCoreActions);
  assert.equal(runtimeActions.length, 129);
  for (const item of IPC_ACTION_LIST) {
    assert.ok(IPC_DOMAINS.includes(item.domain), `invalid domain for ${item.action}`);
    assert.ok(['core', 'host'].includes(item.surface));
    assert.ok(['read', 'write', 'control'].includes(item.access));
    assert.ok(['read', 'stop_or_backup', 'blocked', 'conditional'].includes(item.safeMode));
  }
});

test('catalog safeMode metadata stays aligned with core/safe-mode.mjs and UI invoke sites', () => {
  const safeModeSrc = fs.readFileSync(path.join(appRoot, 'core', 'safe-mode.mjs'), 'utf8');
  const inspection = extractStringSet(safeModeSrc, 'inspectionCommands');
  const stopOrBackup = extractStringSet(safeModeSrc, 'stopOrBackupCommands');

  for (const action of inspection) {
    const meta = IPC_ACTIONS[action];
    assert.ok(meta, `safe-mode inspection command missing from IPC catalog: ${action}`);
    assert.equal(meta.safeMode, 'read', `expected safeMode='read' for ${action}`);
  }
  for (const action of stopOrBackup) {
    const meta = IPC_ACTIONS[action];
    assert.ok(meta, `safe-mode stop/backup command missing from IPC catalog: ${action}`);
    assert.equal(meta.safeMode, 'stop_or_backup', `expected safeMode='stop_or_backup' for ${action}`);
  }
  assert.equal(IPC_ACTIONS['recall.mode'].safeMode, 'conditional');
  assert.equal(IPC_ACTIONS['contact.budget'].safeMode, 'blocked');

  const uiActions = collectUiInvokedActions(path.join(appRoot, 'ui'));
  assert.ok(uiActions.size > 40, 'expected to scan real UI invoke calls');
  for (const action of uiActions) {
    assert.ok(Object.hasOwn(IPC_ACTIONS, action), `UI invokes undocumented IPC action: ${action}`);
  }

  const preloadSrc = fs.readFileSync(path.join(appRoot, 'desktop', 'preload.cjs'), 'utf8');
  for (const event of IPC_EVENT_CHANNELS) {
    assert.ok(preloadSrc.includes(event.method), `preload.cjs missing ${event.method}`);
    assert.ok(preloadSrc.includes(event.channel), `preload.cjs missing channel ${event.channel}`);
  }
});

test('studio changes use one renderer listener while every active registration receives the notification', () => {
  const ipcRenderer = new EventEmitter();
  let studio;
  const contextBridge = {
    exposeInMainWorld(name, api) {
      assert.equal(name, 'studio');
      studio = api;
    },
  };
  const preload = path.join(appRoot, 'desktop', 'preload.cjs');
  runInNewContext(
    fs.readFileSync(preload, 'utf8'),
    {
      require(name) {
        assert.equal(name, 'electron');
        return {contextBridge, ipcRenderer};
      },
    },
    {filename: preload}
  );

  const count = Array(12).fill(0);
  const off = count.map((_initial, index) =>
    studio.onChange((...args) => {
      assert.equal(args.length, 0, 'renderer event arguments stay in the bridge');
      count[index]++;
    })
  );
  assert.equal(ipcRenderer.listenerCount('studio:change'), 1);
  ipcRenderer.emit('studio:change', {sender: 'synthetic'});
  assert.deepEqual(count, Array(12).fill(1));

  off[0]();
  off[0]();
  let repeated = 0;
  const increment = () => repeated++;
  const stopFirst = studio.onChange(increment);
  const stopSecond = studio.onChange(increment);
  stopFirst();
  ipcRenderer.emit('studio:change');
  assert.deepEqual(count, [1, ...Array(11).fill(2)]);
  assert.equal(repeated, 1);

  off.forEach(stop => stop());
  stopSecond();
  assert.equal(ipcRenderer.listenerCount('studio:change'), 0);
  const reconnected = studio.onChange(increment);
  assert.equal(ipcRenderer.listenerCount('studio:change'), 1);
  ipcRenderer.emit('studio:change');
  assert.equal(repeated, 2);
  reconnected();
  assert.equal(ipcRenderer.listenerCount('studio:change'), 0);
});

test('createIpcRegistry enforces strict catalog validation, override control, and safe-mode dispatch', async t => {
  const registry = createIpcRegistry({strict: true});
  assert.throws(() => registry.register('undocumented.action', () => {}), /未在 IPC 契约目录中登记/);
  assert.throws(() => registry.register('snapshot', 'not-a-function'), /必须是函数/);

  registry.register('snapshot', () => ({version: 1}));
  assert.throws(() => registry.register('snapshot', () => ({version: 2})), /重复注册/);
  registry.override('snapshot', (_args, {meta}) => ({version: 2, domain: meta.domain}));
  registry.register('role.save', args => ({saved: args.name}));

  const dir = makeTestTempDir('conest-ipc-registry-');
  const db = new Store(dir);
  t.after(() => db.close());

  const dispatch = createIpcDispatcher({studio: {db}, registry});
  assert.deepEqual(await dispatch('snapshot', {}), {ok: true, value: {version: 2, domain: 'runtime'}});
  assert.deepEqual(await dispatch('role.save', {name: '小鲸鱼'}), {ok: true, value: {saved: '小鲸鱼'}});

  const missing = await dispatch('history', {});
  assert.equal(missing.ok, false);
  assert.match(missing.error, /暂不支持/);

  enterSafeMode(db, 'IPC单测');
  const blocked = await dispatch('role.save', {name: '被拦'});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'SAFE_MODE');
  const allowedRead = await dispatch('snapshot', {});
  assert.equal(allowedRead.ok, true);
});
