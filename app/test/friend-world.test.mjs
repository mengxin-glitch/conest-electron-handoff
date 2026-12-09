import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Studio} from '../core/service.mjs';
import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {enterSafeMode, exitSafeMode} from '../core/safe-mode.mjs';
import {IntegrationState} from '../desktop/integration-state.mjs';
import {createFriendWorldBridge, FRIEND_WORLD_SESSION_ENV} from '../desktop/friend-world.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'conest-friend-world-'));
  const directory = path.join(root, 'library');
  fs.mkdirSync(directory);
  const forbidden = () => assert.fail('小屋桥只使用本机家事，不调用模型、渠道或凭据。');
  const studio = new Studio({directory, autoEnrollNewWithdrawals:true,
    model:forbidden, connectorFactory:forbidden, vault:{get:forbidden}});
  const bridge = createFriendWorldBridge(studio);
  t.after(async () => {
    try { await bridge.close(); }
    finally {
      try { studio.shutdown(); studio.db.close(); }
      finally { fs.rmSync(root, {recursive:true, force:true, maxRetries:3}); }
    }
  });
  const members = studio.family.ensure().members;
  const fish = members.find(member => member.key === 'fish').id;
  const dragon = members.find(member => member.key === 'dragon').id;
  return {root, directory, studio, bridge, members, fish, dragon};
}

async function request(session, route, options = {}) {
  const headers = {...(options.token === false ? {} : {Authorization:'Bearer ' + (options.token ?? session.token)}), ...options.headers};
  if (options.body !== undefined && !Object.hasOwn(headers, 'Content-Type')) headers['Content-Type'] = 'application/json';
  const response = await fetch(session.url + route, {method:options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    body:options.body === undefined ? undefined : options.body, headers, signal:AbortSignal.timeout(5000)});
  return {status:response.status, body:await response.json(), allow:response.headers.get('allow'), cached:response.headers.get('cache-control')};
}

const apply = (session, data) => request(session, '/v1/home/apply', {body:JSON.stringify(data)});

function completed(result) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  return result.body;
}

function rejected(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.deepEqual([result.body.ok, result.body.code], [false, code]);
}

test('同一 Studio 的角色、房间、道具和可追溯家事由世界与桌面共同看到', async t => {
  const {directory, studio, bridge, members, fish, dragon} = fixture(t);
  const desktop = new IntegrationState(studio, {coreHome:true});
  let updates = 0;
  studio.on('change', () => updates++);
  const session = await bridge.start();
  assert.equal(session.roleId, fish);
  assert.match(session.url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/u);
  assert.match(session.token, /^[0-9a-f]{64}$/u);
  assert.deepEqual(bridge.status(), {active:true, roleId:fish});
  assert.throws(() => acquireExecutionLock(directory), {code:'EXECUTOR_BUSY'});

  const health = await request(session, '/v1/health');
  assert.deepEqual(completed(health), {ok:true, roleId:fish, residents:3, readOnly:false});
  assert.equal(health.cached, 'no-store');
  const list = completed(await request(session, '/v1/residents'));
  assert.deepEqual(list.residents.map(role => role.id), members.map(member => member.id));
  assert.equal(list.current, fish);
  assert.deepEqual(completed(await request(session, '/v1/role?roleId=' + dragon)).role, studio.db.identity(dragon));
  assert.equal(completed(await request(session, '/v1/home')).state.actor.room, 'living');

  const moved = completed(await apply(session, {action:'move', roleId:fish, room:'bedroom', x:460.5, y:615}));
  assert.equal(moved.event.source, 'godot');
  assert.equal(moved.event.type, 'room.enter');
  assert.equal(moved.state.actor.x, 460.5);
  assert.equal(studio.home.snapshot(fish).actor.room, 'bedroom');
  assert.equal(desktop.view().residents.find(member => member.roleId === fish).location, '卧室');
  assert.equal(studio.home.snapshot(dragon).seq, 0);
  assert.ok(moved.event.memorySourceId);
  const evidence = studio.db.memory.inspectSourceForOwner(fish, 'desktop', moved.event.memorySourceId);
  assert.match(evidence.body, /卧室/u);

  const used = completed(await apply(session, {action:'use', roleId:fish, object:'bed', x:460, y:615}));
  assert.equal(used.state.furniture.bed.used, true);
  const placed = completed(await apply(session, {action:'place', roleId:dragon, object:'table', item:'纸鲸鱼'}));
  assert.equal(studio.home.snapshot(dragon).furniture.table.items[0].text, '纸鲸鱼');
  assert.equal(placed.event.payload.item, '纸鲸鱼');
  const dragonEvents = completed(await request(session, `/v1/home/events?roleId=${dragon}&after=0&limit=1`));
  assert.deepEqual(dragonEvents.events.map(event => event.id), [placed.event.id]);
  const fishEvents = completed(await request(session, '/v1/home/events?after=1&limit=4'));
  assert.deepEqual(fishEvents.events.map(event => event.id), [used.event.id]);
  studio.reviseMemory({roleId:fish, id:moved.event.memoryId,
    expectedVersionId:studio.db.memories(fish).find(memory => memory.id === moved.event.memoryId).version_id, status:'retracted'});
  assert.equal(completed(await request(session, '/v1/home')).state.events[0].memoryRetracted, true);
  assert.equal(updates, 4);
});

