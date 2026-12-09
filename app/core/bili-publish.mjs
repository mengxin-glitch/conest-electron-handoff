import {createHash, randomUUID} from 'node:crypto';
import {biliOwner} from './bili-view.mjs';
import {transaction} from './role-models.mjs';

const prefix = 'bili.publish.intent.';
const lockPrefix = 'bili.publish.effect.';
const activeStores = new WeakMap();
const previewLife = 120000;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positive = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const identity = [
  'roleId',
  'windowId',
  'epoch',
  'evidenceId',
  'bvid',
  'part',
  'fromMs',
  'toMs',
  'accountId',
  'aid',
  'cid',
  'sessionBinding',
];
const descriptions = {
  prepared: '等待主人确认这一次发送。',
  sending: '已开始本次发送，等待回执。',
  confirmed: '已取得与本次具体请求对应的成功回执。',
  rejected: '平台明确拒绝本次请求。',
  unknown: '发送结果未知，请由主人在站内核对；原尝试保持锁定。',
  not_sent: '未写出公开请求，需要重新准备。',
  expired: '预览已过期，需要重新准备。',
};

function publishInput({kind, text, atMs = null}) {
  if (!['comment', 'danmaku'].includes(kind)) throw Error('请选择顶层评论或弹幕。');
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    !text.isWellFormed() ||
    /[\u0000-\u0009\u000b-\u001f\u007f]/u.test(text) ||
    [...text].length > (kind === 'comment' ? 1000 : 60)
  )
    throw Error('发送文字为空、过长或含无效字符。');
  if (kind === 'comment' ? atMs !== null : !Number.isSafeInteger(atMs) || atMs < 0)
    throw Error('请核对本次动作的弹幕时间。');
  return {kind, text, atMs};
}
function exactBinding(binding, request) {
  if (
    !binding ||
    !['roleId', 'windowId', 'evidenceId'].every(
      k => typeof request[k] === 'string' && request[k] && request[k] === binding[k]
    ) ||
    !Number.isSafeInteger(request.epoch) ||
    request.epoch !== binding.epoch ||
    !/^BV[0-9A-Za-z]{10}$/.test(binding.bvid) ||
    !Number.isSafeInteger(binding.part) ||
    binding.part < 1 ||
    !['aid', 'cid', 'accountId'].every(k => positive(binding[k])) ||
    ![binding.fromMs, binding.toMs].every(Number.isSafeInteger) ||
    binding.fromMs < 0 ||
    binding.toMs <= binding.fromMs ||
    !/^[a-f0-9]{64}$/.test(binding.sessionBinding)
  )
    throw Error('无法核实账号、视频分集或片段证据。');
  return Object.fromEntries(identity.map(k => [k, binding[k]]));
}
function previewSeal(record) {
  return hash([record.id, identity.map(k => record[k]), record.kind, record.text, record.atMs, record.expiresAt]);
}
function externalEffect(record) {
  // Comments target a BV's top-level discussion; a danmaku also targets a CID and a time.
  return hash([
    record.accountId,
    record.kind,
    record.aid,
    record.kind === 'danmaku' ? record.cid : null,
    record.atMs,
    record.text,
  ]);
}
function publicItem(record, now) {
  const {sessionBinding, effectKey, ...item} = record;
  if (item.state === 'prepared' && (now < item.createdAt || now >= item.expiresAt)) item.state = 'expired';
  return {
    ...item,
    from: item.fromMs / 1000,
    to: item.toMs / 1000,
    detail: item.reason === 'BUDGET_BLOCKED' ? '工具额度不允许本次发布，没有发送。' : descriptions[item.state],
  };
}

