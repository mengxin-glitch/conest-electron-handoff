import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {PluginGuard} from '../core/plugin-guard.mjs';

const hostPath = path.join(import.meta.dirname, '..', 'plugins', 'host.mjs');
const pluginsDir = path.join(import.meta.dirname, 'fixtures', 'plugins');

function makeGuard(t, overrides = {}) {
  const guard = new PluginGuard({
    hostPath,
    pluginsDir,
    timeoutMs: 600,
    maxFailures: 3,
    openMs: 60_000,
    restartDelayMs: 50,
    log: () => {},
    ...overrides,
  });
  t.after(async () => {
    await guard.stop();
  });
  return guard;
}

test('a normal plugin answers through the host process', async t => {
  const guard = makeGuard(t);
  assert.deepEqual(await guard.call('ok', 'run', {n: 21}), {doubled: 42});
  assert.equal(await guard.call('ok', 'ping'), 'pong');
  assert.equal(guard.status().state, 'running');
});

test('a plugin that throws is reported without taking the core down', async t => {
  const guard = makeGuard(t);
  await assert.rejects(guard.call('boom', 'run'), error => error.code === 'plugin_error');
  assert.match(guard.status().lastError, /插件自己炸了/u);
  // 核心这边照常能继续调用别的插件。
  assert.deepEqual(await guard.call('ok', 'run', {n: 2}), {doubled: 4});
});

test('a hanging plugin times out and the host is restarted', async t => {
  const guard = makeGuard(t);
  const started = Date.now();
  await assert.rejects(guard.call('hang', 'run'), error => error.code === 'plugin_timeout');
  assert.ok(Date.now() - started < 5000, '超时应该在合理时间内发生');
  assert.deepEqual(await guard.call('ok', 'run', {n: 5}), {doubled: 10});
});

test('a plugin that kills the host does not kill the core', async t => {
  const guard = makeGuard(t);
  await assert.rejects(guard.call('crash', 'run'), /宿主已退出|宿主|插件/u);
  const status = guard.status();
  assert.ok(status.failures >= 1);
  assert.deepEqual(await guard.call('ok', 'run', {n: 7}), {doubled: 14});
  assert.equal(guard.status().state, 'running');
});

test('repeated failures open the circuit and stop calling the plugin host', async t => {
  const guard = makeGuard(t);
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(guard.call('boom', 'run'), error => error.code === 'plugin_error');
  }
  const status = guard.status();
  assert.equal(status.state, 'open');
  assert.equal(status.circuitOpen, true);
  await assert.rejects(guard.call('ok', 'run', {n: 1}), error => error.code === 'circuit_open');
});

test('stopping the guard shuts the host down', async t => {
  const guard = makeGuard(t);
  await guard.call('ok', 'run', {n: 1});
  await guard.stop();
  assert.equal(guard.status().state, 'stopped');
});
