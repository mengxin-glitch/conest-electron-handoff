import {createHash} from 'node:crypto';
export const withdrawalHash = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export const WITHDRAWAL_KINDS = Object.freeze(['source', 'memory_version', 'group_post', 'share']);
// Owned sources retire with their memory. Shared chat originals are withdrawn separately.
export const withdrawsSourceWithMemory = kind =>
  ['owner_note', 'external', 'role_choice_proposal', 'home_event'].includes(kind);
export const WITHDRAWAL_TABLE_COLUMNS = {
  withdrawal_state: [
    'id',
    'anchor_id',
    'library_id',
    'genesis_hash',
    'coverage_started',
    'applied_sequence',
    'applied_hash',
  ],
  withdrawal_effects: ['kind', 'target_id', 'anchor_id', 'source_sequence', 'operation_id', 'entry_hash'],
};
export const WITHDRAWAL_SCHEMA_SQL = `
CREATE TABLE withdrawal_state(id INTEGER PRIMARY KEY CHECK(id=1),anchor_id TEXT NOT NULL,library_id TEXT NOT NULL,genesis_hash TEXT NOT NULL,coverage_started INTEGER NOT NULL,applied_sequence INTEGER NOT NULL CHECK(applied_sequence>=0),applied_hash TEXT NOT NULL);
CREATE TRIGGER withdrawal_state_no_replace BEFORE INSERT ON withdrawal_state WHEN EXISTS(SELECT 1 FROM withdrawal_state) BEGIN SELECT RAISE(ABORT,'withdrawal authority already bound');END;
CREATE TRIGGER withdrawal_state_monotonic BEFORE UPDATE ON withdrawal_state WHEN NEW.id IS NOT OLD.id OR NEW.anchor_id IS NOT OLD.anchor_id OR NEW.library_id IS NOT OLD.library_id OR NEW.genesis_hash IS NOT OLD.genesis_hash OR NEW.coverage_started IS NOT OLD.coverage_started OR NEW.applied_sequence<=OLD.applied_sequence BEGIN SELECT RAISE(ABORT,'withdrawal checkpoint must advance');END;
CREATE TRIGGER withdrawal_state_no_delete BEFORE DELETE ON withdrawal_state BEGIN SELECT RAISE(ABORT,'withdrawal binding cannot be removed');END;
CREATE TABLE withdrawal_effects(kind TEXT NOT NULL CHECK(kind IN ('source','memory_version','group_post','share')),target_id TEXT NOT NULL,anchor_id TEXT NOT NULL,source_sequence INTEGER NOT NULL CHECK(source_sequence>0),operation_id TEXT NOT NULL,entry_hash TEXT NOT NULL,PRIMARY KEY(kind,target_id)) WITHOUT ROWID;
CREATE TRIGGER withdrawal_effects_no_replace BEFORE INSERT ON withdrawal_effects WHEN EXISTS(SELECT 1 FROM withdrawal_effects WHERE kind=NEW.kind AND target_id=NEW.target_id) BEGIN SELECT RAISE(ABORT,'withdrawal effect already recorded');END;
CREATE TRIGGER withdrawal_effects_no_update BEFORE UPDATE ON withdrawal_effects BEGIN SELECT RAISE(ABORT,'withdrawal effect is immutable');END;
CREATE TRIGGER withdrawal_effects_no_delete BEFORE DELETE ON withdrawal_effects BEGIN SELECT RAISE(ABORT,'withdrawal effect cannot be removed');END;`;
export function migrateWithdrawalRegistry(db) {
  return {
    tables: Object.fromEntries(
      Object.keys(WITHDRAWAL_TABLE_COLUMNS).map(t => [t, db.prepare('SELECT * FROM ' + t).all()])
    ),
    settingsAdded: [],
  };
}
export const withdrawalError = (code, message) => Object.assign(Error(message), {code});
export function normalizeWithdrawalEffects(effects) {
  if (!Array.isArray(effects) || effects.length > 10000)
    throw withdrawalError('WITHDRAWAL_EFFECTS', '停用对象集合超出本轮范围');
  const map = new Map();
  for (const e of effects) {
    if (
      !e ||
      !WITHDRAWAL_KINDS.includes(e.kind) ||
      typeof e.id !== 'string' ||
      !e.id ||
      e.id.length > 160 ||
      /[\u0000-\u001f]/.test(e.id)
    )
      throw withdrawalError('WITHDRAWAL_EFFECTS', '停用对象身份无效');
    const item = {kind: e.kind, id: e.id};
    map.set(JSON.stringify([item.kind, item.id]), item);
  }
  return [...map.values()].sort((a, b) => (a.kind > b.kind) - (a.kind < b.kind) || (a.id > b.id) - (a.id < b.id));
}
export function normalizeWithdrawalOperation(input) {
  if (
    !input ||
    typeof input.id !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.id) ||
    !['enrollment', 'memory_revision', 'source_withdrawal', 'group_post_withdrawal', 'share_withdrawal'].includes(
      input.purpose
    ) ||
    typeof input.intentHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.intentHash)
  )
    throw withdrawalError('WITHDRAWAL_OPERATION', '独立记录的操作身份无效');
  const effects = normalizeWithdrawalEffects(input.effects);
  if (!effects.length && input.purpose !== 'enrollment')
    throw withdrawalError('WITHDRAWAL_OPERATION', '停用操作没有完整对象集合');
  const kindByPurpose = {source_withdrawal: 'source', group_post_withdrawal: 'group_post', share_withdrawal: 'share'},
    single = kindByPurpose[input.purpose];
  if (
    single &&
    (effects.length !== 1 ||
      effects[0].kind !== single ||
      input.id !== withdrawalHash([input.purpose, single, effects[0].id]) ||
      input.intentHash !== withdrawalHash([single, effects[0].id]))
  )
    throw withdrawalError('WITHDRAWAL_OPERATION', '停用操作的类型、对象或指纹不一致');
  let expectation = null;
  if (input.purpose === 'memory_revision') {
    const e = input.expectation;
    if (
      !e ||
      ['memoryId', 'previousVersionId', 'newVersionId'].some(
        k => typeof e[k] !== 'string' || !e[k] || e[k].length > 160
      ) ||
      !['active', 'retracted'].includes(e.status) ||
      typeof e.bodyHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(e.bodyHash)
    )
      throw withdrawalError('WITHDRAWAL_OPERATION', '记忆更正缺少可核对的新版本身份');
    expectation = {
      memoryId: e.memoryId,
      previousVersionId: e.previousVersionId,
      newVersionId: e.newVersionId,
      bodyHash: e.bodyHash,
      status: e.status,
    };
    if (
      e.previousVersionId === e.newVersionId ||
      !effects.some(f => f.kind === 'memory_version' && f.id === e.previousVersionId) ||
      (e.status === 'retracted' && !effects.some(f => f.kind === 'memory_version' && f.id === e.newVersionId)) ||
      effects.some(f => f.kind !== 'memory_version' && (f.kind !== 'source' || e.status !== 'retracted')) ||
      input.id !== withdrawalHash(['memory_revision', e.memoryId, e.previousVersionId, input.intentHash])
    )
      throw withdrawalError('WITHDRAWAL_OPERATION', '更正所需的旧版本或停用对象不完整');
    if (e.status === 'active' && effects.some(f => f.kind === 'memory_version' && f.id === e.newVersionId))
      throw withdrawalError('WITHDRAWAL_OPERATION', '新有效版本不能混入旧版本停用集合');
  } else if (input.expectation != null) throw withdrawalError('WITHDRAWAL_OPERATION', '不支持这类操作的附加结果声明');
  return {id: input.id, purpose: input.purpose, intentHash: input.intentHash, effects, expectation};
}
export function withdrawalEffectsFromEntries(metadata, entries) {
  const result = new Map();
  for (const entry of entries) {
    for (const effect of entry.operation.effects) {
      const key = JSON.stringify([effect.kind, effect.id]);
      if (!result.has(key))
        result.set(key, {
          kind: effect.kind,
          target_id: effect.id,
          anchor_id: metadata.anchorId,
          source_sequence: entry.sequence,
          operation_id: entry.operation.id,
          entry_hash: entry.entryHash,
        });
    }
  }
  return [...result.values()].sort(
    (a, b) => (a.kind > b.kind) - (a.kind < b.kind) || (a.target_id > b.target_id) - (a.target_id < b.target_id)
  );
}
