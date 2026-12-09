import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {FAMILY_COLUMNS, FAMILY_SQL, migrateFamilyRegistry} from './family-schema.mjs';
import {WITHDRAWAL_SCHEMA_SQL, WITHDRAWAL_TABLE_COLUMNS, migrateWithdrawalRegistry} from './withdrawal-schema.mjs';
import {requireWithdrawalEnrollment} from './withdrawal-ledger.mjs';
import {REPAIR_SCHEMA_SQL, REPAIR_TABLE_COLUMNS, migrateTurnRepairRegistry} from './turn-repair-state.mjs';
import {GROUP_SCHEMA_SQL, GROUP_TABLE_COLUMNS, migrateGroupRegistry} from './group-schema.mjs';
import {MODEL_TABLE_COLUMNS, MODEL_SCHEMA_SQL, migrateRoleModels} from './role-models.mjs';
import {MEMORY_SCHEMA_SQL, MEMORY_TABLE_COLUMNS, migrateMemoryRegistry} from './memory-schema.mjs';
import {acquireExecutionLock, bindExecutionLock} from './executor-lock.mjs';
import {RUNTIME_SCHEMA_SQL, RUNTIME_TABLE_COLUMNS, migrateRuntimeRegistry} from './runtime-schema.mjs';
import {TURN_SCHEMA_SQL, TURN_TABLE_COLUMNS, migrateTurnOrder, turnOrderStatus} from './turn-order.mjs';
import {getSchemaExtension, schemaExtensionEpoch} from './kernel/kernel-hooks.mjs';

export const SCHEMA_VERSION = 12;
export const APP_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const V1_TABLE_COLUMNS = Object.freeze({
  roles: ['id', 'name', 'persona', 'color', 'daily_limit', 'created'],
  messages: ['id', 'role_id', 'room', 'speaker', 'content', 'source', 'external_id', 'created'],
  attachments: ['id', 'message_id', 'role_id', 'kind', 'url', 'speaker'],
  memories: ['id', 'role_id', 'room', 'content', 'source_id', 'status', 'created'],
  usage: ['id', 'role_id', 'day', 'reserved', 'input', 'output', 'status', 'created'],
  accounts: ['id', 'role_id', 'name', 'ws_url', 'self_id', 'owners', 'reply_enabled'],
  events: ['id', 'role_id', 'kind', 'detail', 'created'],
  settings: ['key', 'value'],
  outgoing: ['id', 'account_id', 'room', 'content', 'state', 'receipt', 'created'],
});
export const INITIAL_SCHEMA = `
CREATE TABLE roles(id TEXT PRIMARY KEY,name TEXT NOT NULL,persona TEXT NOT NULL,color TEXT NOT NULL,daily_limit INTEGER NOT NULL,created INTEGER NOT NULL);
CREATE TABLE messages(id TEXT PRIMARY KEY,role_id TEXT NOT NULL REFERENCES roles(id),room TEXT NOT NULL,speaker TEXT NOT NULL,content TEXT NOT NULL,source TEXT NOT NULL,external_id TEXT,created INTEGER NOT NULL);
CREATE UNIQUE INDEX inbound_unique ON messages(role_id,room,external_id) WHERE external_id IS NOT NULL;
CREATE TABLE attachments(id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES messages(id),role_id TEXT NOT NULL REFERENCES roles(id),kind TEXT NOT NULL,url TEXT NOT NULL,speaker TEXT NOT NULL);
CREATE TABLE memories(id TEXT PRIMARY KEY,role_id TEXT NOT NULL REFERENCES roles(id),room TEXT NOT NULL,content TEXT NOT NULL,source_id TEXT,status TEXT NOT NULL,created INTEGER NOT NULL);
CREATE TABLE usage(id TEXT PRIMARY KEY,role_id TEXT NOT NULL REFERENCES roles(id),day TEXT NOT NULL,reserved INTEGER NOT NULL,input INTEGER,output INTEGER,status TEXT NOT NULL,created INTEGER NOT NULL);
CREATE TABLE accounts(id TEXT PRIMARY KEY,role_id TEXT NOT NULL REFERENCES roles(id),name TEXT NOT NULL,ws_url TEXT NOT NULL,self_id TEXT NOT NULL,owners TEXT NOT NULL,reply_enabled INTEGER NOT NULL DEFAULT 0);
CREATE TABLE events(id TEXT PRIMARY KEY,role_id TEXT,kind TEXT NOT NULL,detail TEXT NOT NULL,created INTEGER NOT NULL);
CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE outgoing(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,room TEXT NOT NULL,content TEXT NOT NULL,state TEXT NOT NULL,receipt TEXT,created INTEGER NOT NULL);`;

