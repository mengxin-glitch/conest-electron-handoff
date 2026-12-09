import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createConnection, createServer} from 'node:net';
import nodeTest from 'node:test';
import {setImmediate as nextTick} from 'node:timers/promises';
import {inspect} from 'node:util';
import {connectCoreShare, PAIRING_MAX_BYTES, startCoreShare} from '../local-ipc/core-share.mjs';
import {LocalError, REQUEST_BYTES, RESPONSE_BYTES, abortable, readFrames} from '../local-ipc/turn-wire.mjs';

const test = (name, work) => nodeTest(name, {timeout: 10_000}, work);
const loopback = '127.0.0.1';
const nonce = () => randomBytes(32).toString('base64url');
const line = value => JSON.stringify(value) + '\n';
const submit = {submissionId: 'local-test:one', text: '  测试正文和 🐋  '};
const signed = (key, role, port, client, server) => createHmac('sha256', key)
  .update(['cohabit.core-share', 'v1', role, String(port), client, server].join('\0'), 'ascii').digest('base64url');
const hasCode = (...codes) => error => error instanceof LocalError && codes.includes(error.code);

function fixture() {
  const calls = [], turns = new Map();
  const api = {
    submit(args) {
      calls.push(['submit', args]);
      const prior = turns.get(args.submissionId);
      if (prior) return {...prior, reused: true};
      const turn = {turnId: `mock:${turns.size + 1}`, submissionId: args.submissionId, state: 'completed'};
      turns.set(args.submissionId, turn);
      return {...turn, reused: false};
    },
    status(args) {
      calls.push(['status', args]);
      if (args.submissionId) return turns.get(args.submissionId) ?? null;
      const list = [...turns.values()];
      return (args.turnId ? list.find(turn => turn.turnId === args.turnId) : list.at(-1)) ?? null;
    },
    read(args) {
      calls.push(['read', args]);
      if (![...turns.values()].some(turn => turn.turnId === args.turnId)) return null;
      return {turnId: args.turnId, state: 'completed', reply: {status: 'available', text: '合成回复'}, draft: {status: 'none'}};
    },
  };
  return {api, calls};
}

async function lease(t, api) {
  const share = await startCoreShare(api);
  t.after(() => share.close());
  const pairing = share.pairing;
  assert.equal(typeof pairing, 'string');
  const parsed = /^v1\.([1-9][0-9]{0,4})\.([A-Za-z0-9_-]{43})$/u.exec(pairing);
  assert.ok(parsed !== null && pairing.length <= PAIRING_MAX_BYTES);
  const key = Buffer.from(parsed[2], 'base64url');
  assert.equal(key.length, 32);
  return {share, pairing, port: Number(parsed[1]), key};
}

async function client(t, pairing, options) {
  const channel = await connectCoreShare(pairing, options);
  t.after(() => channel.close());
  return channel;
}

async function raw(t, port) {
  const socket = createConnection({host: loopback, port, family: 4});
  socket.on('error', () => {});
  const closed = new Promise(resolve => socket.once('close', () => resolve()));
  t.after(() => { socket.destroy(); return closed; });
  await once(socket, 'connect', {signal: AbortSignal.timeout(2_500)});
  assert.equal(socket.remoteAddress, loopback);
  const frames = readFrames(socket, RESPONSE_BYTES, {strict: true});
  return {socket, closed, frames};
}

async function value(frames) {
  const {value: frame} = await abortable(frames.next(), AbortSignal.timeout(2_500));
  assert.ok(frame && !frame.error);
  return frame.value;
}

const closedSoon = closed => abortable(closed, AbortSignal.timeout(2_500));

async function hello(t, credentials, clientNonce = nonce()) {
  const peer = await raw(t, credentials.port);
  peer.socket.write(line({type: 'hello', v: 1, nonce: clientNonce}));
  const challenge = await value(peer.frames);
  assert.equal(challenge.type, 'challenge');
  assert.equal(challenge.v, 1);
  assert.ok(challenge.proof === signed(credentials.key, 'server', credentials.port, clientNonce, challenge.nonce));
  return {...peer, challenge, clientNonce};
}

