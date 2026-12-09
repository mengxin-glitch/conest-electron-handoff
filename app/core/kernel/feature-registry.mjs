// Microkernel feature module contract and lifecycle registry.
// Core kernel modules depend only on this contract; optional features register
// themselves without creating static kernel -> feature imports.

const FEATURE_ID_RE = /^[a-z][a-z0-9-]*$/;

export const TURN_HOOK_NAMES = Object.freeze([
  'onUserActivity',
  'beforeTurn',
  'buildContext',
  'beforeSubmit',
  'validateResponse',
  'commitTurn',
  'afterTurn',
]);

const VALID_TURN_HOOKS = new Set(TURN_HOOK_NAMES);

function assertOptionalFunction(value, label) {
  if (value !== undefined && typeof value !== 'function') {
    throw new Error(`${label} 必须是函数`);
  }
}

function assertOptionalArray(value, label) {
  if (value !== undefined && !Array.isArray(value)) {
    throw new Error(`${label} 必须是数组`);
  }
}

function validateTurnHooksObject(hooks, featureId) {
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new Error(`功能 ${featureId} 的 turnHooks 必须是对象或返回对象的函数`);
  }
  for (const [name, fn] of Object.entries(hooks)) {
    if (!VALID_TURN_HOOKS.has(name)) {
      throw new Error(`功能 ${featureId} 注册了未知回合钩子：${name}`);
    }
    if (typeof fn !== 'function') {
      throw new Error(`功能 ${featureId} 的回合钩子 ${name} 必须是函数`);
    }
  }
}

export function validateFeatureModule(feature) {
  if (!feature || typeof feature !== 'object' || Array.isArray(feature)) {
    throw new Error('功能模块定义必须是对象');
  }
  if (typeof feature.id !== 'string' || !FEATURE_ID_RE.test(feature.id)) {
    throw new Error(`功能模块 id 无效：${String(feature.id)}`);
  }
  if (feature.enabledByDefault !== undefined && typeof feature.enabledByDefault !== 'boolean') {
    throw new Error(`功能 ${feature.id} 的 enabledByDefault 必须是布尔值`);
  }
  assertOptionalArray(feature.migrations, `功能 ${feature.id} 的 migrations`);
  assertOptionalArray(feature.backupTables, `功能 ${feature.id} 的 backupTables`);
  assertOptionalFunction(feature.onRestoreSanitize, `功能 ${feature.id} 的 onRestoreSanitize`);
  assertOptionalFunction(feature.createService, `功能 ${feature.id} 的 createService`);
  assertOptionalFunction(feature.taskHandlers, `功能 ${feature.id} 的 taskHandlers`);
  assertOptionalFunction(feature.commands, `功能 ${feature.id} 的 commands`);
  assertOptionalFunction(feature.onScopeChange, `功能 ${feature.id} 的 onScopeChange`);
  assertOptionalFunction(feature.onSnapshot, `功能 ${feature.id} 的 onSnapshot`);
  assertOptionalFunction(feature.onShutdown, `功能 ${feature.id} 的 onShutdown`);
  if (feature.turnHooks !== undefined && typeof feature.turnHooks !== 'function') {
    validateTurnHooksObject(feature.turnHooks, feature.id);
  }
  if (feature.property !== undefined && (typeof feature.property !== 'string' || !feature.property)) {
    throw new Error(`功能 ${feature.id} 的 property 必须是非空字符串`);
  }
  return feature;
}

function shouldEnable(feature, enabledSet, disabledSet) {
  if (feature.required) return true;
  if (disabledSet.has(feature.id)) return false;
  if (enabledSet) return enabledSet.has(feature.id);
  return feature.enabledByDefault !== false;
}

function mountServiceBindings(target, feature, service, claimedProps) {
  if (!target) return;
  const bindings =
    typeof feature.serviceBindings === 'function'
      ? feature.serviceBindings(service)
      : feature.property
        ? {[feature.property]: service}
        : null;
  if (!bindings || typeof bindings !== 'object') return;
  for (const [prop, value] of Object.entries(bindings)) {
    if (claimedProps.has(prop)) {
      throw new Error(`功能 ${feature.id} 的兼容属性 ${prop} 与已挂载功能冲突`);
    }
    claimedProps.add(prop);
    if (target[prop] === undefined) {
      target[prop] = value;
    }
  }
}

function resolveTurnHooks(feature, service) {
  if (!feature.turnHooks) return null;
  const hooks = typeof feature.turnHooks === 'function' ? feature.turnHooks(service) : feature.turnHooks;
  if (!hooks) return null;
  validateTurnHooksObject(hooks, feature.id);
  return hooks;
}

export class FeatureRegistry {
  constructor(initialFeatures = []) {
    this._definitions = new Map();
    this._mounted = false;
    this._active = new Map();
    this._services = new Map();
    this._taskHandlers = new Map();
    this._turnHooks = new Map(TURN_HOOK_NAMES.map(name => [name, []]));
    this._backupRestoreHooks = [];
    this._scopeChangeHooks = [];
    this._snapshotHooks = [];
    this._shutdownHooks = [];
    this._commandProviders = [];
    for (const feature of initialFeatures) this.register(feature);
  }

  get mounted() {
    return this._mounted;
  }

