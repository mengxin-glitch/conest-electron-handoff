import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runPreflight, writeBuildManifest} from '../../tools/preflight-security.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function scaffoldMinimalRepo() {
  const root = makeTestTempDir('conest-preflight-');
  const write = (rel, content) => {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, content, 'utf8');
  };
  write(
    'app/package.json',
    JSON.stringify({name: 'cohabit-studio', version: '0.27.0', type: 'module', main: 'desktop/main.mjs'})
  );
  write('app/desktop/main.mjs', 'export function startDesktopHost() {}\n');
  write(
    'app/desktop/window-shell.mjs',
    "const cfg = {contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false}; const csp = \"script-src 'self'; connect-src 'none'\";\n"
  );
  write('app/desktop/pets.mjs', 'const cfg = {contextIsolation: true, nodeIntegration: false, sandbox: true};\n');
  write(
    'app/trial/host.mjs',
    'const cfg = {contextIsolation: true, nodeIntegration: false, sandbox: true}; const csp = "connect-src \'none\'";\n'
  );
  write('app/core/service.mjs', 'export const clean = true;\n');
  return {root, write};
}

test('runPreflight passes on the real CoNest repository', () => {
  const result = runPreflight({repoRoot, requireDist: false});
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(result.scannedFiles > 100);
});

test('runPreflight detects leaked keys, workstation paths, forbidden files, and weakened sandbox', () => {
  const {root, write} = scaffoldMinimalRepo();
  assert.equal(runPreflight({repoRoot: root}).ok, true);

  write('app/core/leak.mjs', 'const key = "sk-1234567890abcdefghijklmnop";\n');
  write('app/desktop/path-leak.mjs', 'const p = "C:\\\\Users\\\\alice\\\\secret";\n');
  write('app/core/state.sqlite', 'binary');
  write('app/desktop/pets.mjs', 'const cfg = {contextIsolation: false, nodeIntegration: true, sandbox: false};\n');

  const failed = runPreflight({repoRoot: root, requireDist: true});
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some(e => e.includes('leak.mjs')));
  assert.ok(failed.errors.some(e => e.includes('path-leak.mjs')));
  assert.ok(failed.errors.some(e => e.includes('state.sqlite')));
  assert.ok(failed.errors.some(e => e.includes('pets.mjs')));
  assert.ok(failed.errors.some(e => e.includes('app/web/dist/index.html')));
});

test('writeBuildManifest creates deterministic SHA-256 build-manifest.json and SHA256SUMS.txt', () => {
  const outDir = makeTestTempDir('conest-manifest-');
  fs.writeFileSync(path.join(outDir, 'CoNest.exe'), 'MZ-synthetic-exe', 'utf8');
  fs.mkdirSync(path.join(outDir, 'resources'), {recursive: true});
  fs.writeFileSync(path.join(outDir, 'resources', 'app.txt'), 'hello', 'utf8');

  const {manifestPath, sumsPath, manifest} = writeBuildManifest(outDir, {
    version: '0.27.0',
    electronVersion: '45.2.1',
  });
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(fs.existsSync(sumsPath), true);
  assert.equal(manifest.fileCount, 2);
  assert.deepEqual(
    manifest.files.map(f => f.path),
    ['CoNest.exe', 'resources/app.txt']
  );
  const sumsText = fs.readFileSync(sumsPath, 'utf8');
  assert.match(sumsText, /^[0-9a-f]{64} \*CoNest\.exe/m);
  assert.match(sumsText, /^[0-9a-f]{64} \*resources\/app\.txt/m);
});
