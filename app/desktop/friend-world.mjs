import http from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {TextDecoder} from 'node:util';
import {safeModeStatus} from '../core/safe-mode.mjs';

export const FRIEND_WORLD_SESSION_ENV = 'CONEST_FRIEND_WORLD_SESSION';
const host = '127.0.0.1';
const bodyLimit = 4096;
const rolePattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const resourcePattern = /^[a-z][a-z0-9_-]{0,39}$/u;
const seats = new Set(['mom', 'dragon', 'fish']);
const routes = new Map([
  ['/v1/health', {method: 'GET', keys: []}],
  ['/v1/residents', {method: 'GET', keys: []}],
  ['/v1/role', {method: 'GET', keys: ['roleId']}],
  ['/v1/home', {method: 'GET', keys: ['roleId']}],
  ['/v1/home/events', {method: 'GET', keys: ['roleId', 'after', 'limit']}],
  ['/v1/home/apply', {method: 'POST', keys: []}],
]);

class WorldError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const badRequest = () => new WorldError(400, 'WORLD_ARGUMENTS', '请核对小屋请求的参数。');
const unavailable = () => new WorldError(503, 'WORLD_CLOSED', '小屋连接已关闭。');
const tooLarge = () => new WorldError(413, 'WORLD_BODY_LIMIT', '小屋动作请求过长。');

function reply(res, status, value, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
    ...headers,
  });
  res.end(body);
}

function problem(res, error) {
  const known = error instanceof WorldError ? error : new WorldError(500, 'WORLD_ERROR', '小屋暂时无法处理这次请求。');
  reply(res, known.status, {ok: false, code: known.code, error: known.message});
}

