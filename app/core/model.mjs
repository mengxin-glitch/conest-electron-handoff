import {ModelCallError, rejectionCode} from './model-outcome.mjs';
import {modelPayload} from './model-payload.mjs';
export {modelPayload, temperaturePresets} from './model-payload.mjs';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ANSWER_CHARS = 20000;
const MAX_MODEL_NAME_CHARS = 120;

function sanitizeErrorMessage(error, key, fallback) {
  const raw = typeof error?.message === 'string' ? error.message.trim() : '';
  if (!raw) return fallback;
  return key ? raw.split(key).join('[凭证已隐藏]') : raw;
}

export function modelBase(base) {
  let u;
  try {
    u = new URL(base);
  } catch {
    throw new Error('接口地址无效，请填写服务商提供的 OpenAI 兼容地址');
  }
  if (u.username || u.password || u.search || u.hash) throw new Error('模型地址不能包含密码或查询参数');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
    throw new Error('远程模型请使用 HTTPS');
  u.pathname = u.pathname
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/, '')
    .replace(/\/+$/, '');
  return u.href.replace(/\/$/, '');
}

export function modelEndpoint(base) {
  return modelBase(base) + '/chat/completions';
}

export async function listModels({baseUrl, key = '', timeoutMs = 15000, fetchImpl = fetch} = {}) {
  let root;
  try {
    root = modelBase(baseUrl);
  } catch (error) {
    throw error instanceof Error ? error : new Error('接口地址无效，请填写服务商提供的 OpenAI 兼容地址');
  }
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(root + '/models', {
      method: 'GET',
      signal: controller.signal,
      redirect: 'error',
      headers: {Accept: 'application/json', ...(key ? {Authorization: 'Bearer ' + key} : {})},
    });
    if (!response.ok)
      throw new Error(
        response.status === 401 || response.status === 403
          ? '服务商认证失败，请检查 API 密钥'
          : response.status === 404
            ? '这个服务商没有提供模型列表接口，请手动填写模型名'
            : '服务商返回错误（' + response.status + '），未能读取模型列表'
      );
    const raw = await response.text();
    if (raw.length > 1024 * 1024) throw new Error('服务商返回的模型列表过大');
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error('服务商返回的模型列表格式无效');
    }
    const rows = Array.isArray(value?.data) ? value.data : Array.isArray(value) ? value : [];
    const models = [
      ...new Set(
        rows
          .map(row => (typeof row === 'string' ? row : row?.id))
          .filter(id => typeof id === 'string' && id.length > 0 && id.length <= 160)
      ),
    ].slice(0, 200);
    if (!models.length) throw new Error('服务商没有返回可用模型，请手动填写模型名');
    return models;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('读取模型列表超时，请检查网络或手动填写模型名');
    if (error instanceof TypeError) {
      throw new Error('无法连接模型服务，请检查服务是否已启动及接口地址', {cause: error});
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function extractTextContent(content) {
  if (Array.isArray(content)) return content.map(part => part?.text || '').join('');
  return content == null ? '' : String(content);
}

function parseJsonCompletion(raw, {key, requestedModel}) {
  if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) {
    throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型回复过大');
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型响应格式无效，未解析响应正文');
  }
  if (!value || typeof value !== 'object') {
    throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型响应格式无效，未解析响应正文');
  }
  const answer = extractTextContent(value.choices?.[0]?.message?.content);
  if (!answer.trim()) throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型没有返回可显示的文字');
  if (key && answer.includes(key)) {
    throw new ModelCallError('MODEL_RESPONSE_BLOCKED', '模型响应包含凭证，已阻止显示和发送');
  }
  return {
    answer: answer.slice(0, MAX_ANSWER_CHARS),
    usage: value.usage,
    reportedModel: typeof value.model === 'string' ? value.model.slice(0, MAX_MODEL_NAME_CHARS) : null,
    requestedModel,
  };
}

function safePrefixLength(text, secret) {
  if (!secret) return text.length;
  const maxHold = Math.min(text.length, secret.length - 1);
  for (let len = maxHold; len > 0; len--) {
    if (text.endsWith(secret.slice(0, len))) return text.length - len;
  }
  return text.length;
}

