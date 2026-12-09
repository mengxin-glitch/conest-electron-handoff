import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {createConnection, createServer} from 'node:net';
import {performance} from 'node:perf_hooks';
import {
  LocalError,
  REQUEST_BYTES,
  RESPONSE_BYTES,
  bindTurnMethods,
  dispatchTurnFrame,
  encodeFrame,
  exactFields,
  failure,
  hasOnly,
  isRecord,
  readFrames,
  writeFrame,
  writeFrameBytes,
} from './turn-wire.mjs';

const LOOPBACK = '127.0.0.1';
const VERSION = 1;
const KEY_BYTES = 32;
export const PAIRING_MAX_BYTES = 52; // v1.<up to five port digits>.<43 base64url characters>
const HANDSHAKE_BYTES = 1024;
const HANDSHAKE_MS = 3_000;
const IDLE_MS = 60_000;
const LEASE_MS = 15 * 60_000;
const WATERMARK = 16 * 1024;
const MAX_CONNECTIONS = 16;
const MAX_HANDSHAKES = 8;
const MAX_PENDING = 16;

const messages = {
  SHARE_UNBOUND: '宿主尚未绑定回合接口。',
  SHARE_START_FAILED: '本机共享未能启动。',
  SHARE_PAIRING_INVALID: '本机共享配对码格式无效。',
  SHARE_VERSION: '本机共享配对码版本不受支持。',
  SHARE_OPTIONS: '本机共享连接仅接受取消信号。',
  SHARE_UNAVAILABLE: '本机共享未开启或已结束。',
  SHARE_AUTH: '本机共享配对未完成，请核对当前配对码。',
  SHARE_ABORTED: '本机共享操作已中止。',
  SHARE_DISCONNECTED: '本机共享连接已断开，请用原提交号核对回合。',
  SHARE_PROTOCOL: '本机共享返回的回执格式无效。',
  SHARE_BUSY: '本机共享连接的待处理请求已满。',
  SHARE_TIMEOUT_INVALID: '本机共享请求超时设置无效。',
  HOST_TIMEOUT: '本机共享响应超时，请用原提交号核对回合。',
};
const local = code => new LocalError(code, messages[code]);
const nonce = () => randomBytes(KEY_BYTES).toString('base64url');

