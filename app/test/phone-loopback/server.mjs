import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { pathToFileURL } from 'node:url';
import { Studio } from '../../core/service.mjs';
import { createOfflineEnvironment } from '../../core/offline-environment.mjs';
import { transaction } from '../../core/role-models.mjs';

const host = '127.0.0.1';
const room = 'desktop';
const directoryPrefix = 'cohabit-phone-loopback-';
const pairingTime = 120_000;
const deviceTime = 1_800_000;
const maxBodyBytes = 8192;
const serverOptions = { requestTimeout: 15_000, headersTimeout: 10_000 };
const accessKey = () => randomBytes(32).toString('base64url');
const fail = (status, message) => Object.assign(new Error(message), { status });
const validId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const assets = new Map([
  ['/', ['phone.html', 'text/html; charset=utf-8']],
  ['/desk', ['phone.html', 'text/html; charset=utf-8']],
  ['/phone.js', ['phone.js', 'text/javascript; charset=utf-8']],
  ['/phone.css', ['phone.css', 'text/css; charset=utf-8']],
]);
const phoneRoutes = new Set([
  'GET /', 'GET /phone.js', 'GET /phone.css', 'POST /api/pair', 'GET /api/phone', 'POST /api/phone/send',
]);

function privateAddress(address) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function addressNumber(address) {
  return address.split('.').reduce((value, octet) => (value << 8) + Number(octet), 0);
}

function selectLanNetwork(selection) {
  if (!selection) return null;
  const interfaces = Object.values(os.networkInterfaces()).flat()
    .filter(entry => !entry.internal && privateAddress(entry.address) && isIPv4(entry.netmask));
  const available = [...new Map(interfaces.map(entry => [entry.address, entry])).values()];
  const selected = selection === 'auto' && available.length === 1 ? available[0] : available.find(entry => entry.address === selection);
  if (!selected) throw new Error('未能唯一确定家庭网络地址，请为试用指定一个本机私有 IPv4 地址。');
  const mask = addressNumber(selected.netmask);
  return { address: selected.address, mask, subnet: addressNumber(selected.address) & mask };
}

async function listen(server, address) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, address, resolve);
  });
  return 'http://' + address + ':' + server.address().port;
}

function closeListener(server) {
  const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  return closed;
}

function matches(actual, expected) {
  return typeof actual === 'string' && typeof expected === 'string' &&
    actual.length === expected.length && Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function exactFields(body, ...fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== fields.length || !fields.every(field => Object.hasOwn(body, field))) {
    throw fail(400, '请求字段不符合本次试用范围。');
  }
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw fail(415, '请使用本页的文字输入。');
  }
  if (Number(req.headers['content-length']) > maxBodyBytes) throw fail(413, '请求太大。');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) throw fail(413, '请求太大。');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw fail(400, '请求格式无效。');
  }
}