async function authenticate(peer, {key, port}) {
  const auth = signed(key, 'client', port, peer.clientNonce, peer.challenge.nonce);
  peer.socket.write(line({type: 'auth', v: 1, proof: auth}));
  const ready = await value(peer.frames);
  assert.equal(ready.type, 'ready');
  assert.equal(ready.v, 1);
  assert.ok(ready.proof === signed(key, 'ready', port, peer.clientNonce, peer.challenge.nonce));
  return auth;
}

// This second endpoint also binds only loopback and never sees real profile data or real codes.
async function syntheticHost(t, handler) {
  const key = randomBytes(32), sockets = new Set();
  let completed, port;
  const seen = new Promise((resolve, reject) => { completed = {resolve, reject}; });
  void seen.catch(() => {});
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    const frames = readFrames(socket, REQUEST_BYTES, {strict: true});
    void handler({socket, frames, key, port}).then(completed.resolve, completed.reject);
  });
  server.listen({host: loopback, port: 0});
  await once(server, 'listening');
  port = server.address().port;
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  return {pairing: `v1.${port}.${key.toString('base64url')}`, seen};
}

async function challengePeer({socket, frames, port, key}, proofRole = 'server') {
  const first = await value(frames);
  assert.equal(first.type, 'hello');
  assert.equal(first.v, 1);
  assert.deepEqual(Object.keys(first).sort(), ['nonce', 'type', 'v']);
  const serverNonce = nonce();
  const sign = role => signed(key, role, port, first.nonce, serverNonce);
  socket.write(line({type: 'challenge', v: 1, nonce: serverNonce, proof: sign(proofRole)}));
  return sign;
}

test('v1 only binds numeric IPv4 loopback; correlated calls overlap across clients', async t => {
  const {api, calls} = fixture();
  const before = Date.now();
  const {share, pairing} = await lease(t, api);
  assert.equal(share.isOpen(), true);
  assert.ok(share.expiresAt >= before + 15 * 60_000 && share.expiresAt <= Date.now() + 15 * 60_000);
  assert.equal(JSON.stringify(share).includes(pairing), false);
  assert.equal(inspect(share).includes(pairing), false);
  const [one, two] = await Promise.all([client(t, pairing), client(t, pairing)]);
  const received = await Promise.all([
    one.call('turn.submit', submit),
    one.call('turn.status', {submissionId: submit.submissionId}),
    two.call('turn.status', {turnId: 'mock:absent'}),
    two.call('turn.read', {turnId: 'mock:absent'}),
  ]);
  assert.equal(received.every(row => row.ok), true);
  assert.equal(received[0].value.reused, false);
  assert.equal(received[1].value.turnId, received[0].value.turnId);
  assert.deepEqual(received.slice(2).map(row => row.value), [null, null]);
  assert.deepEqual(calls.find(([name]) => name === 'submit'), ['submit', submit]);
  const reply = await two.call('turn.read', {turnId: received[0].value.turnId});
  assert.equal(reply.value.reply.text, '合成回复');
});

test('bound API only: unknown methods and every scope-injection shape are stopped', async t => {
  let accessed = 0;
  const unbound = {get submit() { accessed++; }, status() {}, read() {}};
  await assert.rejects(startCoreShare(), hasCode('SHARE_UNBOUND'));
  await assert.rejects(startCoreShare(unbound), hasCode('SHARE_UNBOUND'));
  assert.equal(accessed, 0);
  const {api, calls} = fixture();
  api.erase = () => { assert.fail('non-turn method called'); };
  const credentials = await lease(t, api);
  const peer = await hello(t, credentials);
  await authenticate(peer, credentials);
  const invalid = [
    [{method: 'turn.erase', params: {}}, 'METHOD_NOT_ALLOWED'],
    [{method: 'constructor', params: {}}, 'METHOD_NOT_ALLOWED'],
    [{method: 'turn.status', params: {}, profile: 'mock:other'}, 'BAD_REQUEST'],
    [{method: 'turn.submit', params: {...submit, roleId: 'mock:other'}}, 'BAD_PARAMS'],
    [{method: 'turn.status', params: {turnId: 'mock:turn', principal: 'mock:other'}}, 'BAD_PARAMS'],
    [{method: 'turn.status', params: {turnId: 'mock:turn', submissionId: 'mock:other'}}, 'BAD_PARAMS'],
    [{method: 'turn.read', params: {turnId: 'mock:turn', conversationId: 'mock:other'}}, 'BAD_PARAMS'],
    [{method: 'turn.read', params: JSON.parse('{"turnId":"mock:turn","__proto__":{}}')}, 'BAD_PARAMS'],
    [{method: 'turn.read', params: {turnId: {id: 'mock:turn'}}}, 'BAD_PARAMS'],
  ];
  peer.socket.write(invalid.map(([request], id) => line({id, ...request})).join(''));
  for (const [id, [, code]] of invalid.entries()) {
    const reply = await value(peer.frames);
    assert.equal(reply.id, id);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, code);
  }
  assert.equal(calls.length, 0);
  peer.socket.write(line({id: 'confirmed', method: 'turn.status', params: {}}));
  assert.deepEqual(await value(peer.frames), {id: 'confirmed', ok: true, value: null});
  assert.deepEqual(calls, [['status', {}]]);
});