function requestTarget(target) {
  // The world client only has a short origin-form path. Never dispatch a
  // normalized absolute address or an encoded route to another endpoint.
  if (typeof target !== 'string' || target.length > 512 || !/^\/v1\/[a-z/]+(?:\?[^#\s]+)?$/u.test(target))
    throw badRequest();
  const separator = target.indexOf('?');
  const name = separator < 0 ? target : target.slice(0, separator);
  const params = new URLSearchParams(separator < 0 ? '' : target.slice(separator + 1));
  const rule = routes.get(name);
  if (!rule) throw new WorldError(404, 'WORLD_ROUTE', '小屋没有此接口。');
  const seen = new Set();
  for (const [key] of params) {
    if (!rule.keys.includes(key) || seen.has(key)) throw badRequest();
    seen.add(key);
  }
  return {name, rule, params};
}

function nonNegative(text, fallback, min, max) {
  if (text === null) return fallback;
  if (!/^(?:0|[1-9][0-9]{0,15})$/u.test(text)) throw badRequest();
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw badRequest();
  return value;
}

async function actionBody(req) {
  if (
    !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(req.headers['content-type'] || '') ||
    req.headers['content-encoding'] !== undefined
  ) {
    throw new WorldError(415, 'WORLD_CONTENT_TYPE', '小屋只接收 UTF-8 JSON 动作。');
  }
  if (Number(req.headers['content-length']) > bodyLimit) throw tooLarge();
  let bytes = 0;
  const chunks = [];
  // Keep the response socket until the rejection is sent for an oversized body.
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    bytes += chunk.length;
    if (bytes > bodyLimit) throw tooLarge();
    chunks.push(chunk);
  }
  let value;
  try {
    if (!bytes || !req.complete) throw badRequest();
    value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw badRequest();
  }
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw badRequest();
  return value;
}

function actionInput(value, roleId, state) {
  const input = {roleId, action: value.action, source: 'godot'};
  let keys;
  if (value.action === 'move') {
    keys = ['roleId', 'action', 'place', 'room', 'x', 'y'];
    const byPlace = Object.hasOwn(value, 'place'),
      byRoom = Object.hasOwn(value, 'room');
    if (byPlace === byRoom) throw badRequest();
    const target = byPlace ? 'place' : 'room';
    const allowed = byPlace ? state.places : state.rooms;
    if (
      typeof value[target] !== 'string' ||
      !resourcePattern.test(value[target]) ||
      !allowed.some(item => item.id === value[target])
    )
      throw badRequest();
    input[target] = value[target];
  } else if (value.action === 'use' || value.action === 'place') {
    // The current Godot renderer includes its position on 'use'. HomeState
    // continues to own how (and whether) those coordinates affect the action.
    keys = value.action === 'use' ? ['roleId', 'action', 'object', 'x', 'y'] : ['roleId', 'action', 'object', 'item'];
    if (
      typeof value.object !== 'string' ||
      !resourcePattern.test(value.object) ||
      !Object.hasOwn(state.furniture, value.object)
    )
      throw badRequest();
    input.object = value.object;
    if (value.action === 'place') {
      if (
        typeof value.item !== 'string' ||
        !value.item.trim() ||
        [...value.item].length > 160 ||
        /\p{Cc}/u.test(value.item)
      )
        throw badRequest();
      input.item = value.item.trim();
    }
  } else throw badRequest();
  if (Object.keys(value).some(key => !keys.includes(key))) throw badRequest();
  for (const [key, max] of [
    ['x', 1280],
    ['y', 720],
  ]) {
    if (!Object.hasOwn(value, key)) continue;
    if (!Number.isFinite(value[key]) || value[key] < 0 || value[key] > max) throw badRequest();
    input[key] = value[key];
  }
  return input;
}

function viewEvent(event) {
  const {id, seq, type, text, payload, at, source, memoryId, memorySourceId, memoryRetracted, memorySkipped} = event;
  return {
    id,
    seq,
    type,
    text,
    payload,
    at,
    source,
    memoryId,
    memorySourceId,
    memoryRetracted,
    memorySkipped,
    ...(event.memoryError ? {memoryError: '这条家事暂未记进记忆。'} : {}),
  };
}

const viewState = state => ({...state, events: state.events.map(viewEvent)});

/** Build a local view over the current Studio, with no independent Store.
 * start() is for the trusted launcher only: never pass its token to renderer IPC or a file. */
export function createFriendWorldBridge(studio) {
  const db = studio?.db,
    home = studio?.home;
  if (!home || home.db !== db || home.studio !== studio || !studio.family)
    throw TypeError('需要当前 Studio 的家庭核心。');
  let current = null,
    draining = null,
    closed = false;

  function isLive(entry) {
    return current === entry && !closed && !studio.closed && !!entry.session;
  }

  function familyMembers() {
    return (studio.family.record()?.members ?? []).filter(
      member => seats.has(member?.key) && typeof member.id === 'string' && rolePattern.test(member.id)
    );
  }

  function viewMembers(entry) {
    const list = familyMembers().filter(({key, id}) => entry.members.get(key) === id);
    if (!list.some(({id}) => id === entry.roleId))
      throw new WorldError(409, 'WORLD_FAMILY_CHANGED', '小屋的住户绑定已变化，请重新打开世界。');
    return list;
  }

  function resolveRole(requested, entry, members) {
    const id = requested === undefined ? entry.roleId : requested;
    if (typeof id !== 'string' || !rolePattern.test(id)) throw badRequest();
    if (!members.some(member => member.id === id))
      throw new WorldError(403, 'WORLD_ROLE', '这个角色不在本次的小屋住户名单里。');
    return id;
  }

  function readOnlyReason() {
    if (safeModeStatus(db).active) return 'SAFE_MODE';
    if (db.recoveryStatus()?.isolated || db.runtime.control('platform', 'all').paused) return 'WORLD_READ_ONLY';
    return null;
  }

  function assertWrite(entry) {
    if (!isLive(entry)) throw unavailable();
    const reason = readOnlyReason();
    if (reason) throw new WorldError(423, reason, '当前的小屋只可查阅。');
    db.executionLock.assert();
    try {
      db.assertExternalAllowed();
    } catch {
      throw new WorldError(423, 'WORLD_READ_ONLY', '小屋资料暂时只可查阅。');
    }
  }

  async function serve(entry, req, res) {
    try {
      if (!isLive(entry)) throw unavailable();
      if (
        req.socket.remoteAddress !== host ||
        req.headers.host !== entry.session.url.slice(7) ||
        req.headers.origin !== undefined
      ) {
        throw new WorldError(403, 'WORLD_LOCAL', '此接口专供本机小屋客户端。');
      }
      const bearer = req.headers.authorization;
      if (
        req.headersDistinct.authorization?.length !== 1 ||
        typeof bearer !== 'string' ||
        !/^Bearer [0-9a-f]{64}$/u.test(bearer) ||
        !timingSafeEqual(Buffer.from(bearer.slice(7), 'hex'), entry.secret)
      ) {
        throw new WorldError(401, 'WORLD_TOKEN', '小屋会话未连接或已过期。');
      }
      const {name, rule, params} = requestTarget(req.url);
      if (req.method !== rule.method)
        return reply(
          res,
          405,
          {ok: false, code: 'WORLD_METHOD', error: '这个接口不接受该方法。'},
          {Allow: rule.method}
        );
      if (
        req.method === 'GET' &&
        (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] || 0) !== 0)
      )
        throw badRequest();
      if (name === '/v1/home/apply') {
        assertWrite(entry);
        const value = await actionBody(req);
        // Recheck after reading: pause, shutdown, and revocation can occur
        // while a client is still sending its body.
        assertWrite(entry);
        const roleId = resolveRole(value.roleId, entry, viewMembers(entry));
        const input = actionInput(value, roleId, home.snapshot(roleId));
        const result = home.apply(input);
        reply(res, 200, {ok: true, roleId, state: viewState(result.state), event: viewEvent(result.event)});
        studio.update();
        return;
      }
      const members = viewMembers(entry);
      if (name === '/v1/health')
        return reply(res, 200, {
          ok: true,
          roleId: entry.roleId,
          residents: members.length,
          readOnly: !!readOnlyReason(),
        });
      if (name === '/v1/residents')
        return reply(res, 200, {ok: true, residents: members.map(({id}) => db.identity(id)), current: entry.roleId});
      const roleId = resolveRole(params.get('roleId') ?? undefined, entry, members);
      if (name === '/v1/role') return reply(res, 200, {ok: true, role: db.identity(roleId)});
      if (name === '/v1/home')
        return reply(res, 200, {
          ok: true,
          roleId,
          state: viewState(home.snapshot(roleId)),
          readOnly: !!readOnlyReason(),
        });
      const after = nonNegative(params.get('after'), 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = nonNegative(params.get('limit'), 50, 1, 200);
      return reply(res, 200, {ok: true, roleId, events: home.events(roleId, {after, limit}).map(viewEvent)});
    } catch (error) {
      problem(res, error);
    }
  }

  function stop() {
    const entry = current;
    if (!entry) return draining ?? Promise.resolve();
    current = null; // Revoke immediately, before waiting for network shutdown.
    entry.session = null;
    entry.secret.fill(0);
    const settled = entry.ready
      .catch(() => {})
      .then(
        () =>
          new Promise(resolve => {
            entry.server.close(() => resolve());
            entry.server.closeAllConnections();
          })
      );
    draining = settled;
    void settled.then(() => {
      if (draining === settled) draining = null;
    });
    return settled;
  }

  async function start() {
    if (closed || studio.closed) throw unavailable();
    if (draining) throw new WorldError(409, 'WORLD_STOPPING', '上一个小屋连接正在关闭，请稍后再打开。');
    if (current) return current.ready;
    const members = familyMembers(),
      roleId = members.find(member => member.key === 'fish')?.id;
    if (!roleId || new Set(members.map(member => member.id)).size !== members.length) {
      throw new WorldError(409, 'WORLD_FAMILY', '请先在共栖确认小屋的住户。');
    }
    const entry = {
      members: new Map(members.map(({key, id}) => [key, id])),
      roleId,
      secret: randomBytes(32),
      session: null,
    };
    entry.server = http.createServer(
      {maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 6000, connectionsCheckingInterval: 1000},
      (req, res) => void serve(entry, req, res)
    );
    entry.server.maxConnections = 16;
    entry.server.maxRequestsPerSocket = 1;
    entry.server.setTimeout(7000, socket => socket.destroy());
    entry.server.on('checkContinue', (_req, res) => problem(res, badRequest()));
    current = entry;
    entry.ready = new Promise((resolve, reject) => {
      entry.server.on('error', () => {
        reject(new WorldError(503, 'WORLD_LISTEN', '本机小屋连接未能启动。'));
        if (current === entry) void stop();
      });
      entry.server.listen({host, port: 0, exclusive: true}, () => {
        if (current !== entry || closed || studio.closed) return reject(unavailable());
        const {address, port} = entry.server.address() ?? {};
        if (address !== host || !Number.isSafeInteger(port)) return reject(unavailable());
        entry.session = Object.freeze({url: `http://${host}:${port}`, token: entry.secret.toString('hex'), roleId});
        resolve(entry.session);
      });
    });
    void entry.ready.catch(() => {
      if (current === entry) void stop();
    });
    return entry.ready;
  }

  return Object.freeze({
    start,
    stop,
    status: () => (current && isLive(current) ? {active: true, roleId: current.roleId} : {active: false, roleId: null}),
    close() {
      closed = true;
      return stop();
    },
  });
}