function removeTrialDirectory(root, directory) {
  const resolved = fs.realpathSync(directory);
  const child = path.relative(root, resolved);
  if (path.relative(directory, resolved) || !child.startsWith(directoryPrefix) || child.includes(path.sep)) {
    throw new Error('试用资料目录未通过清理核对。');
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

export async function startPhoneDemo({ now = Date.now, beforeSyntheticReply, lanAddress } = {}) {
  const lan = selectLanNetwork(lanAddress);
  const temp = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(temp, directoryPrefix));
  const ownerKey = accessKey();
  const ownerPrefix = 'phone-demo:owner:';
  let enabled = false, pairing = null, device = null, origin, studio;
  let lanServer, lanOrigin;
  let replyCount = 0;
  let closing;
  let controlTail = Promise.resolve();
  const environment = createOfflineEnvironment({
    model: async input => {
      input.beforeSubmit();
      replyCount++;
      await beforeSyntheticReply?.(input.signal);
      input.signal.throwIfAborted();
      return {
        answer: '小屋试用伙伴收到：' + input.messages.at(-1).content,
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    },
  });
  const server = createServer(serverOptions, (req, res) => handle(req, res, false));
  let role, conversation, readReceipt, recentReceipts;
  const receiptQuery = [
    'SELECT m.id AS messageId, m.content, m.external_id AS externalId, t.id AS taskId, t.state,',
    "(SELECT output.message_id FROM task_messages output WHERE output.task_id=t.id AND output.phase='output') AS replyId",
    'FROM messages m',
    "JOIN task_messages input ON input.message_id=m.id AND input.phase='input'",
    'JOIN runtime_tasks t ON t.id=input.task_id AND t.role_id=m.role_id AND t.room=m.room',
    'WHERE m.role_id=? AND m.room=? AND t.conversation_id=?',
  ].join('\n');

  try {
    studio = new Studio({
      directory,
      vault: Object.freeze({}),
      offlineEnvironment: environment.token,
      autoEnrollNewWithdrawals: true,
      connectorFactory: () => { throw new Error('合成试用禁止连接外部账号。'); },
    });
    role = studio.saveRole({ name: '小屋试用伙伴', persona: '本机文字试用中的合成角色。' });
    await studio.saveModel({
      roleId: role.id, baseUrl: 'https://offline.invalid/v1', model: 'phone-loopback-synthetic', authMode: 'none',
    });
    conversation = studio.db.memory.conversation(role.id, room);
    readReceipt = studio.db.db.prepare(receiptQuery + ' AND m.external_id=?');
    recentReceipts = studio.db.db.prepare(receiptQuery + ' AND m.external_id LIKE ? ORDER BY m.rowid DESC LIMIT 20');
    origin = await listen(server, host);
  } catch (error) {
    studio?.shutdown();
    studio?.db.close();
    removeTrialDirectory(temp, directory);
    throw error;
  }

  function scopedConversation() {
    const scope = studio.db.memory.scope(role.id, room);
    if (scope.conversation.id !== conversation.id || scope.conversation.channel !== 'desktop' ||
        scope.scene.kind !== 'private' || scope.sceneState !== 'active' || !scope.verifiedAudience) {
      throw fail(409, '本次合成会话已关闭或发生变化。');
    }
    return scope.conversation.id;
  }

  function expire() {
    if (pairing && pairing.expiresAt <= now()) pairing = null;
    if (device && device.expiresAt <= now()) device = null;
  }

  function requireOwner(req) {
    if (closing) throw fail(409, '本次试用正在结束。');
    if (!matches(req.headers.authorization, 'Bearer ' + ownerKey)) {
      throw fail(401, '请在电脑页输入本次控制码。');
    }
  }

  function requireDevice(req, approved = false) {
    expire();
    if (closing || !enabled || !device || !matches(req.headers.authorization, 'Bearer ' + device.key)) {
      throw fail(401, '请重新配对。');
    }
    if (approved && device.state !== 'approved') throw fail(403, '正在等待电脑确认。');
    return device;
  }

  function publicDevice() {
    if (!device) return null;
    const { id, label, state, expiresAt } = device;
    return { id, label, state, expiresAt };
  }

  async function stopLan() {
    const listener = lanServer;
    lanServer = lanOrigin = undefined;
    if (listener) await closeListener(listener);
  }

  async function enablePhone() {
    if (enabled) return;
    if (lan) {
      const listener = createServer(serverOptions, (req, res) => handle(req, res, true));
      try {
        lanOrigin = await listen(listener, lan.address);
        lanServer = listener;
      } catch {
        throw fail(409, '无法在选定的家庭网络地址开启手机入口。');
      }
    }
    enabled = true;
  }

  function receipt(row) {
    const { externalId, messageId, taskId, state, replyId } = row;
    return { requestId: externalId.split(':').at(-1), messageId, taskId, state, replyId };
  }

  function chatView(prefix) {
    const conversationId = scopedConversation();
    const messages = studio.db.history(role.id, room, 40)
      .filter(row => ['user', 'assistant'].includes(row.speaker))
      .map(({ id, speaker, content, created }) => ({ id, speaker, text: content, created }));
    return {
      role: { id: role.id, name: role.name },
      conversationId,
      messages,
      receipts: recentReceipts.all(role.id, room, conversationId, prefix + '%').map(receipt),
    };
  }

  function send(body, prefix) {
    exactFields(body, 'requestId', 'text');
    const content = typeof body.text === 'string' ? body.text.trim() : '';
    if (!validId(body.requestId) || !content || content.length > 1200) {
      throw fail(400, '请输入 1 到 1200 字的文字，并使用有效的发送编号。');
    }
    const conversationId = scopedConversation();
    const externalId = prefix + body.requestId;
    return transaction(studio.db.db, () => {
      let row = readReceipt.get(role.id, room, conversationId, externalId);
      if (row) {
        if (row.content !== content) throw fail(409, '这条发送编号已经用于其他文字。');
        return receipt(row);
      }
      const messageId = studio.db.addMessage(role.id, room, 'user', content, 'desktop', externalId);
      if (!messageId) throw fail(409, '这条消息暂时无法核对。');
      // Admission is synchronous. The existing runner starts execution after this transaction.
      studio.runner.chat({ roleId: role.id, room, content, existingId: messageId }).catch(() => {});
      row = readReceipt.get(role.id, room, conversationId, externalId);
      if (!row || row.messageId !== messageId) throw new Error('试用来信未绑定任务。');
      return receipt(row);
    });
  }

  async function control(body) {
    if (closing) throw fail(409, '本次试用正在结束。');
    expire();
    if (['approve', 'reject', 'revoke'].includes(body?.action)) {
      exactFields(body, 'action', 'deviceId');
      if (!device || body.deviceId !== device.id ||
          (body.action === 'revoke' ? device.state !== 'approved' : device.state !== 'pending')) {
        throw fail(409, '设备请求已经变化，请重新查看。');
      }
      if (body.action === 'approve') {
        device.state = 'approved';
        device.expiresAt = now() + deviceTime;
      } else device = null;
      return;
    }

    exactFields(body, 'action');
    switch (body.action) {
      case 'enable':
        await enablePhone();
        break;
      case 'disable':
        enabled = false;
        pairing = device = null;
        await stopLan();
        break;
      case 'issue':
        if (!enabled || device) throw fail(409, '请先开启试用，或结束现有设备配对。');
        pairing = { code: randomBytes(6).toString('hex').toUpperCase(), expiresAt: now() + pairingTime, misses: 0 };
        break;
      default:
        throw fail(400, '未知的试用操作。');
    }
  }

  function pair(body) {
    exactFields(body, 'code', 'label');
    expire();
    if (closing || !enabled || !pairing || device) throw fail(409, '当前没有可用的配对码。');
    const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (!label || label.length > 40 || /[\u0000-\u001f\u007f]/u.test(label)) {
      throw fail(400, '请填写 1 到 40 字的设备称呼。');
    }
    if (!matches(code, pairing.code)) {
      pairing.misses++;
      if (pairing.misses >= 6) pairing = null;
      throw fail(403, '配对码不匹配。');
    }
    pairing = null;
    device = { id: randomUUID(), label, key: accessKey(), state: 'pending', expiresAt: now() + pairingTime };
    return { key: device.key, device: publicDevice() };
  }

  function ownerView() {
    expire();
    return {
      enabled,
      mode: lan ? 'lan' : 'loopback',
      phoneUrl: enabled ? (lanOrigin || origin) + '/' : null,
      device: publicDevice(),
      pairing: pairing && { code: pairing.code, expiresAt: pairing.expiresAt },
      ...chatView('phone-demo:'),
    };
  }

  async function route(req) {
    const action = req.method + ' ' + req.url;
    switch (action) {
      case 'GET /api/owner':
        requireOwner(req);
        return ownerView();
      case 'POST /api/owner/control': {
        requireOwner(req);
        const body = await readJson(req);
        const changed = controlTail.then(() => control(body));
        controlTail = changed.catch(() => {});
        await changed;
        return ownerView();
      }
      case 'POST /api/owner/send': {
        requireOwner(req);
        const body = await readJson(req);
        requireOwner(req);
        return send(body, ownerPrefix);
      }
      case 'POST /api/pair':
        return pair(await readJson(req));
      case 'GET /api/phone': {
        const current = requireDevice(req);
        return current.state === 'pending'
          ? { device: publicDevice() }
          : { device: publicDevice(), ...chatView('phone-demo:' + current.id + ':') };
      }
      case 'POST /api/phone/send': {
        requireDevice(req, true);
        const body = await readJson(req);
        const current = requireDevice(req, true);
        return send(body, 'phone-demo:' + current.id + ':');
      }
      default:
        throw fail(404, '此入口仅提供本次文字试用。');
    }
  }

  async function handle(req, res, onLan) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    try {
      const expectedOrigin = onLan ? lanOrigin : origin;
      const remote = req.socket.remoteAddress;
      const peerAllowed = onLan ? privateAddress(remote) && (addressNumber(remote) & lan.mask) === lan.subnet : remote === host;
      if (closing || !expectedOrigin || !peerAllowed || req.headers.host !== new URL(expectedOrigin).host ||
          (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) ||
          (req.method === 'POST' && req.headers.origin !== expectedOrigin) || req.headers['sec-fetch-site'] === 'cross-site') {
        throw fail(403, '此试用只接收当前入口的同源请求。');
      }
      if (onLan && !phoneRoutes.has(req.method + ' ' + req.url)) throw fail(404, '这里仅开放手机试用页。');
      const asset = req.method === 'GET' && assets.get(req.url);
      if (asset) {
        res.setHeader('Content-Type', asset[1]);
        res.end(fs.readFileSync(new URL(asset[0], import.meta.url)));
        return;
      }
      const value = await route(req);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(value));
    } catch (error) {
      res.statusCode = error.status || 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: error.status ? error.message : '本机试用暂时无法完成请求。' }));
    }
  }

  function close() {
    if (closing) return closing;
    closing = (async () => {
      await controlTail;
      enabled = false;
      pairing = device = null;
      const closed = closeListener(server);
      await stopLan();
      studio.shutdown();
      await Promise.allSettled([...studio.runner.pending.values()]);
      await closed;
      studio.db.close();
      removeTrialDirectory(temp, directory);
    })();
    return closing;
  }

  return { origin, ownerKey, roleId: role.id, conversationId: conversation.id, studio, replyCount: () => replyCount, close };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--lan')) throw new Error('用法：server.mjs [--lan auto 或本机 IPv4]');
  const demo = await startPhoneDemo({ lanAddress: args[1] });
  console.log(args.length ? '共栖手机家庭局域网演练' : '共栖手机本机演练');
  console.log('电脑控制页  ' + demo.origin + '/desk');
  console.log('本次控制码  ' + demo.ownerKey);
  console.log(args.length ? '电脑页点「开启手机试用」后显示手机地址。' : '另一个浏览器标签模拟手机  ' + demo.origin + '/');
  console.log('按 Ctrl+C 结束本次试用。');
  process.once('SIGINT', () => { demo.close().catch(error => { console.error(error.message); process.exitCode = 1; }); });
}
