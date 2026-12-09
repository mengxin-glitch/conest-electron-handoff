#!/usr/bin/env node
/**
 * CoNest Release & CI Security Preflight (BUILD-01).
 * Replaces the 5 hand-maintained Python file-allowlist packagers with a fast,
 * single-source security audit + deterministic SHA-256 build manifest generator:
 *   1. Blocks leaked secrets or personal workstation absolute paths in shipped sources.
 *   2. Enforces Electron sandbox, contextIsolation, nodeIntegration, and production CSP invariants.
 *   3. Verifies desktop entry manifest and optional Vue 3 dist artifacts.
 *   4. Rejects forbidden runtime state/credential files inside shipped app directories.
 *   5. Optionally emits deterministic SHA-256 build-manifest.json and SHA256SUMS.txt.
 */

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const PRIVATE_LITERAL =
  /\b[a-z]:[/\\]+(?:Users[/\\]|共栖_整合版)|\b(?:sk-[a-z0-9_-]{24,}|gh[pousr]_[a-z0-9]{30,}|AIza[a-z0-9_-]{35})/iu;

const SCAN_DIRS = ['core', 'desktop', 'local-ipc', 'plugins', 'trial', 'ui', 'web/src'];
const TEXT_EXTS = new Set(['.mjs', '.cjs', '.js', '.ts', '.vue', '.html', '.css', '.json', '.txt']);
const FORBIDDEN_EXTS = new Set(['.sqlite', '.sqlite3', '.db', '.pem', '.key']);
const FORBIDDEN_NAMES = new Set([
  '.env',
  'credentials',
  'home-bridge.json',
  'pairing.json',
  'conest-review-profile.json',
]);

const SANDBOX_CHECKS = Object.freeze([
  {
    file: 'app/desktop/window-shell.mjs',
    tokens: [
      'contextIsolation: true',
      'nodeIntegration: false',
      'sandbox: true',
      'webSecurity: true',
      'webviewTag: false',
      "script-src 'self'",
      "connect-src 'none'",
    ],
  },
  {
    file: 'app/desktop/pets.mjs',
    tokens: ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true'],
  },
  {
    file: 'app/trial/host.mjs',
    tokens: ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true', "connect-src 'none'"],
  },
]);

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function toPosixRelative(baseDir, filePath) {
  return path.relative(baseDir, filePath).split(path.sep).join('/');
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return {size: data.length, sha256: hash.digest('hex')};
}

function checkManifest(repoRoot, requireDist, errors) {
  const pkgPath = path.join(repoRoot, 'app', 'package.json');
  if (!fs.existsSync(pkgPath)) {
    errors.push('缺少 app/package.json');
    return null;
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg.main !== 'desktop/main.mjs') {
    errors.push(`app/package.json main 必须为 desktop/main.mjs，当前为 ${pkg.main}`);
  }
  if (pkg.type !== 'module') {
    errors.push('app/package.json type 必须为 module');
  }
  if (typeof pkg.version !== 'string' || !pkg.version.trim()) {
    errors.push('app/package.json 缺少合法 version');
  }
  if (!fs.existsSync(path.join(repoRoot, 'app', 'desktop', 'main.mjs'))) {
    errors.push('缺少统一桌面入口 app/desktop/main.mjs');
  }
  if (requireDist) {
    for (const page of ['index.html', 'pet.html']) {
      const target = path.join(repoRoot, 'app', 'web', 'dist', page);
      if (!fs.existsSync(target)) {
        errors.push(`缺少 Vue 3 构建产物：app/web/dist/${page}（请先运行 npm run web:build）`);
      }
    }
  }
  return pkg;
}