test('known and unknown core error details never become wire messages', async t => {
  const {api} = fixture();
  const detail = 'synthetic-private-detail/mock/location';
  api.status = () => { throw Object.assign(Error(detail), {code: 'TURN_SCOPE', privateId: detail}); };
  api.read = () => { throw Error(detail); };
  const {pairing} = await lease(t, api);
  const channel = await client(t, pairing);
  const failures = await Promise.all([channel.call('turn.status', {}), channel.call('turn.read', {turnId: 'x'})]);
  assert.deepEqual(failures.map(reply => reply.error.code), ['TURN_SCOPE', 'TURN_ERROR']);
  assert.equal(JSON.stringify(failures).includes(detail), false);
});

test('malformed pairing, wrong version, wrong key and pre-auth requests never invoke core', async t => {
  const {api, calls} = fixture();
  const {pairing, port} = await lease(t, api);
  await assert.rejects(connectCoreShare({port}), hasCode('SHARE_PAIRING_INVALID'));
  await assert.rejects(connectCoreShare(`v1.0.${nonce()}`), hasCode('SHARE_PAIRING_INVALID'));
  await assert.rejects(connectCoreShare('v2' + pairing.slice(2)), hasCode('SHARE_VERSION'));
  await assert.rejects(connectCoreShare(pairing, {host: loopback}), hasCode('SHARE_OPTIONS'));
  await assert.rejects(connectCoreShare(`v1.${port}.${nonce()}`), hasCode('SHARE_AUTH'));
  const request = line({id: 1, method: 'turn.submit', params: submit});
  for (const first of ['', line({type: 'hello', v: 2, nonce: nonce()})]) {
    const peer = await raw(t, port);
    peer.socket.write(first + request);
    await closedSoon(peer.closed);
  }
  assert.equal(calls.length, 0);
  const channel = await client(t, pairing);
  assert.equal((await channel.call('turn.status', {})).ok, true);
});

test('role proofs are not interchangeable and a prior proof does not fit a new nonce', async t => {
  const {api, calls} = fixture();
  const credentials = await lease(t, api);
  const first = await hello(t, credentials);
  const oldAuth = await authenticate(first, credentials);
  const request = line({id: 1, method: 'turn.submit', params: submit});
  const replay = await hello(t, credentials, first.clientNonce);
  assert.ok(replay.challenge.nonce !== first.challenge.nonce);
  replay.socket.write(line({type: 'auth', v: 1, proof: oldAuth}) + request);
  await closedSoon(replay.closed);
  const add = await hello(t, credentials);
  add.socket.write(line({type: 'auth', v: 1, proof: add.challenge.proof}) + request);
  await closedSoon(add.closed);
  assert.equal(calls.length, 0);
});

test('client sends no request bytes to a peer without valid challenge and ready proofs', async t => {
  for (const breakAt of ['challenge', 'ready']) {
    const {pairing, seen} = await syntheticHost(t, async peer => {
      const sign = await challengePeer(peer, breakAt === 'challenge' ? 'client' : 'server');
      if (breakAt === 'ready') {
        const auth = await value(peer.frames);
        assert.equal(auth.type, 'auth');
        assert.ok(auth.proof === sign('client'));
        peer.socket.write(line({type: 'ready', v: 1, proof: sign('server')}));
      }
      const tail = [];
      for await (const frame of peer.frames) tail.push(frame.value);
      return tail;
    });
    await assert.rejects((async () => {
      const channel = await client(t, pairing);
      return channel.call('turn.submit', submit);
    })(), hasCode('SHARE_AUTH'));
    assert.deepEqual(await seen, []);
  }
});

