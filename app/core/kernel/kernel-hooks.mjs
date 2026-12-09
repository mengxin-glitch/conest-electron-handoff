// Pure kernel IoC extension registries.
// Kernel modules (schema.mjs, backup.mjs, task-runner.mjs, service.mjs) read
// from here; optional feature slices register into here via the composition root.

const schemaExtensions = new Map();
const backupRestoreHooks = new Map();
const taskAdapters = new Map();
const defaultFeatures = new Map();
let schemaEpoch = 0;

export function registerSchemaExtension(step) {
  if (!step || !Number.isInteger(step.version) || step.version < 1) {
    throw new Error('内核结构扩展必须提供合法的整数版本号');
  }
  if (typeof step.sql !== 'string' || !step.columns || typeof step.columns !== 'object') {
    throw new Error(`结构扩展 V${step.version} 缺少 sql 或 columns 定义`);
  }
  schemaExtensions.set(step.version, Object.freeze({...step}));
  schemaEpoch++;
}

export function getSchemaExtension(version) {
  return schemaExtensions.get(version) ?? null;
}

export function schemaExtensionEpoch() {
  return schemaEpoch;
}

export function registerBackupRestoreHook(id, fn) {
  if (typeof id !== 'string' || !id || typeof fn !== 'function') {
    throw new Error('备份恢复钩子需要非空 id 与处理函数');
  }
  backupRestoreHooks.set(id, fn);
}

export function runBackupRestoreHooks(ctx) {
  for (const fn of backupRestoreHooks.values()) {
    fn(ctx);
  }
}

export function registerTaskAdapter(id, adapter) {
  if (typeof id !== 'string' || !id || !adapter || typeof adapter !== 'object') {
    throw new Error('任务适配器需要非空 id 与对象实现');
  }
  taskAdapters.set(id, Object.freeze({...adapter}));
}

export function getTaskAdapter(id) {
  return taskAdapters.get(id) ?? null;
}

export function registerDefaultFeature(feature) {
  if (!feature || typeof feature.id !== 'string' || !feature.id) {
    throw new Error('默认功能模块必须提供有效 id');
  }
  defaultFeatures.set(feature.id, feature);
}

export function getDefaultFeatures() {
  return [...defaultFeatures.values()];
}