test('小屋桥只接受本次会话的家庭角色和合乎协议的家庭动作', async t => {
  const {studio, bridge, members, fish, dragon} = fixture(t);
  const outside = studio.saveRole({name:'不在共享小屋里的合成角色'}).id;
  const session = await bridge.start();
  rejected(await request(session, '/v1/health', {token:false}), 401, 'WORLD_TOKEN');
  rejected(await request(session, '/v1/residents', {token:'a'.repeat(64)}), 401, 'WORLD_TOKEN');
  rejected(await request(session, '/v1/home?roleId=' + outside), 403, 'WORLD_ROLE');
  rejected(await apply(session, {roleId:outside, action:'move', place:'park'}), 403, 'WORLD_ROLE');
  rejected(await request(session, `/v1/home?roleId=${fish}&roleId=${dragon}`), 400, 'WORLD_ARGUMENTS');
  rejected(await request(session, '/v1/home/events?limit=201'), 400, 'WORLD_ARGUMENTS');
  rejected(await request(session, '/v1/home/events?after=abc'), 400, 'WORLD_ARGUMENTS');
  const wrongMethod = await request(session, '/v1/home/apply');
  rejected(wrongMethod, 405, 'WORLD_METHOD');
  assert.equal(wrongMethod.allow, 'POST');
  rejected(await request(session, '/v1/home', {headers:{Origin:'http://127.0.0.1'}}), 403, 'WORLD_LOCAL');
  rejected(await request(session, '/v1/home/apply', {body:'{}', headers:{'Content-Type':'text/plain'}}), 415, 'WORLD_CONTENT_TYPE');
  rejected(await request(session, '/v1/home/apply', {body:' '.repeat(4097)}), 413, 'WORLD_BODY_LIMIT');
  for (const input of [{action:'reset'}, {action:'move', place:'park', room:'living'}, {action:'move', place:'park', x:1281},
    {action:'place', object:'table', item:' '}, {action:'use', object:'sofa', source:'desktop'}, {action:'use', object:'未知家具'}, []]) {
    rejected(await apply(session, input), 400, 'WORLD_ARGUMENTS');
  }
  assert.equal(studio.home.snapshot(fish).seq, 0);
  assert.equal(studio.home.snapshot(outside).seq, 0);

  // A newly assigned resident is not automatically added to a running session.
  const updated = members.map(member => member.key === 'dragon' ? {...member, id:outside} : member);
  const record = studio.family.record();
  t.mock.method(studio.family, 'record', () => ({...record, members:updated}));
  assert.equal(completed(await request(session, '/v1/residents')).residents.some(role => role.id === dragon || role.id === outside), false);
  rejected(await request(session, '/v1/role?roleId=' + dragon), 403, 'WORLD_ROLE');
  rejected(await request(session, '/v1/role?roleId=' + outside), 403, 'WORLD_ROLE');
});

