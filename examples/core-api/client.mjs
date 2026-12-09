import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {
  LocalError, REQUEST_BYTES, RESPONSE_BYTES, abortable,
  failure, isRecord, readFrames, takeProfile, turnParams, validId, writeFrame,
} from './protocol.mjs';
import {readPairingCode} from './pairing-input.mjs';

const hostPath = fileURLToPath(new URL('./host.mjs', import.meta.url));
const waitMs = 30_000;
const terminal = new Set(['completed', 'failed', 'unknown', 'cancelled', 'expired']);
const inProgress = new Set(['queued', 'running', 'ready', 'sending']);
const usage = `用法（--profile 与 --shared 互斥，置于子命令之前）：
  node client.mjs [--profile=名称] submit <提交号> <合成文字>
  node client.mjs [--profile=名称] status [回合号]
  node client.mjs [--profile=名称] status --submission-id <提交号>
  node client.mjs [--profile=名称] read <回合号>
  node client.mjs --shared submit <提交号> <合成文字> [--no-wait]
  node client.mjs --shared status [回合号]
  node client.mjs --shared status --submission-id <提交号>
  node client.mjs --shared read <回合号>
默认资料：core-api-lab。共享模式从标准输入首行读取配对码。
submit 默认等到终态；共享模式加 --no-wait 时收到受理回执即退出。`;
const usageError = () => new LocalError('USAGE', '命令或参数个数无效，请运行 node client.mjs --help。');
const protocolError = (shared = false) => shared
  ? new LocalError('SHARE_PROTOCOL', '本机共享接口返回了格式无效的回执，请用原提交号核对回合。')
  : new LocalError('HOST_PROTOCOL', '本机 Host 返回了格式无效的回执。');
const hostExitError = () => new LocalError('HOST_EXIT', '本机 Host 退出异常，请用原提交号核对回合。');
const waitError = () => new LocalError('WAIT_TIMEOUT', '等待回合终态超时，请使用原提交号查询状态。');
const pipeError = () => new LocalError('PIPE_ERROR', '本机 Host 的管道已断开。');
const shareDisconnectError = () => new LocalError('SHARE_DISCONNECTED', '本机共享请求未完成，请核对桌面共享状态；已提交时使用原提交号查询。');
const usageCodes = new Set(['USAGE', 'BAD_PARAMS', 'PROFILE_NOT_ALLOWED', 'SHARE_PAIRING_REQUIRED', 'SHARE_PAIRING_INVALID']);

function parseCommand(args) {
  const shared = args[0] === '--shared';
  if (shared) args.shift();
  const profile = shared ? null : takeProfile(args);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return {help: true};
  const [command, ...values] = args;
  const method = `turn.${command}`;
  const noWait = shared && command === 'submit' && values.length === 3 && values[2] === '--no-wait';
  if (noWait) values.pop();
  let params;
  if (command === 'submit' && values.length === 2) {
    params = {submissionId: values[0], text: values[1]};
  } else if (command === 'status' && values.length === 2 && values[0] === '--submission-id') {
    params = {submissionId: values[1]};
  } else if (command === 'status' && values.length === 0) {
    params = {};
  } else if (['status', 'read'].includes(command) && values.length === 1 && values[0] !== '--shared' &&
      !(shared && values[0] === '--no-wait')) {
    params = {turnId: values[0]};
  } else {
    throw usageError();
  }
  return {profile, shared, method, params: turnParams(method, params), noWait};
}

function connect(profile, signal) {
  const env = {...process.env};
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'NODE_OPTIONS') delete env[key];
  const child = spawn(process.execPath, [hostPath, `--profile=${profile}`], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const disruption = new AbortController();
  child.on('error', () => disruption.abort(hostExitError()));
  child.stdout.on('error', () => disruption.abort(pipeError()));
  // A startup failure can close stdin before our first write, while leaving its
  // structured error available on stdout. Keep reading for that reply.
  child.stdin.on('error', () => {});
  const ended = new Promise(resolve => child.once('close', resolve));
  const frames = readFrames(child.stdout, RESPONSE_BYTES);
  let id = 0;

  return {
    async call(method, params, milliseconds = 10_000) {
      const request = {id: ++id, method, params};
      const timeout = AbortSignal.timeout(milliseconds);
      const channel = AbortSignal.any([signal, disruption.signal, timeout]);
      void writeFrame(child.stdin, request, REQUEST_BYTES, channel).catch(() => {});
      let frame;
      try {
        ({value: frame} = await abortable(frames.next(), channel));
      } catch (error) {
        if (timeout.aborted && !signal.aborted && !disruption.signal.aborted) {
          throw new LocalError('HOST_TIMEOUT', '本机 Host 响应超时，请用原提交号核对回合。');
        }
        throw error;
      }
      if (!frame) throw pipeError();
      const reply = frame.value;
      if (frame.error || !isRecord(reply) || (reply.id !== request.id && !(reply.id === null && reply.ok === false))) {
        throw protocolError();
      }
      if (reply.ok === true && Object.hasOwn(reply, 'value')) return reply;
      if (reply.ok === false && isRecord(reply.error) && typeof reply.error.code === 'string' &&
          /^[A-Z_]{1,48}$/u.test(reply.error.code) && typeof reply.error.message === 'string' && reply.error.message.length <= 160) {
        return reply;
      }
      throw protocolError();
    },
    async close() {
      child.stdin.end();
      child.stdout.resume();
      try {
        return await abortable(ended, AbortSignal.timeout(5000));
      } catch {
        child.kill();
        child.stdout.destroy();
        await abortable(ended, AbortSignal.timeout(1000)).catch(() => {});
        throw hostExitError();
      }
    },
  };
}

