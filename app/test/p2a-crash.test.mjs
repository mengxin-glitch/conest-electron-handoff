import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Store} from '../core/database.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const root = makeTestTempDir('conest-p2a-crash-');
const worker = fileURLToPath(new URL('./p2a-crash-worker.mjs', import.meta.url));

async function terminateAt(directory, stage) {
  const child = fork(worker, [directory, stage], {windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
  const ended = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => (stderr += text));
  try {
    const ready = await Promise.race([
      once(child, 'message').then(([data]) => data),
      ended.then(([code]) => {
        throw new Error(`Worker exited at ${stage}: ${code} ${stderr}`);
      }),
    ]);
    assert.equal(ready.stage, stage);
    assert.equal(child.kill(), true);
    await ended;
    return ready;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

const taskState = {
  queued: 'queued',
  preparing: 'cancelled',
  prepared: 'cancelled',
  submitted: 'unknown',
  accepted: 'unknown',
};
for (const stage of Object.keys(taskState)) {
  test(
    `P2a actual process death at ${stage} preserves bounded recovery across 10 repeats`,
    {timeout: 45000},
    async () => {
      for (let index = 0; index < 10; index++) {
        const directory = path.join(root, `${stage}-${index}`);
        const {roleId} = await terminateAt(directory, stage);
        const store = new Store(directory);
        try {
          const tasks = store.runtime.list(roleId);
          assert.equal(tasks.length, 1);
          const [task] = tasks;
          assert.equal(task.state, taskState[stage]);
          const [request] = store.modelRequests(roleId);
          if (stage === 'preparing' || stage === 'prepared') {
            assert.equal(request.outcome.externalOutcome, 'not_submitted');
            assert.equal(store.usage(roleId).charged, 0);
          }
          if (stage === 'submitted' || stage === 'accepted') {
            assert.ok(store.usage(roleId).charged > 0);
            assert.throws(() => store.runtime.claim(task.id));
          }
          if (stage === 'submitted') assert.equal(request.outcome.externalOutcome, 'unknown');
          if (stage === 'accepted') {
            assert.equal(
              fs.readFileSync(path.join(directory, 'synthetic-external-acceptance.txt'), 'utf8'),
              'one synthetic acceptance'
            );
            assert.equal(task.parts[0].state, 'unknown');
            assert.equal(store.history(roleId, task.room).filter(row => row.speaker === 'assistant').length, 0);
          }
        } finally {
          store.close();
          store.executionLock.close();
        }
      }
    }
  );
}