function createDeltaEmitter({key, onDelta, controller}) {
  let rawAnswer = '';
  let cappedAnswer = '';
  let pending = '';
  let remaining = MAX_ANSWER_CHARS;

  const emitPiece = piece => {
    if (!piece) return;
    try {
      onDelta(piece);
    } catch (error) {
      if (controller.signal.aborted) throw error;
      throw new ModelCallError('MODEL_RESULT_DISCARDED', sanitizeErrorMessage(error, key, '流式输出回调处理失败'));
    }
  };

  return {
    push(delta) {
      if (!delta) return;
      if (key) {
        rawAnswer += delta;
        if (rawAnswer.includes(key)) {
          throw new ModelCallError('MODEL_RESPONSE_BLOCKED', '模型响应包含凭证，已阻止显示和发送');
        }
      }
      if (remaining <= 0) return;
      const accepted = delta.length > remaining ? delta.slice(0, remaining) : delta;
      remaining -= accepted.length;
      cappedAnswer += accepted;
      pending += accepted;
      const emitUntil = safePrefixLength(pending, key);
      if (emitUntil > 0) {
        const piece = pending.slice(0, emitUntil);
        pending = pending.slice(emitUntil);
        emitPiece(piece);
      }
    },
    flush() {
      if (key && rawAnswer.includes(key)) {
        throw new ModelCallError('MODEL_RESPONSE_BLOCKED', '模型响应包含凭证，已阻止显示和发送');
      }
      if (pending && !controller.signal.aborted) {
        const rest = pending;
        pending = '';
        emitPiece(rest);
      }
      return cappedAnswer;
    },
  };
}

function parseSseJson(trimmed, key) {
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型流式响应格式无效，未解析响应正文');
  }
  if (!value || typeof value !== 'object') {
    throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型流式响应格式无效，未解析响应正文');
  }
  if (value.error) {
    const errObj = typeof value.error === 'string' ? {message: value.error} : value.error;
    const detail = sanitizeErrorMessage(errObj, key, '');
    throw new ModelCallError(
      'MODEL_RESPONSE_INVALID',
      detail ? '模型流式响应返回错误：' + detail : '模型流式响应返回错误'
    );
  }
  return value;
}

function consumeSseEvent(payload, state, emitter, key) {
  const trimmed = payload.trim();
  if (!trimmed) return false;
  if (trimmed === '[DONE]') return true;
  const value = parseSseJson(trimmed, key);
  if (typeof value.model === 'string' && value.model) state.reportedModel = value.model;
  if (value.usage && typeof value.usage === 'object') state.usage = value.usage;
  const choice = value.choices?.[0];
  const content = choice?.delta ? choice.delta.content : choice?.message?.content;
  const delta = extractTextContent(content);
  if (delta) emitter.push(delta);
  return false;
}

function createSseParser({key, requestedModel, onDelta, controller}) {
  const state = {usage: undefined, reportedModel: null};
  const emitter = createDeltaEmitter({key, onDelta, controller});
  const eventLines = [];
  let lineBuffer = '';
  let completed = false;

  const processLine = rawLine => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      if (!eventLines.length) return false;
      const payload = eventLines.join('\n');
      eventLines.length = 0;
      return consumeSseEvent(payload, state, emitter, key);
    }
    if (line.startsWith(':')) return false;
    if (line.startsWith('data:')) {
      eventLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
    }
    return false;
  };

  const drain = flushAll => {
    let idx;
    while (!completed && (idx = lineBuffer.indexOf('\n')) !== -1) {
      const line = lineBuffer.slice(0, idx);
      lineBuffer = lineBuffer.slice(idx + 1);
      if (processLine(line)) completed = true;
    }
    if (!completed && flushAll) {
      if (lineBuffer.length > 0) {
        const tail = lineBuffer;
        lineBuffer = '';
        if (processLine(tail)) completed = true;
      }
      if (!completed && eventLines.length > 0 && processLine('')) completed = true;
    }
    return completed;
  };

  return {
    feed(text) {
      if (completed) return true;
      lineBuffer += text;
      return drain(false);
    },
    finish() {
      if (!completed) drain(true);
      const answer = emitter.flush();
      if (!answer.trim()) throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型没有返回可显示的文字');
      return {
        answer,
        usage: state.usage,
        reportedModel: state.reportedModel ? state.reportedModel.slice(0, MAX_MODEL_NAME_CHARS) : null,
        requestedModel,
      };
    },
  };
}

