// Inversion-of-Control verification launcher living in tools/.
// Dependency direction is strictly tools/ -> app/desktop/main.mjs; app/ never imports tools/.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {startDesktopHost} from '../app/desktop/main.mjs';

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const defaultAppRoot = path.resolve(toolsDir, '..', 'app');

function readFlag(argv, prefix) {
  const match = argv.find(arg => typeof arg === 'string' && arg.startsWith(prefix));
  return match ? match.slice(prefix.length).trim() : '';
}

function resolveSafeDriverFile(baseDir, fileName) {
  if (!/^[a-zA-Z0-9._-]+\.mjs$/u.test(fileName)) {
    throw Error(`非法验收驱动文件名：${fileName}`);
  }
  const candidate = path.resolve(baseDir, fileName);
  if (path.dirname(candidate) !== path.resolve(baseDir)) {
    throw Error(`验收驱动路径越界：${fileName}`);
  }
  return candidate;
}

function buildIntegrationLoader(phase) {
  if (['candidate-first', 'candidate-reopen'].includes(phase)) {
    return async () => (await import('./verify-daily-candidate.mjs')).runDailyCandidateWindowCheck;
  }
  if (['core-share-live', 'core-share-reopen'].includes(phase)) {
    return async () => (await import('./verify-core-share-window.mjs')).runCoreShareWindowCheck;
  }
  if (['core-turn-submit', 'core-turn-reopen'].includes(phase)) {
    return async () => (await import('./verify-core-turn-window.mjs')).runCoreTurnWindowCheck;
  }
  if (phase.startsWith('recall-lab')) {
    return async () => (await import('./verify-recall-window.mjs')).runRecallWindowCheck;
  }
  return async () => (await import('./verify-window.mjs')).runWindowCheck;
}

function resolveVerificationConfig(argv, env, appRoot) {
  const customDriver = readFlag(argv, '--verify-driver=');
  if (env.COHABIT_TRIAL_TEST === '1') {
    return {
      edition: 'conest-friend-trial',
      loadDriver: async () => (await import('./verify-friend-trial.mjs')).verifyWindow,
    };
  }
  if (env.CONEST_REVIEW_VERIFY === '1') {
    const fileName = customDriver || 'verify-review-window.mjs';
    const stagedTools = path.resolve(appRoot, '..', 'tools');
    const targetFile = fs.existsSync(path.join(stagedTools, fileName))
      ? resolveSafeDriverFile(stagedTools, fileName)
      : resolveSafeDriverFile(toolsDir, fileName);
    return {
      edition: null,
      loadDriver: () => import(pathToFileURL(targetFile).href),
    };
  }
  const checkPhase = readFlag(argv, '--integration-check=');
  if (checkPhase) {
    return {
      edition: null,
      loadDriver: buildIntegrationLoader(checkPhase),
    };
  }
  return {edition: null, loadDriver: null};
}

const rawArgv = process.argv;
const customAppRoot = readFlag(rawArgv, '--app-root=');
const appRoot = customAppRoot ? path.resolve(customAppRoot) : defaultAppRoot;
const forwardedArgv = rawArgv.filter(
  arg => typeof arg !== 'string' || (!arg.startsWith('--app-root=') && !arg.startsWith('--verify-driver='))
);
const {edition, loadDriver} = resolveVerificationConfig(rawArgv, process.env, appRoot);

if (!customAppRoot || path.resolve(appRoot) === defaultAppRoot) {
  void startDesktopHost({appRoot, argv: forwardedArgv, env: process.env, edition, loadDriver});
} else {
  const targetMain = path.join(appRoot, 'desktop', 'main.mjs');
  void import(pathToFileURL(targetMain).href).then(mod =>
    mod.startDesktopHost({appRoot, argv: forwardedArgv, env: process.env, edition, loadDriver})
  );
}
