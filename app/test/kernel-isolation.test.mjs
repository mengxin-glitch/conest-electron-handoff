import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Studio} from '../core/service.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('core kernel modules load zero optional features in a clean process', () => {
  const probe = [
    "import {getDefaultFeatures, getTaskAdapter, getSchemaExtension} from './core/kernel/kernel-hooks.mjs';",
    "import './core/service.mjs';",
    "import './core/schema.mjs';",
    "import './core/task-runner.mjs';",
    "import './core/backup.mjs';",
    'console.log(JSON.stringify({',
    '  defaultFeatures: getDefaultFeatures().length,',
    '  onebotAdapter: getTaskAdapter("onebot"),',
    '  schemaV7: getSchemaExtension(7),',
    '  schemaV10: getSchemaExtension(10),',
    '  schemaV11: getSchemaExtension(11),',
    '}));',
  ].join('\n');

  const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: appRoot,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), {
    defaultFeatures: 0,
    onebotAdapter: null,
    schemaV7: null,
    schemaV10: null,
    schemaV11: null,
  });
});

test('Studio operates cleanly with all 5 optional feature slices disabled', async t => {
  const dir = makeTestTempDir('conest-kernel-only-');
  const vault = {
    async get() {
      return '';
    },
    async encrypt(v) {
      return 'enc:' + v;
    },
  };
  const studio = new Studio({
    directory: dir,
    vault,
    disabledFeatures: ['bili', 'web-study', 'proactive-contact', 'groups', 'qq-onebot'],
    model: async () => ({answer: '纯微内核答复', usage: {prompt_tokens: 4, completion_tokens: 3}}),
  });
  t.after(() => {
    studio.shutdown();
    studio.db.close();
  });

  assert.equal(studio.features.isEnabled('family'), true);
  assert.equal(studio.features.isEnabled('story'), true);
  for (const optional of ['bili', 'web-study', 'proactive-contact', 'groups', 'qq-onebot']) {
    assert.equal(studio.features.isEnabled(optional), false);
  }
  assert.equal(studio.biliFeedback, undefined);
  assert.equal(studio.webStudy, undefined);
  assert.equal(studio.contacts, undefined);
  assert.equal(studio.simulation, null);

  const role = studio.saveRole({name: '内核角色'});
  await studio.saveModel({roleId: role.id, baseUrl: 'https://api.example.invalid/v1', model: 'mock', authMode: 'none'});
  const reply = await studio.chat({roleId: role.id, content: '测试纯微内核对话'});
  assert.equal(reply, '纯微内核答复');

  // Scope pause/resume, snapshot, and shutdown must succeed with optional features absent.
  studio.stopScope({type: 'role', id: role.id});
  studio.resumeScope({type: 'role', id: role.id});
  assert.equal(studio.snapshot().roles.length, 1);
  studio.shutdown();
});

test('service.mjs direct local import fan-out stays at or below 10', () => {
  const src = fs.readFileSync(path.join(appRoot, 'core', 'service.mjs'), 'utf8');
  const localImports = [...src.matchAll(/^import\s+[\s\S]*?\s+from\s+['"](\.[^'"]+)['"];/gm)].map(m => m[1]);
  assert.ok(localImports.length <= 10, `expected <= 10 local imports in service.mjs, got ${localImports.length}`);
});