test('strict TCP frames are bounded and fail closed; oversized responses are sanitized', async t => {
  const {api, calls} = fixture();
  api.read = () => ({text: 'x'.repeat(RESPONSE_BYTES)});
  const credentials = await lease(t, api);
  const unopened = await raw(t, credentials.port);
  unopened.socket.write(Buffer.alloc(1025, 0x20));
  await closedSoon(unopened.closed); // before the 3-second handshake timer, without a newline
  const request = line({id: 1, method: 'turn.submit', params: submit});
  for (const [frame, end] of [
    [Buffer.alloc(REQUEST_BYTES + 1, 0x20), false],
    [Buffer.concat([Buffer.from([0xc3, 0x28, 0x0a]), Buffer.from(request)]), false],
    [request.slice(0, -1), true],
  ]) {
    const peer = await hello(t, credentials);
    await authenticate(peer, credentials);
    if (end) peer.socket.end(frame); else peer.socket.write(frame);
    await closedSoon(peer.closed);
  }
  assert.equal(calls.length, 0);
  const channel = await client(t, credentials.pairing);
  const reply = await channel.call('turn.read', {turnId: 'mock:turn'});
  assert.equal(reply.error.code, 'LINE_TOO_LONG');
  assert.equal((await channel.call('turn.status', {})).ok, true);
});

test('absolute handshake and authenticated idle timers ignore incomplete reads', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {api, calls} = fixture();
  const credentials = await lease(t, api);
  const stalled = await hello(t, credentials);
  t.mock.timers.tick(2_000);
  stalled.socket.write('{');
  await nextTick();
  assert.equal(stalled.socket.destroyed, false);
  t.mock.timers.tick(1_000);
  await closedSoon(stalled.closed);
  const idle = await hello(t, credentials);
  await authenticate(idle, credentials);
  idle.socket.write(line({id: 1, method: 'turn.status', params: {}}));
  assert.equal((await value(idle.frames)).ok, true);
  await nextTick();
  t.mock.timers.tick(59_000);
  idle.socket.write('{');
  await nextTick();
  assert.equal(idle.socket.destroyed, false);
  t.mock.timers.tick(1_000);
  await closedSoon(idle.closed);
  assert.deepEqual(calls, [['status', {}]]);
});

test('lease expiry makes a previously authenticated socket unusable and retires the code', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const {api, calls} = fixture();
  const {pairing, share} = await lease(t, api);
  const channel = await client(t, pairing);
  t.mock.timers.setTime(share.expiresAt);
  // Even if the real expiry timer has not fired, the dispatch path rechecks the lease.
  await assert.rejects(channel.call('turn.submit', submit), hasCode('SHARE_DISCONNECTED'));
  assert.equal(calls.length, 0);
  assert.equal(share.isOpen(), false);
  assert.equal(share.pairing, null);
  await share.close();
  await assert.rejects(connectCoreShare(pairing), hasCode('SHARE_UNAVAILABLE'));
});

test('lease timer retires the listener without relying on requests or a wall-clock change', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {api, calls} = fixture();
  const {share, pairing} = await lease(t, api);
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.equal(share.isOpen(), true);
  t.mock.timers.tick(1);
  assert.equal(share.isOpen(), false);
  assert.equal(share.pairing, null);
  await assert.rejects(connectCoreShare(pairing), hasCode('SHARE_UNAVAILABLE'));
  assert.equal(calls.length, 0);
});

test('handshake slots, authenticated sockets and client pending calls are bounded', async t => {
  const {api} = fixture();
  const credentials = await lease(t, api);
  const staging = [];
  for (let i = 0; i < 8; i++) staging.push(await hello(t, credentials));
  const limited = await raw(t, credentials.port);
  await closedSoon(limited.closed);
  for (const pending of staging) await authenticate(pending, credentials);
  const clients = [];
  for (let i = 0; i < 8; i++) clients.push(await client(t, credentials.pairing));
  await assert.rejects(connectCoreShare(credentials.pairing), hasCode('SHARE_AUTH', 'SHARE_UNAVAILABLE'));
  const jobs = Array.from({length: 16}, () => clients[0].call('turn.status', {}));
  await assert.rejects(clients[0].call('turn.status', {}), hasCode('SHARE_BUSY'));
  assert.equal((await Promise.all(jobs)).every(row => row.ok), true);
});

