import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {Studio} from '../core/service.mjs';
import {createHomeAway, readHomeAwayArchive} from '../core/home-away.mjs';
import {createBackup, restoreBackup} from '../core/backup.mjs';
import {IntegrationState, INTEGRATION_STATE_KEY} from '../desktop/integration-state.mjs';
import {fakeVault} from './fake-vault.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const KEY = 'home.away.v1';
const DAY = 86_400_000;
const local = value => Date.parse(`${value}+08:00`);
const iso = time => new Date(time).toISOString();
const start = local('2026-11-20T08:00:00');

function open(directory, clock, model) {
  const calls = {model: 0, connector: 0};
  const vault = fakeVault();
  const studio = new Studio({directory, vault, now: () => clock.wall,
    model: async (...args) => {
      calls.model++;
      assert.ok(model, 'Unexpected model call from home-away');
      return model(...args);
    },
    connectorFactory: () => { calls.connector++; assert.fail('Unexpected QQ connector'); }});
  vault.bind(studio.db);
  return {studio, calls, close() { studio.shutdown(); studio.db.close(); }};
}

function fixture(t, {wall = start, setup = true, room, model} = {}) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-home-away-'));
  const directory = path.join(root, 'library');
  const clock = {wall, mono: 1000};
  let instance, away, integration;
  function rebind() {
    integration = new IntegrationState(instance.studio);
    away = createHomeAway(instance.studio, {now: () => clock.wall, monotonic: () => clock.mono,
      roomFor: typeof room === 'string' ? () => room : () => integration.view()});
  }
  t.after(() => { instance?.close(); fs.rmSync(root, {recursive: true, force: true}); });
  instance = open(directory, clock, model);
  if (setup) instance.studio.family.ensure();
  rebind();
  return {clock, root, directory, close() { instance.close(); },
    reopen() { instance.close(); instance = open(directory, clock, model); clock.mono = 0; rebind(); },
    get studio() { return instance.studio; }, get db() { return instance.studio.db.db; },
    get away() { return away; }, get calls() { return instance.calls; }, get integration() { return integration; },
    get home() { return instance.studio.family.record(); },
    get fish() { return this.home.members.find(member => member.key === 'fish').id; },
    at(nextWall, monoAdvance = Math.max(0, nextWall - clock.wall)) { clock.wall = nextWall; clock.mono += monoAdvance; },
    raw() { return this.db.prepare('SELECT value FROM settings WHERE key=?').get(KEY)?.value; },
    leave() { return away.leave({expectedRevision: away.status().revision}).active; },
  };
}

function snapshot(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  return Object.fromEntries(tables.map(({name}) => {
    assert.match(name, /^\w+$/);
    const rows = name === 'settings' ? db.prepare('SELECT * FROM settings WHERE key<>?').all(KEY) : db.prepare(`SELECT * FROM "${name}"`).all();
    return [name, rows.map(row => JSON.stringify(row)).sort()];
  }));
}

test('three days closed in the same SQLite library yield nine ordered supplements, exactly once', t => {
  const first = local('2026-11-20T08:30:00');
  const f = fixture(t, {wall: first});
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version, 12);
  const {id} = f.leave();
  assert.equal(f.away.read({visitId: id}).events.length, 0);
  f.close();
  f.at(first + 3 * DAY);
  f.reopen();
  const before = f.raw();
  assert.equal(f.away.status().active.catchupCount, 0);
  assert.deepEqual(readHomeAwayArchive(f.db), {recent: [], latest: null});
  assert.equal(f.raw(), before, 'status, read and archive must not advance the cursor');
  assert.equal(f.away.tick(), true);
  const view = f.away.read({visitId: id});
  assert.equal(view.days, 3);
  assert.equal(view.elapsedMinutes, 3 * 24 * 60);
  assert.equal(view.liveCount, 0);
  assert.equal(view.catchupCount, 9);
  assert.equal(view.events[0].slot, '2026-11-20T14:30');
  assert.equal(view.events.at(-1).slot, '2026-11-23T08:30');
  assert.equal(view.events.at(-1).at, iso(first + 3 * DAY));
  assert.ok(view.events.every(event => event.source === 'catchup' && event.filledAt === iso(first + 3 * DAY)));
  assert.ok(view.events.some(event => event.filledAt !== event.at));
  assert.equal(new Set(view.events.map(event => event.id)).size, 9);
  assert.ok(view.events[1].title.startsWith('晚间'));
  const reading = view.events.filter(event => event.slot.endsWith('14:30'));
  assert.ok(reading.every(event => event.title.includes(view.bookmark.title) && event.text.includes(`《${view.bookmark.title}》`)));
  assert.match(reading.at(-1).text, new RegExp(`读到第 ${view.bookmark.page} 页`));
  assert.match(view.bookmark.text, new RegExp(`第 ${view.bookmark.page} 页`));
  assert.equal(f.away.tick(), false);
  f.reopen();
  assert.equal(f.away.tick(), false);
  assert.deepEqual(f.away.read({visitId: id}), view);
  const archived = f.away.returnHome({visitId: id});
  assert.equal(archived.active, null);
  assert.equal(archived.recent[0].endedAt, iso(first + 3 * DAY));
  assert.deepEqual(readHomeAwayArchive(f.studio.db).latest, f.away.read({visitId: id}));
});

