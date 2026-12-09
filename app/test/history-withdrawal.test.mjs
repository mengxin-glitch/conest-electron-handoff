import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {makeTestTempDir} from './test-temp.mjs';

function fixture(t) {
  const directory = path.join(makeTestTempDir('conest-history-'), 'library');
  const store = new Store(directory, {autoEnrollNewWithdrawals: true});
  t.after(() => store.close());
  const {id: roleId} = store.saveRole({name: '历史核对'});
  const room = 'desktop';
  const add = content => store.addMessage(roleId, room, 'user', content);
  const history = limit =>
    store.history(roleId, room, limit).map(({id, content, recallState}) => ({
      id,
      content,
      recallState,
    }));
  const source = messageId =>
    store.db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(messageId).id;
  return {store, roleId, room, add, history, source};
}

test('each history page verifies the witness once and checks its messages in scope', t => {
  const {store, roleId, room, add, history, source} = fixture(t);
  add('页外的早期消息');
  const withdrawn = add('稍后撤回的原话');
  const available = add('仍可引用的消息');
  const {id: otherRole} = store.saveRole({name: '另一位伙伴'});
  store.addMessage(otherRole, room, 'user', '另一位伙伴的私聊');
  const verifyWitness = t.mock.method(store.withdrawals.journal, 'readVerified');

  assert.deepEqual(history(2), [
    {id: withdrawn, content: '稍后撤回的原话', recallState: 'available'},
    {id: available, content: '仍可引用的消息', recallState: 'available'},
  ]);
  assert.equal(verifyWitness.mock.callCount(), 1);

  store.memory.retractSource(roleId, room, source(withdrawn));
  verifyWitness.mock.resetCalls();
  assert.deepEqual(history(2), [
    {id: withdrawn, content: '稍后撤回的原话', recallState: 'unavailable'},
    {id: available, content: '仍可引用的消息', recallState: 'available'},
  ]);
  assert.equal(verifyWitness.mock.callCount(), 1);
});

test('replies on the same history page share ancestor checks and a later page reads the withdrawal again', t => {
  const {store, roleId, room, add, history, source} = fixture(t);
  function replyTo(inputId, text) {
    const context = store.memory.buildContext(roleId, room, {inputId});
    return store.addMessage(roleId, room, 'assistant', text, 'desktop', null, context.id);
  }
  const original = add('最早的原话');
  const first = replyTo(original, '第一次接话');
  const latest = add('接着上次说');
  const second = replyTo(latest, '第二次接话');
  const verify = t.mock.method(store.memory, '_verifyContextProof');

  assert.deepEqual(
    history().map(row => [row.id, row.recallState]),
    [original, first, latest, second].map(id => [id, 'available'])
  );
  const checks = verify.mock.calls.map(({arguments: [proof, context]}) => `${context.id}/${proof.source_key}`);
  assert.ok(checks.length > 0);
  assert.equal(checks.length, new Set(checks).size);

  store.memory.retractSource(roleId, room, source(original));
  assert.deepEqual(
    history().map(row => row.recallState),
    ['unavailable', 'unavailable', 'available', 'unavailable']
  );
});

test('a witness failure preserves local history with each source unavailable for recall', t => {
  const {store, add, history, source} = fixture(t);
  const active = add('正常原话');
  const pendingReview = add('旧档待核对的原话');
  store.db.prepare("UPDATE content_sources SET status='needs_review' WHERE id=?").run(source(pendingReview));
  const failure = Object.assign(new Error('synthetic unreadable witness'), {code: 'WITHDRAWAL_WITNESS'});
  const verifyWitness = t.mock.method(store.withdrawals.journal, 'readVerified', () => {
    throw failure;
  });

  assert.deepEqual(history(), [
    {id: active, content: '正常原话', recallState: 'unavailable'},
    {id: pendingReview, content: '旧档待核对的原话', recallState: 'needs_review'},
  ]);
  assert.equal(verifyWitness.mock.callCount(), 1);
  assert.equal(store.withdrawals.fault, failure);

  verifyWitness.mock.restore();
  assert.deepEqual(
    history().map(message => message.recallState),
    ['available', 'needs_review']
  );
});

test('an error reading source metadata still reaches the history caller', t => {
  const {store, add, history} = fixture(t);
  add('保留的历史');
  const prepare = store.db.prepare.bind(store.db);
  const failure = new Error('synthetic source metadata read failure');
  const readSource = t.mock.fn(() => {
    throw failure;
  });
  t.mock.method(store.db, 'prepare', sql => {
    if (sql.startsWith('SELECT id,status FROM content_sources')) return readSource();
    return prepare(sql);
  });

  assert.throws(
    () => history(),
    error => error === failure
  );
  assert.equal(readSource.mock.callCount(), 1);
});
