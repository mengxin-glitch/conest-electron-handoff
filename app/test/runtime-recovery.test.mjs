import assert from 'node:assert/strict';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createBackup, dumpTables, restoreBackup} from '../core/backup.mjs';
import {Store} from '../core/database.mjs';
import {modelRequestOutcome} from '../core/model-outcome.mjs';
import {makeTestTempDir} from './test-temp.mjs';

function open(directory) {
  const store = new Store(directory, {autoEnrollNewWithdrawals: true});
  return {
    store,
    close() {
      try {
        store.close();
      } finally {
        store.executionLock.close();
      }
    },
  };
}

function recordTurn(store, roleId, stage) {
  const inputId = store.addMessage(roleId, 'desktop', 'user', `合成回合 ${stage}`);
  const task = store.runtime.createTask({roleId, input: {messageId: inputId, images: []}});
  if (stage === 'queued') return {taskId: task.id, inputId};
  store.runtime.claim(task.id);
  const requestId = store.startModelRequest(roleId, store.modelConfig(roleId), 'desktop', 'desktop', false);
  const context = store.memory.buildContext(roleId, 'desktop', {inputId, requestId, taskId: task.id});
  const record = {taskId: task.id, inputId, requestId, contextId: context.id};
  if (stage === 'preparing') return record;
  const attempt = store.runtime.prepareAttempt(task.id, 'model', {requestId, contextId: context.id});
  const reservation = store.runtime.budget.reserve(attempt.id, {tokens: 100});
  if (stage === 'submitted' || stage === 'split') store.runtime.submitAttempt(attempt.id);
  if (stage === 'submitted') store.submitModelRequest(requestId, reservation.usageId);
  return {...record, attemptId: attempt.id, reservationId: reservation.id, usageId: reservation.usageId};
}

function pendingLibrary(directory) {
  const {store, close} = open(directory);
  try {
    const role = store.saveRole({name: '合成恢复伙伴', persona: '这是合成资料中的人设。', dailyLimit: 100000});
    store.publishModel({
      roleId: role.id,
      settings: {baseUrl: 'http://127.0.0.1:9/v1', model: 'recovery-fixture', authMode: 'none'},
    });
    const scope = store.memory.scope(role.id, 'desktop');
    const stages = ['queued', 'preparing', 'reserved', 'split', 'submitted'];
    const turns = Object.fromEntries(stages.map(stage => [stage, recordTurn(store, role.id, stage)]));
    return {roleId: role.id, conversationId: scope.conversation.id, turns};
  } finally {
    close();
  }
}

const byId = (db, table, id) => db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);

function assertRecovered(db, fixture, {isolated, reason}) {
  const {roleId, conversationId, turns} = fixture;
  const queued = byId(db, 'runtime_tasks', turns.queued.taskId);
  assert.equal(queued.state, isolated ? 'cancelled' : 'queued');
  assert.equal(queued.reason, isolated ? reason : null);
  for (const [stage, record] of Object.entries(turns)) {
    const {taskId, inputId, requestId, contextId, attemptId, reservationId, usageId} = record;
    const task = byId(db, 'runtime_tasks', taskId);
    assert.equal(task.role_id, roleId, stage);
    assert.equal(task.conversation_id, conversationId, stage);
    assert.equal(byId(db, 'messages', inputId).content, `合成回合 ${stage}`, stage);
    if (!requestId) continue;
    const maybeSent = stage === 'split' || stage === 'submitted';
    const request = byId(db, 'model_requests', requestId);
    assert.equal(task.state, maybeSent ? 'unknown' : 'cancelled', stage);
    assert.equal(task.reason, reason, stage);
    assert.equal(request.status, maybeSent ? 'interrupted' : 'failed', stage);
    assert.equal(request.error_code, maybeSent ? reason : 'LOCAL_NOT_SUBMITTED', stage);
    assert.equal(modelRequestOutcome(request).externalOutcome, maybeSent ? 'unknown' : 'not_submitted', stage);
    const context = byId(db, 'scoped_contexts', contextId);
    assert.equal(context.status, 'interrupted', stage);
    assert.equal(context.reason, reason, stage);
    if (!attemptId) continue;
    assert.equal(byId(db, 'task_attempts', attemptId).state, maybeSent ? 'unknown' : 'cancelled', stage);
    assert.equal(byId(db, 'budget_reservations', reservationId).state, maybeSent ? 'unknown' : 'released', stage);
    assert.equal(byId(db, 'usage', usageId).status, maybeSent ? 'usage_unknown' : 'not_submitted', stage);
    const allocations = db.prepare('SELECT tokens FROM budget_allocations WHERE reservation_id=?').all(reservationId);
    assert.equal(allocations.length, 5, stage);
    assert.ok(
      allocations.every(row => row.tokens === (maybeSent ? 100 : 0)),
      stage
    );
  }
  const platform = db
    .prepare("SELECT paused FROM execution_controls WHERE scope_type='platform' AND scope_id='all'")
    .get();
  assert.equal(platform?.paused ?? 0, isolated ? 1 : 0);
}

test('ordinary startup recovers a request interrupted before budget reservation as never submitted', () => {
  const directory = makeTestTempDir('conest-runtime-restart-');
  const fixture = pendingLibrary(directory);
  const {store, close} = open(directory);
  try {
    assertRecovered(store.db, fixture, {isolated: false, reason: 'PROCESS_RESTART'});
    assert.equal(store.identity(fixture.roleId).personaVersion, 1);
    const projected = dumpTables(store.db);
    store.runtime.recover();
    assert.deepEqual(dumpTables(store.db), projected);
  } finally {
    close();
  }
});

test('restoring the same pending states preserves proven submission uncertainty in the isolated copy', async () => {
  const root = makeTestTempDir('conest-runtime-restore-');
  const original = path.join(root, 'original');
  const fixture = pendingLibrary(original);
  const source = new DatabaseSync(path.join(original, 'life.sqlite'), {readOnly: true});
  try {
    const before = dumpTables(source);
    const backup = await createBackup(original, path.join(root, 'backup'));
    const restored = await restoreBackup(backup.directory, path.join(root, 'restored'));
    assert.equal(restored.report.isolation.isolated, true);
    assert.ok(Object.values(restored.report.comparison).every(result => result.equal));
    assert.deepEqual(dumpTables(source), before);
    const copy = new DatabaseSync(path.join(restored.directory, 'life.sqlite'), {readOnly: true});
    try {
      assertRecovered(copy, fixture, {isolated: true, reason: 'RESTORED_ISOLATED'});
    } finally {
      copy.close();
    }
  } finally {
    source.close();
  }
});
