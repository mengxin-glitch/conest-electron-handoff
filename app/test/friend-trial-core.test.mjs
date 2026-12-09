import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../core/database.mjs';
import {SCHEMA_VERSION} from '../core/schema.mjs';
import {openTrialSession, prepareTrialProfile, FIRST_DRAFT_INPUT, NEXT_DRAFT_INPUT, CUP_STATEMENT} from '../trial/session.mjs';

const exactStatement = `试玩示例 · 虚构资料：${CUP_STATEMENT}。`;
const question = '散步时记得带哪个保温杯？';
function fixture(t) {
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'cohabit-friend-trial-core-'));
  const profile = prepareTrialProfile(localAppData);
  const directory = path.join(profile, 'library');
  let session;
  t.after(() => { session?.close(); fs.rmSync(localAppData, {recursive: true, force: true}); });
  return {profile, directory, file: path.join(directory, 'life.sqlite'),
    open(options = {}) { return session = openTrialSession({localAppData, ...options}); },
    close() { session?.close(); session = null; }};
}
function scoped(s, command, args) {
  const response = s.invoke(command, args);
  assert.equal(response.ok, true, response.code);
  return response.value;
}
function dbRead(file, body) {
  const db = new DatabaseSync(file, {readOnly: true});
  try { return body(db); } finally { db.close(); }
}
function one(db, sql, ...args) { return Object.values(db.prepare(sql).get(...args) ?? {})[0]; }
async function send(session, text, options) {
  const args = {submissionId: randomUUID(), text, ...options};
  const turn = scoped(session, 'turn.submit', args);
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = scoped(session, 'turn.status', {turnId: turn.turnId}).state;
    if (state === 'completed') return {args, turn, output: scoped(session, 'turn.read', {turnId: turn.turnId})};
    assert.ok(['queued', 'running'].includes(state), 'Unexpected turn state: ' + state);
    await pause(15);
  }
  assert.fail('The fixture turn did not finish');
}

test('first open has only the trial role and scoped scene; legacy profile environment has no effect', t => {
  const f = fixture(t);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Trial attempted an external model'));
  const s = f.open();
  const health = scoped(s, 'health');
  assert.equal(health.schemaVersion, SCHEMA_VERSION);
  assert.equal(health.offline, true);
  assert.equal(health.withdrawals, 'active');
  assert.deepEqual(scoped(s, 'home'), {roleName: '小鲸鱼', messages: [], memories: [], story: {title: null, draftCount: 0, drafts: []}});
  dbRead(f.file, db => {
    for (const table of ['roles', 'scenes', 'conversations', 'withdrawal_state']) assert.equal(one(db, `SELECT count(*) FROM ${table}`), 1, table);
    for (const table of ['memories', 'messages', 'runtime_tasks', 'model_requests', 'accounts', 'attachments']) assert.equal(one(db, `SELECT count(*) FROM ${table}`), 0, table);
    assert.equal(one(db, "SELECT count(*) FROM settings WHERE key LIKE 'story.%' OR key LIKE 'secret:%'"), 0);
    assert.equal(one(db, "SELECT room FROM conversations WHERE channel='desktop' AND audience_verified=1"), 'desktop');
  });
  assert.equal(s.invoke('role.save', {}).code, 'TRIAL_COMMAND');
  assert.equal(s.invoke('home', {roleId: randomUUID()}).code, 'TRIAL_ARGUMENTS');
  assert.equal(s.invoke('turn.submit', {submissionId: 'x', text: FIRST_DRAFT_INPUT, room: 'other', continueWrite: true}).code, 'TRIAL_ARGUMENTS');
  assert.equal(s.invoke('turn.submit', {submissionId: 'x', text: '\0', continueWrite: true}).code, 'TRIAL_ARGUMENTS');
  assert.equal(s.invoke('memory.save', {messageId: randomUUID()}).code, 'TRIAL_SOURCE');
});

test('no made-up recall; a true submitted message supplies immutable, versioned recall evidence', async t => {
  const f = fixture(t), s = f.open();
  assert.match((await send(s, '接着故事。', {continueWrite: true})).output.reply.text, /还没有上一稿/u);
  const first = await send(s, question);
  assert.match(first.output.reply.text, /没有能核对/u);
  assert.doesNotMatch(first.output.reply.text, /蓝色/u);
  assert.equal(s.invoke('memory.save', {messageId: first.output.reply.messageId}).code, 'TRIAL_SOURCE');
  assert.equal(scoped(s, 'home').story.draftCount, 0);
  dbRead(f.file, db => assert.equal(one(db, "SELECT count(*) FROM settings WHERE key LIKE 'story.work.%'"), 0));
  const visitor = await send(s, exactStatement);
  const messages = scoped(s, 'home').messages;
  const message = messages.find(msg => msg.speaker === 'user' && msg.text === exactStatement);
  assert.ok(message);
  assert.equal(scoped(s, 'home').memories.length, 0);
  const historyAnswer = await send(s, question);
  assert.match(historyAnswer.output.reply.text, /虚构练习.+蓝色保温杯/u);
  const memory = scoped(s, 'memory.save', {messageId: message.id});
  assert.equal(memory.version, 1);
  assert.equal(memory.messageId, message.id);
  assert.equal(memory.sourceText, exactStatement);
  assert.equal(memory.label, '试玩示例 · 虚构资料');
  assert.deepEqual(scoped(s, 'memory.save', {messageId: message.id}), memory);
  assert.deepEqual(scoped(s, 'memory.source', {memoryId: memory.id}), memory);
  assert.equal(scoped(s, 'home').messages.find(msg => msg.id === message.id).saved, true);
  assert.match((await send(s, question)).output.reply.text, /虚构练习.+蓝色保温杯/u);
  dbRead(f.file, db => {
    assert.equal(one(db, 'SELECT count(*) FROM memories'), 1);
    assert.equal(one(db, 'SELECT source_id FROM memories WHERE id=?', memory.id), message.id);
    assert.equal(one(db, "SELECT input_id FROM runtime_tasks WHERE id=? AND source='desktop'", visitor.turn.turnId), message.id);
  });
  f.close();
  const store = new Store(f.directory);
  try {
    const roleId = store.roles()[0].id;
    const saved = store.memories(roleId, 'desktop')[0];
    store.reviseMemory({id: memory.id, roleId, expectedVersionId: saved.version_id, status: 'retracted'});
  } finally { store.close(); }
  const reopened = f.open();
  assert.equal(reopened.invoke('memory.source', {memoryId: memory.id}).code, 'TRIAL_SOURCE');
  assert.equal(scoped(reopened, 'home').memories.length, 0);
  assert.match((await send(reopened, question)).output.reply.text, /虚构练习.+蓝色保温杯/u);
});

