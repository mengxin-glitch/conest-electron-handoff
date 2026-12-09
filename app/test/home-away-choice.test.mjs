import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {createBackup, restoreBackup} from '../core/backup.mjs';
import {createHomeAway, readHomeAwayArchive} from '../core/home-away.mjs';
import {TABLE_COLUMNS} from '../core/schema.mjs';
import {Studio} from '../core/service.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

const KEY = 'home.away.v1';
const DAY = 86_400_000;
const afternoon = Date.parse('2026-11-22T14:30:00+08:00');
const iso = ms => new Date(ms).toISOString();
const external = () => assert.fail('Simulated home reading attempted an external action');

function fixture(t, {wall = afternoon - DAY, readingChoices = false, shortReading = false} = {}) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-away-choice-'));
  const directory = path.join(root, 'library');
  let mono = 0, studio, away;
  function close() {
    if (studio) { studio.shutdown(); studio.db.close(); studio = null; }
  }
  t.after(() => { close(); fs.rmSync(root, {recursive: true, force: true}); });
  function open(choice = readingChoices) {
    close();
    mono = 0;
    studio = new Studio({directory, now: () => wall, vault: {}, model: external, connectorFactory: external});
    away = createHomeAway(studio, {now: () => wall, monotonic: () => mono, roomFor: () => '客厅', readingChoices: choice, shortReading});
  }
  open();
  studio.family.ensure();
  const leave = () => away.leave({expectedRevision: away.status().revision}).active;
  const visit = id => away.read({visitId: id});
  return {root, directory, leave, visit, open, close,
    get studio() { return studio; }, get db() { return studio.db.db; }, get away() { return away; },
    get home() { return studio.family.record(); }, get wall() { return wall; },
    at(next, delta = Math.max(0, next - wall)) { wall = next; mono += delta; },
    raw() { return studio.db.db.prepare('SELECT value FROM settings WHERE key=?').get(KEY)?.value; },
    appendTrip(endedAt) {
      const {id} = leave();
      this.at(endedAt);
      away.returnHome({visitId: id});
      return visit(id);
    },
  };
}

function choiceEvents(visit) {
  return visit.events.filter(event => event.choice);
}

function unaffected(db) {
  return Object.fromEntries(Object.keys(TABLE_COLUMNS).map(name => [name, (name === 'settings'
    ? db.prepare('SELECT * FROM settings WHERE key<>?').all(KEY)
    : db.prepare('SELECT * FROM ' + name).all()).map(row => JSON.stringify(row)).sort()]));
}

test('same afternoon resumes an older unread bookmark or keeps yesterday’s page and rests', t => {
  const older = fixture(t, {wall: afternoon - 2 * DAY - 60_000});
  const yesterday = fixture(t, {wall: afternoon - DAY - 60_000});
  for (const [f, at, action] of [[older, afternoon - 2 * DAY, 'read'], [yesterday, afternoon - DAY, 'defer']]) {
    const legacy = f.appendTrip(at);
    assert.ok(legacy.bookmark.page >= 2);
    assert.equal(Object.hasOwn(legacy, 'latestChoice'), false);
    assert.equal(choiceEvents(legacy).length, 0);
    const historical = JSON.parse(f.raw()).recent[0];

    f.open(true);
    f.at(afternoon - 40_000);
    const {id, roleId} = f.leave();
    assert.equal(roleId, legacy.roleId);
    assert.equal(f.away.status().active.latestChoice, null);
    f.at(afternoon - 10_000);
    f.away.tick();
    f.at(afternoon + 20_000);
    assert.equal(f.away.tick(), true);
    const result = f.visit(id);
    const [event] = choiceEvents(result);
    assert.deepEqual(result.latestChoice, {...event.choice, at: iso(afternoon), filledAt: iso(afternoon + 20_000), source: 'live'});
    assert.deepEqual(f.away.status().active.latestChoice, result.latestChoice);
    assert.equal(event.choice.action, action);
    assert.equal(event.choice.basedOnAt, iso(at));
    assert.equal(event.choice.pageBefore, legacy.bookmark.page);
    assert.equal(event.choice.pageAfter, result.bookmark.page);
    if (action === 'read') {
      assert.ok(result.bookmark.page > legacy.bookmark.page);
      assert.match(event.title, /接着读/);
      assert.match(event.text, new RegExp(`第 ${legacy.bookmark.page + 1} 页`));
    } else {
      assert.equal(result.bookmark.page, legacy.bookmark.page);
      assert.match(event.title, /暂缓阅读/);
      assert.match(event.text, /昨天午后已经读过.*书签仍留在/);
    }
    f.away.returnHome({visitId: id});
    assert.deepEqual(f.visit(legacy.id), legacy);
    assert.deepEqual(JSON.parse(f.raw()).recent[1], historical);
  }
});

