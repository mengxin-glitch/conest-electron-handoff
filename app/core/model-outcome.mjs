// Error codes are structured adapter evidence. Never infer certainty from text.
const outcomes = {
  LOCAL_NOT_SUBMITTED: {phase: 'pre_submit', localOutcome: 'failed', externalOutcome: 'not_submitted', state: 'failed'},
  MODEL_TIMEOUT_UNKNOWN: {phase: 'transport', localOutcome: 'timed_out', externalOutcome: 'unknown', state: 'unknown'},
  MODEL_TRANSPORT_UNKNOWN: {phase: 'transport', localOutcome: 'failed', externalOutcome: 'unknown', state: 'unknown'},
  MODEL_CANCELLED_UNKNOWN: {
    phase: 'transport',
    localOutcome: 'cancelled',
    externalOutcome: 'unknown',
    state: 'unknown',
  },
  MODEL_HTTP_UNKNOWN: {phase: 'response', localOutcome: 'failed', externalOutcome: 'unknown', state: 'unknown'},
  MODEL_RESPONSE_INVALID: {
    phase: 'response',
    localOutcome: 'failed',
    externalOutcome: 'response_received',
    state: 'unknown',
  },
  MODEL_RESPONSE_BLOCKED: {
    phase: 'response',
    localOutcome: 'discarded',
    externalOutcome: 'response_received',
    state: 'unknown',
  },
  MODEL_RESULT_DISCARDED: {
    phase: 'result',
    localOutcome: 'discarded',
    externalOutcome: 'response_received',
    state: 'unknown',
  },
  MODEL_UNKNOWN_ERROR: {phase: 'transport', localOutcome: 'failed', externalOutcome: 'unknown', state: 'unknown'},
  REQUEST_INTERRUPTED: {phase: 'recovery', localOutcome: 'interrupted', externalOutcome: 'unknown', state: 'unknown'},
};
const rejectedStatuses = new Set([400, 401, 403, 404, 405, 413, 415, 422, 429]);
export const rejectionCode = status =>
  rejectedStatuses.has(status) ? 'MODEL_REJECTED_' + status : 'MODEL_HTTP_UNKNOWN';
export function outcomeForCode(code) {
  if (Object.hasOwn(outcomes, code)) return Object.freeze({...outcomes[code]});
  const match = /^MODEL_REJECTED_(\d{3})$/.exec(code || '');
  if (match && rejectedStatuses.has(Number(match[1])))
    return Object.freeze({
      phase: 'response',
      localOutcome: 'rejected',
      externalOutcome: 'rejected',
      state: 'failed',
      httpStatus: Number(match[1]),
    });
  return null;
}
export class ModelCallError extends Error {
  constructor(code, message) {
    super(message);
    const outcome = outcomeForCode(code);
    if (!outcome) throw new Error('Unknown model error category');
    Object.defineProperties(this, {code: {value: code, enumerable: true}, outcome: {value: outcome, enumerable: true}});
  }
}
export function waitModelResult(result, signal) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', stop);
      fn(value);
    };
    const stop = () => finish(reject, signal.reason || new Error('本轮已停止。'));
    signal.addEventListener('abort', stop, {once: true});
    Promise.resolve(result).then(
      value => finish(resolve, value),
      cause => finish(reject, cause)
    );
    if (signal.aborted) stop();
  });
}
export function modelRequestOutcome(row) {
  if (row.status === 'completed')
    return {phase: 'result', localOutcome: 'completed', externalOutcome: 'response_received', state: 'succeeded'};
  const known = outcomeForCode(row.error_code);
  if (known) return known;
  if (row.status === 'interrupted') return outcomeForCode('REQUEST_INTERRUPTED');
  if (row.status === 'cancelled') return outcomeForCode('MODEL_CANCELLED_UNKNOWN');
  if (row.status === 'preparing')
    return {phase: 'pre_submit', localOutcome: 'preparing', externalOutcome: 'not_submitted', state: 'proposed'};
  if (row.status === 'submitted')
    return {phase: 'transport', localOutcome: 'pending', externalOutcome: 'unknown', state: 'submitted'};
  return outcomeForCode('MODEL_UNKNOWN_ERROR');
}
export function outcomeLabel(outcome) {
  const local = {
    preparing: '本地准备中',
    pending: '本地等待中',
    completed: '本地处理完成',
    failed: '本地处理失败',
    rejected: '本地收到拒绝',
    timed_out: '本地等待超时',
    cancelled: '本地已取消',
    discarded: '本地未采用结果',
    interrupted: '本地处理已中断',
  };
  const external = {
    not_submitted: '外部请求未提交',
    rejected: '服务已明确拒绝',
    unknown: '外部结果未知',
    response_received: '已收到服务响应（不证明QQ或其他现实操作完成）',
  };
  if (!local[outcome.localOutcome] || !external[outcome.externalOutcome]) throw new Error('操作结果类别无效');
  return local[outcome.localOutcome] + '；' + external[outcome.externalOutcome];
}