const CORE_SCHEMA_STEPS = Object.freeze({
  2: {
    sql: MODEL_SCHEMA_SQL,
    columns: MODEL_TABLE_COLUMNS,
    stepName: '1→2:independent-role-models',
    migrate: migrateRoleModels,
  },
  3: {
    sql: MEMORY_SCHEMA_SQL,
    columns: MEMORY_TABLE_COLUMNS,
    stepName: '2→3:scoped-memory-provenance',
    migrate: migrateMemoryRegistry,
  },
  4: {
    sql: RUNTIME_SCHEMA_SQL,
    columns: RUNTIME_TABLE_COLUMNS,
    stepName: '3→4:durable-runtime-and-budgets',
    migrate: migrateRuntimeRegistry,
  },
  5: {
    sql: TURN_SCHEMA_SQL,
    columns: TURN_TABLE_COLUMNS,
    stepName: '4→5:persistent-turn-order',
    migrate: migrateTurnOrder,
  },
  6: {
    sql: GROUP_SCHEMA_SQL,
    columns: GROUP_TABLE_COLUMNS,
    stepName: '5→6:controlled-group-and-share-records',
    migrate: migrateGroupRegistry,
  },
  8: {
    sql: REPAIR_SCHEMA_SQL,
    columns: REPAIR_TABLE_COLUMNS,
    stepName: '7→8:auditable-turn-input-corrections',
    migrate: migrateTurnRepairRegistry,
  },
  9: {
    sql: WITHDRAWAL_SCHEMA_SQL,
    columns: WITHDRAWAL_TABLE_COLUMNS,
    stepName: '8→9:independent-withdrawal-coverage',
    migrate: migrateWithdrawalRegistry,
  },
  12: {
    sql: FAMILY_SQL,
    columns: FAMILY_COLUMNS,
    stepName: '11→12:local-family-room',
    migrate: migrateFamilyRegistry,
  },
});

let cachedEpoch = -1;
let cachedSchemas = new Map();
const supportedSignatures = new Map();

function syncSchemaCache() {
  const epoch = schemaExtensionEpoch();
  if (epoch !== cachedEpoch) {
    cachedEpoch = epoch;
    cachedSchemas = new Map([[1, {sql: INITIAL_SCHEMA, columns: V1_TABLE_COLUMNS}]]);
    supportedSignatures.clear();
  }
}

function schemaStepFor(version) {
  if (Object.hasOwn(CORE_SCHEMA_STEPS, version)) return CORE_SCHEMA_STEPS[version];
  const ext = getSchemaExtension(version);
  if (!ext) {
    throw databaseError(
      'DATABASE_FEATURE_SCHEMA_MISSING',
      `资料库结构扩展 V${version} 尚未注册，请先加载默认功能切片。`
    );
  }
  return ext;
}

function schemaFor(version) {
  if (!Number.isInteger(version) || version < 1 || version > SCHEMA_VERSION) {
    throw databaseError('DATABASE_VERSION_INVALID', '没有登记这一结构版本。');
  }
  syncSchemaCache();
  if (cachedSchemas.has(version)) return cachedSchemas.get(version);
  let sql = cachedSchemas.get(1).sql;
  let columns = cachedSchemas.get(1).columns;
  for (let v = 2; v <= version; v++) {
    if (cachedSchemas.has(v)) {
      ({sql, columns} = cachedSchemas.get(v));
      continue;
    }
    const step = schemaStepFor(v);
    sql = sql + '\n' + step.sql;
    columns = Object.freeze({...columns, ...step.columns});
    cachedSchemas.set(v, {sql, columns});
  }
  return cachedSchemas.get(version);
}

export function tableColumnsFor(version) {
  return schemaFor(version === 0 ? 1 : version).columns;
}

export const TABLE_COLUMNS = new Proxy(
  {},
  {
    get: (_t, prop) => tableColumnsFor(SCHEMA_VERSION)[prop],
    has: (_t, prop) => Object.hasOwn(tableColumnsFor(SCHEMA_VERSION), prop),
    ownKeys: () => Reflect.ownKeys(tableColumnsFor(SCHEMA_VERSION)),
    getOwnPropertyDescriptor: (_t, prop) => {
      const cols = tableColumnsFor(SCHEMA_VERSION);
      return Object.hasOwn(cols, prop)
        ? {value: cols[prop], writable: false, enumerable: true, configurable: true}
        : undefined;
    },
    set: () => false,
    deleteProperty: () => false,
  }
);

export function databaseError(code, message) {
  return Object.assign(new Error(message), {code});
}
export const databaseVersion = db => Number(db.prepare('PRAGMA user_version').get().user_version);
const objects = db =>
  db
    .prepare(
      "SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','view','trigger') ORDER BY name"
    )
    .all();