test('the inherited bookmark is fenced by both the saved role and family scene', t => {
  for (const mismatch of ['role', 'scene']) {
    const f = fixture(t, {wall: afternoon - DAY - 60_000});
    const legacy = f.appendTrip(afternoon - DAY);
    assert.ok(legacy.bookmark.page >= 2);
    const seed = JSON.parse(f.raw());
    const previous = seed.recent[0];
    // Represent a retained visit of a formerly selected scope in a synthetic library.
    if (mismatch === 'role') previous.roleId = f.home.members.find(member => member.key === 'mom').id;
    else previous.sceneId = f.home.preview;
    f.db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(seed), KEY);
    f.open(true);
    f.at(afternoon - 60_000);
    const fresh = f.appendTrip(afternoon);
    const [event] = choiceEvents(fresh);
    assert.equal(fresh.roleId, legacy.roleId);
    assert.equal(event.choice.action, 'read');
    assert.equal(event.choice.pageBefore, 0);
    assert.equal(event.choice.basedOnAt, null);
    assert.deepEqual(JSON.parse(f.raw()).recent[1], previous);
  }
});

test('the same afternoon puts a finished book away once and keeps the final bookmark on later trips', t => {
  const f = fixture(t, {wall: afternoon - 71 * DAY});
  for (let i = 0; i < 5; i++) f.appendTrip(f.wall + 14 * DAY);
  const finished = readHomeAwayArchive(f.db).latest;
  assert.equal(finished.bookmark.page, 120);
  f.open(true);
  f.at(afternoon - 60_000);
  const {id} = f.leave();
  f.at(afternoon);
  let visit = f.visit(id);
  assert.equal(visit.latestChoice, null, 'read must not settle an overdue slot');
  f.away.returnHome({visitId: id});
  visit = f.visit(id);
  const [closed] = choiceEvents(visit);
  assert.equal(closed.at, iso(afternoon));
  assert.equal(closed.source, 'catchup');
  assert.equal(closed.choice.action, 'put-away');
  assert.equal(closed.choice.pageBefore, 120);
  assert.equal(closed.choice.pageAfter, 120);
  assert.match(closed.text, /最后一页.*收回书架/);
  assert.match(visit.bookmark.text, /已经收好.*120/);
  assert.deepEqual(f.visit(finished.id), finished);

  // Carry the outcome past eviction of the closure event from the five-trip history.
  for (let i = 0; i < 6; i++) {
    f.open(true);
    const next = f.appendTrip(f.wall + 14 * DAY);
    const choices = choiceEvents(next);
    assert.equal(choices.length, 14);
    assert.ok(choices.every(event => event.choice.action === 'rest' && event.choice.basedOnAt === closed.at));
    assert.ok(choices.every(event => event.choice.pageBefore === 120 && event.choice.pageAfter === 120));
    assert.deepEqual(next.bookmark, visit.bookmark);
    assert.ok(Buffer.byteLength(f.raw()) < 48 * 1024);
  }
  assert.equal(f.visit(id), null);
});

test('reopen catches up in slot order exactly once and keeps the policy pinned to the trip', t => {
  const f = fixture(t, {wall: afternoon - 40_000, readingChoices: true});
  const {id} = f.leave();
  f.at(afternoon - 10_000);
  f.away.tick();
  f.at(afternoon + 20_000);
  f.away.tick();
  const first = choiceEvents(f.visit(id))[0];
  assert.equal(first.source, 'live');
  assert.equal(first.choice.action, 'read');
  const reopenAt = afternoon + 2 * DAY + 60_000;
  f.open(false);
  f.at(reopenAt);
  const before = f.raw();
  assert.equal(f.away.status().active.latestChoice.at, first.at);
  assert.deepEqual(choiceEvents(f.visit(id)), [first]);
  assert.equal(f.raw(), before);
  assert.equal(f.away.tick(), true);
  const view = f.visit(id);
  const [stored, rest, resumed] = choiceEvents(view);
  assert.deepEqual(stored, first);
  assert.equal(rest.choice.action, 'defer');
  assert.equal(rest.choice.basedOnAt, first.at);
  assert.equal(rest.choice.pageAfter, first.choice.pageAfter);
  assert.equal(resumed.choice.action, 'read');
  assert.equal(resumed.choice.pageBefore, rest.choice.pageAfter);
  assert.ok(resumed.choice.pageAfter > resumed.choice.pageBefore);
  for (const event of [rest, resumed]) {
    assert.equal(event.source, 'catchup');
    assert.equal(event.filledAt, iso(reopenAt));
  }
  assert.equal(new Set(view.events.map(event => event.id)).size, view.events.length);
  const written = f.raw();
  assert.equal(f.away.tick(), false);
  f.open(true);
  assert.equal(f.away.tick(), false);
  assert.equal(f.raw(), written);
  assert.deepEqual(f.visit(id), view);
  const returned = f.away.returnHome({visitId: id});
  assert.equal(returned.recent[0].latestChoice.at, resumed.at);
  const completed = f.raw();
  assert.deepEqual(f.away.returnHome({visitId: id}), returned);
  assert.equal(f.raw(), completed);
});