  register(feature) {
    if (this._mounted) throw new Error('功能注册表已完成挂载，不能再动态登记新模块');
    validateFeatureModule(feature);
    if (this._definitions.has(feature.id)) {
      throw new Error(`重复注册的功能模块：${feature.id}`);
    }
    this._definitions.set(feature.id, feature);
    return this;
  }

  has(id) {
    return this._definitions.has(id);
  }

  isEnabled(id) {
    return this._active.has(id);
  }

  service(id) {
    return this._services.get(id) ?? null;
  }

  list() {
    return [...this._definitions.values()].map(feature => ({
      id: feature.id,
      enabled: this._active.has(feature.id),
      enabledByDefault: feature.enabledByDefault !== false,
    }));
  }

  capabilities() {
    const result = {};
    for (const feature of this._definitions.values()) {
      result[feature.id] = this._active.has(feature.id);
    }
    return result;
  }

  mount(kernel, {target = kernel?.studio ?? null, enabled = null, disabled = [], featureOptions = {}} = {}) {
    if (this._mounted) throw new Error('功能注册表不可重复挂载');
    const enabledSet = Array.isArray(enabled) ? new Set(enabled) : null;
    const disabledSet = new Set(Array.isArray(disabled) ? disabled : []);
    const claimedProps = new Set();

    for (const feature of this._definitions.values()) {
      if (!shouldEnable(feature, enabledSet, disabledSet)) continue;
      this._mountOne(feature, kernel, target, featureOptions[feature.id], claimedProps);
    }
    this._mounted = true;
    return this;
  }

  _mountOne(feature, kernel, target, options, claimedProps) {
    const service = feature.createService ? feature.createService(kernel, options) : null;
    this._active.set(feature.id, feature);
    this._services.set(feature.id, service);
    mountServiceBindings(target, feature, service, claimedProps);
    this._collectHooks(feature, service);
  }

  _collectHooks(feature, service) {
    const hooks = resolveTurnHooks(feature, service);
    if (hooks) {
      for (const [name, fn] of Object.entries(hooks)) {
        this._turnHooks.get(name).push({featureId: feature.id, fn});
      }
    }
    if (feature.taskHandlers) {
      const handlers = feature.taskHandlers(service) || {};
      for (const [key, handler] of Object.entries(handlers)) {
        if (this._taskHandlers.has(key)) throw new Error(`重复的任务处理器：${key}`);
        this._taskHandlers.set(key, handler);
      }
    }
    if (feature.onRestoreSanitize) {
      this._backupRestoreHooks.push({featureId: feature.id, fn: feature.onRestoreSanitize});
    }
    if (feature.onScopeChange) {
      this._scopeChangeHooks.push({featureId: feature.id, service, fn: feature.onScopeChange});
    }
    if (feature.onSnapshot) {
      this._snapshotHooks.push({featureId: feature.id, service, fn: feature.onSnapshot});
    }
    if (feature.onShutdown) {
      this._shutdownHooks.push({featureId: feature.id, service, fn: feature.onShutdown});
    }
    if (feature.commands) {
      this._commandProviders.push({featureId: feature.id, service, fn: feature.commands});
    }
  }

  getTaskHandler(name) {
    return this._taskHandlers.get(name) ?? null;
  }

  async runTurnHook(name, ctx) {
    const entries = this._turnHooks.get(name);
    if (!entries) throw new Error(`未知回合钩子：${name}`);
    for (const entry of entries) {
      await entry.fn(ctx);
    }
  }

  runTurnHookSync(name, ctx) {
    const entries = this._turnHooks.get(name);
    if (!entries) throw new Error(`未知回合钩子：${name}`);
    for (const entry of entries) {
      const maybePromise = entry.fn(ctx);
      if (maybePromise && typeof maybePromise.then === 'function') {
        throw new Error(`同步回合钩子 ${name} 不允许返回 Promise（功能：${entry.featureId}）`);
      }
    }
  }

  collectMigrations() {
    const list = [];
    for (const feature of this._definitions.values()) {
      if (feature.migrations?.length) list.push(...feature.migrations);
    }
    return list.sort((a, b) => (a.version ?? 0) - (b.version ?? 0));
  }

  collectBackupTables() {
    const tables = [];
    for (const feature of this._definitions.values()) {
      if (feature.backupTables?.length) tables.push(...feature.backupTables);
    }
    return [...new Set(tables)];
  }

  runBackupRestoreHooks(ctx) {
    for (const entry of this._backupRestoreHooks) {
      entry.fn(ctx);
    }
  }

  collectCommands() {
    const combined = Object.create(null);
    for (const provider of this._commandProviders) {
      const map = provider.fn(provider.service) || {};
      for (const [action, handler] of Object.entries(map)) {
        if (Object.hasOwn(combined, action)) {
          throw new Error(`功能 ${provider.featureId} 重复注册了命令：${action}`);
        }
        combined[action] = handler;
      }
    }
    return combined;
  }

  runScopeChange(scope) {
    for (const entry of this._scopeChangeHooks) {
      entry.fn(entry.service, scope);
    }
  }

  applySnapshot(snapshot) {
    for (const entry of this._snapshotHooks) {
      entry.fn(entry.service, snapshot);
    }
    return snapshot;
  }

  runShutdown() {
    const errors = [];
    for (let i = this._shutdownHooks.length - 1; i >= 0; i--) {
      const entry = this._shutdownHooks[i];
      try {
        entry.fn(entry.service);
      } catch (error) {
        errors.push({featureId: entry.featureId, error});
      }
    }
    return errors;
  }
}
