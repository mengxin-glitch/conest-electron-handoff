import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {makeTestTempDir} from '../app/test/test-temp.mjs';
import {turnCases, turnMarker} from './verify-desktop-turns.mjs';

const tools = fileURLToPath(new URL('./', import.meta.url));
const launcher = path.join(tools, 'run-host-verify.mjs');
const windowDriver = 'verify-desktop-window.mjs';
const turnDriver = 'verify-desktop-turns.mjs';

function copyNativeResources(source, target) {
  if (!fs.existsSync(source)) return;
  for (const entry of fs.readdirSync(source, {recursive: true, withFileTypes: true})) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), `打包的原生资源须为普通文件：${entry.name}`);
    const original = path.join(entry.parentPath, entry.name);
    const copy = path.join(target, path.relative(source, original));
    fs.mkdirSync(path.dirname(copy), {recursive: true});
    fs.copyFileSync(original, copy);
  }
}

function stageArchive({unpacked, root}) {
  const archive = path.join(root, 'app.asar');
  fs.copyFileSync(path.join(unpacked, 'resources', 'app.asar'), archive);
  copyNativeResources(path.join(unpacked, 'resources', 'app.asar.unpacked'), archive + '.unpacked');
  const stagedTools = path.join(root, 'tools');
  fs.mkdirSync(stagedTools);
  for (const name of [windowDriver, turnDriver, 'verify-review-window.mjs']) {
    fs.copyFileSync(path.join(tools, name), path.join(stagedTools, name));
  }
  return archive;
}

function profileEnvironment(root, name) {
  const profile = path.join(root, 'profiles', 'verify-review', `test-${name}`);
  for (const child of ['backups', 'restores', 'roaming', 'temp'])
    fs.mkdirSync(path.join(profile, child), {recursive: true});
  const env = {
    ...process.env,
    LOCALAPPDATA: profile,
    APPDATA: path.join(profile, 'roaming'),
    TEMP: path.join(profile, 'temp'),
    TMP: path.join(profile, 'temp'),
    CONEST_REVIEW_VERIFY: '1',
    CONEST_UI_MODE: 'web',
  };
  for (const inherited of [
    'CONEST_DAILY_VERIFY',
    'CONEST_CORE_VERIFY',
    'CONEST_ORIGINAL_VERIFY',
    'COHABIT_TRIAL_TEST',
    'CONEST_WEB_DEV_URL',
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
  ]) {
    delete env[inherited];
  }
  return env;
}

async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function runDriver({electron, archive, root}, file, env) {
  const child = spawn(
    electron,
    [launcher, `--app-root=${archive}`, '--conest-profile=standard', `--verify-driver=${file}`],
    {cwd: root, env, stdio: ['ignore', 'pipe', 'inherit']}
  );
  const idleTimeout = setTimeout(() => child.kill(), 60_000);
  let output = '';
  child.stdout.setEncoding('utf8').on('data', text => {
    output += text;
    idleTimeout.refresh();
    process.stdout.write(text);
  });
  try {
    const [code, signal] = await once(child, 'close');
    return {code, signal, output};
  } finally {
    clearTimeout(idleTimeout);
  }
}

export function readTurnPhase({code, signal, output}, {mode, phase, electronVersion}) {
  assert.equal(code, 0, `${mode}/${phase} 的 Electron 退出 ${code ?? signal}。`);
  const markers = output.split(/\r?\n/u).filter(line => line.startsWith(turnMarker + ' '));
  assert.equal(markers.length, 1, `${mode}/${phase} 应返回一份回合证据。`);
  const report = JSON.parse(markers[0].slice(turnMarker.length + 1));
  assert.equal(report.electron, electronVersion);
  assert.equal(report.mode, mode);
  assert.equal(report.phase, phase);
  assert.ok(Number.isSafeInteger(report.pid) && report.pid > 0);
  return report;
}

function verifyReopenedTurn(mode, send, reopened) {
  assert.notEqual(send.pid, reopened.pid, '重开必须启动新的 Windows 进程。');
  assert.equal(send.retainedNumber, true);
  assert.equal(reopened.userMessages, 1);
  assert.equal(reopened.modelRequests, 1);
  assert.equal(reopened.reusedNumber, true);
  if (mode === 'reselect-image' || mode === 'cancel-image') {
    assert.equal(send.userMessages, 0);
    assert.equal(send.modelRequests, 0);
    assert.equal(reopened.attachmentChoice, mode === 'reselect-image' ? 'reselect' : 'cancel');
  } else {
    assert.equal(send.userMessages, 1);
    assert.equal(send.modelRequests, 1);
    assert.equal(reopened.replyState, 'unknown');
    assert.equal(reopened.reopenedModelCalls, 0);
  }
}

async function verifyTurnRecovery(context) {
  const scenarios = {};
  for (const mode of turnCases) {
    const env = profileEnvironment(context.root, `turn-${mode}`);
    env.CONEST_VERIFY_TURN_CASE = mode;
    const run = async phase => {
      env.CONEST_VERIFY_TURN_PHASE = phase;
      const result = await runDriver(context, turnDriver, env);
      return readTurnPhase(result, {mode, phase, electronVersion: context.electronVersion});
    };
    try {
      const send = await run('send');
      const reopened = await run('reopen');
      verifyReopenedTurn(mode, send, reopened);
      scenarios[mode] = {send, reopened};
    } catch (error) {
      return {ok: false, scenarios, error: `${mode}：${error.message}`};
    }
  }
  return {ok: true, scenarios};
}

export async function verifyUnpackedDirectory(windowDriverResult) {
  assert.equal(process.platform, 'win32', '此命令验收 Windows 桌面。');
  const {values, positionals} = parseArgs({
    options: {report: {type: 'string'}},
    allowPositionals: true,
  });
  assert.ok(positionals.length <= 1, '请提供一个解包目录。');
  const requireApp = createRequire(new URL('../app/package.json', import.meta.url));
  const electron = requireApp('electron');
  const {version: electronVersion} = requireApp('electron/package.json');
  const unpacked = path.resolve(positionals[0] ?? path.join(tools, '../release/electron-builder/win-unpacked'));
  const executable = path.join(unpacked, 'CoNest.exe');
  assert.ok(fs.statSync(executable).isFile());
  const root = makeTestTempDir('conest-windows-smoke-');
  const archive = stageArchive({unpacked, root});
  const [executableSha256, appArchiveSha256] = await Promise.all([fileDigest(executable), fileDigest(archive)]);
  const context = {electron, electronVersion, root, archive};
  const windowResult = await runDriver(context, windowDriver, profileEnvironment(root, 'standalone'))
    .then(result => windowDriverResult({...result, electronVersion}))
    .catch(error => ({ok: false, error: error.message}));
  const turnRecovery = windowResult.ok ? await verifyTurnRecovery(context) : null;
  const report = {
    testData: 'synthetic',
    launchMode: 'repository-electron-with-candidate-app-archive',
    executableSha256,
    appArchiveSha256,
    ...windowResult,
    ok: windowResult.ok && turnRecovery?.ok === true,
    turnRecovery,
  };
  if (values.report)
    fs.writeFileSync(path.resolve(values.report), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  assert.ok(
    report.ok,
    turnRecovery?.error ?? report.error ?? `Windows 实窗未通过，Electron 退出 ${report.exitCode ?? report.signal}。`
  );
}
