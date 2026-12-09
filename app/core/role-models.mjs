import {randomUUID} from 'node:crypto';
import {modelEndpoint, temperaturePresets} from './model.mjs';

const string = (value, n = 500) =>
  String(value ?? '')
    .trim()
    .slice(0, n);
export const MODEL_TABLE_COLUMNS = {
  role_aliases: ['alias_key', 'display', 'role_id', 'created'],
  model_configs: ['id', 'role_id', 'version', 'settings_json', 'credential_ref', 'status', 'source', 'created'],
  role_model_heads: ['role_id', 'config_id'],
  model_requests: [
    'id',
    'role_id',
    'config_id',
    'config_version',
    'requested_model',
    'reported_model',
    'endpoint',
    'credential_ref',
    'room',
    'source',
    'usage_id',
    'status',
    'error_code',
    'created',
    'ended',
  ],
};
export const MODEL_SCHEMA_SQL = `
CREATE TABLE role_aliases(alias_key TEXT PRIMARY KEY NOT NULL,display TEXT NOT NULL,role_id TEXT NOT NULL REFERENCES roles(id),created INTEGER NOT NULL);
CREATE TABLE model_configs(id TEXT PRIMARY KEY NOT NULL,role_id TEXT NOT NULL REFERENCES roles(id),version INTEGER NOT NULL CHECK(version>0),settings_json TEXT NOT NULL,credential_ref TEXT,status TEXT NOT NULL,source TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(role_id,version),UNIQUE(role_id,id));
CREATE TABLE role_model_heads(role_id TEXT PRIMARY KEY NOT NULL REFERENCES roles(id),config_id TEXT NOT NULL,FOREIGN KEY(role_id,config_id) REFERENCES model_configs(role_id,id));
CREATE UNIQUE INDEX usage_role_identity ON usage(role_id,id);
CREATE TABLE model_requests(id TEXT PRIMARY KEY NOT NULL,role_id TEXT NOT NULL REFERENCES roles(id),config_id TEXT NOT NULL,config_version INTEGER NOT NULL,requested_model TEXT NOT NULL,reported_model TEXT,endpoint TEXT NOT NULL,credential_ref TEXT,room TEXT NOT NULL,source TEXT NOT NULL,usage_id TEXT UNIQUE,status TEXT NOT NULL,error_code TEXT,created INTEGER NOT NULL,ended INTEGER,FOREIGN KEY(role_id,config_id) REFERENCES model_configs(role_id,id),FOREIGN KEY(role_id,usage_id) REFERENCES usage(role_id,id));
CREATE TRIGGER model_configs_immutable BEFORE UPDATE ON model_configs BEGIN SELECT RAISE(ABORT,'model configuration revisions are immutable'); END;`;

