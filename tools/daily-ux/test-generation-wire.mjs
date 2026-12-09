import assert from 'node:assert/strict';
import http from 'node:http';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

// 驱动发行包内的真实 model.mjs 与 generation-profile.mjs，
// 用本机回环服务抓取实际发出的请求体。
const app = process.env.CONEST_GEN_APP;
assert(app, '需要 CONEST_GEN_APP 指向已解包的应用目录');

async function captureRequest({config, action}) {
  const {resolveGeneration} = await import(pathToFileURL(path.join(app, 'core/generation-profile.mjs')).href);
  const {complete} = await import(pathToFileURL(path.join(app, 'core/model.mjs')).href);
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      model: 'probe', choices: [{message: {content: 'ok'}}],
      usage: {prompt_tokens: 1, completion_tokens: 1}, system_fingerprint: 'fp_test_123',
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  try {
    const generation = resolveGeneration(config, action);
    const result = await complete({
      config: {baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'probe', maxOutputTokens: 321, ...generation},
      key: '', messages: [{role: 'user', content: 'ping'}],
    });
    assert.equal(seen.length, 1, '应当只有一个请求');
    return {body: seen[0], result, generation};
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test('未设置档位时请求体不含 temperature 字段', async () => {
  const {body} = await captureRequest({config: {}, action: undefined});
  assert.equal(Object.hasOwn(body, 'temperature'), false);
  assert.equal(body.max_tokens, 321);
});

test('三档分别发出对应温度', async () => {
  for (const [preset, expected] of [['steady', 0.7], ['natural', 0.9], ['lively', 1.15]]) {
    const {body} = await captureRequest({config: {temperaturePreset: preset}, action: undefined});
    assert.equal(body.temperature, expected, preset);
  }
});

test('记忆提议轮次即使选了活泼，也按稳发送', async () => {
  const {body, generation} = await captureRequest({config: {temperaturePreset: 'lively'}, action: 'chat_memory_candidate'});
  assert.equal(body.temperature, 0.7);
  assert.equal(generation.generationSource, 'mandatory');
});

test('自定义温度在无档位时原样发送', async () => {
  const {body} = await captureRequest({config: {temperature: 1.37}, action: undefined});
  assert.equal(body.temperature, 1.37);
});

test('服务商返回的 system_fingerprint 被保留', async () => {
  const {result} = await captureRequest({config: {temperaturePreset: 'natural'}, action: undefined});
  assert.equal(result.systemFingerprint, 'fp_test_123');
});