test('提交前再次核对安全模式；安全模式和整屋暂停保留读取', {timeout:10000}, async t => {
  const {studio, bridge, fish} = fixture(t);
  const session = await bridge.start();
  let arrived;
  const receivedHeader = new Promise(resolve => { arrived = resolve; });
  const realGate = studio.db.assertExternalAllowed.bind(studio.db);
  t.mock.method(studio.db, 'assertExternalAllowed', () => { realGate(); arrived(); });
  const json = JSON.stringify({roleId:fish, action:'move', room:'kitchen'});
  let part;
  const receivedResponse = new Promise((resolve, reject) => {
    part = http.request(session.url + '/v1/home/apply', {method:'POST', headers:{
      Authorization:'Bearer '+session.token, 'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(json),
    }}, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({status:res.statusCode, body:JSON.parse(body)}));
      res.on('error', reject);
    });
    part.on('error', reject);
    part.setTimeout(6000, () => part.destroy(Error('合成请求超时')));
    part.write(json.slice(0, 12));
  });
  await Promise.race([receivedHeader, receivedResponse.then(() => assert.fail('请求尚未发送完整正文'))]);
  enterSafeMode(studio.db, '隔离小屋测试');
  part.end(json.slice(12));
  rejected(await receivedResponse, 423, 'SAFE_MODE');
  rejected(await apply(session, {action:'move', room:'kitchen'}), 423, 'SAFE_MODE');
  const state = completed(await request(session, '/v1/home'));
  assert.equal(state.readOnly, true);
  assert.equal(state.state.seq, 0);
  exitSafeMode(studio.db);
  studio.stopScope({type:'platform', id:'all'});
  rejected(await apply(session, {action:'move', room:'kitchen'}), 423, 'WORLD_READ_ONLY');
  assert.equal(completed(await request(session, '/v1/health')).readOnly, true);
  studio.resumeScope({type:'platform', id:'all'});
  assert.equal(completed(await apply(session, {action:'move', room:'kitchen'})).state.actor.room, 'kitchen');
});

test('停止同步撤回令牌；重开换令牌；关闭不影响原 Studio 的所有权', async t => {
  const {studio, bridge, fish} = fixture(t);
  const [first, same] = await Promise.all([bridge.start(), bridge.start()]);
  assert.equal(first, same);
  const pending = bridge.stop();
  assert.deepEqual(bridge.status(), {active:false, roleId:null});
  await pending;
  await assert.rejects(request(first, '/v1/health'));
  const second = await bridge.start();
  assert.notEqual(first.token, second.token);
  rejected(await request(second, '/v1/health', {token:first.token}), 401, 'WORLD_TOKEN');
  assert.equal(completed(await request(second, '/v1/health')).roleId, fish);
  await bridge.stop();
  const opening = bridge.start();
  const opened = assert.rejects(opening, {code:'WORLD_CLOSED'});
  await bridge.close();
  await opened;
  await assert.rejects(bridge.start(), {code:'WORLD_CLOSED'});
  assert.equal(studio.home.snapshot(fish).seq, 0);
  assert.ok(!studio.closed);
  studio.db.executionLock.assert();
});