test('enabling choices leaves an in-flight original-format trip on its old rules', t => {
  const f = fixture(t, {wall: afternoon - 60_000});
  const {id} = f.leave();
  // Simulate the earliest archived shape without a start page in an isolated fixture.
  const legacy = JSON.parse(f.raw());
  delete legacy.active.startPage;
  f.db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(legacy), KEY);
  f.at(afternoon);
  f.away.tick();
  const original = f.visit(id);
  f.open(true);
  assert.deepEqual(f.visit(id), original);
  f.at(afternoon + DAY);
  f.away.returnHome({visitId: id});
  const done = f.visit(id);
  assert.equal(Object.hasOwn(done, 'latestChoice'), false);
  assert.equal(choiceEvents(done).length, 0);
  assert.equal(done.events.filter(event => event.slot.endsWith('14:30')).length, 2);
  assert.ok(done.bookmark.page > original.bookmark.page);
  assert.deepEqual(done.events[0], original.events[0]);
  const next = f.leave();
  assert.equal(next.latestChoice, null);
  assert.equal(f.visit(next.id).bookmark.page, done.bookmark.page);
});

test('unobserved pause epochs, safety fences and clock rollback never add retroactive choices', t => {
  const f = fixture(t, {wall: afternoon - 60_000, readingChoices: true});
  const {id} = f.leave();
  const scope = {type: 'role', id: f.home.members.find(member => member.key === 'fish').id};
  f.studio.stopScope(scope);
  f.at(afternoon + 60_000);
  f.studio.resumeScope(scope);
  f.away.tick();
  assert.equal(choiceEvents(f.visit(id)).length, 0);

  f.studio.db.setSetting('safe.mode', {active: true});
  f.away.fence();
  f.at(afternoon + DAY + 60_000);
  const before = f.raw();
  f.away.tick();
  assert.equal(f.raw(), before);
  f.open(true);
  assert.equal(f.away.status().paused, true);
  f.studio.db.setSetting('safe.mode', {active: false});
  f.away.tick();
  assert.equal(choiceEvents(f.visit(id)).length, 0);

  f.at(afternoon + 2 * DAY);
  f.away.tick();
  const [first] = choiceEvents(f.visit(id));
  assert.equal(first.at, iso(afternoon + 2 * DAY));
  assert.equal(first.choice.pageBefore, 0);
  f.at(afternoon + DAY, 30_000);
  f.away.tick();
  assert.equal(f.away.status().clockIssue, true);
  assert.deepEqual(choiceEvents(f.visit(id)), [first]);
  f.at(afternoon + 2 * DAY);
  f.away.tick();
  assert.equal(f.away.status().clockIssue, false);
  assert.deepEqual(choiceEvents(f.visit(id)), [first]);
});

test('a restored copy can read completed choices and never advances a restored active choice or other tables', async t => {
  const f = fixture(t, {wall: afternoon - 60_000, readingChoices: true});
  const other = f.home.members.find(member => member.key === 'mom').id;
  f.studio.db.addMessage(other, 'desktop', 'user', 'SYNTHETIC_OTHER_PRIVATE_CHAT');
  f.studio.saveMemory({roleId: other, content: 'SYNTHETIC_OTHER_PRIVATE_MEMORY'});
  const before = unaffected(f.db);
  const closed = f.appendTrip(afternoon);
  const {id: active} = f.leave();
  f.at(afternoon + DAY);
  const raw = f.raw();
  const archive = readHomeAwayArchive(f.db);
  assert.deepEqual(archive.latest, closed);
  assert.doesNotMatch(JSON.stringify(archive), /SYNTHETIC_OTHER_PRIVATE/);
  assert.deepEqual(unaffected(f.db), before);

  const backup = await createBackup(f.directory, path.join(f.root, 'backup'));
  const restored = await restoreBackup(backup.directory, path.join(f.root, 'restored'));
  const copy = new Studio({directory: restored.directory, vault: {}, model: external, connectorFactory: external});
  try {
    const away = createHomeAway(copy, {now: () => f.wall, readingChoices: true});
    assert.equal(away.status().active, null);
    assert.equal(away.status().canLeave, false);
    assert.equal(away.read({visitId: active}), null);
    assert.deepEqual(away.read({visitId: closed.id}), closed);
    assert.deepEqual(readHomeAwayArchive(copy.db), archive);
    assert.equal(away.tick(), false);
    assert.throws(() => away.returnHome({visitId: active}), {code: 'HOME_AWAY_PROFILE'});
    assert.equal(copy.db.db.prepare('SELECT value FROM settings WHERE key=?').get(KEY).value, raw);
  } finally { copy.shutdown(); copy.db.close(); }
});