test('explicit private inputs save draft one and two; same submission deduplicates and reopen does not replay', async t => {
  const f = fixture(t), s = f.open();
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', () => { fetches++; throw Error('Unexpected external request'); });
  const first = await send(s, FIRST_DRAFT_INPUT, {continueWrite: true});
  const second = await send(s, NEXT_DRAFT_INPUT, {continueWrite: true});
  const oneDraft = scoped(s, 'draft.read', {taskId: first.turn.turnId});
  const twoDraft = scoped(s, 'draft.read', {taskId: second.turn.turnId});
  assert.equal(oneDraft.number, 1);
  assert.equal(twoDraft.number, 2);
  assert.notEqual(oneDraft.text, twoDraft.text);
  assert.equal(second.output.draft.text, twoDraft.text);
  assert.equal(scoped(s, 'turn.submit', second.args).reused, true);
  assert.equal(s.invoke('turn.submit', {...second.args, text: '新来信'}).code, 'SUBMISSION_CONFLICT');
  assert.equal(s.invoke('draft.read', {taskId: randomUUID()}).code, 'TRIAL_SOURCE');
  const marker = dbRead(f.file, db => {
    assert.equal(one(db, "SELECT count(*) FROM messages WHERE speaker='user' AND source='desktop'"), 2);
    assert.equal(one(db, "SELECT count(*) FROM messages WHERE source='story-draft'"), 2);
    assert.equal(one(db, 'SELECT count(*) FROM model_requests'), 2);
    assert.equal(one(db, 'SELECT count(*) FROM memories'), 0);
    assert.equal(one(db, "SELECT json_extract(value,'$.allowMemory') FROM settings WHERE key LIKE 'story.work.v1:%'"), 0);
    assert.equal(one(db, "SELECT json_extract(input_json,'$.text') FROM runtime_tasks WHERE id=?", first.turn.turnId), FIRST_DRAFT_INPUT);
    return one(db, "SELECT value FROM settings WHERE key='friendTrial.profile.v1'");
  });
  f.close();
  const reopened = f.open();
  assert.deepEqual(scoped(reopened, 'draft.read', {taskId: second.turn.turnId}), twoDraft);
  assert.equal(scoped(reopened, 'home').story.draftCount, 2);
  assert.equal(scoped(reopened, 'turn.status').turnId, second.turn.turnId);
  dbRead(f.file, db => {
    assert.equal(one(db, "SELECT value FROM settings WHERE key='friendTrial.profile.v1'"), marker);
    assert.equal(one(db, 'SELECT count(*) FROM model_requests'), 2);
  });
  assert.equal(fetches, 0);
});

test('foreign databases and copied instance markers are excluded before writes', t => {
  const f = fixture(t), other = fixture(t);
  fs.mkdirSync(f.directory);
  const legacy = new DatabaseSync(f.file);
  legacy.exec('CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES (\'synthetic\'); PRAGMA user_version=1');
  legacy.close();
  const digest = () => createHash('sha256').update(fs.readFileSync(f.file)).digest('hex');
  const before = digest();
  assert.throws(() => f.open(), {code: 'TRIAL_PROFILE'});
  assert.equal(digest(), before);
  assert.deepEqual(fs.readdirSync(f.directory), ['life.sqlite']);
  other.open();
  other.close();
  const marker = 'friend-trial-profile.json';
  fs.copyFileSync(path.join(other.profile, marker), path.join(f.profile, marker));
  assert.throws(() => f.open(), {code: 'TRIAL_PROFILE'});
  assert.equal(digest(), before);
});

for (const step of ['install-claimed', 'empty-file-allocated', 'empty-file-bound', 'empty-file-published',
  'database-opened', 'seed-committed', 'install-ready']) {
  test('first-open initialization resumes after ' + step, t => {
    const f = fixture(t);
    assert.throws(() => f.open({checkpoint(point) {
      if (point === step) throw new Error('simulated interruption');
    }}), /simulated interruption/u);
    const reopened = f.open();
    assert.equal(scoped(reopened, 'health').version, '0.1.0');
    assert.deepEqual(scoped(reopened, 'home'), {roleName: '小鲸鱼', messages: [], memories: [],
      story: {title: null, draftCount: 0, drafts: []}});
    const marker = JSON.parse(fs.readFileSync(path.join(f.profile, 'friend-trial-profile.json'), 'utf8'));
    assert.equal(marker.state, 'ready');
    assert.equal(dbRead(f.file, db => one(db, "SELECT json_extract(value,'$.instanceId') FROM settings WHERE key='friendTrial.profile.v1'")), marker.instanceId);
  });
}