// The supported schema has no string-literal defaults. Keep SQL punctuation so
// commented-out constraints or altered index predicates cannot compare equal.
const normalizedDDL = sql =>
  String(sql || '')
    .split(/('(?:''|[^'])*')/g)
    .map((part, index) =>
      index % 2
        ? part
        : part
            .replace(/\bIF\s+NOT\s+EXISTS\b/gi, '')
            .replace(/\s+/g, '')
            .toLowerCase()
    )
    .join('');
function schemaSignature(db, version) {
  const definitions = db
    .prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
    .all()
    .map(x => ({type: x.type, name: x.name, table: x.tbl_name, sql: normalizedDDL(x.sql)}));
  const tables = {};
  for (const name of Object.keys(tableColumnsFor(version)))
    tables[name] = {
      columns: db
        .prepare(`PRAGMA table_info("${name}")`)
        .all()
        .map(c => ({
          name: c.name,
          type: c.type.toUpperCase(),
          notNull: c.notnull,
          default: c.dflt_value,
          primaryKey: c.pk,
        })),
      foreignKeys: db
        .prepare(`PRAGMA foreign_key_list("${name}")`)
        .all()
        .map(k => ({
          id: k.id,
          seq: k.seq,
          table: k.table,
          from: k.from,
          to: k.to,
          onUpdate: k.on_update,
          onDelete: k.on_delete,
          match: k.match,
        })),
    };
  return {definitions, tables};
}
function expectedSignature(version) {
  syncSchemaCache();
  if (!supportedSignatures.has(version)) {
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(schemaFor(version).sql);
      supportedSignatures.set(version, schemaSignature(reference, version));
    } finally {
      reference.close();
    }
  }
  return supportedSignatures.get(version);
}
function checkVersion(db) {
  const version = databaseVersion(db);
  if (version > SCHEMA_VERSION)
    throw databaseError(
      'DATABASE_TOO_NEW',
      `资料库版本 ${version} 高于本程序支持的 ${SCHEMA_VERSION}，已拒绝写入，请使用匹配的新版本程序。`
    );
  if (version < 0) throw databaseError('DATABASE_VERSION_INVALID', '资料库版本标记无效，未进行写入。');
  return version;
}
/** Reject unknown layouts before repair, recovery updates, or journal-mode changes. */
export function validateSchema(db, {allowUnversioned = false} = {}) {
  const version = checkVersion(db);
  if (version === 0 && !allowUnversioned)
    throw databaseError('DATABASE_MIGRATION_REQUIRED', '资料库需要通过明确的迁移入口初始化。');
  const structureVersion = version === 0 ? 1 : version,
    columnsByTable = tableColumnsFor(structureVersion);
  const found = objects(db).filter(o => o.type === 'table'),
    expected = Object.keys(columnsByTable).sort();
  if (found.length !== expected.length || found.some((o, i) => o.name !== expected[i]))
    throw databaseError('DATABASE_SCHEMA_UNKNOWN', '资料库结构不属于本版已识别的共栖格式，未自动改写。');
  for (const [name, columns] of Object.entries(columnsByTable)) {
    const actual = db
      .prepare(`PRAGMA table_info("${name}")`)
      .all()
      .map(x => x.name);
    if (JSON.stringify(actual) !== JSON.stringify(columns))
      throw databaseError('DATABASE_SCHEMA_UNKNOWN', `资料表 ${name} 的结构不匹配，未自动修补。`);
  }
  const index = db
    .prepare('PRAGMA index_list(messages)')
    .all()
    .find(x => x.name === 'inbound_unique');
  const columns = db
    .prepare('PRAGMA index_info(inbound_unique)')
    .all()
    .map(x => x.name);
  if (!index?.unique || !index?.partial || columns.join(',') !== 'role_id,room,external_id')
    throw databaseError('DATABASE_SCHEMA_UNKNOWN', '消息唯一约束与本版不匹配。');
  if (JSON.stringify(schemaSignature(db, structureVersion)) !== JSON.stringify(expectedSignature(structureVersion)))
    throw databaseError(
      'DATABASE_SCHEMA_UNKNOWN',
      '资料库的类型、主键、外键、列约束或索引条件与支持结构不一致，未进行写入。'
    );
  return version;
}
/** One migration entry point. Version advances in the same transaction as its schema step. */
export function initializeDatabase(
  db,
  {checkpoint = () => {}, allowRecognizedLegacy = false, allowMigrations = false, newManagedDirectory = null} = {}
) {
  const before = checkVersion(db);
  if (before === SCHEMA_VERSION) {
    validateSchema(db);
    return {from: before, to: before, steps: [], effects: [], changed: false};
  }
  const empty = objects(db).length === 0;
  if (!empty) {
    validateSchema(db, {allowUnversioned: true});
    if (!allowMigrations || (before === 0 && !allowRecognizedLegacy))
      throw databaseError('DATABASE_MIGRATION_REQUIRED', '这是受支持的旧版资料，请先备份，再通过维护工具显式迁移。');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const lockedVersion = checkVersion(db);
    if (lockedVersion !== before)
      throw databaseError('DATABASE_VERSION_CHANGED', '等待写入期间资料库版本发生变化，请重新打开。');
    checkpoint('before-schema', db);
    const steps = [],
      effects = [];
    let version = before;
    if (version === 0) {
      if (empty) db.exec(INITIAL_SCHEMA);
      else validateSchema(db, {allowUnversioned: true});
      db.exec('PRAGMA user_version=1');
      steps.push(empty ? '0→1:initialize-empty' : '0→1:stamp-recognized-schema');
      version = 1;
    }
    for (let next = version + 1; next <= SCHEMA_VERSION; next++) {
      const step = schemaStepFor(next);
      validateSchema(db);
      checkpoint(`before-step:${next - 1}-${next}`, db);
      db.exec(step.sql);
      effects.push(step.migrate(db));
      db.exec(`PRAGMA user_version=${next}`);
      steps.push(step.stepName);
      version = next;
      checkpoint(`after-step:${next - 1}-${next}`, db);
    }
    if (empty && before === 0 && newManagedDirectory) {
      requireWithdrawalEnrollment(db, newManagedDirectory);
    }
    checkpoint('after-schema', db);
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    validateSchema(db);
    checkpoint('before-commit', db);
    db.exec('COMMIT');
    return {from: before, to: SCHEMA_VERSION, steps, effects, changed: true};
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* SQLITE_FULL may have rolled back already. */
    }
    throw error;
  }
}
export function inspectDatabase(file) {
  if (!fs.existsSync(file)) throw databaseError('DATABASE_NOT_FOUND', '没有找到指定资料库。');
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const version = databaseVersion(db),
      result = {schemaVersion: version, supportedVersion: SCHEMA_VERSION, canOpen: false};
    try {
      checkVersion(db);
      if (version === 0 && objects(db).length === 0) result.layout = 'empty';
      else {
        validateSchema(db, {allowUnversioned: true});
        result.layout =
          version === 0 ? 'recognized-unversioned' : version === SCHEMA_VERSION ? 'current' : 'supported-legacy';
      }
      result.canOpen = true;
      result.migrationRequired = result.layout !== 'empty' && version < SCHEMA_VERSION;
    } catch (e) {
      result.reason = e.code || 'DATABASE_INVALID';
      result.message = e.message;
    }
    if (result.canOpen && version >= 5) result.integrity = turnOrderStatus(db);
    return result;
  } finally {
    db.close();
  }
}
export function openDatabase(file, options = {}) {
  if (fs.existsSync(path.join(path.dirname(file), 'BACKUP_BUNDLE.json')))
    throw databaseError('BACKUP_NOT_LIVE_DATABASE', '这是备份包，请恢复到新目录后查看，不能直接作为运行资料库。');
  if (['RESTORE_INCOMPLETE.json', 'INCOMPLETE.json'].some(name => fs.existsSync(path.join(path.dirname(file), name))))
    throw databaseError('RESTORE_INCOMPLETE', '这份恢复尚未完成或失败，不能作为运行资料库；请重新恢复到新目录。');
  // Preflight is read-only, and crucially occurs before any write-enabled connection.
  if (fs.existsSync(file)) {
    const probe = inspectDatabase(file);
    if (!probe.canOpen) throw databaseError(probe.reason, probe.message);
    if (
      (probe.layout === 'recognized-unversioned' && (!options.allowRecognizedLegacy || !options.allowMigrations)) ||
      (probe.layout === 'supported-legacy' && !options.allowMigrations)
    )
      throw databaseError('DATABASE_MIGRATION_REQUIRED', '这是受支持的旧版资料，请先备份，再通过维护工具显式迁移。');
  }
  const owned = !options.executionLock,
    executionLock = options.executionLock || acquireExecutionLock(path.dirname(file));
  let db, unbind;
  try {
    unbind = bindExecutionLock(executionLock, path.dirname(file));
    db = new DatabaseSync(file);
    const newManagedDirectory = options.autoEnrollNewWithdrawals === true ? executionLock.directory : null;
    const migration = initializeDatabase(db, {...options, newManagedDirectory});
    if (newManagedDirectory && migration.steps.includes('0→1:initialize-empty')) {
      options.checkpoint?.('after-new-withdrawal-intent-commit', db);
    }
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    const close = db.close.bind(db);
    let closed = false;
    db.close = () => {
      if (closed) return;
      close();
      closed = true;
      unbind();
      if (owned) executionLock.close();
    };
    return {db, migration, executionLock};
  } catch (e) {
    if (db) db.close();
    unbind?.();
    if (owned) executionLock.close();
    throw e;
  }
}
