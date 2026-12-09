import fs from 'node:fs';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {fakeVault} from './fake-vault.mjs';
import {enableSyntheticAutomatic} from './runtime-fixture.mjs';

const [directory, stage] = process.argv.slice(2);
const vault = fakeVault();
const studio = new Studio({
  directory,
  vault,
  model: async () => ({answer: 'synthetic output', usage: {prompt_tokens: 10, completion_tokens: 5}}),
});
vault.bind(studio.db);
enableSyntheticAutomatic(studio);
const role = studio.saveRole({name: 'crash role'});
await studio.saveModel({roleId: role.id, baseUrl: 'https://example.invalid/v1', model: 'fake', authMode: 'none'});

function block(data) {
  process.send({...data, roleId: role.id}, () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));
}

if (stage === 'accepted') {
  const accountId = studio.db.saveAccount({
    roleId: role.id,
    wsUrl: 'ws://127.0.0.1:1',
    selfId: '55555',
    owners: '12345',
    replyEnabled: true,
  });
  const account = studio.db.accounts()[0];
  const connection = {
    generation: 1,
    verifiedGeneration: 1,
    status: 'connected',
    login: {id: '55555', generation: 1},
    call(_action, _args, _timeout, {beforeSend} = {}) {
      beforeSend?.();
      fs.writeFileSync(path.join(directory, 'synthetic-external-acceptance.txt'), 'one synthetic acceptance');
      block({stage});
      return new Promise(() => {});
    },
  };
  studio.connections.set(accountId, connection);
  void studio.incoming(account, connection, {
    self_id: 55555,
    user_id: 12345,
    message_type: 'private',
    message_id: 1,
    message: [{type: 'text', data: {text: 'input'}}],
  });
} else {
  const input = studio.db.addMessage(role.id, 'desktop', 'user', 'input');
  const task = studio.db.runtime.createTask({
    roleId: role.id,
    input: {text: 'input', messageId: input, images: [], sourceProof: studio.runner.sourceProof(input)},
  });
  if (stage !== 'queued') {
    studio.db.runtime.claim(task.id);
    const config = studio.db.modelConfig(role.id);
    const requestId = studio.db.startModelRequest(role.id, config, 'desktop', 'desktop', false);
    if (stage !== 'preparing') {
      const attempt = studio.db.runtime.prepareAttempt(task.id, 'model', {requestId});
      const budget = studio.db.runtime.budget.reserve(attempt.id, {tokens: 100});
      if (stage === 'submitted') studio.db.submitModelRequest(requestId, budget.usageId, {attemptId: attempt.id});
    }
  }
  block({stage, taskId: task.id});
}