test('malformed version, source or outcome is preserved without replay or a new write', t => {
  const f = fixture(t, {wall: afternoon - 60_000, readingChoices: true});
  const {id} = f.leave();
  f.at(afternoon);
  f.away.tick();
  const original = JSON.parse(f.raw());
  for (const alter of [
    state => { state.active.reading.version = 999; },
    state => { state.active.reading.lastReadAt = afternoon; },
    state => { state.active.reading.putAwayAt = afternoon - DAY; },
    state => { state.active.events[0].source = 'remote'; },
    state => { state.active.events[0].choice = 'defer'; },
    state => { delete state.active.events[0].choice; },
  ]) {
    const state = structuredClone(original);
    alter(state);
    const raw = JSON.stringify(state);
    f.db.prepare('UPDATE settings SET value=? WHERE key=?').run(raw, KEY);
    assert.equal(f.away.status().available, false);
    assert.equal(f.visit(id), null);
    f.away.tick();
    assert.throws(() => f.away.returnHome({visitId: id}), {code: 'HOME_AWAY_STATE'});
    assert.equal(f.raw(), raw);
  }
});

test('a short live absence advances one bookmark and subsequent trips on the same day keep it', t => {
  const start = Date.parse('2026-11-22T11:00:15+08:00');
  const f = fixture(t, {wall: start, readingChoices: true, shortReading: true});
  const monitorFor = duration => {
    f.away.tick();
    for (let elapsed = 0; elapsed < duration; elapsed += 30_000) {
      f.at(f.wall + 30_000);
      f.away.tick();
    }
  };
  const first = f.leave();
  monitorFor(9 * 60_000 + 30_000);
  assert.deepEqual(f.visit(first.id).events, []);
  monitorFor(30_000);
  const recorded = f.visit(first.id);
  assert.equal(recorded.events.length, 1);
  assert.equal(recorded.events[0].source, 'live');
  assert.equal(recorded.events[0].at, iso(start + 10 * 60_000));
  assert.equal(recorded.events[0].choice.pageBefore, 0);
  assert.ok(recorded.bookmark.page > 0);
  f.away.returnHome({visitId: first.id});
  const second = f.leave();
  monitorFor(12 * 60_000);
  f.away.returnHome({visitId: second.id});
  assert.deepEqual(f.visit(second.id).events, []);
  assert.equal(f.visit(second.id).bookmark.page, recorded.bookmark.page);
  const afternoonVisit = f.leave();
  f.at(afternoon + 15_000);
  f.away.returnHome({visitId: afternoonVisit.id});
  const later = f.visit(afternoonVisit.id);
  assert.equal(later.events[0].choice.action, 'defer');
  assert.equal(later.bookmark.page, recorded.bookmark.page);
  f.open();
  assert.deepEqual(f.visit(first.id).events, recorded.events);
});

test('short reading falls through when its window is unobserved, paused, or reached by returning', t => {
  const start = Date.parse('2026-11-22T11:00:15+08:00');
  for (const missed of ['reopen', 'pause', 'remaining-window', 'return']) {
    const f = fixture(t, {wall: start, readingChoices: true, shortReading: true});
    const {id} = f.leave();
    f.away.tick();
    const role = {type: 'role', id: f.home.members.find(member => member.key === 'fish').id};
    if (missed === 'pause') f.studio.stopScope(role);
    if (missed === 'reopen') f.open();
    if (missed === 'remaining-window') {
      f.at(start + 5 * 60_000);
      f.away.tick();
      while (f.wall < start + 10 * 60_000) {
        f.at(f.wall + 30_000);
        f.away.tick();
      }
    } else {
      f.at(start + 10 * 60_000, missed === 'reopen' ? 0 : 10 * 60_000);
    }
    if (missed === 'pause') f.studio.resumeScope(role);
    if (missed === 'return') f.away.returnHome({visitId: id});
    f.away.tick();
    f.at(f.wall + 30_000);
    f.away.tick();
    assert.deepEqual(f.visit(id).events, [], missed);
    assert.equal(f.visit(id).bookmark, null, missed);
  }
});
