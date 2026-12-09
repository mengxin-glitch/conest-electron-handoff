import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createCommandDispatcher } from '../../desktop/commands.mjs';
import { startPhoneDemo } from './server.mjs';

async function request(demo, route, { key, body, headers = {}, status = 200 } = {}) {
  const target = new URL(demo.origin + route);
  assert.equal(target.hostname, '127.0.0.1');
  const response = await fetch(target, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(key ? { Authorization: 'Bearer ' + key } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: demo.origin }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}

function owner(demo, action, args = {}, status = 200) {
  return request(demo, '/api/owner/control', { key: demo.ownerKey, body: { action, ...args }, status });
}

async function join(demo, label = '试用手机') {
  const issued = await owner(demo, 'issue');
  return request(demo, '/api/pair', { body: { code: issued.pairing.code, label } });
}

const deferred = () => Promise.withResolvers();
async function until(read) {
  for (let i = 0; i < 120; i++) {
    const value = await read();
    if (value) return value;
    await delay(30);
  }
  throw new Error('未在预期时间内获得试用结果。');
}

test('临时配对、授权范围、撤销、停用与新实例', { timeout: 30_000 }, async () => {
  let now = Date.now();
  const demo = await startPhoneDemo({ now: () => now });
  let oldKey;
  try {
    const initial = await request(demo, '/api/owner', { key: demo.ownerKey });
    assert.equal(initial.enabled, false);
    assert.equal(initial.pairing, null);
    await request(demo, '/api/owner', { status: 401 });
    await request(demo, '/api/phone', { status: 401 });
    await request(demo, '/api/pair', { body: { code: 'ABCDEF000000', label: '旁路设备' }, status: 409 });
    await owner(demo, 'issue', {}, 409);
    await owner(demo, 'enable');

    const expired = await owner(demo, 'issue');
    now += 120_001;
    await request(demo, '/api/pair', { body: { code: expired.pairing.code, label: '过期设备' }, status: 409 });
    const issued = await owner(demo, 'issue');
    await request(demo, '/api/pair', { body: { code: issued.pairing.code + 'X', label: '错码' }, status: 403 });

    const claimed = await request(demo, '/api/pair', { body: { code: issued.pairing.code, label: '设备 A' } });
    oldKey = claimed.key;
    await request(demo, '/api/pair', { body: { code: issued.pairing.code, label: '设备 B' }, status: 409 });
    const pending = await request(demo, '/api/phone', { key: oldKey });
    assert.deepEqual(Object.keys(pending), ['device']);
    assert.equal(pending.device.state, 'pending');
    const send = { requestId: randomUUID(), text: '这条还没有授权' };
    await request(demo, '/api/phone/send', { key: oldKey, body: send, status: 403 });
    await request(demo, '/api/owner/control', {
      key: oldKey, body: { action: 'approve', deviceId: claimed.device.id }, status: 401,
    });
    await owner(demo, 'approve', { deviceId: randomUUID() }, 409);
    await owner(demo, 'approve', { deviceId: claimed.device.id });

    const outsider = demo.studio.saveRole({ name: '另一个合成角色', persona: 'OUTSIDE_PERSONA_MARKER' });
    demo.studio.db.addMessage(outsider.id, 'desktop', 'user', 'OUTSIDE_ROLE_MARKER');
    const other = demo.studio.db.memory.createLocal(demo.roleId, { name: '另一合成会话' });
    demo.studio.db.addMessage(demo.roleId, other.room, 'user', 'OUTSIDE_ROOM_MARKER');
    demo.studio.db.addMessage(demo.roleId, 'desktop', 'user', 'ONLY_SELECTED_CHAT');
    const phone = await request(demo, '/api/phone', { key: oldKey });
    assert.equal(phone.role.id, demo.roleId);
    assert.equal(phone.conversationId, demo.conversationId);
    assert.deepEqual(phone.messages.map(message => message.text), ['ONLY_SELECTED_CHAT']);
    assert.deepEqual(Object.keys(phone.messages[0]), ['id', 'speaker', 'text', 'created']);
    assert(!JSON.stringify(phone).includes('OUTSIDE_'));

    await request(demo, '/api/phone?room=other', { key: oldKey, status: 404 });
    await request(demo, '/api/phone/send', { key: oldKey, body: { ...send, roleId: outsider.id }, status: 400 });
    await request(demo, '/api/phone/send', { key: oldKey, body: { ...send, attachments: ['file'] }, status: 400 });
    await request(demo, '/api/phone/send', { key: oldKey, body: { ...send, text: '长'.repeat(3000) }, status: 413 });
    await request(demo, '/api/phone/send', { key: oldKey, body: send, headers: { Origin: 'https://outside.invalid' }, status: 403 });
    await request(demo, '/api/phone/send', { key: oldKey, body: send, headers: { 'Content-Type': 'text/plain' }, status: 415 });
    const badHost = await new Promise((resolve, reject) => {
      http.get(new URL(demo.origin + '/api/phone'), {
        headers: { Host: 'outside.invalid', Authorization: 'Bearer ' + oldKey },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(badHost, 403);
    assert.equal(demo.replyCount(), 0);

    const partial = JSON.stringify(send);
    const partialResult = deferred();
    const pendingBody = http.request(new URL(demo.origin + '/api/phone/send'), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + oldKey, Origin: demo.origin, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(partial),
      },
    }, response => {
      response.resume();
      partialResult.resolve(response.statusCode);
    });
    pendingBody.on('error', partialResult.reject);
    pendingBody.write(partial.slice(0, -1));
    await delay(40);
    await owner(demo, 'revoke', { deviceId: claimed.device.id });
    pendingBody.end(partial.slice(-1));
    assert.equal(await partialResult.promise, 401);
    await request(demo, '/api/phone', { key: oldKey, status: 401 });
    await request(demo, '/api/phone/send', { key: oldKey, body: send, status: 401 });
    const rejected = await join(demo, '拒绝对照');
    await owner(demo, 'reject', { deviceId: rejected.device.id });
    await request(demo, '/api/phone', { key: rejected.key, status: 401 });
    const pendingExpiry = await join(demo, '待确认过期');
    now += 120_001;
    await owner(demo, 'approve', { deviceId: pendingExpiry.device.id }, 409);
    await request(demo, '/api/phone', { key: pendingExpiry.key, status: 401 });

    const approved = await join(demo, '已批准过期');
    await owner(demo, 'approve', { deviceId: approved.device.id });
    now += 1_800_001;
    await request(demo, '/api/phone', { key: approved.key, status: 401 });
    const final = await join(demo, '停用对照');
    await owner(demo, 'approve', { deviceId: final.device.id });
    await owner(demo, 'disable');
    await request(demo, '/api/phone', { key: final.key, status: 401 });
    await request(demo, '/api/phone/send', { key: final.key, body: send, status: 401 });
    assert.equal(demo.replyCount(), 0);
  } finally {
    await demo.close();
  }
  await assert.rejects(fetch(demo.origin + '/'));
  const restarted = await startPhoneDemo();
  try {
    await request(restarted, '/api/owner', { key: demo.ownerKey, status: 401 });
    await request(restarted, '/api/phone', { key: oldKey, status: 401 });
    const fresh = await request(restarted, '/api/owner', { key: restarted.ownerKey });
    assert.equal(fresh.enabled, false);
    assert.equal(fresh.messages.length, 0);
  } finally {
    await restarted.close();
  }
});

test('已准入后断线，在途与完成后重试都复用同一桌面来信和任务', { timeout: 25_000 }, async t => {
  const release = deferred();
  const demo = await startPhoneDemo({ beforeSyntheticReply: () => release.promise });
  try {
    await owner(demo, 'enable');
    const paired = await join(demo);
    await owner(demo, 'approve', { deviceId: paired.device.id });
    const body = { requestId: randomUUID(), text: '窗边的合成小灯开了吗？' };
    const data = JSON.stringify(body);
    let responseObserved = false;
    const dropped = http.request(new URL(demo.origin + '/api/phone/send'), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + paired.key, Origin: demo.origin, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    }, response => {
      responseObserved = true;
      response.resume();
    });
    dropped.on('error', () => {});
    dropped.once('finish', () => dropped.socket.pause());
    dropped.end(data);
    await until(() => demo.replyCount() === 1);
    dropped.destroy();
    assert.equal(responseObserved, false);

    const sending = await Promise.all(Array.from({ length: 2 }, () => request(demo, '/api/phone/send', { key: paired.key, body })));
    assert.deepEqual(sending[0], sending[1]);
    assert.equal(sending[0].state, 'running');
    await request(demo, '/api/phone/send', { key: paired.key, body: { ...body, text: '另一条文字' }, status: 409 });
    assert.equal(demo.replyCount(), 1);
    release.resolve();
    const completed = await until(async () => {
      const view = await request(demo, '/api/phone', { key: paired.key });
      return view.receipts[0]?.state === 'completed' && view;
    });
    const again = await request(demo, '/api/phone/send', { key: paired.key, body });
    assert.equal(again.taskId, sending[0].taskId);
    assert.equal(again.messageId, sending[0].messageId);
    assert.equal(again.replyId, completed.messages[1].id);
    assert.equal(completed.messages[0].id, again.messageId);
    assert.equal(demo.replyCount(), 1);

    const dispatch = createCommandDispatcher({ studio: demo.studio, dialog: {}, window: null });
    const desktop = await dispatch('history', { roleId: demo.roleId, room: 'desktop' });
    assert(desktop.ok, desktop.error);
    assert.equal(desktop.value.conversation.id, demo.conversationId);
    assert.deepEqual(desktop.value.messages.map(message => message.id), completed.messages.map(message => message.id));
    const task = demo.studio.db.runtime.task(again.taskId);
    assert.equal(task.input_id, again.messageId);
    assert.equal(task.conversation_id, demo.conversationId);
    assert.equal(task.role_id, demo.roleId);
    assert.equal(task.state, 'completed');
    assert.equal(demo.studio.db.accounts().length, 0);
    t.diagnostic(JSON.stringify({
      roleId: demo.roleId, conversationId: demo.conversationId,
      messageId: again.messageId, taskId: again.taskId, replyId: again.replyId, syntheticReplies: demo.replyCount(),
    }));
  } finally {
    release.resolve();
    await demo.close();
  }
});

async function verifyBrowsers(t, lanAddress) {
  const require = createRequire(import.meta.url);
  const { chromium } = require(path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
  const demo = await startPhoneDemo({ lanAddress });
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      headless: true,
      args: ['--disable-background-networking'],
    });
    const desktopContext = await browser.newContext({ viewport: { width: 1060, height: 850 } });
    const phoneContext = await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    const external = [];
    const origins = new Set([demo.origin]);
    for (const context of [desktopContext, phoneContext]) {
      await context.route('**/*', route => {
        if (origins.has(new URL(route.request().url()).origin)) return route.continue();
        external.push(route.request().url());
        return route.abort();
      });
    }
    const desktop = await desktopContext.newPage();
    const phone = await phoneContext.newPage();
    desktop.setDefaultTimeout(7000);
    phone.setDefaultTimeout(7000);
    const pageErrors = [];
    for (const page of [desktop, phone]) page.on('pageerror', error => pageErrors.push(error.message));
    await desktop.goto(demo.origin + '/desk');
    await desktop.locator('#owner-key').fill(demo.ownerKey);
    await desktop.getByRole('button', { name: '进入电脑控制页' }).click();
    await desktop.getByRole('button', { name: '开启手机试用' }).waitFor();
    assert.equal(await desktop.locator('#phone-address').isVisible(), false);
    await desktop.getByRole('button', { name: '开启手机试用' }).click();
    await desktop.locator('#phone-address').waitFor();
    const phoneUrl = new URL(await desktop.locator('#phone-link').getAttribute('href'), demo.origin);
    if (lanAddress) {
      assert.notEqual(phoneUrl.hostname, '127.0.0.1');
      assert.equal((await fetch(new URL('/desk', phoneUrl))).status, 404);
      assert.equal((await fetch(new URL('/api/owner', phoneUrl), {
        headers: { Authorization: 'Bearer ' + demo.ownerKey },
      })).status, 404);
      assert.equal((await fetch(new URL('/api/pair', phoneUrl), {
        method: 'POST', headers: { Origin: demo.origin, 'Content-Type': 'application/json' }, body: '{}',
      })).status, 403);
    } else assert.equal(phoneUrl.origin, demo.origin);
    origins.add(phoneUrl.origin);
    await desktop.getByRole('button', { name: '生成临时配对码' }).click();
    await desktop.locator('#pairing-info').waitFor();
    const code = await desktop.locator('#pair-code').textContent();
    assert.match(code, /^[A-F0-9]{12}$/);
    await phone.goto(phoneUrl.href);
    if (lanAddress) assert.equal(await phone.evaluate(() => isSecureContext), false);
    await phone.locator('#code').fill(code);
    await phone.getByRole('button', { name: '请求配对' }).click();
    await phone.getByText('等电脑确认', { exact: false }).waitFor();
    assert.equal(await phone.locator('#chat').isVisible(), false);
    await desktop.getByRole('button', { name: '确认配对' }).click();
    await phone.locator('#chat').waitFor();
    const ids = ['data-role-id', 'data-conversation-id'];
    for (const name of ids) assert.equal(await desktop.locator('#chat').getAttribute(name), await phone.locator('#chat').getAttribute(name));

    let firstReceipt;
    const sendUrl = new URL('/api/phone/send', phoneUrl).href;
    await phone.route(sendUrl, async route => {
      const upstream = await route.fetch();
      firstReceipt = await upstream.json();
      await route.abort();
    });
    await phone.locator('#text').fill('用手机尺寸发来一条合成问候。');
    await phone.getByRole('button', { name: '发送', exact: true }).click();
    await until(() => firstReceipt?.taskId);
    await phone.getByRole('button', { name: '重试这条消息' }).waitFor();
    await phone.unroute(sendUrl);
    await phone.reload();
    await phone.getByRole('button', { name: '重试这条消息' }).click();
    await phone.getByText('来信已提交。', { exact: true }).waitFor();
    await phone.getByText('回复已保存。', { exact: true }).waitFor();
    await desktop.getByText('回复已保存。', { exact: true }).waitFor();
    assert.equal(await phone.locator('#receipt').getAttribute('data-task-id'), firstReceipt.taskId);
    assert.equal(await desktop.locator('#receipt').getAttribute('data-task-id'), firstReceipt.taskId);
    const messageIds = page => page.locator('#messages [data-message-id]').evaluateAll(rows => rows.map(row => row.dataset.messageId));
    assert.deepEqual(await messageIds(phone), await messageIds(desktop));
    assert.equal((await messageIds(phone))[0], firstReceipt.messageId);
    assert.equal(demo.replyCount(), 1);
    await desktop.locator('#text').fill('电脑从同一条合成会话接着说。');
    await desktop.getByRole('button', { name: '发送', exact: true }).click();
    await desktop.getByText('来信已提交。', { exact: true }).waitFor();
    const followup = '小屋试用伙伴收到：电脑从同一条合成会话接着说。';
    for (const page of [phone, desktop]) {
      await page.locator('#messages li.assistant').filter({ hasText: followup }).waitFor();
    }
    assert.deepEqual(await messageIds(phone), await messageIds(desktop));
    assert.equal(demo.replyCount(), 2);
    t.diagnostic(JSON.stringify({
      roleId: demo.roleId, conversationId: demo.conversationId,
      phoneMessageId: firstReceipt.messageId, phoneTaskId: firstReceipt.taskId, visibleMessages: 4, syntheticReplies: demo.replyCount(),
    }));
    assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await desktop.getByRole('button', { name: '撤销设备' }).click();
    await phone.getByRole('button', { name: '请求配对' }).waitFor();
    assert.equal(await phone.locator('#chat').isVisible(), false);
    await desktop.getByRole('button', { name: '停用手机试用' }).click();
    await desktop.getByRole('button', { name: '开启手机试用' }).waitFor();
    if (lanAddress) await assert.rejects(fetch(phoneUrl));
    assert.deepEqual(external, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    await demo.close();
  }
}

test('电脑控制页和手机尺寸浏览器共用聊天，页面重载后重试不重发', { timeout: 45_000 }, t => verifyBrowsers(t));
if (process.env.CONEST_PHONE_VERIFY_LAN) {
  test('明确开启的家庭网络入口可用，普通 HTTP 手机浏览器能发送，停用后监听关闭',
    { timeout: 45_000 }, t => verifyBrowsers(t, process.env.CONEST_PHONE_VERIFY_LAN));
}
