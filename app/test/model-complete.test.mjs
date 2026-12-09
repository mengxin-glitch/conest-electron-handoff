import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {complete, modelPayload} from '../core/model.mjs';

const validConfig = {baseUrl: 'https://api.example.com/v1', model: 'chat-model'};
const sampleMessages = [{role: 'user', content: '你好'}];

function streamFromChunks(chunks, {contentType = 'text/event-stream; charset=utf-8'} = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return new Response(body, {status: 200, headers: {'Content-Type': contentType}});
}

test('pre-submit validation preserves specific error causes under LOCAL_NOT_SUBMITTED', async () => {
  let fetchCalls = 0;
  const neverFetch = async () => {
    fetchCalls++;
    throw new Error('fetch must not be called');
  };

  await assert.rejects(
    complete({config: {baseUrl: '', model: 'm'}, messages: sampleMessages, fetchImpl: neverFetch}),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('请先在设置里配置模型')
  );

  await assert.rejects(
    complete({config: {baseUrl: 'https://api.example.com/v1', model: ''}, messages: sampleMessages, fetchImpl: neverFetch}),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('请先在设置里配置模型')
  );

  await assert.rejects(
    complete({config: {baseUrl: 'http://api.example.com/v1', model: 'm'}, messages: sampleMessages, fetchImpl: neverFetch}),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('远程模型请使用 HTTPS')
  );

  await assert.rejects(
    complete({config: {baseUrl: 'not-a-valid-url', model: 'm'}, messages: sampleMessages, fetchImpl: neverFetch}),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('接口地址无效')
  );

  await assert.rejects(
    complete({
      config: {baseUrl: 'https://user:pass@api.example.com/v1', model: 'm'},
      messages: sampleMessages,
      fetchImpl: neverFetch,
    }),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('模型地址不能包含密码或查询参数')
  );

  await assert.rejects(
    complete({
      config: {baseUrl: 'https://api.example.com/v1?foo=bar', model: 'm'},
      messages: sampleMessages,
      fetchImpl: neverFetch,
    }),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('模型地址不能包含密码或查询参数')
  );

  const circular = {role: 'user', content: 'x'};
  circular.self = circular;
  await assert.rejects(
    complete({config: validConfig, messages: [circular], fetchImpl: neverFetch}),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('模型请求序列化失败')
  );

  await assert.rejects(
    complete({config: validConfig, messages: sampleMessages, onDelta: 'not-a-fn', fetchImpl: neverFetch}),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('流式回调必须是函数')
  );

  assert.equal(fetchCalls, 0);
});

test('pre-submit hooks redact secrets and honor abort before submission', async () => {
  let fetchCalls = 0;
  const neverFetch = async () => {
    fetchCalls++;
    throw new Error('fetch must not be called');
  };

  await assert.rejects(
    complete({
      config: validConfig,
      key: 'SYNTHETIC_SECRET_KEY',
      messages: sampleMessages,
      beforeSerialize: async () => {
        throw new Error('校验失败包含 SYNTHETIC_SECRET_KEY');
      },
      fetchImpl: neverFetch,
    }),
    err =>
      err.code === 'LOCAL_NOT_SUBMITTED' &&
      err.message.includes('校验失败包含 [凭证已隐藏]') &&
      !err.message.includes('SYNTHETIC_SECRET_KEY')
  );

  const abortInSerialize = new AbortController();
  await assert.rejects(
    complete({
      config: validConfig,
      messages: sampleMessages,
      signal: abortInSerialize.signal,
      beforeSerialize: async () => {
        abortInSerialize.abort();
      },
      fetchImpl: neverFetch,
    }),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('本轮已停止，尚未提交模型请求')
  );

  await assert.rejects(
    complete({
      config: validConfig,
      messages: sampleMessages,
      beforeSubmit: () => false,
      fetchImpl: neverFetch,
    }),
    err => err.code === 'LOCAL_NOT_SUBMITTED' && err.message.includes('来源、权限或停止核对未通过')
  );

  await assert.rejects(
    complete({
      config: validConfig,
      key: 'SYNTHETIC_SECRET_KEY',
      messages: sampleMessages,
      beforeSubmit: () => {
        throw new Error('上下文已失效 SYNTHETIC_SECRET_KEY');
      },
      fetchImpl: neverFetch,
    }),
    err =>
      err.code === 'LOCAL_NOT_SUBMITTED' &&
      err.message.includes('上下文已失效 [凭证已隐藏]') &&
      !err.message.includes('SYNTHETIC_SECRET_KEY')
  );

  assert.equal(fetchCalls, 0);
});

test('modelPayload supports optional stream flag while keeping default false', () => {
  assert.equal(modelPayload(validConfig, sampleMessages).stream, false);
  assert.equal(modelPayload(validConfig, sampleMessages, {stream: true}).stream, true);
});

