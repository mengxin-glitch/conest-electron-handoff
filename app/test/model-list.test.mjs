import assert from 'node:assert/strict';
import test from 'node:test';
import {listModels, modelEndpoint} from '../core/model.mjs';

test('model endpoint keeps the OpenAI-compatible path stable', () => {
  assert.equal(modelEndpoint('https://api.example.com/v1'), 'https://api.example.com/v1/chat/completions');
  assert.equal(modelEndpoint('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');
  assert.equal(modelEndpoint('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/chat/completions');
});

test('listModels reads the provider model ids and sends the key only to that endpoint', async () => {
  let received;
  const models = await listModels({
    baseUrl: 'https://api.example.com/v1',
    key: 'synthetic-model-key',
    fetchImpl: async (url, options) => {
      received = {url, options};
      return new Response(JSON.stringify({data: [{id: 'model-a'}, {id: 'model-b'}, {id: 'model-a'}]}));
    }
  });
  assert.deepEqual(models, ['model-a', 'model-b']);
  assert.equal(received.url, 'https://api.example.com/v1/models');
  assert.equal(received.options.method, 'GET');
  assert.equal(received.options.headers.Authorization, 'Bearer synthetic-model-key');
});

test('listModels rejects remote plain HTTP and reports provider errors without key leakage', async () => {
  await assert.rejects(listModels({baseUrl: 'http://api.example.com/v1'}), /HTTPS/);
  await assert.rejects(listModels({
    baseUrl: 'https://api.example.com/v1',
    key: 'synthetic-model-key',
    fetchImpl: async () => new Response('{}', {status: 401})
  }), /认证失败/);
});

test('listModels reports an unavailable service with instructions to check the address', async () => {
  await assert.rejects(listModels({
    baseUrl: 'http://127.0.0.1:38471/v1',
    fetchImpl: async () => { throw new TypeError('fetch failed'); }
  }), /无法连接模型服务.*已启动.*地址/);
});