function decode32(value) {
  if (typeof value !== 'string' || value.length !== 43 || /[^A-Za-z0-9_-]/u.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === KEY_BYTES && bytes.toString('base64url') === value ? bytes : null;
}

function parsePairing(pairing) {
  if (typeof pairing !== 'string' || pairing.length > PAIRING_MAX_BYTES) throw local('SHARE_PAIRING_INVALID');
  const [version, portText, secret, extra] = pairing.split('.');
  if (extra !== undefined || !version || !portText || !secret || /[^0-9]/u.test(portText))
    throw local('SHARE_PAIRING_INVALID');
  if (version !== `v${VERSION}`) throw local('SHARE_VERSION');
  const port = Number(portText);
  if (port < 1 || port > 65535 || String(port) !== portText) throw local('SHARE_PAIRING_INVALID');
  const key = decode32(secret);
  if (!key) throw local('SHARE_PAIRING_INVALID');
  return {port, key};
}

// The role and both fresh nonces are part of every proof. No pairing key crosses TCP.
function proof(key, role, port, client, server) {
  return createHmac('sha256', key)
    .update(`cohabit.core-share\0v${VERSION}\0${role}\0${port}\0${client}\0${server}`, 'ascii')
    .digest();
}

function verifies(candidate, expected) {
  const decoded = decode32(candidate);
  return decoded !== null && timingSafeEqual(decoded, expected);
}

function socketLink(socket, onLoss) {
  const abort = new AbortController();
  const stop = reason => {
    if (!abort.signal.aborted) abort.abort(reason ?? onLoss());
    socket.destroy();
  };
  socket.on('error', () => stop());
  const closed = new Promise(resolve =>
    socket.once('close', () => {
      stop();
      resolve();
    })
  );
  socket.setNoDelay(true);
  return {socket, signal: abort.signal, stop, closed};
}

function assertHandshake(link, deadline) {
  link.signal.throwIfAborted();
  if (performance.now() >= deadline) throw local('SHARE_AUTH');
}

async function handshakeFrame(frames, link, deadline, type, fields) {
  assertHandshake(link, deadline);
  const {value: frame} = await frames.next();
  assertHandshake(link, deadline);
  const data = frame?.value;
  if (!exactFields(data, ['type', 'v', ...fields]) || data.type !== type || data.v !== VERSION) {
    throw local('SHARE_AUTH');
  }
  return data;
}

async function sendReply(link, reply) {
  try {
    await writeFrame(link.socket, reply, RESPONSE_BYTES, link.signal);
  } catch (error) {
    if (error?.code !== 'LINE_TOO_LONG' && error?.code !== 'INVALID_JSON') throw error;
    const safe = error.code === 'LINE_TOO_LONG' ? error : new LocalError('TURN_ERROR', '核心回合回执格式无效。');
    await writeFrame(link.socket, failure(reply.id, safe), RESPONSE_BYTES, link.signal);
  }
}

async function serve(link, key, port, bound, isOpen, releaseHandshake) {
  let limit = HANDSHAKE_BYTES;
  const frames = readFrames(link.socket, () => limit, {strict: true});
  const deadline = performance.now() + HANDSHAKE_MS;
  const handshake = setTimeout(() => link.stop(), HANDSHAKE_MS).unref();
  let idle, idleDeadline;
  function resetIdle() {
    clearTimeout(idle);
    idleDeadline = performance.now() + IDLE_MS;
    idle = setTimeout(() => link.stop(), IDLE_MS).unref();
  }
  try {
    const hello = await handshakeFrame(frames, link, deadline, 'hello', ['nonce']);
    if (!isOpen() || !decode32(hello.nonce)) return;
    const client = hello.nonce,
      server = nonce();
    const sign = role => proof(key, role, port, client, server);
    await writeFrame(
      link.socket,
      {type: 'challenge', v: VERSION, nonce: server, proof: sign('server').toString('base64url')},
      HANDSHAKE_BYTES,
      link.signal
    );
    const auth = await handshakeFrame(frames, link, deadline, 'auth', ['proof']);
    if (!isOpen() || !verifies(auth.proof, sign('client'))) return;
    await writeFrame(
      link.socket,
      {type: 'ready', v: VERSION, proof: sign('ready').toString('base64url')},
      HANDSHAKE_BYTES,
      link.signal
    );
    assertHandshake(link, deadline);
    clearTimeout(handshake);
    releaseHandshake();
    limit = REQUEST_BYTES;
    resetIdle();
    for await (const frame of frames) {
      if (frame.error || !isOpen() || link.signal.aborted || performance.now() >= idleDeadline) break;
      const reply = dispatchTurnFrame(frame, bound);
      if (!isOpen()) break;
      await sendReply(link, reply);
      resetIdle();
    }
  } catch {
    /* An invalid frame or lost socket ends only this transport. */
  } finally {
    clearTimeout(handshake);
    clearTimeout(idle);
    link.stop();
    await frames.return().catch(() => {});
  }
}

/** Share one host-bound CoreTurnAPI. The lease never owns or aborts core work. */
export async function startCoreShare(api) {
  let bound, key;
  try {
    bound = bindTurnMethods(api);
  } catch {
    throw local('SHARE_UNBOUND');
  }
  try {
    key = randomBytes(KEY_BYTES);
  } catch {
    throw local('SHARE_START_FAILED');
  }
  const links = new Set();
  let handshakes = 0;
  let port, expiresAt, expiresMono, expiryTimer, closing;
  let stopped = false;
  const server = createServer({allowHalfOpen: false, highWaterMark: WATERMARK}, socket => {
    const link = socketLink(socket, () => local('SHARE_DISCONNECTED'));
    if (
      !isOpen() ||
      socket.remoteAddress !== LOOPBACK ||
      socket.localAddress !== LOOPBACK ||
      links.size >= MAX_CONNECTIONS ||
      handshakes >= MAX_HANDSHAKES
    ) {
      link.stop();
      return;
    }
    links.add(link);
    handshakes++;
    let authenticating = true;
    const releaseHandshake = () => {
      if (!authenticating) return;
      authenticating = false;
      handshakes--;
    };
    socket.once('close', () => {
      links.delete(link);
      releaseHandshake();
    });
    void serve(link, key, port, bound, isOpen, releaseHandshake);
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('error', () => {
    if (port) void close();
  });

  function close() {
    if (closing) return closing;
    stopped = true;
    clearTimeout(expiryTimer);
    key.fill(0);
    bound.clear();
    for (const link of links) link.stop();
    closing = new Promise(resolve => server.close(() => resolve()));
    return closing;
  }

  function isOpen() {
    if (stopped || !server.listening || !port) return false;
    if (Date.now() < expiresAt && performance.now() < expiresMono) return true;
    void close();
    return false;
  }

  try {
    await new Promise((resolve, reject) => {
      const failed = error => {
        server.off('listening', listening);
        reject(error);
      };
      const listening = () => {
        server.off('error', failed);
        resolve();
      };
      server.once('error', failed);
      server.once('listening', listening);
      server.listen({host: LOOPBACK, port: 0, exclusive: true, backlog: MAX_CONNECTIONS});
    });
    const address = server.address();
    if (address?.address !== LOOPBACK) throw local('SHARE_START_FAILED');
    port = address.port;
    expiresAt = Date.now() + LEASE_MS;
    expiresMono = performance.now() + LEASE_MS;
    expiryTimer = setTimeout(() => {
      void close();
    }, LEASE_MS).unref();
  } catch {
    await close();
    throw local('SHARE_START_FAILED');
  }

  // Access explicitly for the owner's display. Object spreads and ordinary logs omit this property.
  return Object.freeze(
    Object.defineProperty({expiresAt, isOpen, close}, 'pairing', {
      get: () => (isOpen() ? `v${VERSION}.${port}.${key.toString('base64url')}` : null),
    })
  );
}

function validReply(reply) {
  if (!isRecord(reply) || !Number.isSafeInteger(reply.id) || reply.id < 1) return false;
  if (reply.ok === true) return exactFields(reply, ['id', 'ok', 'value']);
  return (
    reply.ok === false &&
    exactFields(reply, ['id', 'ok', 'error']) &&
    exactFields(reply.error, ['code', 'message']) &&
    typeof reply.error.code === 'string' &&
    reply.error.code.length > 0 &&
    reply.error.code.length <= 48 &&
    !/[^A-Z_]/u.test(reply.error.code) &&
    typeof reply.error.message === 'string' &&
    reply.error.message.length <= 160
  );
}

function clientChannel(link, frames) {
  const pending = new Map();
  let requestId = 0,
    writes = 0,
    writeTail = Promise.resolve();
  link.signal.addEventListener(
    'abort',
    () => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(link.signal.reason);
      }
      pending.clear();
    },
    {once: true}
  );

  async function receive() {
    try {
      for await (const frame of frames) {
        if (link.signal.aborted) return;
        const reply = frame.value;
        const entry = validReply(reply) && pending.get(reply.id);
        if (!entry?.sent) {
          link.stop(local('SHARE_PROTOCOL'));
          return;
        }
        if (performance.now() >= entry.deadline) {
          link.stop(local('HOST_TIMEOUT'));
          return;
        }
        pending.delete(reply.id);
        clearTimeout(entry.timer);
        entry.resolve(reply);
      }
    } catch {
      /* Report the fixed transport error, not the socket error. */
    } finally {
      link.stop();
    }
  }
  void receive();

  return Object.freeze({
    async call(method, params, timeoutMs = 10_000) {
      link.signal.throwIfAborted();
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)
        throw local('SHARE_TIMEOUT_INVALID');
      if (pending.size >= MAX_PENDING || writes >= MAX_PENDING) throw local('SHARE_BUSY');
      const id = ++requestId;
      const frame = encodeFrame({id, method, params}, REQUEST_BYTES);
      return new Promise((resolve, reject) => {
        const deadline = performance.now() + timeoutMs;
        const timer = setTimeout(() => link.stop(local('HOST_TIMEOUT')), timeoutMs).unref();
        const entry = {resolve, reject, timer, deadline, sent: false};
        pending.set(id, entry);
        writes++;
        writeTail = writeTail
          .then(async () => {
            link.signal.throwIfAborted();
            entry.sent = true;
            await writeFrameBytes(link.socket, frame, link.signal);
          })
          .catch(() => link.stop())
          .finally(() => {
            writes--;
          });
      });
    },
    close() {
      link.stop();
      return link.closed;
    },
  });
}