function releaseReader(reader, eof) {
  const release = () => {
    try {
      reader.releaseLock();
    } catch {
      /* reader already released */
    }
  };
  if (eof) {
    release();
    return;
  }
  reader
    .cancel()
    .catch(() => {})
    .finally(release);
}

async function readSseStream(response, options) {
  const {controller} = options;
  if (!response.body || typeof response.body.getReader !== 'function') {
    const raw = await response.text();
    if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) {
      throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型回复过大');
    }
    const parser = createSseParser(options);
    parser.feed(raw);
    return parser.finish();
  }
  const parser = createSseParser(options);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let eof = false;
  let doneMarker = false;
  const cancelReader = () => {
    reader.cancel().catch(() => {});
  };
  controller.signal.addEventListener('abort', cancelReader, {once: true});
  try {
    while (!doneMarker) {
      if (controller.signal.aborted) throw new Error('aborted');
      const {value, done} = await reader.read();
      if (done) {
        eof = true;
        if (controller.signal.aborted) throw new Error('aborted');
        break;
      }
      if (controller.signal.aborted) throw new Error('aborted');
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型回复过大');
        }
        doneMarker = parser.feed(decoder.decode(value, {stream: true}));
        if (!doneMarker && controller.signal.aborted) throw new Error('aborted');
      }
    }
    if (!doneMarker) parser.feed(decoder.decode());
  } finally {
    controller.signal.removeEventListener('abort', cancelReader);
    releaseReader(reader, eof);
  }
  return parser.finish();
}

function emitFallbackDelta(answer, {key, onDelta, controller}) {
  if (controller.signal.aborted) return;
  try {
    onDelta(answer);
  } catch (error) {
    if (controller.signal.aborted) throw error;
    throw new ModelCallError('MODEL_RESULT_DISCARDED', sanitizeErrorMessage(error, key, '流式输出回调处理失败'));
  }
}

async function readModelResponse(response, {stream, key, requestedModel, onDelta, controller}) {
  if (!stream) {
    return parseJsonCompletion(await response.text(), {key, requestedModel});
  }
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    return readSseStream(response, {key, requestedModel, onDelta, controller});
  }
  const raw = await response.text();
  if (!contentType.includes('application/json') && /^\s*(?:data:|event:|:)/m.test(raw)) {
    if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) {
      throw new ModelCallError('MODEL_RESPONSE_INVALID', '模型回复过大');
    }
    const parser = createSseParser({key, requestedModel, onDelta, controller});
    parser.feed(raw);
    return parser.finish();
  }
  const result = parseJsonCompletion(raw, {key, requestedModel});
  emitFallbackDelta(result.answer, {key, onDelta, controller});
  return result;
}

function serializePayload(config, messages, {stream, key, responseFormat}) {
  let payload;
  try {
    payload = modelPayload(config, messages, {stream, responseFormat});
  } catch (error) {
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', sanitizeErrorMessage(error, key, '模型请求参数准备失败'));
  }
  try {
    return {body: JSON.stringify(payload), requestedModel: payload.model};
  } catch (error) {
    throw new ModelCallError(
      'LOCAL_NOT_SUBMITTED',
      '模型请求序列化失败：' + sanitizeErrorMessage(error, key, '请求内容无法序列化')
    );
  }
}