test('disconnect may lose a receipt but never cancels accepted work; rotation closes all peers', async t => {
  const turns = new Map();
  let first, runs = 0, finish;
  const finished = new Promise(resolve => { finish = resolve; });
  const api = {
    submit(params) {
      const existing = turns.get(params.submissionId);
      if (existing) return {...existing, reused: true};
      runs++;
      const turn = {turnId: 'mock:disconnected', submissionId: params.submissionId, state: 'queued'};
      turns.set(params.submissionId, turn);
      void first.close(); // Simulate losing the socket after accepting the submission.
      setImmediate(() => { turn.state = 'completed'; finish(); });
      return {...turn, reused: false};
    },
    status(params) { return turns.get(params.submissionId) ?? null; },
    read() { return null; },
  };
  const old = await lease(t, api);
  first = await client(t, old.pairing);
  const other = await client(t, old.pairing);
  await assert.rejects(first.call('turn.submit', submit), hasCode('SHARE_DISCONNECTED'));
  await finished;
  assert.equal((await other.call('turn.status', {submissionId: submit.submissionId})).value.state, 'completed');
  const pending = other.call('turn.status', {});
  const rejected = assert.rejects(pending, hasCode('SHARE_DISCONNECTED'));
  const closing = old.share.close();
  assert.equal(old.share.close(), closing);
  assert.equal(old.share.isOpen(), false);
  assert.equal(old.share.pairing, null);
  await Promise.all([closing, rejected]);
  const rotated = await lease(t, api);
  assert.ok(!old.key.equals(rotated.key));
  await assert.rejects(connectCoreShare(`v1.${rotated.port}.${old.key.toString('base64url')}`), hasCode('SHARE_AUTH'));
  const next = await client(t, rotated.pairing);
  assert.equal((await next.call('turn.submit', submit)).value.reused, true);
  assert.equal(runs, 1);
});

test('client fails closed on an over-limit response without waiting for its newline', async t => {
  const {pairing, seen} = await syntheticHost(t, async peer => {
    const sign = await challengePeer(peer);
    const auth = await value(peer.frames);
    assert.ok(auth.proof === sign('client'));
    peer.socket.write(line({type: 'ready', v: 1, proof: sign('ready')}));
    assert.equal((await value(peer.frames)).method, 'turn.status');
    peer.socket.write(Buffer.alloc(RESPONSE_BYTES + 1, 0x20));
    assert.equal((await peer.frames.next()).done, true);
  });
  const channel = await client(t, pairing);
  await assert.rejects(channel.call('turn.status', {}), hasCode('SHARE_PROTOCOL'));
  await seen;
});

test('request deadline or caller cancellation closes the socket and rejects pending calls with fixed errors', async t => {
  const {pairing, seen} = await syntheticHost(t, async peer => {
    const sign = await challengePeer(peer);
    const auth = await value(peer.frames);
    assert.ok(auth.proof === sign('client'));
    peer.socket.write(line({type: 'ready', v: 1, proof: sign('ready')}));
    for await (const frame of peer.frames) if (frame.error) break;
  });
  const waiting = await client(t, pairing);
  const first = assert.rejects(waiting.call('turn.status', {}, 30), hasCode('HOST_TIMEOUT'));
  const second = assert.rejects(waiting.call('turn.status', {}), hasCode('HOST_TIMEOUT'));
  await Promise.all([first, second, seen]);
  const {api, calls} = fixture();
  const real = await lease(t, api);
  const abort = new AbortController();
  const channel = await client(t, real.pairing, {signal: abort.signal});
  const pending = assert.rejects(channel.call('turn.submit', submit), error =>
    hasCode('SHARE_ABORTED')(error) && !error.message.includes('synthetic-abort-detail'));
  abort.abort(Error('synthetic-abort-detail'));
  await pending;
  assert.equal(calls.length, 0);
});