async function connectShared(signal) {
  let transport;
  try {
    transport = await import('../../app/local-ipc/core-share.mjs');
  } catch {
    throw new LocalError('SHARE_UNAVAILABLE', '本机共享组件未能加载，请核对整合版组件。');
  }
  const input = process.stdin;
  let pairing;
  try {
    pairing = await readPairingCode(input, process.stderr, {
      signal, cancel: () => interrupt(130), limit: transport.PAIRING_MAX_BYTES,
    });
  } finally {
    // An upstream process may leave a pipe open indefinitely after its first line.
    if (input.isTTY) input.unref();
    else input.destroy();
  }
  signal.throwIfAborted();
  return transport.connectCoreShare(pairing, {signal});
}

async function execute(connection, command, signal) {
  const first = await connection.call(command.method, command.params);
  if (command.method !== 'turn.submit' || !first.ok) return first;
  const receipt = first.value;
  if (!isRecord(receipt) || !validId(receipt.turnId) || receipt.submissionId !== command.params.submissionId ||
      typeof receipt.reused !== 'boolean') throw protocolError(command.shared);

  let state = receipt.state;
  if (command.noWait) {
    if (!terminal.has(state) && !inProgress.has(state)) throw protocolError(command.shared);
    return first;
  }
  const deadline = performance.now() + waitMs;
  while (!terminal.has(state)) {
    if (!inProgress.has(state)) throw protocolError(command.shared);
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw waitError();
    await delay(Math.min(50, remaining), undefined, {signal});
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) throw waitError();
    let status;
    try {
      status = await connection.call('turn.status', {turnId: receipt.turnId}, timeout);
    } catch (error) {
      if (error.code === 'HOST_TIMEOUT') throw waitError();
      throw error;
    }
    if (!status.ok) return status;
    if (status.value?.turnId !== receipt.turnId || status.value?.submissionId !== receipt.submissionId) {
      throw protocolError(command.shared);
    }
    state = status.value.state;
  }
  return {...first, value: {...receipt, state}};
}

const stop = new AbortController();
let exitCode = 0;
function interrupt(code) {
  if (stop.signal.aborted) return;
  exitCode = code;
  stop.abort(pipeError());
  process.stdout.destroy();
}
process.on('SIGINT', () => interrupt(130));
process.on('SIGTERM', () => interrupt(143));
process.stdout.on('error', () => interrupt(1));

let reply;
let command;
let connection;
try {
  command = parseCommand(process.argv.slice(2));
  if (command.help) {
    process.stderr.write(usage + '\n');
  } else {
    connection = command.shared ? await connectShared(stop.signal) : connect(command.profile, stop.signal);
    reply = await execute(connection, command, stop.signal);
    exitCode = reply.ok ? 0 : 1;
  }
} catch (error) {
  if (!stop.signal.aborted) {
    const safe = error instanceof LocalError ? error : command?.shared ? shareDisconnectError() : pipeError();
    reply = failure(null, safe);
    exitCode = usageCodes.has(safe.code) ? 2 : safe.code === 'WAIT_TIMEOUT' ? 3 : 1;
  }
} finally {
  if (connection) {
    try {
      const code = await connection.close();
      if (!command.shared && code !== 0) throw hostExitError();
    } catch {
      // Closing the shared connection does not undo an accepted desktop turn.
      if (!command.shared && reply?.ok && !stop.signal.aborted) {
        reply = failure(null, hostExitError());
        exitCode = 1;
      }
    }
  }
}
if (reply && !stop.signal.aborted) {
  try { await writeFrame(process.stdout, reply, RESPONSE_BYTES, stop.signal); } catch { interrupt(1); }
}
process.exitCode = exitCode;
