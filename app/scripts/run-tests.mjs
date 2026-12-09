import {readdirSync, readFileSync, realpathSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const mode = process.argv[2] || 'default';
const testDir = path.resolve('test');
const all = readdirSync(testDir)
  .filter(name => name.endsWith('.test.mjs'))
  .sort();
const legacyFile = path.join(testDir, 'legacy-tests.txt');
const legacy = new Set(
  readFileSync(legacyFile, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
);

// Canonicalize TEMP/TMP so Windows 8.3 short paths (e.g. RUNNER~1 on GitHub Actions)
// match fs.realpathSync.native() inside CoNest's anti-symlink/junction checks.
let canonicalTemp = os.tmpdir();
try {
  canonicalTemp = realpathSync.native(canonicalTemp);
} catch {
  // Keep os.tmpdir() fallback if native realpath is unavailable.
}
const env = {...process.env, TEMP: canonicalTemp, TMP: canonicalTemp};

const selected = mode === 'all' ? all : all.filter(name => !legacy.has(name));
// Run real Windows SAPI PowerShell voice tests sequentially after the parallel batch
// to avoid CPU starvation timeouts under heavy multi-process SQLite test load.
const serialNames = new Set(['friend-voice.test.mjs']);
const parallelFiles = selected.filter(name => !serialNames.has(name)).map(name => path.join('test', name));
const serialFiles = selected.filter(name => serialNames.has(name)).map(name => path.join('test', name));

console.log(
  `[tests] mode=${mode} files=${selected.length} parallel=${parallelFiles.length} serial=${serialFiles.length} legacy=${mode === 'all' ? 0 : legacy.size}`
);

const preload = ['--import', './core/features/index.mjs'];
const first = spawnSync(process.execPath, [...preload, '--test', ...parallelFiles], {stdio: 'inherit', env});
if ((first.status ?? 1) !== 0) process.exit(first.status ?? 1);

if (serialFiles.length > 0) {
  const second = spawnSync(process.execPath, [...preload, '--test', ...serialFiles], {stdio: 'inherit', env});
  process.exit(second.status ?? 1);
}
process.exit(0);