function checkSandboxInvariants(repoRoot, errors) {
  for (const check of SANDBOX_CHECKS) {
    const file = path.join(repoRoot, check.file);
    if (!fs.existsSync(file)) {
      errors.push(`缺少安全边界关键文件：${check.file}`);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    for (const token of check.tokens) {
      if (!text.includes(token)) {
        errors.push(`${check.file} 缺少安全不变量标识：${token}`);
      }
    }
  }
}

function scanRuntimeSources(repoRoot, errors) {
  const appDir = path.join(repoRoot, 'app');
  let scannedFiles = 0;
  for (const relDir of SCAN_DIRS) {
    const files = walkFiles(path.join(appDir, relDir));
    for (const file of files) {
      scannedFiles++;
      const rel = toPosixRelative(repoRoot, file);
      const base = path.basename(file).toLowerCase();
      const ext = path.extname(file).toLowerCase();
      if (
        FORBIDDEN_NAMES.has(base) ||
        base.startsWith('.env.') ||
        FORBIDDEN_EXTS.has(ext) ||
        base.endsWith('-wal') ||
        base.endsWith('-shm')
      ) {
        errors.push(`运行时目录出现禁止分发的状态或凭据文件：${rel}`);
        continue;
      }
      if (!TEXT_EXTS.has(ext)) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (PRIVATE_LITERAL.test(text)) {
        errors.push(`发现疑似个人绝对路径或明文密钥：${rel}`);
      }
    }
  }
  return scannedFiles;
}

export function writeBuildManifest(targetDir, meta = {}) {
  const resolved = path.resolve(targetDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`构建产物目录不存在：${resolved}`);
  }
  const ignored = new Set(['build-manifest.json', 'SHA256SUMS.txt']);
  const files = walkFiles(resolved)
    .filter(file => !ignored.has(path.basename(file)))
    .map(file => {
      const rel = toPosixRelative(resolved, file);
      const {size, sha256} = sha256File(file);
      return {path: rel, size, sha256};
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    version: meta.version || '0.0.0',
    electronVersion: meta.electronVersion || null,
    fileCount: files.length,
    totalBytes: files.reduce((sum, item) => sum + item.size, 0),
    files,
  };
  const manifestPath = path.join(resolved, 'build-manifest.json');
  const sumsPath = path.join(resolved, 'SHA256SUMS.txt');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(sumsPath, files.map(f => `${f.sha256} *${f.path}`).join('\n') + '\n', 'utf8');
  return {manifestPath, sumsPath, manifest};
}

export function runPreflight({repoRoot, requireDist = false, manifestDir = null} = {}) {
  const root = path.resolve(repoRoot);
  const errors = [];
  const pkg = checkManifest(root, requireDist, errors);
  checkSandboxInvariants(root, errors);
  const scannedFiles = scanRuntimeSources(root, errors);

  let manifestResult = null;
  if (!errors.length && manifestDir) {
    manifestResult = writeBuildManifest(manifestDir, {
      version: pkg?.version,
      electronVersion: pkg?.devDependencies?.electron ?? null,
    });
  }
  return {
    ok: errors.length === 0,
    version: pkg?.version ?? null,
    scannedFiles,
    errors,
    manifest: manifestResult?.manifest ?? null,
  };
}

function parseCli(argv) {
  let requireDist = false;
  let manifestDir = null;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-dist') requireDist = true;
    else if (arg === '--manifest' && argv[i + 1]) manifestDir = argv[++i];
    else if (arg.startsWith('--manifest=')) manifestDir = arg.slice('--manifest='.length);
  }
  return {requireDist, manifestDir};
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const {requireDist, manifestDir} = parseCli(process.argv);
  const result = runPreflight({repoRoot, requireDist, manifestDir});
  if (!result.ok) {
    console.error('[preflight-security] FAILED:');
    for (const issue of result.errors) console.error('  -', issue);
    process.exit(1);
  }
  const manifestNote = result.manifest ? `; manifest=${result.manifest.fileCount} files` : '';
  console.log(
    `[preflight-security] OK (version=${result.version}, scanned=${result.scannedFiles} files${manifestNote})`
  );
}
