import {TextDecoder} from 'node:util';

export const REQUEST_BYTES = 64 * 1024;
export const RESPONSE_BYTES = 256 * 1024;

export class LocalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LocalError';
    this.code = code;
  }
}

export const isRecord = value =>
  value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
export const hasOnly = (record, allowed) =>
  Reflect.ownKeys(record).every(
    key => allowed.includes(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(record, key), 'value')
  );
export const exactFields = (record, fields) =>
  isRecord(record) && Reflect.ownKeys(record).length === fields.length && hasOnly(record, fields);
export const failure = (id, error) => ({id, ok: false, error: {code: error.code, message: error.message}});
export const validId = value =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(value);
const validRequestId = value => validId(value) || (Number.isSafeInteger(value) && value >= 0);

const methods = new Map([
  ['turn.submit', 'submit'],
  ['turn.status', 'status'],
  ['turn.read', 'read'],
]);
const isTurnMethod = method => methods.has(method);
const methodNotAllowed = () => new LocalError('METHOD_NOT_ALLOWED', '仅接受 turn.submit、turn.status 和 turn.read。');
const turnFailure = () => new LocalError('TURN_ERROR', '核心回合请求未完成。');
const unbound = () => new LocalError('TURN_UNBOUND', '宿主尚未绑定回合接口。');
const longFrame = () => new LocalError('LINE_TOO_LONG', 'JSON 行超过字节上限。');
const badJson = () => new LocalError('INVALID_JSON', '请发送一行有效的 JSON。');

export function turnParams(method, params) {
  if (!isRecord(params)) throw new LocalError('BAD_PARAMS', 'params 须是 JSON 对象。');
  if (
    method === 'turn.submit' &&
    exactFields(params, ['submissionId', 'text']) &&
    validId(params.submissionId) &&
    typeof params.text === 'string' &&
    params.text.length <= 10000 &&
    params.text.trim() &&
    params.text.isWellFormed() &&
    !params.text.includes('\0')
  ) {
    return {submissionId: params.submissionId, text: params.text};
  }
  if (method === 'turn.status' && exactFields(params, [])) return {};
  if (method === 'turn.status' && exactFields(params, ['submissionId']) && validId(params.submissionId)) {
    return {submissionId: params.submissionId};
  }
  if (
    (method === 'turn.status' || method === 'turn.read') &&
    exactFields(params, ['turnId']) &&
    validId(params.turnId)
  ) {
    return {turnId: params.turnId};
  }
  throw new LocalError('BAD_PARAMS', '本方法的回合参数格式无效。');
}

/** Capture the trusted host binding once; wire data may never choose a binding. */
export function bindTurnMethods(api) {
  if (!isRecord(api)) throw unbound();
  const bound = new Map();
  for (const [method, name] of methods) {
    const fn = Object.getOwnPropertyDescriptor(api, name)?.value;
    if (typeof fn !== 'function') throw unbound();
    bound.set(method, Function.prototype.bind.call(fn, api));
  }
  return bound;
}

const coreMessages = new Map([
  ['SUBMISSION_CONFLICT', '该提交编号已绑定另一段正文。'],
  ['TURN_ARGUMENTS', '回合参数格式无效。'],
  ['TURN_SCOPE', '当前回合接口的绑定已失效。'],
  ['TURN_RECORD_INVALID', '回合记录校验失败。'],
  ['TURN_TRANSACTION', '宿主正在处理资料事务。'],
  ['TURN_SUBMIT_FAILED', '回合未能受理。'],
  ['MODEL_CONFIGURATION', '宿主的模型配置不可用。'],
  ['RUNTIME_STOPPED', '宿主的回合运行服务已停止。'],
  ['SCENE_CLOSED', '当前会话已关闭。'],
  ['QUEUE_FULL', '宿主的回合队列已满。'],
]);

function coreFailure(error) {
  try {
    const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
    if (coreMessages.has(code)) return new LocalError(code, coreMessages.get(code));
  } catch {
    /* Do not expose an internal error or its fields. */
  }
  return turnFailure();
}

