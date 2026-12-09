import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {CUP_STATEMENT, FIRST_DRAFT_INPUT, PROFILE_ROOT} from '../app/trial/session.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const statement = '试玩示例 · 虚构资料：' + CUP_STATEMENT + '。';
const libraryFile = root => path.join(root, PROFILE_ROOT, 'profile', 'library', 'life.sqlite');
const digest = body => createHash('sha256').update(body, 'utf8').digest('hex');
function counts(root) {
  const db = new DatabaseSync(libraryFile(root), {readOnly: true});
  const count = sql => db.prepare(sql).get().n;
  try { return {
    users: count("SELECT count(*) n FROM messages WHERE speaker='user' AND source='desktop'"),
    messages: count('SELECT count(*) n FROM messages'), memories: count('SELECT count(*) n FROM memories'),
    drafts: count("SELECT count(*) n FROM messages WHERE source='story-draft'"),
    work: count("SELECT count(*) n FROM settings WHERE key LIKE 'story.work.v1:%'"),
    requests: count('SELECT count(*) n FROM model_requests'), accounts: count('SELECT count(*) n FROM accounts')
  }; } finally { db.close(); }
}

// Fixed source-only verifier, imported by the trial entry in its isolated test mode.
export async function verifyWindow({window, root}) {
  const phase = process.env.COHABIT_TRIAL_TEST_PHASE;
  const checks = {};
  const run = (fn, ...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const checkFile = path.join(root, phase === 'fresh' ? 'window-fresh.json' : 'window-reopen.json');
  const call = (action, args) => run((name, values) => window.conest.invoke(name, values), action, args ?? {});
  const invoke = async (action, args) => {
    const result = await call(action, args);
    assert.equal(result.ok, true);
    return result.value;
  };
  const home = () => invoke('home');
  async function wait(fn) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const result = await fn();
      if (result) return result;
      await pause(80);
    }
    throw Error('Fixture condition did not settle');
  }
  const click = selector => run(s => {
    const element = document.querySelector(s);
    if (!element || element.disabled || !element.getClientRects().length) return false;
    element.click();
    return true;
  }, selector);
  const uiCount = id => run(s => Number(document.querySelector(s)?.textContent), id);
  const composerText = () => run(() => document.querySelector('[data-chat-input]')?.value);
  const sent = () => wait(() => click('[data-chat-send]'));
  let step = 'window_ready';
  let draftHash;
  try {
    assert.ok(['fresh', 'reopen'].includes(phase));
    await wait(() => run(() => document.querySelector('#connection-state')?.dataset.state === 'ready'));
    const health = await invoke('health');
    assert.equal(health.offline, true);
    assert.equal(health.withdrawals, 'active');
    assert.equal(health.schemaVersion, 12);
    checks.windowReady = true;
    step = 'protocol_assets_and_isolation';
    await wait(() => run(() => Array.from(document.querySelectorAll('img')).length >= 2 &&
      Array.from(document.querySelectorAll('img')).every(img => img.complete && img.naturalWidth > 0)));
    assert.equal((await call('snapshot')).code, 'TRIAL_COMMAND');
    assert.equal((await call('home', {roleId: 'outside'})).code, 'TRIAL_ARGUMENTS');
    assert.equal(await run(() => typeof require === 'undefined' && typeof process === 'undefined' && location.protocol === 'cohabit-trial:'), true);
    assert.equal(await run(() => fetch('https://friend-trial.invalid/blocked').then(() => false, () => true)), true);
    checks.whaleAndRoomLoaded = true;
    checks.restrictedOfflineWindow = true;

    if (phase === 'fresh') {
      step = 'empty_start';
      assert.deepEqual(counts(root), {users: 0, messages: 0, memories: 0, drafts: 0, work: 0, requests: 0, accounts: 0});
      assert.equal(await uiCount('#draft-count'), 0);
      assert.equal(await uiCount('#memory-count'), 0);
      checks.initialDatabaseEmpty = true;

      step = 'first_draft_requires_send';
      await wait(() => click('[data-sample-write]'));
      assert.equal(await composerText(), FIRST_DRAFT_INPUT);
      assert.equal(counts(root).users, 0);
      assert.equal(counts(root).work, 0);
      await sent();
      await wait(async () => (await uiCount('#draft-count')) === 1);
      assert.equal((await home()).messages.some(message => message.speaker === 'user' && message.text === FIRST_DRAFT_INPUT), true);
      checks.firstRealLetterSavedDraft = true;

      step = 'next_draft';
      await wait(() => click('[data-sample-write]'));
      if ((await composerText())?.trim()) await sent();
      await wait(async () => (await uiCount('#draft-count')) === 2);
      const after = await home();
      assert.deepEqual(after.story.drafts.map(item => item.number), [2, 1]);
      const draft = await invoke('draft.read', {taskId: after.story.drafts[0].taskId});
      assert.equal(draft.number, 2);
      assert.match(draft.text, /第2稿/u);
      assert.ok(draft.text.length > 120);
      assert.notEqual(draft.text, await invoke('draft.read', {taskId: after.story.drafts[1].taskId}).then(first => first.text));
      draftHash = digest(draft.text);
      checks.continuedDraftTwo = true;

      step = 'remember_guest_statement';
      await wait(() => click('[data-sample-recall]'));
      await wait(async () => (await home()).messages.some(message => message.speaker === 'assistant' && /没有能核对/u.test(message.text)));
      assert.equal(await uiCount('#memory-count'), 0);
      const startingCount = counts(root).users;
      await wait(() => click('[data-sample-memory]'));
      assert.match(await composerText(), /试玩示例 · 虚构资料/u);
      assert.equal(counts(root).users, startingCount);
      await run(text => {
        const box = document.querySelector('[data-chat-input]');
        box.value = text;
        box.dispatchEvent(new Event('input', {bubbles: true}));
      }, statement);
      await sent();
      const sourceInput = await wait(async () => (await home()).messages.find(message => message.speaker === 'user' && message.text === statement));
      await wait(() => click(`[data-remember-message="${sourceInput.id}"]`));
      await wait(async () => (await uiCount('#memory-count')) === 1);
      await wait(() => click('#memory-list summary'));
      await wait(() => click('[data-memory-source]'));
      await wait(() => run(text => document.querySelector('#detail-overlay')?.open && document.querySelector('.source-quote')?.textContent === text, statement));
      const memory = (await home()).memories[0];
      const proof = await invoke('memory.source', {memoryId: memory.id});
      assert.equal(proof.sourceText, statement);
      assert.equal(proof.messageId, sourceInput.id);
      assert.equal(proof.version, 1);
      await click('[data-overlay-close]');
      await wait(() => click('[data-sample-recall]'));
      await wait(async () => (await home()).messages.some(message => message.speaker === 'assistant' && /虚构练习.+蓝色保温杯/u.test(message.text)));
      checks.rememberedOriginalSource = true;
      checks.recallUsesGuestSource = true;
    } else {
      step = 'persistent_draft_and_source';
      await wait(async () => (await uiCount('#draft-count')) === 2 && (await uiCount('#memory-count')) === 1);
      const view = await home();
      await wait(() => click(`[data-draft-open="${view.story.drafts[0].taskId}"]`));
      const body = await wait(() => run(() => document.querySelector('.draft-body')?.textContent));
      draftHash = digest(body);
      const prior = JSON.parse(fs.readFileSync(path.join(root, 'window-fresh.json'), 'utf8'));
      assert.equal(prior.draftSha256, draftHash);
      assert.deepEqual(prior.counts, counts(root));
      assert.equal((await invoke('memory.source', {memoryId: view.memories[0].id})).sourceText, statement);
      checks.secondDraftUnchanged = true;
      checks.historyAndMemoryUnchanged = true;
    }
    fs.writeFileSync(checkFile, JSON.stringify({ok: true, checks, counts: counts(root), draftSha256: draftHash}) + '\n', {flag: 'wx'});
  } catch {
    fs.writeFileSync(checkFile, JSON.stringify({ok: false, step, checks}) + '\n', {flag: 'wx'});
    throw Error('TRIAL_WINDOW_CHECK');
  }
}

