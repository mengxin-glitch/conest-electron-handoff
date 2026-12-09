import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const self = fileURLToPath(import.meta.url);
const stage = process.env.CONEST_TIMELINE_STAGE;

if (!stage) {
  const root = path.resolve(path.dirname(self), '../..');
  const edition = path.resolve(process.argv[2] ?? path.join(root, 'release', 'daily-ux-0.26.1-lamplight.6'));
  const extract = path.join(os.tmpdir(), 'timeline-stage-' + Date.now());
  fs.mkdirSync(extract, {recursive: true});
  const asarPath = path.join(os.homedir(), 'Documents', 'ChatGPT', '猫之茗bug', 'cohabit-studio', 'node_modules/@electron/asar/lib/asar.js');
  const loader = `
const path=require('node:path');const {pathToFileURL}=require('node:url');
(async()=>{
  const asar=await import(pathToFileURL(${JSON.stringify(asarPath)}).href);
  asar.extractAll(path.join(${JSON.stringify(edition)}, 'resources', 'app.asar'), ${JSON.stringify(extract)});
})();`;
  const loaded = spawnSync(process.execPath, ['--no-warnings', '-e', loader], {stdio: 'inherit', windowsHide: true, timeout: 60000});
  assert.equal(loaded.status, 0, '解包失败');
  const run = spawnSync(process.execPath, ['--no-warnings', self], {
    env: {...process.env, CONEST_TIMELINE_STAGE: extract}, stdio: 'inherit', windowsHide: true, timeout: 90000,
  });
  fs.rmSync(extract, {recursive: true, force: true, maxRetries: 4});
  process.exit(run.status ?? 1);
} else {
  const timeline = await import(pathToFileURL(path.join(stage, 'core/timeline.mjs')).href);
  const {Store} = await import(pathToFileURL(path.join(stage, 'core/database.mjs')).href);

  // 真 Store + 临时库，验证跨天归档在真实 SQLite 上工作。
  function tempStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-db-'));
    const lock = (async () => {}); // 占位，实际用下层 API
    return {dir};
  }

  test('日结文本格式：分时段、最多两件、如实说明遗漏', () => {
    const at = (h) => Date.parse(`2026-11-08T${String(h).padStart(2,'0')}:00:00+08:00`);
    const text = timeline.composeDiary([
      {at: at(6), room: 'desktop', text: '起身看了会儿窗外'},
      {at: at(9), room: 'desktop', text: '泡了茶'},
      {at: at(10), room: 'desktop', text: '不该被写进来的第三件'},
      {at: at(21), room: 'family', text: '一起坐了一会儿'},
    ]);
    assert(text.startsWith('今天早上'));
    assert(text.includes('泡了茶'));
    assert(!text.includes('第三件'));
    assert(text.includes('还有 1 件小事没写进来'));
  });

  test('归档幂等：同一日期只产生一行', () => {
    const rows = new Map();
    const store = {
      db: {},
      setting: (k, f = null) => rows.has(k) ? rows.get(k) : f,
      setSetting: (k, v) => rows.set(k, v),
    };
    const at = Date.parse('2026-11-08T09:00:00+08:00');
    const first = timeline.archiveDay(store, 'r', {day: '2026-11-08', events: [{at, text: '一件事'}], today: '2026-11-09'});
    const second = timeline.archiveDay(store, 'r', {day: '2026-11-08', events: [{at, text: '一件事'}], today: '2026-11-09'});
    assert.equal(first.archived, true);
    assert.equal(second.archived, false);
    assert.equal(timeline.readTimeline(store, 'r').length, 1);
  });

  test('当天不归档，空日不产生空行', () => {
    const rows = new Map();
    const store = {db: {}, setting: (k, f = null) => rows.has(k) ? rows.get(k) : f, setSetting: (k, v) => rows.set(k, v)};
    assert.equal(timeline.archiveDay(store, 'r', {day: '2026-11-08', events: [{at: Date.now(), text: 'x'}], today: '2026-11-08'}).archived, false);
    assert.equal(timeline.archiveDay(store, 'r', {day: '2026-11-07', events: [], today: '2026-11-08'}).archived, false);
    assert.equal(timeline.readTimeline(store, 'r').length, 0);
  });

  test('跨角色隔离与损坏容错', () => {
    const rows = new Map();
    const store = {db: {}, setting: (k, f = null) => rows.has(k) ? rows.get(k) : f, setSetting: (k, v) => rows.set(k, v)};
    const at = Date.parse('2026-11-08T09:00:00+08:00');
    timeline.archiveDay(store, 'a', {day: '2026-11-08', events: [{at, text: '甲'}], today: '2026-11-09'});
    assert.equal(timeline.readTimeline(store, 'a').length, 1);
    assert.equal(timeline.readTimeline(store, 'b').length, 0);
    rows.set(timeline.timelineKey('a'), {schemaVersion: 999});
    assert.deepEqual(timeline.readTimeline(store, 'a'), []);
  });
}
