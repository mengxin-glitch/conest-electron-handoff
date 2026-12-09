import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {extractAll, uncache} from '@electron/asar';
import {makeTestTempDir} from '../test/test-temp.mjs';

const script = fileURLToPath(import.meta.url);
const legacyFixtures = [
  {version: 6, directory: 'accepted-p2b-local'},
  {version: 9, directory: 'accepted-web-study'},
  {version: 10, directory: 'accepted-reading-plans'},
];
const room = 'desktop';

async function createLegacyBackup(fixture, library, backup) {
  const fixtureCore = new URL(`../test/fixtures/${fixture.directory}/core/`, import.meta.url);
  const {Store} = await import(new URL('database.mjs', fixtureCore));
  const {createBackup} = await import(new URL('backup.mjs', fixtureCore));
  const store = new Store(library);
  let original;
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, fixture.version);
    const {id: roleId} = store.saveRole({name: '迁移验收伙伴', persona: '合成资料中的角色设定。'});
    const body = `V${fixture.version} 旧库的测试原话。`;
    const messageId = store.addMessage(roleId, room, 'user', body);
    const memoryId = store.saveMemory({roleId, room, content: '合成旧记忆。', sourceId: messageId});
    const conversationId = store.memory.scope(roleId, room).conversation.id;
    const {id: sourceId} = store.db
      .prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?")
      .get(messageId);
    store.setSetting('secret:packaged-migration-fixture', 'synthetic-placeholder');
    original = {roleId, conversationId, messageId, memoryId, sourceId, body};
  } finally {
    store.close();
  }
  await createBackup(library, backup);
  return original;
}

function readTables(file, dumpTables) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    return dumpTables(db);
  } finally {
    db.close();
  }
}

function verifyOriginal(Store, library, original, isolated) {
  const store = new Store(library);
  try {
    const {roleId, messageId, conversationId, memoryId, sourceId, body} = original;
    assert.equal(store.identity(roleId).personaVersion, 1);
    assert.equal(store.memory.scope(roleId, room).conversation.id, conversationId);
    const message = store.history(roleId, room).find(row => row.id === messageId);
    assert.equal(message?.content, body);
    assert.equal(message.recallState, isolated ? 'unavailable' : 'available');
    if (isolated) {
      assert.equal(store.recoveryStatus()?.isolated, true);
      assert.throws(() => store.assertExternalAllowed(), /隔离/u);
      const credentials = store.db.prepare("SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'secret:%'").get();
      assert.equal(credentials.count, 0);
    } else {
      assert.equal(store.memory.readSourceForContext(roleId, room, sourceId).body, body);
      assert.ok(store.memories(roleId, room).some(memory => memory.id === memoryId));
    }
  } finally {
    store.close();
  }
}

async function verifyArchive(archive, root) {
  const app = path.join(root, 'app');
  try {
    extractAll(archive, app);
  } finally {
    uncache(archive);
  }
  const load = relative => import(pathToFileURL(path.join(app, relative)));
  await load('core/features/index.mjs');
  const {SCHEMA_VERSION} = await load('core/schema.mjs');
  assert.ok(SCHEMA_VERSION >= 12, 'The package no longer supports schema V12.');
  const {Store} = await load('core/database.mjs');
  const {dumpTables, migrateWithBackup, restoreBackup, verifyBackup} = await load('core/backup.mjs');
  for (const fixture of legacyFixtures) {
    const directory = path.join(root, `v${fixture.version}`);
    const library = path.join(directory, 'library');
    const database = path.join(library, 'life.sqlite');
    const oldBackup = path.join(directory, 'legacy-backup');
    const original = await createLegacyBackup(fixture, library, oldBackup);
    const before = readTables(database, dumpTables);

    const migration = await migrateWithBackup(library, path.join(directory, 'before-migration'));
    assert.equal(migration.from, fixture.version);
    assert.equal(migration.schemaVersion, SCHEMA_VERSION);
    assert.equal(verifyBackup(migration.backupDirectory).manifest.schemaVersion, fixture.version);
    const after = readTables(database, dumpTables);
    for (const [table, rows] of Object.entries(before)) assert.deepEqual(after[table], rows, table);
    verifyOriginal(Store, library, original, false);

    const sourceDigest = () => createHash('sha256').update(fs.readFileSync(database)).digest('hex');
    const digest = sourceDigest();
    const restored = await restoreBackup(oldBackup, path.join(directory, 'isolated'));
    assert.equal(restored.report.backupSchemaVersion, fixture.version);
    assert.equal(restored.report.schemaVersion, SCHEMA_VERSION);
    assert.ok(Object.values(restored.report.comparison).every(table => table.equal));
    verifyOriginal(Store, restored.directory, original, true);
    assert.equal(sourceDigest(), digest);
    console.log(
      `[packaged-migrations] V${fixture.version} -> V${SCHEMA_VERSION}: ${Object.keys(before).length} original tables preserved, legacy backup restored in isolation`
    );
  }
}

async function verifyWindowsPackage(directory) {
  const archive = path.join(path.resolve(directory), 'resources', 'app.asar');
  assert.ok(fs.statSync(archive).isFile(), 'Expected the packaged resources/app.asar.');
  await verifyArchive(archive, makeTestTempDir('conest-packaged-migrations-'));
}

export async function afterPack({appOutDir, electronPlatformName}) {
  if (electronPlatformName === 'win32') await verifyWindowsPackage(appOutDir);
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const input = process.argv[2];
  await verifyWindowsPackage(
    input ?? fileURLToPath(new URL('../../release/electron-builder/win-unpacked/', import.meta.url))
  );
}