function integer(value, fallback, min, max, label) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(label + '超出允许范围');
  return n;
}
export function aliasKey(value) {
  const raw = String(value ?? '');
  if (/[\u0000-\u001f]/.test(raw)) throw new Error('名称或别名不能包含控制字符');
  const name = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 60) throw new Error('名称或别名长度无效');
  return name.toLowerCase();
}
export function existingNameKey(value) {
  try {
    return aliasKey(value);
  } catch {
    return null;
  }
}
export function normalizeModelSettings(input = {}, {allowEmpty = false} = {}) {
  const baseUrl = string(input.baseUrl),
    model = string(input.model, 120);
  if (!allowEmpty && (!baseUrl || !model)) throw new Error('请填写当前角色的模型地址和名称');
  if (baseUrl) modelEndpoint(baseUrl);
  const authMode = input.authMode || 'bearer';
  if (!['bearer', 'none'].includes(authMode)) throw new Error('模型认证方式无效');
  const temperature =
    input.temperature === undefined || input.temperature === null || input.temperature === ''
      ? null
      : Number(input.temperature);
  if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2))
    throw new Error('生成温度超出允许范围');
  const preset = input.temperaturePreset;
  if (preset != null && preset !== '' && (typeof preset !== 'string' || !Object.hasOwn(temperaturePresets, preset))) {
    throw new Error('生成发挥度档位无效');
  }
  return Object.freeze({
    provider: string(input.provider || 'custom', 80),
    protocol: 'openai-chat-completions',
    baseUrl,
    model,
    visionModel: string(input.visionModel, 120),
    authMode,
    temperature,
    ...(preset ? {temperaturePreset: preset} : {}),
    maxOutputTokens: integer(input.maxOutputTokens, 1200, 64, 8000, '输出上限'),
    maxHistoryChars: integer(input.maxHistoryChars, 10000, 1000, 60000, '历史上下文上限'),
    timeoutMs: integer(input.timeoutMs, 45000, 5000, 180000, '等待时间'),
    ffmpeg: string(input.ffmpeg || 'ffmpeg'),
  });
}
export function transaction(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw e;
  }
}
const readSetting = (db, key) => {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  try {
    return row ? JSON.parse(row.value) : null;
  } catch {
    throw new Error('模型配置或凭证记录格式无效，未输出记录原文');
  }
};
function writeSetting(db, key, value) {
  db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
    key,
    JSON.stringify(value)
  );
}
function decodeRow(row) {
  if (!row) return null;
  return Object.freeze({
    id: row.id,
    roleId: row.role_id,
    version: row.version,
    settings: normalizeModelSettings(JSON.parse(row.settings_json), {allowEmpty: true}),
    credentialRef: row.credential_ref,
    status: row.status,
    source: row.source,
    createdAt: row.created,
  });
}
export function effectiveRoleModel(db, roleId) {
  const row = db
    .prepare(
      'SELECT c.* FROM role_model_heads h JOIN model_configs c ON c.id=h.config_id AND c.role_id=h.role_id WHERE h.role_id=?'
    )
    .get(roleId);
  return decodeRow(row);
}
export function roleModelVersion(db, roleId, configId) {
  return decodeRow(db.prepare('SELECT * FROM model_configs WHERE role_id=? AND id=?').get(roleId, configId));
}
export function modelCredentialRef(db, config, baseUrl = config?.settings?.baseUrl) {
  if (!config?.credentialRef || config.settings.authMode !== 'bearer' || !config.settings.baseUrl || !baseUrl)
    return null;
  const endpoint = modelEndpoint(baseUrl);
  if (modelEndpoint(config.settings.baseUrl) !== endpoint) return null;
  // Immutable revisions record where this key was first supplied, including older libraries.
  const original = db
    .prepare('SELECT settings_json FROM model_configs WHERE role_id=? AND credential_ref=? ORDER BY version LIMIT 1')
    .get(config.roleId, config.credentialRef);
  if (!original) return null;
  try {
    const settings = JSON.parse(original.settings_json);
    return (settings.authMode ?? 'bearer') === 'bearer' && modelEndpoint(settings.baseUrl) === endpoint
      ? config.credentialRef
      : null;
  } catch {
    return null;
  }
}
export function publicRoleModel(db, roleId) {
  const config = effectiveRoleModel(db, roleId);
  if (!config) return null;
  const {credentialRef: _, ...publicData} = config;
  const ref = modelCredentialRef(db, config);
  const hasCredential = ref ? !!readSetting(db, 'secret:' + ref) : false;
  return {
    ...publicData,
    hasCredential,
    status:
      config.status === 'configured' && config.settings.authMode === 'bearer' && !hasCredential
        ? 'needs_credentials'
        : config.status,
  };
}
function insertRevision(db, {roleId, settings, credentialRef = null, source = 'manual', now = Date.now()}) {
  if (!db.prepare('SELECT id FROM roles WHERE id=?').get(roleId)) throw new Error('角色不存在');
  const version = Number(
      db.prepare('SELECT COALESCE(MAX(version),0)+1 n FROM model_configs WHERE role_id=?').get(roleId).n
    ),
    id = randomUUID();
  const status =
    !settings.baseUrl || !settings.model
      ? 'unconfigured'
      : settings.authMode === 'bearer' && !credentialRef
        ? 'needs_credentials'
        : 'configured';
  db.prepare('INSERT INTO model_configs VALUES(?,?,?,?,?,?,?,?)').run(
    id,
    roleId,
    version,
    JSON.stringify(settings),
    credentialRef,
    status,
    source,
    now
  );
  db.prepare(
    'INSERT INTO role_model_heads VALUES(?,?) ON CONFLICT(role_id) DO UPDATE SET config_id=excluded.config_id'
  ).run(roleId, id);
  return effectiveRoleModel(db, roleId);
}
/** Receives ciphertext only. Encrypt before entering the publish transaction. */
export function publishRoleModel(db, {roleId, settings, sealedCredential, expectedConfigId, clearCredential = false}) {
  const normalized = normalizeModelSettings(settings);
  return transaction(db, () => {
    const previous = effectiveRoleModel(db, roleId);
    if (expectedConfigId !== undefined && (previous?.id || null) !== expectedConfigId)
      throw new Error('这个角色的配置已被更新，请刷新后再保存');
    let credentialRef =
      clearCredential || normalized.authMode === 'none' ? null : modelCredentialRef(db, previous, normalized.baseUrl);
    if (sealedCredential !== undefined && normalized.authMode === 'bearer') {
      if (typeof sealedCredential !== 'string' || !sealedCredential) throw new Error('没有得到受保护的凭证');
      credentialRef = 'model-credential:' + randomUUID();
      writeSetting(db, 'secret:' + credentialRef, sealedCredential);
    }
    return insertRevision(db, {roleId, settings: normalized, credentialRef});
  });
}
export function seedRoleModel(db, roleId, {fromTemplate = true, source = 'creation-template', now = Date.now()} = {}) {
  if (effectiveRoleModel(db, roleId)) throw new Error('这个角色已有有效模型配置');
  return transaction(db, () => {
    const legacy = fromTemplate ? readSetting(db, 'model') || {} : {},
      cipher = fromTemplate ? readSetting(db, 'secret:model') : null;
    if (cipher !== null && typeof cipher !== 'string') throw new Error('旧模板凭证格式无效，未迁移');
    // Preserve an old explicitly keyless connection without inventing a key.
    const restored = readSetting(db, 'p0.restoreIsolation')?.requiresCredentialReentry === true;
    const inheritedConnection = fromTemplate && legacy.baseUrl && legacy.model;
    const settings = normalizeModelSettings(
      {
        ...legacy,
        timeoutMs: legacy.timeoutMs ?? (source.startsWith('migration:') ? 60000 : 45000),
        authMode: legacy.authMode || (cipher || restored || !inheritedConnection ? 'bearer' : 'none'),
      },
      {allowEmpty: true}
    );
    let credentialRef = null;
    if (cipher && settings.baseUrl && settings.model && settings.authMode === 'bearer') {
      credentialRef = 'model-credential:' + randomUUID();
      writeSetting(db, 'secret:' + credentialRef, cipher);
    }
    return insertRevision(db, {roleId, settings, credentialRef, source, now});
  });
}
/** Migration effects are returned for the recovery comparator; no plaintext keys. */
export function migrateRoleModels(db) {
  const beforeSecrets = new Set(
    db
      .prepare('SELECT key FROM settings')
      .all()
      .map(x => x.key)
  );
  for (const role of db.prepare('SELECT id FROM roles ORDER BY id').all()) {
    if (typeof role.id !== 'string' || !role.id) throw new Error('旧角色标识无效，未迁移');
    seedRoleModel(db, role.id, {source: 'migration:1-to-2:legacy-global'});
  }
  return {
    tables: Object.fromEntries(Object.keys(MODEL_TABLE_COLUMNS).map(t => [t, db.prepare(`SELECT * FROM ${t}`).all()])),
    settingsAdded: db
      .prepare('SELECT * FROM settings')
      .all()
      .filter(x => !beforeSecrets.has(x.key)),
  };
}
export function saveRoleAliases(db, roleId, aliases) {
  const role = db.prepare('SELECT name FROM roles WHERE id=?').get(roleId);
  if (!role) throw new Error('角色不存在');
  const nameKey = aliasKey(role.name),
    list = Array.isArray(aliases) ? aliases : String(aliases || '').split(/[,，]/);
  if (list.length > 16) throw new Error('每个角色最多16个别名');
  const unique = new Map();
  for (const value of list) {
    if (!String(value ?? '').trim()) continue;
    const key = aliasKey(value);
    if (key !== nameKey) unique.set(key, String(value).normalize('NFKC').trim());
  }
  const others = db.prepare('SELECT id,name FROM roles WHERE id<>?').all(roleId);
  for (const key of unique.keys()) {
    if (
      others.some(r => existingNameKey(r.name) === key) ||
      db.prepare('SELECT role_id FROM role_aliases WHERE alias_key=? AND role_id<>?').get(key, roleId)
    )
      throw new Error('这个别名已属于另一位角色');
  }
  return transaction(db, () => {
    db.prepare('DELETE FROM role_aliases WHERE role_id=?').run(roleId);
    for (const [key, display] of unique)
      db.prepare('INSERT INTO role_aliases VALUES(?,?,?,?)').run(key, display, roleId, Date.now());
    return [...unique.values()];
  });
}
export function resolveRoleName(db, name) {
  const key = aliasKey(name),
    ids = new Set();
  for (const r of db.prepare('SELECT id,name FROM roles').all()) if (existingNameKey(r.name) === key) ids.add(r.id);
  const a = db.prepare('SELECT role_id FROM role_aliases WHERE alias_key=?').get(key);
  if (a) ids.add(a.role_id);
  if (ids.size > 1) throw new Error('名称有歧义，请通过角色列表选择具体角色');
  return ids.size ? [...ids][0] : null;
}