/** Resolve only after mutual v1 authentication. Normal traffic is loopback JSONL, not encrypted. */
export async function connectCoreShare(pairing, options = {}) {
  if (!isRecord(options) || !hasOnly(options, ['signal'])) throw local('SHARE_OPTIONS');
  const signal = Object.hasOwn(options, 'signal') ? options.signal : undefined;
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw local('SHARE_OPTIONS');
  if (signal?.aborted) throw local('SHARE_ABORTED');
  const {key, port} = parsePairing(pairing);
  let socket;
  try {
    socket = createConnection({host: LOOPBACK, localAddress: LOOPBACK, family: 4, port, highWaterMark: WATERMARK});
  } catch {
    key.fill(0);
    throw local('SHARE_UNAVAILABLE');
  }
  let stage = 'connecting';
  const link = socketLink(socket, () =>
    local(stage === 'ready' ? 'SHARE_DISCONNECTED' : stage === 'connecting' ? 'SHARE_UNAVAILABLE' : 'SHARE_AUTH')
  );
  socket.once('connect', () => {
    stage = 'handshake';
    if (socket.remoteAddress !== LOOPBACK || socket.localAddress !== LOOPBACK) link.stop(local('SHARE_UNAVAILABLE'));
  });
  if (signal) {
    const onAbort = () => link.stop(local('SHARE_ABORTED'));
    signal.addEventListener('abort', onAbort, {once: true});
    void link.closed.then(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) onAbort();
  }
  let limit = HANDSHAKE_BYTES;
  const frames = readFrames(socket, () => limit, {strict: true});
  const deadline = performance.now() + HANDSHAKE_MS;
  const handshake = setTimeout(() => link.stop(local('SHARE_AUTH')), HANDSHAKE_MS).unref();
  try {
    const client = nonce();
    await writeFrame(socket, {type: 'hello', v: VERSION, nonce: client}, HANDSHAKE_BYTES, link.signal);
    const challenge = await handshakeFrame(frames, link, deadline, 'challenge', ['nonce', 'proof']);
    if (!decode32(challenge.nonce)) throw local('SHARE_AUTH');
    const sign = role => proof(key, role, port, client, challenge.nonce);
    if (!verifies(challenge.proof, sign('server'))) throw local('SHARE_AUTH');
    await writeFrame(
      socket,
      {type: 'auth', v: VERSION, proof: sign('client').toString('base64url')},
      HANDSHAKE_BYTES,
      link.signal
    );
    const ready = await handshakeFrame(frames, link, deadline, 'ready', ['proof']);
    if (!verifies(ready.proof, sign('ready'))) throw local('SHARE_AUTH');
    stage = 'ready';
    limit = RESPONSE_BYTES;
    return clientChannel(link, frames);
  } catch (error) {
    const reason =
      link.signal.reason ??
      (error?.code === 'SHARE_AUTH' ? error : local(stage === 'connecting' ? 'SHARE_UNAVAILABLE' : 'SHARE_AUTH'));
    link.stop(reason);
    await frames.return().catch(() => {});
    await link.closed;
    throw reason;
  } finally {
    key.fill(0);
    clearTimeout(handshake);
  }
}