function cli() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cohabit-friend-trial-test-'));
  const [, , electronArg = path.join(repo, 'runtime', 'CohabitStudio.exe'), pythonArg] = process.argv;
  const electron = path.resolve(electronArg);
  let step = 'electron_executable';
  try {
    assert.ok(fs.statSync(electron).isFile());
    const results = {};
    for (const phase of ['fresh', 'reopen']) {
      step = `electron_${phase}`;
      const env = {...process.env, COHABIT_TRIAL_TEST: '1', COHABIT_TRIAL_TEST_ROOT: root, COHABIT_TRIAL_TEST_PHASE: phase,
        COHABIT_DATA_DIR: path.join(root, 'legacy-do-not-open'), LOCALAPPDATA: root, APPDATA: root};
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      const result = spawnSync(electron, [path.join(repo, 'tools', 'run-host-verify.mjs')], {cwd: root, env, timeout: 45000, windowsHide: true, encoding: 'utf8'});
      const reportFile = path.join(root, `window-${phase}.json`);
      if (!fs.existsSync(reportFile)) {
        const details = /"error":"(TRIAL_[A-Z_]+)"/u.exec(result.stderr || '');
        step += ':' + (details?.[1] || (result.error?.code === 'ETIMEDOUT' ? 'timeout' : 'missing_result'));
        throw Error('No window report');
      }
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      if (!report.ok) { step += ':' + report.step; throw Error('Window check did not pass'); }
      assert.equal(result.status, 0);
      results[phase] = report;
    }
    step = 'legacy_path_untouched';
    assert.equal(fs.existsSync(path.join(root, 'legacy-do-not-open')), false);
    step = 'independent_sqlite_check';
    const python = pythonArg || (process.platform === 'win32' ? 'py' : 'python3');
    const args = pythonArg || process.platform !== 'win32' ? [] : ['-3'];
    const sqlite = spawnSync(python, [...args, path.join(repo, 'tools', 'check-friend-trial.py'), root],
      {cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true});
    assert.equal(sqlite.status, 0);
    const db = JSON.parse(sqlite.stdout);
    assert.equal(db.ok, true);
    assert.equal(db.draftSha256, results.reopen.draftSha256);
    console.log(JSON.stringify({ok: true, ...results, sqlite: db}, null, 2));
  } catch {
    console.error(JSON.stringify({ok: false, step}));
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 8, retryDelay: 250}); }
    catch { console.error(JSON.stringify({ok: false, step: 'temporary_cleanup'})); process.exitCode = 1; }
  }
}

if (!process.versions.electron && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cli();