const godot = process.env.CONEST_WORLD_GODOT_EXE;
test('Godot 无头读取独立会话并走同一核心，旧配置回退保持隔离',
  {skip:godot ? false : '指定可信本机 CONEST_WORLD_GODOT_EXE 可运行真实 Godot 验收', timeout:45000}, async t => {
    assert(path.isAbsolute(godot) && fs.statSync(godot).isFile());
    const {root, studio, bridge, fish, dragon} = fixture(t);
    const session = await bridge.start();
    const world = path.join(root, 'world');
    const data = path.join(root, 'godot-user');
    fs.mkdirSync(path.join(world, 'scripts'), {recursive:true});
    fs.mkdirSync(path.join(world, 'tests'));
    fs.mkdirSync(data);
    fs.copyFileSync(new URL('../../world/scripts/home_port.gd', import.meta.url), path.join(world,'scripts/home_port.gd'));
    fs.copyFileSync(new URL('../../world/tests/home_port_test.gd', import.meta.url), path.join(world,'tests/home_port_test.gd'));
    fs.writeFileSync(path.join(world,'project.godot'), 'config_version=5\n[application]\nconfig/name="' + path.basename(root) + '"\n');
    fs.writeFileSync(path.join(world,'tests/check_friend_config.gd'), `extends SceneTree

func _initialize() -> void:
	call_deferred("_run")

func _run() -> void:
	var client = load("res://scripts/home_port.gd").new()
	root.add_child(client)
	await process_frame
	if OS.get_environment("CONEST_WORLD_PROBE_OFFLINE") == "1":
		if client.configured() or not client.last_error.contains("会话配置无效"):
			quit(2)
			return
		print("PASS 无效会话未回用旧配置")
		quit(0)
		return
	var directory = await client.fetch_residents()
	client.residents = directory.get("residents", [])
	var role_id := OS.get_environment("CONEST_WORLD_PROBE_ROLE")
	for i in range(client.residents.size()):
		if client.residents[i].get("id", "") == role_id:
			client.select_resident(i)
			var feed = await client.fetch_events(0, 2)
			if feed.get("roleId", "") != role_id or feed.get("events", []).is_empty():
				quit(3)
				return
			print("PASS 角色切换后的事件属于该角色")
			quit(0)
			return
	quit(4)
`);
    const isolatedEnv = {
      ...Object.fromEntries(['SystemRoot','WINDIR','SystemDrive','ComSpec','PATH'].filter(key => process.env[key]).map(key => [key,process.env[key]])),
      APPDATA:data, LOCALAPPDATA:data, USERPROFILE:data, HOME:data, TMP:data, TEMP:data, XDG_DATA_HOME:data,
    };
    const run = async (script, extra) => {
      const {stdout,stderr} = await promisify(execFile)(godot,
        ['--headless','--log-file',path.join(data,'godot.log'),'--path',world,'--script','res://tests/'+script],
        {cwd:world,env:{...isolatedEnv,...extra},timeout:15000,windowsHide:true,encoding:'utf8'});
      assert.equal((stdout+stderr).includes(session.token), false);
      return stdout+stderr;
    };
    assert.match(await run('home_port_test.gd', {[FRIEND_WORLD_SESSION_ENV]:JSON.stringify(session)}), /PASS/u);
    assert.equal(studio.home.snapshot(fish).actor.place, 'home');
    assert.equal(studio.home.snapshot(fish).furniture.sofa.used, true);
    completed(await apply(session, {roleId:dragon, action:'move', room:'kitchen'}));
    const expected = {CONEST_WORLD_PROBE_ROLE:dragon};
    assert.match(await run('check_friend_config.gd', {...expected,[FRIEND_WORLD_SESSION_ENV]:JSON.stringify(session)}), /PASS/u);
    fs.mkdirSync(path.join(world,'data'));
    fs.writeFileSync(path.join(world,'data','home-bridge.json'), JSON.stringify(session));
    assert.match(await run('check_friend_config.gd', expected), /PASS/u);
    assert.match(await run('check_friend_config.gd', {...expected,CONEST_WORLD_PROBE_OFFLINE:'1',
      [FRIEND_WORLD_SESSION_ENV]:JSON.stringify({...session,url:'http://127.0.0.1:65536'})}), /PASS/u);
    assert.equal(studio.home.snapshot(dragon).seq, 1);
  });