test('complete streams SSE deltas across arbitrary UTF-8 and CRLF chunk splits', async () => {
  const fullText = '共栖世界';
  const chineseBytes = Buffer.from(fullText, 'utf8');
  // Split inside a 3-byte UTF-8 character across chunk boundaries.
  const firstEventPrefix = Buffer.from('data: {"model":"chat-model-v2","choices":[{"delta":{"content":"', 'utf8');
  const firstEventSuffix = Buffer.from('"}}]}\r', 'utf8');
  const chunk1 = Buffer.concat([firstEventPrefix, chineseBytes.subarray(0, 4)]);
  const chunk2 = Buffer.concat([chineseBytes.subarray(4), firstEventSuffix]);
  const chunk3 = '\n\r\n: keep-alive comment\n\n';
  const chunk4 =
    'data: {"choices":[{"delta":{"content":[{"type":"text","text":"，晚安"}]}}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\n' +
    'data: [DONE]\n\ndata: {ignored-after-done\n\n';

  let sentRequest;
  const deltas = [];
  const result = await complete({
    config: validConfig,
    messages: sampleMessages,
    onDelta: text => deltas.push(text),
    fetchImpl: async (url, req) => {
      sentRequest = {url, headers: req.headers, redirect: req.redirect, body: JSON.parse(req.body)};
      return streamFromChunks([chunk1, chunk2, chunk3, chunk4]);
    },
  });

  assert.equal(sentRequest.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(sentRequest.redirect, 'error');
  assert.equal(sentRequest.body.stream, true);
  assert.match(sentRequest.headers.Accept, /text\/event-stream/);
  assert.deepEqual(deltas, ['共栖世界', '，晚安']);
  assert.deepEqual(result, {
    answer: '共栖世界，晚安',
    usage: {prompt_tokens: 12, completion_tokens: 8},
    reportedModel: 'chat-model-v2',
    requestedModel: 'chat-model',
  });
});

test('complete falls back cleanly when provider replies with JSON instead of SSE', async () => {
  const deltas = [];
  const result = await complete({
    config: validConfig,
    messages: sampleMessages,
    onDelta: text => deltas.push(text),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          model: 'json-fallback-model',
          choices: [{message: {content: '普通 JSON 回退回复'}}],
          usage: {prompt_tokens: 4, completion_tokens: 6},
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}}
      ),
  });

  assert.deepEqual(deltas, ['普通 JSON 回退回复']);
  assert.equal(result.answer, '普通 JSON 回退回复');
  assert.equal(result.reportedModel, 'json-fallback-model');
  assert.deepEqual(result.usage, {prompt_tokens: 4, completion_tokens: 6});
});

test('complete accepts clean SSE EOF without [DONE] marker', async () => {
  const deltas = [];
  const result = await complete({
    config: validConfig,
    messages: sampleMessages,
    onDelta: text => deltas.push(text),
    fetchImpl: async () =>
      streamFromChunks([
        'data: {"choices":[{"delta":{"content":"前半句"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"后半句"},"finish_reason":"stop"}]}\n\n',
      ]),
  });

  assert.deepEqual(deltas, ['前半句', '后半句']);
  assert.equal(result.answer, '前半句后半句');
});

test('streaming blocks credential leakage even when secret is split across SSE chunks', async () => {
  const secret = 'sk-secret-token-99';
  const deltas = [];
  await assert.rejects(
    complete({
      config: validConfig,
      key: secret,
      messages: sampleMessages,
      onDelta: text => deltas.push(text),
      fetchImpl: async () =>
        streamFromChunks([
          'data: {"choices":[{"delta":{"content":"前缀 sk-sec"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"ret-tok"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"en-99 后缀"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
    }),
    err => err.code === 'MODEL_RESPONSE_BLOCKED' && err.outcome.externalOutcome === 'response_received'
  );
  assert.equal(deltas.join(''), '前缀 ');
  assert.equal(deltas.join('').includes('sk-'), false);

  // Partial prefix that turns out NOT to be the secret still streams cleanly.
  const safeDeltas = [];
  const safeResult = await complete({
    config: validConfig,
    key: secret,
    messages: sampleMessages,
    onDelta: text => safeDeltas.push(text),
    fetchImpl: async () =>
      streamFromChunks([
        'data: {"choices":[{"delta":{"content":"看看 sk-sec"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ond 没问题"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
  });
  assert.equal(safeDeltas.join(''), '看看 sk-second 没问题');
  assert.equal(safeResult.answer, '看看 sk-second 没问题');
});

test('streaming cancellation and timeout preserve unknown external outcome without retries', async () => {
  // 1. User cancellation mid-stream
  let calls = 0;
  let cancelledStream = false;
  const userAbort = new AbortController();
  const deltas = [];
  const pendingCancel = complete({
    config: validConfig,
    messages: sampleMessages,
    signal: userAbort.signal,
    onDelta: text => {
      deltas.push(text);
      userAbort.abort();
    },
    fetchImpl: async () => {
      calls++;
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"片段一"}}]}\n\n'));
        },
        cancel() {
          cancelledStream = true;
        },
      });
      return new Response(body, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
    },
  });

  await assert.rejects(
    pendingCancel,
    err => err.code === 'MODEL_CANCELLED_UNKNOWN' && err.outcome.externalOutcome === 'unknown'
  );
  assert.deepEqual(deltas, ['片段一']);
  assert.equal(calls, 1);
  assert.equal(cancelledStream, true);

  // 2. Mid-stream timeout
  let timeoutCalls = 0;
  await assert.rejects(
    complete({
      config: {...validConfig, timeoutMs: 25},
      messages: sampleMessages,
      onDelta: () => {},
      fetchImpl: async () => {
        timeoutCalls++;
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"卡住"}}]}\n\n'));
          },
        });
        return new Response(body, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
      },
    }),
    err => err.code === 'MODEL_TIMEOUT_UNKNOWN' && err.outcome.externalOutcome === 'unknown'
  );
  assert.equal(timeoutCalls, 1);
});