async function prepareCompleteRequest({config, key, messages, signal, beforeSerialize, onDelta, responseFormat}) {
  if (onDelta != null && typeof onDelta !== 'function') {
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', '流式回调必须是函数');
  }
  if (!config?.baseUrl || !config?.model) {
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', '请先在设置里配置模型');
  }
  let endpoint;
  try {
    endpoint = modelEndpoint(config.baseUrl);
  } catch (error) {
    throw new ModelCallError(
      'LOCAL_NOT_SUBMITTED',
      sanitizeErrorMessage(error, key, '接口地址无效，请填写服务商提供的 OpenAI 兼容地址')
    );
  }
  try {
    if (beforeSerialize) await beforeSerialize();
  } catch (error) {
    if (signal?.aborted) throw new ModelCallError('LOCAL_NOT_SUBMITTED', '本轮已停止，尚未提交模型请求');
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', sanitizeErrorMessage(error, key, '模型请求在提交前未通过本地检查'));
  }
  if (signal?.aborted) throw new ModelCallError('LOCAL_NOT_SUBMITTED', '本轮已停止，尚未提交模型请求');
  const stream = typeof onDelta === 'function';
  const {body, requestedModel} = serializePayload(config, messages, {stream, key, responseFormat});
  return {endpoint, body, requestedModel, stream};
}

function runBeforeSubmit(beforeSubmit, {signal, key}) {
  if (signal?.aborted) throw new ModelCallError('LOCAL_NOT_SUBMITTED', '本轮已停止，尚未提交模型请求');
  if (!beforeSubmit) return;
  let allowed;
  try {
    allowed = beforeSubmit();
  } catch (error) {
    if (signal?.aborted) throw new ModelCallError('LOCAL_NOT_SUBMITTED', '本轮已停止，尚未提交模型请求');
    if (error instanceof ModelCallError) throw error;
    throw new ModelCallError(
      'LOCAL_NOT_SUBMITTED',
      sanitizeErrorMessage(error, key, '模型提交前的来源、权限或停止核对未通过')
    );
  }
  if (allowed !== true) {
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', '模型提交前的来源、权限或停止核对未通过');
  }
}

function httpRejectionError(status) {
  const message =
    status === 401 || status === 403
      ? '模型认证失败，请检查密钥'
      : status === 429
        ? '模型额度或频率受限，请稍后再试'
        : '模型服务返回错误（' + status + '），操作结果需核对';
  return new ModelCallError(rejectionCode(status), message);
}

function toTransportError(error, {controller, signal}) {
  if (error instanceof ModelCallError) return error;
  if (controller.signal.aborted) {
    return new ModelCallError(
      signal?.aborted ? 'MODEL_CANCELLED_UNKNOWN' : 'MODEL_TIMEOUT_UNKNOWN',
      signal?.aborted ? '本轮已停止，外部结果尚未确认' : '模型回复超时，用量暂无法确认'
    );
  }
  return new ModelCallError('MODEL_TRANSPORT_UNKNOWN', '模型连接中断或无法取得响应，外部结果尚未确认');
}

export async function complete({
  config,
  key,
  messages,
  signal,
  beforeSubmit,
  beforeSerialize,
  onDelta,
  responseFormat,
  fetchImpl = fetch,
}) {
  const {endpoint, body, requestedModel, stream} = await prepareCompleteRequest({
    config,
    key,
    messages,
    signal,
    beforeSerialize,
    onDelta,
    responseFormat,
  });
  runBeforeSubmit(beforeSubmit, {signal, key});
  const controller = new AbortController(),
    abort = () => controller.abort();
  signal?.addEventListener('abort', abort, {once: true});
  const timer = setTimeout(abort, config.timeoutMs || 60000);
  try {
    const headers = {
      'Content-Type': 'application/json',
      ...(stream ? {Accept: 'text/event-stream, application/json'} : {}),
      ...(key ? {Authorization: 'Bearer ' + key} : {}),
    };
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      signal: controller.signal,
      redirect: 'error',
      headers,
      body,
    });
    if (!response.ok) throw httpRejectionError(response.status);
    return await readModelResponse(response, {stream, key, requestedModel, onDelta, controller});
  } catch (error) {
    throw toTransportError(error, {controller, signal});
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