export class BiliPublisher {
  constructor(studio, adapter) {
    this.studio = studio;
    this.store = studio.db;
    this.adapter = adapter;
    if (
      !activeStores.has(this.store) &&
      !this.store.recoveryStatus()?.isolated &&
      !this.store.setting('offline.profile')
    ) {
      this.store.runtime.assertOwner();
      transaction(this.store.db, () => {
        for (const row of this.store.db
          .prepare(
            "SELECT key,value FROM settings WHERE key GLOB 'bili.publish.intent.*' AND json_extract(value,'$.state')='sending'"
          )
          .all()) {
          this.store.setSetting(row.key, {...JSON.parse(row.value), state: 'unknown', updatedAt: this.now()});
        }
      });
      activeStores.set(this.store, new Map());
    }
  }
  now() {
    return this.store.runtime.now();
  }
  get(id) {
    return this.store.setting(prefix + id);
  }
  async prepare(args) {
    biliOwner(this.studio, args.roleId);
    const input = publishInput(args);
    const binding = exactBinding(await this.adapter.inspect(args), args);
    if (input.kind === 'danmaku' && (input.atMs < binding.fromMs || input.atMs > binding.toMs))
      throw Error('弹幕时刻必须位于已核对的片段内。');
    biliOwner(this.studio, args.roleId);
    const id = randomUUID(),
      createdAt = this.now(),
      expiresAt = createdAt + previewLife;
    const record = {
      id,
      ...binding,
      ...input,
      createdAt,
      updatedAt: createdAt,
      expiresAt,
      state: 'prepared',
      receiptId: null,
    };
    record.effectKey = externalEffect(record);
    record.previewHash = previewSeal(record);
    transaction(this.store.db, () => {
      if (this.store.setting(lockPrefix + record.effectKey))
        throw Error('同一公开动作已有已确认或待核对的尝试，不能重复发送。');
      this.store.setSetting(prefix + id, record);
    });
    return publicItem(record, this.now());
  }
  async confirm(args) {
    if (
      !args ||
      Object.keys(args).some(
        k => !['roleId', 'windowId', 'epoch', 'id', 'previewHash', 'ownerConfirmed'].includes(k)
      ) ||
      args.ownerConfirmed !== true ||
      !uuid(args.id)
    )
      throw Error('需要主人确认已展示的这一次发送。');
    biliOwner(this.studio, args.roleId);
    const record = this.get(args.id);
    if (
      !record ||
      ['roleId', 'windowId', 'epoch', 'previewHash'].some(k => record[k] !== args[k]) ||
      previewSeal(record) !== args.previewHash ||
      externalEffect(record) !== record.effectKey
    )
      throw Error('这次确认与原预览不符。');
    const shown = publicItem(record, this.now());
    if (shown.state !== 'prepared') return shown;
    const pending = activeStores.get(this.store);
    if (!pending) throw Error('当前资料没有发布执行权。');
    if (pending.has(record.id)) return pending.get(record.id);
    const work = Promise.resolve().then(() => this.sendConfirmed(record));
    pending.set(record.id, work);
    try {
      return await work;
    } finally {
      pending.delete(record.id);
    }
  }
  async sendConfirmed(record) {
    let armed = false;
    let budgetBlocked = false;
    const runtime = this.store.runtime;
    const beforeWrite = binding =>
      transaction(this.store.db, () => {
        biliOwner(this.studio, record.roleId);
        const current = this.get(record.id),
          now = this.now();
        if (current.state !== 'prepared') return false;
        if (
          previewSeal(current) !== record.previewHash ||
          current.previewHash !== record.previewHash ||
          current.effectKey !== record.effectKey
        )
          throw Error('预览记录已变化，未发送。');
        if (now < record.createdAt || now >= record.expiresAt || identity.some(k => binding[k] !== record[k]))
          throw Error('预览已失效，未发送。');
        if (this.store.setting(lockPrefix + record.effectKey)) throw Error('同一公开动作已被另一尝试领取。');
        const task = runtime.createTask({
          roleId: record.roleId,
          room: 'desktop',
          source: 'observe',
          transport: {generationOnly: true},
          input: {
            maintenance: true,
            action: 'bili_public_write',
            publishId: record.id,
            kind: record.kind,
            evidenceId: record.evidenceId,
          },
          deadlineMs: 20000,
        });
        runtime.claim(task.id);
        const attempt = runtime.prepareAttempt(task.id, 'media', {
          payloadHash: record.previewHash,
          transport: {action: 'bili_public_write', kind: record.kind, publishId: record.id},
        });
        let reservation;
        try {
          reservation = runtime.budget.reserve(attempt.id, {});
          runtime.submitAttempt(attempt.id);
        } catch (error) {
          budgetBlocked = String(error.code || '').includes('BUDGET');
          throw error;
        }
        this.store.setSetting(lockPrefix + record.effectKey, record.id);
        this.store.setSetting(prefix + record.id, {
          ...current,
          state: 'sending',
          updatedAt: now,
          taskId: task.id,
          attemptId: attempt.id,
          reservationId: reservation.id,
        });
        armed = true;
        return true;
      });
    let outcome;
    try {
      outcome = await this.adapter.publish(record, beforeWrite);
    } catch {
      outcome = {state: armed ? 'unknown' : 'not_sent'};
    }
    if (this.studio.closed) return publicItem({...record, state: armed ? 'unknown' : 'not_sent'}, record.createdAt);
    return transaction(this.store.db, () => {
      this.store.runtime.assertOwner();
      const current = this.get(record.id);
      // Another caller owns the sending row; its result is authoritative.
      if ((!armed && current.state !== 'prepared') || (armed && current.state !== 'sending'))
        return publicItem(current, this.now());
      let state = 'not_sent',
        receiptId = null;
      if (armed) {
        state = outcome?.state === 'rejected' ? 'rejected' : 'unknown';
        if (outcome?.state === 'confirmed' && positive(outcome.receiptId)) {
          state = 'confirmed';
          receiptId = outcome.receiptId;
        }
        const attemptState = {confirmed: 'succeeded', rejected: 'rejected', unknown: 'unknown'}[state];
        runtime.finishAttempt(current.attemptId, attemptState, {
          operation: 'bili_public_write',
          external: state === 'unknown' ? 'unknown' : 'response_received',
          publishId: record.id,
          receiptId,
        });
        runtime.budget.settle(current.reservationId, {unknown: state === 'unknown'});
        runtime.finishTask(
          current.taskId,
          {confirmed: 'completed', rejected: 'failed', unknown: 'unknown'}[state],
          null,
          {modelState: 'not_requested'}
        );
        if (state === 'rejected' && this.store.setting(lockPrefix + record.effectKey) === record.id)
          this.store.db.prepare('DELETE FROM settings WHERE key=?').run(lockPrefix + record.effectKey);
      }
      const final = {
        ...current,
        state,
        receiptId,
        updatedAt: this.now(),
        reason: budgetBlocked ? 'BUDGET_BLOCKED' : null,
      };
      this.store.setSetting(prefix + record.id, final);
      return publicItem(final, this.now());
    });
  }
  status({roleId, before = null}) {
    this.store.role(roleId);
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw Error('核对记录位置无效。');
    const rows = this.store.db
      .prepare(
        "SELECT rowid AS seq,value FROM settings WHERE key GLOB 'bili.publish.intent.*' AND json_extract(value,'$.roleId')=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT 31"
      )
      .all(roleId, before, before);
    const now = this.now();
    return {
      items: rows.slice(0, 30).map(r => publicItem(JSON.parse(r.value), now)),
      nextBefore: rows.length > 30 ? rows[29].seq : null,
    };
  }
}
