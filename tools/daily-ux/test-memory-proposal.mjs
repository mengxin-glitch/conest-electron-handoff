import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const self = fileURLToPath(import.meta.url);
const stage = process.env.CONEST_PROPOSAL_STAGE;

if (!stage) {
  // 首次运行时把发行包解出来，再以独立进程跑用例，避免原生库占用。
  const root = path.resolve(path.dirname(self), '../..');
  const edition = path.resolve(process.argv[2] ?? path.join(root, 'release', 'daily-ux-0.26.1-lamplight.5'));
  const extract = path.join(os.tmpdir(), 'proposal-stage-' + Date.now());
  fs.mkdirSync(extract, {recursive: true});
  const loader = `
const path=require('node:path');const {pathToFileURL}=require('node:url');
(async()=>{
  const asar=await import(pathToFileURL(path.join(${JSON.stringify(path.join(os.homedir(), 'Documents', 'ChatGPT', '猫之茗bug', 'cohabit-studio', 'node_modules/@electron/asar/lib/asar.js'))})).href);
  asar.extractAll(path.join(${JSON.stringify(edition)}, 'resources', 'app.asar'), ${JSON.stringify(extract)});
})();`;
  const loaded = spawnSync(process.execPath, ['--no-warnings', '-e', loader], {stdio: 'inherit', windowsHide: true, timeout: 60000});
  assert.equal(loaded.status, 0, '解包失败');
  const run = spawnSync(process.execPath, ['--no-warnings', self], {
    env: {...process.env, CONEST_PROPOSAL_STAGE: extract}, stdio: 'inherit', windowsHide: true, timeout: 90000,
  });
  fs.rmSync(extract, {recursive: true, force: true, maxRetries: 4});
  process.exit(run.status ?? 1);
} else {
  const proposal = await import(pathToFileURL(path.join(stage, 'core/memory-proposal.mjs')).href);
  const evidence = await import(pathToFileURL(path.join(stage, 'core/memory-candidate-evidence.mjs')).href);
  const store = await import(pathToFileURL(path.join(stage, 'core/memory-store.mjs')).href);

  // 一个最小的 settings 存储，用来驱动频率与授权判断。
  function fakeStore(seed = {}) {
    const rows = new Map(Object.entries(seed));
    return {
      rows,
      setting(key, fallback = null) { return rows.has(key) ? rows.get(key) : fallback; },
      setSetting(key, value) { rows.set(key, value); },
    };
  }

  test('证据链接受策略采纳，但仍拒绝未知身份', () => {
    assert.deepEqual(evidence.ACCEPTING_ACTORS, ['human:local-owner', 'system:risk-policy']);
    assert.equal(evidence.ACCEPTING_ACTORS.includes('human:local-owner'), true);
    assert.equal(evidence.ACCEPTING_ACTORS.includes('system:risk-policy'), true);
    for (const bad of ['system:auto', 'role:x', '', null, undefined, 'SYSTEM:RISK-POLICY']) {
      assert.equal(evidence.ACCEPTING_ACTORS.includes(bad), false, '应拒绝：' + String(bad));
    }
  });

  test('只有显式勾选才优先，其余交给设置', () => {
    const s = fakeStore({'memory.proposal.v1:r': {mode: 'manual', everyN: 8, autoAccept: false}});
    assert.equal(proposal.shouldOffer(s, 'r', {explicit: true}), true);
    assert.equal(proposal.shouldOffer(s, 'r', {explicit: false}), false);
    assert.equal(proposal.shouldOffer(s, 'r', {}), false);
  });

  test('自动模式按间隔给机会，间隔到点才触发', () => {
    const settings = {mode: 'auto', everyN: 4, autoAccept: false};
    for (const [turns, want] of [[0, false], [1, false], [2, false], [3, true], [9, true]]) {
      const s = fakeStore({'memory.proposal.v1:r': settings, 'memory.proposal.clock.v1:r': {turns}});
      assert.equal(proposal.shouldOffer(s, 'r', {}), want, '轮数 ' + turns);
    }
  });

  test('损坏的设置不会被当成自动模式', () => {
    for (const bad of ['oops', {mode: 'wild'}, {mode: 'auto', everyN: 1}, {mode: 'auto', everyN: 999}, {mode: 'auto', everyN: 8, autoAccept: 'yes'}]) {
      const s = fakeStore({'memory.proposal.v1:r': bad, 'memory.proposal.clock.v1:r': {turns: 99}});
      assert.equal(proposal.shouldOffer(s, 'r', {}), false, '应安全回落到手动：' + JSON.stringify(bad));
    }
  });

  test('计数：提议清零，未提议累加，且不会溢出', () => {
    const s = fakeStore({'memory.proposal.clock.v1:r': {turns: 7}});
    proposal.noteTurn(s, 'r', {offered: true});
    assert.equal(s.setting('memory.proposal.clock.v1:r').turns, 0);
    for (let i = 0; i < 3; i++) proposal.noteTurn(s, 'r', {offered: false});
    assert.equal(s.setting('memory.proposal.clock.v1:r').turns, 3);
    s.setSetting('memory.proposal.clock.v1:r', {turns: 99999});
    proposal.noteTurn(s, 'r', {offered: false});
    assert.equal(s.setting('memory.proposal.clock.v1:r').turns, 100000);
  });

  test('自动采纳只对角色自己的选择且低温开放', () => {
    const on = fakeStore({'memory.proposal.v1:r': {mode: 'auto', everyN: 4, autoAccept: true}});
    assert.equal(proposal.autoAcceptAllowed(on, 'r', {format: 2, temperature: 0.7}), true);
    assert.equal(proposal.autoAcceptAllowed(on, 'r', {format: 2, temperature: 0.85}), true);
    assert.equal(proposal.autoAcceptAllowed(on, 'r', {format: 2, temperature: 0.9}), false);
    assert.equal(proposal.autoAcceptAllowed(on, 'r', {format: 1, temperature: 0.7}), false);
    assert.equal(proposal.autoAcceptAllowed(on, 'r', {format: 2, temperature: Number.NaN}), false);
    const off = fakeStore({'memory.proposal.v1:r': {mode: 'auto', everyN: 4, autoAccept: false}});
    assert.equal(proposal.autoAcceptAllowed(off, 'r', {format: 2, temperature: 0.7}), false);
  });

  test('设置规范化拒绝越界与未知字段', () => {
    assert.deepEqual(proposal.normalizeProposalSettings(undefined, {allowEmpty: true}), {mode: 'manual', everyN: 8, autoAccept: false});
    assert.deepEqual(proposal.normalizeProposalSettings({mode: 'auto', everyN: 12, autoAccept: true}), {mode: 'auto', everyN: 12, autoAccept: true});
    assert.throws(() => proposal.normalizeProposalSettings({mode: 'manual', extra: 1}), /未知字段/);
    assert.throws(() => proposal.normalizeProposalSettings({mode: 'wild'}), /无效/);
    assert.throws(() => proposal.normalizeProposalSettings({everyN: 1}), /2 至 100/);
    assert.throws(() => proposal.normalizeProposalSettings({everyN: 101}), /2 至 100/);
    assert.throws(() => proposal.normalizeProposalSettings({autoAccept: 'yes'}), /自动采纳/);
  });
}