/** Caller must establish authorization before dispatching a frame. */
export function dispatchTurnFrame(frame, bound) {
  if (frame.error) return failure(null, frame.error);
  const request = frame.value;
  const requestId = isRecord(request) && Object.getOwnPropertyDescriptor(request, 'id')?.value;
  const id = validRequestId(requestId) ? requestId : null;
  if (id === null || !exactFields(request, ['id', 'method', 'params']) || typeof request.method !== 'string') {
    return failure(id, new LocalError('BAD_REQUEST', '请求须包含 id、method 和 params。'));
  }
  if (!isTurnMethod(request.method)) return failure(id, methodNotAllowed());
  const method = bound.get(request.method);
  if (typeof method !== 'function') return failure(id, unbound());
  let params;
  try {
    params = turnParams(request.method, request.params);
  } catch (error) {
    if (!(error instanceof LocalError)) throw error;
    return failure(id, error);
  }
  try {
    const value = method(params);
    // CoreTurnAPI returns a synchronous receipt; its runner owns ongoing work.
    if (value instanceof Promise) void value.catch(() => {});
    if (value === undefined || typeof value?.then === 'function') return failure(id, turnFailure());
    return {id, ok: true, value};
  } catch (error) {
    return failure(id, coreFailure(error));
  }
}

/** Bounded UTF-8 JSON lines. Strict TCP mode requires LF and closes on malformed frames. */
export async function* readFrames(stream, limit, {strict = false} = {}) {
  const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
  let first = true;
  let buffer = Buffer.alloc(0);
  let size = 0;
  let overflow = false;

  function add(piece) {
    if (overflow || !piece.length) return;
    const max = typeof limit === 'function' ? limit() : limit;
    const total = size + piece.length;
    if (total > max) {
      overflow = true;
      size = 0;
      buffer = Buffer.alloc(0);
      return;
    }
    if (total > buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(max, Math.max(total, 256, buffer.length * 2)));
      buffer.copy(next, 0, 0, size);
      buffer = next;
    }
    piece.copy(buffer, size);
    size = total;
  }

  function finish() {
    const atStart = first;
    first = false;
    const bytes = overflow ? null : buffer.subarray(0, size);
    size = 0;
    overflow = false;
    if (bytes === null) return {error: longFrame()};
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      return {error: new LocalError('INVALID_UTF8', 'JSON 行须使用有效的 UTF-8。')};
    }
    if (!strict && atStart && text.startsWith('\uFEFF')) text = text.slice(1);
    try {
      return {value: JSON.parse(text)};
    } catch {
      return {error: badJson()};
    }
  }

  for await (const input of stream) {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
    let start = 0;
    for (let end = chunk.indexOf(10, start); end !== -1; end = chunk.indexOf(10, start)) {
      add(chunk.subarray(start, end));
      const frame = finish();
      yield frame;
      if (strict && frame.error) return;
      start = end + 1;
    }
    add(chunk.subarray(start));
    if (strict && overflow) {
      yield {error: longFrame()};
      return;
    }
  }
  if (size || overflow) yield strict ? {error: badJson()} : finish();
}

export function abortable(work, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    const detach = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, {once: true});
    Promise.resolve(work).then(
      value => {
        detach();
        resolve(value);
      },
      error => {
        detach();
        reject(error);
      }
    );
    if (signal.aborted) {
      detach();
      onAbort();
    }
  });
}

export function encodeFrame(value, limit) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw badJson();
  }
  if (typeof json !== 'string') throw badJson();
  if (Buffer.byteLength(json, 'utf8') > limit) throw longFrame();
  return Buffer.from(json + '\n', 'utf8');
}

export function writeFrameBytes(stream, frame, signal) {
  // Await the write callback so a slow consumer applies backpressure.
  signal.throwIfAborted();
  return abortable(
    new Promise((resolve, reject) => {
      stream.write(frame, error => (error ? reject(error) : resolve()));
    }),
    signal
  );
}

export function writeFrame(stream, value, limit, signal) {
  signal.throwIfAborted();
  return writeFrameBytes(stream, encodeFrame(value, limit), signal);
}