test('a fresh Node process never inherits an adjacent-looking heartbeat from the old process', t => {
  const slot = local('2026-11-20T08:30:00');
  const f = fixture(t, {wall: slot - 40_000});
  const {id} = f.leave();
  f.at(slot - 15_000);
  assert.equal(f.away.tick(), false);
  const oldMono = f.clock.mono;
  f.close();
  const script = `
    import assert from 'node:assert/strict';
    import ${JSON.stringify(new URL('../core/features/index.mjs', import.meta.url).href)};
    import {Studio} from ${JSON.stringify(new URL('../core/service.mjs', import.meta.url).href)};
    import {createHomeAway} from ${JSON.stringify(new URL('../core/home-away.mjs', import.meta.url).href)};
    const [directory, wall, mono, visitId] = process.argv.slice(1);
    const unexpected = () => assert.fail('Unexpected external execution');
    const studio = new Studio({directory, vault: {}, model: unexpected, connectorFactory: unexpected});
    try {
      const away = createHomeAway(studio, {now: () => Number(wall), monotonic: () => Number(mono)});
      assert.equal(away.tick(), true);
      assert.equal(away.read({visitId}).events[0].source, 'catchup');
    } finally { studio.shutdown(); studio.db.close(); }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script, f.directory,
    String(slot + 15_000), String(oldMono + 30_000), id], {stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, timeout: 20_000});
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  f.at(slot + 15_000);
  f.reopen();
  assert.deepEqual(f.away.read({visitId: id}).events.map(event => event.source), ['catchup']);
  assert.equal(f.away.tick(), false);
});

test('only adjacent aligned ticks are live; long gaps, drift, suspend notices and Return are supplements', t => {
  const f = fixture(t, {wall: local('2026-11-20T08:29:20'), room: '女儿房'});
  const {id} = f.leave();
  f.at(local('2026-11-20T08:29:40'));
  assert.equal(f.away.tick(), false, 'cursor-only writes are not visible changes');
  f.at(local('2026-11-20T08:30:10'));
  assert.equal(f.away.tick(), true);
  f.at(local('2026-11-20T14:30:10'));
  assert.equal(f.away.tick(), true, 'matching clocks across six hours are still not live');
  f.at(local('2026-11-20T20:59:50'));
  f.away.tick();
  f.at(local('2026-11-20T21:00:20'), 1000);
  assert.equal(f.away.tick(), true, 'wall clock lurch during an adjacent poll');
  f.at(local('2026-11-21T08:29:50'));
  f.away.tick();
  const saved = f.raw();
  f.away.interrupt();
  assert.equal(f.raw(), saved);
  f.at(local('2026-11-21T08:30:20'));
  assert.equal(f.away.tick(), true);
  f.at(local('2026-11-21T14:29:50'));
  f.away.tick();
  f.at(local('2026-11-21T14:30:20'), 90_000);
  assert.equal(f.away.tick(), true, 'monotonic elapsed time independently exceeds the limit');
  f.at(local('2026-11-21T20:59:50'));
  f.away.tick();
  f.at(local('2026-11-21T21:00:20'));
  const view = f.away.returnHome({visitId: id});
  assert.equal(view.recent[0].liveCount, 1);
  assert.equal(view.recent[0].catchupCount, 5);
  const {events, bookmark} = f.away.read({visitId: id});
  assert.deepEqual(events.map(event => event.source), ['live', 'catchup', 'catchup', 'catchup', 'catchup', 'catchup']);
  assert.equal(events[0].at, '2026-11-20T00:30:00.000Z');
  assert.equal(events[0].filledAt, '2026-11-20T00:30:10.000Z');
  assert.equal(events[1].room, '女儿房');
  assert.equal(events[2].room, '女儿房');
  assert.match(events[2].title, /休息/);
  assert.ok(bookmark.page >= 4);
});

test('strict input, duplicate and stale requests never start or end another visit or settle its slots', t => {
  const f = fixture(t, {setup: false});
  assert.equal(f.away.status().available, false);
  assert.match(f.away.status().warning, /席位/);
  assert.throws(() => f.away.leave({expectedRevision: 0}), {code: 'HOME_AWAY_BINDING'});
  assert.equal(f.home, null);
  assert.equal(f.raw(), undefined);
  f.studio.family.ensure();
  assert.equal(f.away.status().available, true);
  const initial = f.away.status();
  for (const invalid of [null, {}, {expectedRevision: '0'}, {expectedRevision: -1}, {expectedRevision: NaN},
    {expectedRevision: 0, roleId: f.home.members[0].id}, {expectedRevision: 0, sceneId: f.home.preview}]) {
    assert.throws(() => f.away.leave(invalid), {code: 'HOME_AWAY_ARGUMENTS'});
  }
  const first = f.away.leave({expectedRevision: initial.revision});
  assert.equal(first.active.roleId, f.fish);
  const completedId = first.active.id;
  f.at(local('2026-11-20T09:00:00'));
  const saved = f.raw();
  assert.deepEqual(f.away.leave({expectedRevision: initial.revision}), first);
  assert.deepEqual(f.away.leave({expectedRevision: first.revision}), first);
  assert.deepEqual(f.away.returnHome({visitId: 'not-this-visit'}), first);
  assert.equal(f.away.read({visitId: 'not-this-visit'}), null);
  assert.throws(() => f.away.returnHome({visitId: completedId, endedAt: 0}), {code: 'HOME_AWAY_ARGUMENTS'});
  assert.throws(() => f.away.read({visitId: 'x'.repeat(161)}), {code: 'HOME_AWAY_ARGUMENTS'});
  assert.equal(f.raw(), saved);
  const arrived = f.away.returnHome({visitId: completedId});
  assert.equal(arrived.revision, 2);
  assert.equal(arrived.recent[0].catchupCount, 1);
  assert.deepEqual(f.away.returnHome({visitId: completedId}), arrived);
  assert.deepEqual(f.away.leave({expectedRevision: first.revision}), arrived);
  const second = f.away.leave({expectedRevision: arrived.revision});
  assert.notEqual(second.active.id, completedId);
  f.at(local('2026-11-20T15:00:00'));
  const secondBefore = f.raw();
  assert.deepEqual(f.away.returnHome({visitId: completedId}), second);
  assert.equal(f.raw(), secondBefore);
  assert.throws(() => new Studio({directory: f.directory, vault: {}}), {code: 'EXECUTOR_BUSY'});
});

test('wall-clock rollback freezes the durable cursor across reopen and signals without replaying slots', t => {
  const f = fixture(t);
  const {id} = f.leave();
  f.at(local('2026-11-20T09:00:00'));
  assert.equal(f.away.tick(), true);
  const high = local('2026-11-20T09:00:30');
  f.at(high);
  assert.equal(f.away.tick(), false);
  f.at(local('2026-11-20T08:25:00'), 30_000);
  const before = f.raw();
  assert.equal(f.away.status().clockIssue, true);
  assert.equal(f.away.read({visitId: id}).hadClockIssue, false);
  assert.equal(f.raw(), before);
  assert.equal(f.away.tick(), true);
  assert.equal(f.away.read({visitId: id}).hadClockIssue, true);
  f.reopen();
  f.at(local('2026-11-20T08:35:00'));
  assert.equal(f.away.status().clockIssue, true);
  assert.equal(f.away.tick(), false);
  f.at(high);
  assert.equal(f.away.tick(), true);
  assert.equal(f.away.status().clockIssue, false);
  assert.equal(f.away.read({visitId: id}).events.length, 1);
  const afternoon = local('2026-11-20T14:30:00');
  f.at(afternoon);
  assert.equal(f.away.tick(), true);
  assert.equal(f.away.read({visitId: id}).events.length, 2);
  f.at(local('2026-11-20T07:00:00'), 30_000);
  const view = f.away.returnHome({visitId: id});
  assert.equal(view.active, null);
  assert.equal(view.clockIssue, true);
  assert.equal(view.canLeave, false);
  assert.equal(view.recent[0].endedAt, iso(afternoon));
  assert.equal(view.recent[0].hadClockIssue, true);
  assert.throws(() => f.away.leave({expectedRevision: view.revision}), {code: 'HOME_AWAY_CLOCK'});
  f.at(afternoon);
  assert.equal(f.away.tick(), true);
  assert.equal(f.away.status().canLeave, true);
});

for (const scopeOf of [
  {name: 'platform', get: () => ({type: 'platform', id: 'all'})},
  {name: 'bound role', get: f => ({type: 'role', id: f.fish})},
  {name: 'model family scene', get: f => ({type: 'scene', id: f.home.model})},
]) {
  test(`${scopeOf.name} pause fences its slots, prohibits Leave, and still permits Return and reading`, t => {
    const f = fixture(t);
    const scope = scopeOf.get(f);
    const toggle = paused => {
      f.away.tick();
      paused ? f.studio.stopScope(scope) : f.studio.resumeScope(scope);
      return f.away.tick();
    };
    assert.equal(toggle(true), true);
    assert.equal(f.away.status().paused, true);
    assert.throws(() => f.leave(), {code: 'HOME_AWAY_PAUSED'});
    assert.equal(toggle(false), true);
    const {id} = f.leave();
    f.at(local('2026-11-20T08:20:00'));
    assert.equal(toggle(true), true);
    f.at(local('2026-11-20T08:35:00'));
    assert.equal(f.away.tick(), true);
    assert.equal(f.away.status().active.elapsedMinutes, 35);
    assert.equal(f.away.read({visitId: id}).events.length, 0);
    f.reopen();
    assert.equal(f.away.status().paused, true);
    f.at(local('2026-11-20T15:00:00'));
    assert.equal(toggle(false), true);
    f.at(local('2026-11-20T20:59:50'));
    f.away.tick();
    f.at(local('2026-11-20T21:00:20'));
    assert.equal(f.away.tick(), true);
    assert.deepEqual(f.away.read({visitId: id}).events.map(event => [event.slot, event.source]), [['2026-11-20T21:00', 'live']]);
    assert.equal(toggle(true), true);
    f.at(local('2026-11-21T12:00:00'));
    const home = f.away.returnHome({visitId: id});
    assert.equal(home.paused, true);
    assert.equal(home.active, null);
    assert.equal(home.recent[0].catchupCount, 0);
    assert.equal(f.away.read({visitId: id}).events.length, 1);
  });
}

test('epochs skip unobserved pause/resume, and preview or another role is not the bound execution scope', t => {
  const f = fixture(t);
  f.studio.stopScope({type: 'scene', id: f.home.preview});
  f.studio.stopScope({type: 'role', id: f.home.members[0].id});
  assert.equal(f.away.status().paused, false);
  const {id} = f.leave();
  const scope = {type: 'scene', id: f.home.model};
  f.at(local('2026-11-20T08:15:00'));
  f.studio.stopScope(scope);
  f.at(local('2026-11-20T09:00:00'));
  f.studio.resumeScope(scope);
  assert.equal(f.away.tick(), true, 'delta is only the newly observed elapsed minutes');
  assert.equal(f.away.read({visitId: id}).events.length, 0);
  f.at(local('2026-11-20T15:30:00'));
  assert.equal(f.away.tick(), true);
  assert.deepEqual(f.away.read({visitId: id}).events.map(event => event.slot), ['2026-11-20T14:30']);
});

test('the 14 x 24h window and five most recent visits are bounded; malformed rows remain untouched', t => {
  const f = fixture(t);
  const first = f.leave();
  f.at(start + 14 * DAY);
  assert.equal(f.away.tick(), true);
  let active = f.away.read({visitId: first.id});
  assert.equal(active.events.length, 42);
  assert.equal(active.truncated, false);
  assert.equal(active.events.at(-1).slot, '2026-12-03T21:00');
  f.at(start + 30 * DAY);
  assert.equal(f.away.tick(), true);
  active = f.away.read({visitId: first.id});
  assert.equal(active.events.length, 42);
  assert.equal(active.days, 30);
  assert.equal(active.truncated, true);
  f.away.returnHome({visitId: first.id});
  const expected = [];
  for (let i = 0; i < 6; i++) {
    const {id} = f.leave();
    expected.unshift(id);
    f.at(f.clock.wall + 14 * DAY);
    f.away.returnHome({visitId: id});
  }
  assert.deepEqual(f.away.status().recent.map(visit => visit.id), expected.slice(0, 5));
  assert.equal(f.away.read({visitId: first.id}), null);
  assert.equal(f.away.read({visitId: expected[4]}).events.length, 42);
  assert.ok(Buffer.byteLength(f.raw()) < 48 * 1024);
  const readBefore = f.raw();
  const seed = JSON.parse(readBefore);
  for (const corrupt of ['{', JSON.stringify({...seed, unexpected: true}), JSON.stringify({...seed, revision: 5}),
    JSON.stringify({...seed, recent: [seed.recent[0], ...seed.recent.slice(0, 4)]}),
    JSON.stringify({...seed, recent: [{...seed.recent[0], events: seed.recent[0].events.map(event => ({...event, source: 'remote'}))}, ...seed.recent.slice(1)]}),
    JSON.stringify('字'.repeat(80_000))]) {
    f.db.prepare('UPDATE settings SET value=? WHERE key=?').run(corrupt, KEY);
    assert.equal(f.away.status().available, false);
    assert.match(f.away.status().warning, /格式/);
    assert.equal(f.away.status().canLeave, false);
    assert.equal(f.away.read({visitId: expected[0]}), null);
    assert.deepEqual(readHomeAwayArchive(f.db), {recent: [], latest: null});
    f.away.tick();
    assert.throws(() => f.away.leave({expectedRevision: 0}), {code: 'HOME_AWAY_STATE'});
    assert.throws(() => f.away.returnHome({visitId: expected[0]}), {code: 'HOME_AWAY_STATE'});
    assert.equal(f.raw(), corrupt);
  }
});

test('the bound reader keeps its bookmark through an empty visit and finishes the small book once', t => {
  const f = fixture(t);
  const first = f.leave();
  f.at(local('2026-11-20T14:30:00'));
  f.away.returnHome({visitId: first.id});
  const original = f.away.read({visitId: first.id});
  assert.ok(original.bookmark.page >= 2);
  const short = f.leave();
  f.at(f.clock.wall + 30_000);
  f.away.returnHome({visitId: short.id});
  f.reopen();
  const empty = f.away.read({visitId: short.id});
  assert.deepEqual(empty.events, []);
  assert.deepEqual(empty.bookmark, original.bookmark);
  assert.deepEqual(f.away.read({visitId: first.id}), original);
  const third = f.leave();
  f.at(local('2026-11-21T14:30:00'));
  f.away.tick();
  const continued = f.away.read({visitId: third.id});
  const reading = continued.events.find(event => event.slot.endsWith('14:30'));
  assert.match(reading.text, new RegExp(`翻到第 ${original.bookmark.page + 1} 页`));
  assert.ok(continued.bookmark.page > original.bookmark.page);
  f.away.returnHome({visitId: third.id});
  // Even the minimum progression of 2 pages per reading slot reaches 120.
  for (let i = 0; i < 5; i++) {
    const {id} = f.leave();
    f.at(f.clock.wall + 14 * DAY);
    f.away.returnHome({visitId: id});
  }
  assert.equal(readHomeAwayArchive(f.db).latest.bookmark.page, 120);
  const finished = f.leave();
  f.at(f.clock.wall + DAY);
  f.away.tick();
  const reread = f.away.read({visitId: finished.id});
  assert.match(reread.events.find(event => event.slot.endsWith('14:30')).text, /已经读完/);
  assert.match(reread.bookmark.text, /最后一页/);
  assert.equal(reread.bookmark.page, 120);
});

test('only the away key changes; a real restored read-only copy sees completed history with no execution', async t => {
  const proposal = {format: 'conest-story-v1', reply: '合成回复，准备第一稿。', decision: 'continue', reason: '留一段示例。',
    plan: {title: 'PRIVATE_DRAFT_TITLE', steps: ['先定题', '写短稿']}, draft: 'PRIVATE_DRAFT_BODY 合成测试稿。', remember: false};
  const f = fixture(t, {model: () => ({answer: JSON.stringify(proposal), usage: {prompt_tokens: 20, completion_tokens: 40}})});
  const fish = f.fish;
  const other = f.home.members.find(member => member.key === 'mom').id;
  f.integration.move({roleId: fish, location: '女儿房', revision: f.integration.view().revision});
  f.studio.db.addMessage(other, 'desktop', 'user', 'PRIVATE_OTHER_ROLE');
  f.studio.saveMemory({roleId: fish, content: 'PRIVATE_FISH_MEMORY'});
  f.studio.saveMemory({roleId: other, content: 'PRIVATE_OTHER_MEMORY'});
  await f.studio.saveModel({roleId: fish, baseUrl: 'https://example.invalid/v1', model: 'synthetic', authMode: 'none'});
  f.studio.story.start({roleId: fish, allowMemory: false, expectedStoryId: null, expectedVersion: 0});
  await f.studio.chat({roleId: fish, content: 'PRIVATE_FISH_INPUT 请写一个示例。'});
  assert.equal(f.studio.story.view({roleId: fish}).work.draftCount, 1);
  assert.equal(f.calls.model, 1, 'the only model result is the test setup');
  const before = snapshot(f.db);
  const originalRoom = f.studio.db.setting(INTEGRATION_STATE_KEY);
  const {id} = f.leave();
  f.at(local('2026-11-20T14:30:00'));
  assert.equal(f.away.tick(), true);
  assert.equal(f.away.read({visitId: id}).events[1].room, '女儿房');
  const archived = f.away.returnHome({visitId: id});
  assert.equal(archived.recent[0].roleId, fish);
  const next = f.leave();
  f.at(local('2026-11-20T21:00:00'));
  const untouched = f.raw();
  const archive = readHomeAwayArchive(f.db);
  assert.equal(archive.latest.id, id);
  assert.deepEqual(archive.recent.map(visit => visit.id), [id]);
  assert.equal(f.away.status().active.catchupCount, 0);
  assert.deepEqual(f.away.read({visitId: next.id}).events, []);
  assert.equal(f.raw(), untouched);
  assert.deepEqual(f.studio.db.setting(INTEGRATION_STATE_KEY), originalRoom);
  assert.deepEqual(snapshot(f.db), before);
  assert.deepEqual(f.calls, {model: 1, connector: 0});
  assert.doesNotMatch(JSON.stringify(archive), /PRIVATE_/);

  const backup = await createBackup(f.directory, path.join(f.root, 'backup'));
  const restored = await restoreBackup(backup.directory, path.join(f.root, 'restored'));
  const readonly = new DatabaseSync(path.join(restored.directory, 'life.sqlite'), {readOnly: true});
  try {
    assert.deepEqual(readHomeAwayArchive(readonly), archive);
    assert.equal(readonly.prepare('SELECT value FROM settings WHERE key=?').get(KEY).value, untouched);
  } finally { readonly.close(); }
  const copy = open(restored.directory, f.clock);
  try {
    const copyAway = createHomeAway(copy.studio);
    assert.equal(copyAway.status().active, null);
    assert.equal(copyAway.status().available, false);
    assert.equal(copyAway.status().paused, true);
    assert.equal(copyAway.read({visitId: next.id}), null);
    assert.deepEqual(copyAway.read({visitId: id}), archive.latest);
    assert.equal(copyAway.tick(), false);
    assert.throws(() => copyAway.returnHome({visitId: next.id}), {code: 'HOME_AWAY_PROFILE'});
    assert.equal(copy.studio.db.db.prepare('SELECT value FROM settings WHERE key=?').get(KEY).value, untouched);
    assert.deepEqual(copy.calls, {model: 0, connector: 0});
  } finally { copy.close(); }
});
