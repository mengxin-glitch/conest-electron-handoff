import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Studio} from '../core/service.mjs';
import {enterSafeMode} from '../core/safe-mode.mjs';
import {fakeVault} from './fake-vault.mjs';

const address = 'https://first.example.invalid/v1';
const alternate = 'https://second.example.invalid/v1';
const syntheticKey = 'SYNTHETIC_TEST_ONLY';
const modelSettings = {baseUrl: address, model: 'fixture-model'};

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-model-binding-'));
  const vault = fakeVault();
  const modelCalls = [];
  const studio = new Studio({directory: dir, vault, model: async request => {
    modelCalls.push(request);
    return {answer: '合成回执。', usage: {prompt_tokens: 5, completion_tokens: 5}};
  }});
  vault.bind(studio.db);
  t.after(() => {
    const lock = studio.db.executionLock;
    studio.shutdown();
    try { studio.db.close(); } finally { lock.close(); }
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    requests.push({url, auth: request.headers.Authorization, redirect: request.redirect});
    return new Response(JSON.stringify({data: [{id: 'fixture-model'}]}));
  });
  const roleId = studio.saveRole({name: '合成角色'}).id;
  await studio.saveModel({roleId, ...modelSettings, key: syntheticKey});
  return {studio, vault, requests, roleId, modelCalls};
}

test('model list resolves saved credentials only for the same canonical address', async t => {
  const {studio, vault, requests, roleId} = await fixture(t);
  const reads = t.mock.method(vault, 'get');
  assert.deepEqual(await studio.listModels({roleId, baseUrl: address + '/chat/completions/'}), {models: ['fixture-model']});
  assert.deepEqual(requests, [{url: address + '/models', auth: 'Bearer ' + syntheticKey, redirect: 'error'}]);
  for (const baseUrl of [alternate, address + '/another-root']) {
    await assert.rejects(studio.listModels({roleId, baseUrl}), {code: 'MODEL_CREDENTIAL_REQUIRED'});
  }
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(requests.length, 1);
});

test('anonymous lookup and an explicit new key never borrow a saved one', async t => {
  const {studio, vault, requests, roleId} = await fixture(t);
  const reads = t.mock.method(vault, 'get');
  await studio.listModels({roleId, baseUrl: alternate, authMode: 'none'});
  await studio.listModels({roleId, baseUrl: alternate, key: 'SYNTHETIC_NEW'});
  assert.deepEqual(requests.map(r => r.auth), [undefined, 'Bearer SYNTHETIC_NEW']);
  assert.equal(reads.mock.callCount(), 0);
});

test('model list rechecks safe mode after unlocking the vault', async t => {
  const {studio, vault, requests, roleId} = await fixture(t);
  const get = vault.get.bind(vault);
  t.mock.method(vault, 'get', async ref => {
    const value = await get(ref);
    enterSafeMode(studio.db, '合成查验');
    return value;
  });
  await assert.rejects(studio.listModels({roleId}), {code: 'SAFE_MODE'});
  await assert.rejects(studio.listModels({roleId, authMode: 'none'}), {code: 'SAFE_MODE'});
  assert.deepEqual(requests, []);
});

test('saving a different endpoint detaches the credential in the shared core', async t => {
  const {studio, roleId, modelCalls} = await fixture(t);
  const first = studio.db.modelConfig(roleId);
  await studio.saveModel({roleId, ...modelSettings, baseUrl: address + '/chat/completions/', model: 'same-provider'});
  assert.equal(studio.db.modelConfig(roleId).credentialRef, first.credentialRef);
  const changed = await studio.saveModel({roleId, ...modelSettings, baseUrl: alternate});
  assert.equal(changed.status, 'needs_credentials');
  assert.equal(studio.db.modelConfig(roleId).credentialRef, null);
  await assert.rejects(studio.chat({roleId, content: '合成新来信。'}), /密钥|凭证/);
  assert.equal(modelCalls.length, 0);
});

test('an old mismatched revision is never used for listing, chatting or templates', async t => {
  const {studio, vault, requests, roleId, modelCalls} = await fixture(t);
  const old = studio.db.modelConfig(roleId), id = randomUUID();
  // Emulate a legacy immutable row without using any live key or network.
  studio.db.db.prepare('INSERT INTO model_configs VALUES(?,?,?,?,?,?,?,?)').run(id, roleId, old.version + 1,
    JSON.stringify({...old.settings, baseUrl: alternate}), old.credentialRef, 'configured', 'manual', Date.now());
  studio.db.db.prepare('UPDATE role_model_heads SET config_id=? WHERE role_id=?').run(id, roleId);
  const reads = t.mock.method(vault, 'get');
  assert.equal(studio.db.publicModelConfig(roleId).status, 'needs_credentials');
  await assert.rejects(studio.listModels({roleId}), {code: 'MODEL_CREDENTIAL_REQUIRED'});
  await assert.rejects(studio.chat({roleId, content: '合成新来信。'}), /设置密钥/);
  studio.db.useModelAsTemplate(roleId);
  const other = studio.saveRole({name: '另一个合成角色'}).id;
  assert.equal(studio.db.publicModelConfig(other).hasCredential, false);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(requests.length, 0);
  assert.equal(modelCalls.length, 0);
});