test('streaming rejects malformed JSON, mid-stream provider errors, empty replies, oversized streams, and callback throws', async () => {
  await assert.rejects(
    complete({
      config: validConfig,
      messages: sampleMessages,
      onDelta: () => {},
      fetchImpl: async () => streamFromChunks(['data: {broken-json}\n\n']),
    }),
    err => err.code === 'MODEL_RESPONSE_INVALID' && err.outcome.externalOutcome === 'response_received'
  );

  await assert.rejects(
    complete({
      config: validConfig,
      key: 'SYNTHETIC_SECRET',
      messages: sampleMessages,
      onDelta: () => {},
      fetchImpl: async () =>
        streamFromChunks(['data: {"error":{"message":"上游过载 SYNTHETIC_SECRET"}}\n\n']),
    }),
    err =>
      err.code === 'MODEL_RESPONSE_INVALID' &&
      err.message.includes('上游过载 [凭证已隐藏]') &&
      !err.message.includes('SYNTHETIC_SECRET')
  );

  await assert.rejects(
    complete({
      config: validConfig,
      messages: sampleMessages,
      onDelta: () => {},
      fetchImpl: async () => streamFromChunks(['data: [DONE]\n\n']),
    }),
    err => err.code === 'MODEL_RESPONSE_INVALID' && err.message.includes('没有返回可显示的文字')
  );

  const huge = 'a'.repeat(2 * 1024 * 1024 + 64);
  await assert.rejects(
    complete({
      config: validConfig,
      messages: sampleMessages,
      onDelta: () => {},
      fetchImpl: async () => streamFromChunks([huge]),
    }),
    err => err.code === 'MODEL_RESPONSE_INVALID' && err.message.includes('模型回复过大')
  );

  await assert.rejects(
    complete({
      config: validConfig,
      messages: sampleMessages,
      onDelta: () => {
        throw new Error('渲染器已卸载');
      },
      fetchImpl: async () => streamFromChunks(['data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n']),
    }),
    err => err.code === 'MODEL_RESULT_DISCARDED' && err.message.includes('渲染器已卸载')
  );

  let deltaCount = 0;
  await assert.rejects(
    complete({
      config: validConfig,
      messages: sampleMessages,
      onDelta: () => {
        deltaCount++;
      },
      fetchImpl: async () => new Response('unauthorized', {status: 401}),
    }),
    err => err.code === 'MODEL_REJECTED_401' && err.outcome.externalOutcome === 'rejected'
  );
  assert.equal(deltaCount, 0);
});

test('complete streams end-to-end over a real loopback HTTP SSE server', async t => {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
    });
    req.on('end', () => {
      const payload = JSON.parse(raw);
      assert.equal(payload.stream, true);
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache'});
      res.write('data: {"model":"loopback-sse","choices":[{"delta":{"role":"assistant"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"，第二段"}}]}\n\n');
        res.write('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 10);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      })
  );

  const deltas = [];
  const result = await complete({
    config: {baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'loopback-model'},
    messages: sampleMessages,
    onDelta: text => deltas.push(text),
  });

  assert.deepEqual(deltas, ['第一段', '，第二段']);
  assert.deepEqual(result, {
    answer: '第一段，第二段',
    usage: {prompt_tokens: 3, completion_tokens: 5},
    reportedModel: 'loopback-sse',
    requestedModel: 'loopback-model',
  });
});
