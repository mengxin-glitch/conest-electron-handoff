import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {complete, modelPayload} from '../core/model.mjs';
import {normalizeModelSettings} from '../core/role-models.mjs';

const messages = [{role:'user',content:'合流验收问题'}];
const settings = {baseUrl:'http://127.0.0.1:9/v1',model:'test-model',authMode:'none'};

test('发挥度通过标准请求发送，空档保留自定温度或服务商默认', async t => {
  const received = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url,'/v1/chat/completions');
      let body = '';
      for await (const chunk of request) body += chunk.toString('utf8');
      received.push(JSON.parse(body));
      response.setHeader('Content-Type','application/json');
      response.end(JSON.stringify({model:'test-model',choices:[{message:{content:'本机验收'}}]}));
    } catch { response.writeHead(400).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {server.close(resolve);server.closeAllConnections();}));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  for (const [temperaturePreset, temperature, expected] of [
    ['steady', 1.4, 0.7], ['natural', 0.4, 0.9], ['lively', 0.2, 1.15], ['', 0, 0], [undefined, null, null],
  ]) {
    const config = normalizeModelSettings({...settings,baseUrl,temperaturePreset,temperature});
    await complete({config,messages});
    const sent = received.at(-1);
    assert.deepEqual(sent,modelPayload(config,messages));
    if (expected === null) assert(!Object.hasOwn(sent,'temperature'));
    else assert.equal(sent.temperature,expected);
    assert(!Object.hasOwn(sent,'seed'));
  }
  assert.equal(received.length,5);
});

test('旧配置的数值温度与视觉模型有效，未知档位拒收', () => {
  const config = normalizeModelSettings({...settings, visionModel:'image-model',temperature:1.4});
  assert(!Object.hasOwn(config,'temperaturePreset'));
  assert.deepEqual(modelPayload(config,[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]}]).model,'image-model');
  assert.equal(modelPayload(config,messages).temperature,1.4);
  assert.throws(() => normalizeModelSettings({...settings,temperaturePreset:'constructor'}), /档位/);
});
