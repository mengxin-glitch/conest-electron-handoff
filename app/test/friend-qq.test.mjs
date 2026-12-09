import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WebSocketServer} from 'ws';
import {prepareReviewPaths, openReviewProfile} from '../desktop/review-profile.mjs';
import {friendComplete, friendDemoSettings} from '../desktop/friend-model.mjs';
import {createFriendQq} from '../desktop/friend-qq.mjs';
import {enterSafeMode, exitSafeMode} from '../core/safe-mode.mjs';

const ROBOT = '10001';
const PEER = '20002';
const wait = async (check, label) => {
  for (let i = 0; i < 160; i++) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('等待超时：' + label);
};

function fakeServer() {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  const opened = Promise.withResolvers();
  const listening = new Promise(resolve => server.once('listening', resolve));
  let socket = null;
  const outbound = [];
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.action === 'get_login_info') {
        ws.send(JSON.stringify({status: 'ok', retcode: 0, data: {user_id: ROBOT, nickname: '合成机器人'}, echo: frame.echo}));
      } else if (frame.action === 'send_private_msg') {
        outbound.push(frame.params);
        ws.send(JSON.stringify({status: 'ok', retcode: 0, data: {message_id: 9001}, echo: frame.echo}));
      } else {
        ws.send(JSON.stringify({status: 'ok', retcode: 0, data: {}, echo: frame.echo}));
      }
    });
    opened.resolve();
  });
  return {
    server, opened, listening, outbound,
    get socket() { return socket; },
    url: () => `ws://127.0.0.1:${server.address().port}/`,
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'conest-friend-qq-'));
  let current = null;
  const open = () => {
    current?.close();
    current = openReviewProfile(prepareReviewPaths(root, {friend: true}), {
      friend: true, model: friendComplete, initialModel: friendDemoSettings,
    });
    return current.studio;
  };
  t.after(() => { current?.close(); fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}); });
  return {root, open};
}

test('QQ connection stays off by default, rejects non-local or same-id configuration, and stops in safe mode', async t => {
  const f = fixture(t), studio = f.open(), qq = createFriendQq(studio);
  t.after(() => qq.close());
  assert.equal(qq.status().state, 'unconfigured');
  assert.deepEqual(qq.inbox(), []);
  await assert.rejects(qq.save({wsUrl: 'ws://example.com/', selfId: ROBOT, peerId: PEER}), {code: 'FRIEND_QQ_ARGUMENTS'});
  await assert.rejects(qq.save({wsUrl: 'ws://127.0.0.1:1/', selfId: ROBOT, peerId: ROBOT}), {code: 'FRIEND_QQ_ARGUMENTS'});
  await assert.rejects(qq.connect(), {code: 'FRIEND_QQ_UNCONFIGURED'});
  enterSafeMode(studio.db, '合成只读');
  await assert.rejects(qq.save({wsUrl: 'ws://127.0.0.1:1/', selfId: ROBOT, peerId: PEER}), {code: 'SAFE_MODE'});
  exitSafeMode(studio.db);
  assert.equal(qq.status().connected, false);
});

test('a synthetic OneBot peer receives only the configured private text, and a manual reply uses the same core', async t => {
  const f = fixture(t), studio = f.open(), qq = createFriendQq(studio), relay = fakeServer();
  t.after(async () => { await qq.close(); await relay.close(); });
  await relay.listening;
  const saved = await qq.save({wsUrl: relay.url(), selfId: ROBOT, peerId: PEER});
  assert.equal(saved.configured, true);
  assert.equal(saved.state, 'disconnected');
  const connected = await qq.connect();
  assert.equal(connected.state, 'connected');
  await relay.opened.promise;
  const now = Math.floor(Date.now() / 1000);
  const send = (patch = {}) => relay.socket.send(JSON.stringify({
    post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: ROBOT, user_id: PEER,
    message_id: 700 + Math.floor(Math.random() * 100), time: now,
    message: [{type: 'text', data: {text: '今晚一起把台灯擦一擦。'}}],
    sender: {user_id: PEER}, ...patch,
  }));
  send({user_id: '30003'});
  send({message_type: 'group', group_id: '40004'});
  send({message: [{type: 'image', data: {file: 'x.png'}}]});
  send();
  const latest = await wait(() => { const rows = qq.inbox(); return rows[0]?.text.includes('台灯') ? rows[0] : null; }, '当前私聊来信');
  assert.equal(latest.canReply, true);
  assert.equal(qq.status().latest.messageId, latest.messageId);
  const accepted = qq.reply({messageId: latest.messageId});
  assert.equal(typeof accepted.taskId, 'string');
  assert.notEqual(accepted.state, 'failed');
  await wait(() => relay.outbound.length > 0 || studio.jobs.size === 0, '手动回复结束');
  assert.equal(qq.status().connected, true);
  await qq.disconnect();
  assert.equal(qq.status().state, 'disconnected');
  await relay.close();
  const reopened = f.open();
  const again = createFriendQq(reopened);
  t.after(() => again.close());
  assert.equal(again.status().state, 'disconnected');
  assert.equal(again.status().configured, true);
});
