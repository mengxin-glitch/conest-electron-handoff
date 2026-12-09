import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {makeTestTempDir} from './test-temp.mjs';

const app = new URL('../', import.meta.url);
const depcruise = fileURLToPath(new URL('node_modules/dependency-cruiser/bin/dependency-cruiser.mjs', app));
const config = fileURLToPath(new URL('.dependency-cruiser.cjs', app));

test('the architecture rules inspect Vue and TypeScript imports while allowing the IPC types', () => {
  const root = makeTestTempDir('conest-renderer-architecture-');
  function write(relativePath, content) {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content);
  }

  write('web/tsconfig.json', fs.readFileSync(new URL('web/tsconfig.json', app), 'utf8'));
  write('desktop/ipc/studio-api.d.ts', 'export interface Status { state: string }');
  write('desktop/host.mjs', 'export const status = {state: "local"};');
  write(
    'web/src/Main.vue',
    `<script setup lang="ts">
      import type {Status} from '../../desktop/ipc/studio-api';
      import {status} from '../../desktop/host.mjs';
      import {basename} from 'node:path';
      const shown: Status = {state: basename(status.state)};
    </script>
    <template>{{ shown.state }}</template>`
  );
  write(
    'web/src/pet.ts',
    `import Main from '@/Main.vue';
     import {randomUUID} from 'crypto';
     import {ipcRenderer} from 'electron';
     export const pet = {id: randomUUID(), view: Main, ipcRenderer};`
  );
  write('core/upward.mjs', "export {pet} from '../web/src/pet.ts';");

  const run = spawnSync(process.execPath, [depcruise, '--config', config, '--output-type', 'json', 'core', 'web/src'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const {modules, summary} = JSON.parse(run.stdout);
  assert.equal(summary.advisedExitCode, 5);
  const reported = summary.violations.map(({rule, from, to}) => `${rule.name}: ${from} -> ${to}`).sort();
  assert.deepEqual(reported, [
    'core-no-upward-dependency: core/upward.mjs -> web/src/pet.ts',
    'renderer-no-host-runtime: web/src/Main.vue -> desktop/host.mjs',
    'renderer-no-host-runtime: web/src/pet.ts -> electron',
    'renderer-no-node-builtins: web/src/Main.vue -> path',
    'renderer-no-node-builtins: web/src/pet.ts -> crypto',
  ]);
  const vue = modules.find(module => module.source === 'web/src/Main.vue');
  const types = vue.dependencies.find(dependency => dependency.resolved === 'desktop/ipc/studio-api.d.ts');
  assert.ok(types?.dependencyTypes.includes('type-only'));
  const pet = modules.find(module => module.source === 'web/src/pet.ts');
  assert.ok(pet.dependencies.some(dependency => dependency.resolved === 'web/src/Main.vue'));
});
