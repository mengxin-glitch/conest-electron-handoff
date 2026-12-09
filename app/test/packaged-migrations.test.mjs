import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createPackage} from '@electron/asar';
import {afterPack} from '../scripts/verify-packaged-migrations.mjs';
import {makeTestTempDir} from './test-temp.mjs';

function copyFixtureFiles(from, to) {
  for (const entry of fs.readdirSync(from, {recursive: true, withFileTypes: true})) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const destination = path.join(to, path.relative(from, file));
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    fs.writeFileSync(destination, fs.readFileSync(file));
  }
}

test('the Windows release check rejects an ASAR missing the V7 schema registration', async () => {
  const root = makeTestTempDir('conest-packaged-migration-test-');
  const source = path.join(root, 'source');
  const appOutDir = path.join(root, 'win-unpacked');
  const resources = path.join(appOutDir, 'resources');
  const app = fileURLToPath(new URL('../', import.meta.url));
  fs.mkdirSync(resources, {recursive: true});
  const core = path.join(source, 'core');
  copyFixtureFiles(path.join(app, 'core'), core);
  fs.copyFileSync(path.join(app, 'package.json'), path.join(source, 'package.json'));
  const modules = path.join(source, 'node_modules');
  for (const dependency of ['entities', 'ipaddr.js', 'parse5', 'ws']) {
    copyFixtureFiles(path.join(app, 'node_modules', dependency), path.join(modules, dependency));
  }

  const entry = path.join(core, 'features', 'index.mjs');
  const original = fs.readFileSync(entry, 'utf8');
  const omittedRegistration = original.replace('  registerSchemaExtension(GROUP_SIMULATION_SCHEMA_STEP);\n', '');
  assert.notEqual(omittedRegistration, original);
  fs.writeFileSync(entry, omittedRegistration);
  await createPackage(source, path.join(resources, 'app.asar'));

  await assert.rejects(afterPack({appOutDir, electronPlatformName: 'win32'}), {
    code: 'DATABASE_FEATURE_SCHEMA_MISSING',
    message: /V7/u,
  });
});
