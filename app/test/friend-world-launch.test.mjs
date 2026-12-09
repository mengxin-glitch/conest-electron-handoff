import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {Studio} from '../core/service.mjs';
import {createFriendWorldLauncher} from '../desktop/friend-world-launch.mjs';
import {FRIEND_WORLD_SESSION_ENV} from '../desktop/friend-world.mjs';

const spawn = childProcess.spawn.bind(childProcess);
const noModel = () => assert.fail('模拟世界不会请求外部模型、凭据或连接。');

function createFixture(t, {seedFiles = true} = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'conest-friend-world-launch-'));
  const profileDirectory = path.join(root, 'profile');
  const library = path.join(profileDirectory, 'library');
  const resourcesPath = path.join(root, 'resources');
  const world = path.join(resourcesPath, 'world');
  fs.mkdirSync(world, {recursive:true});
  fs.mkdirSync(library, {recursive:true});
  if (seedFiles) for (const name of ['CoNestWorld.exe', 'CoNestWorld.pck']) fs.writeFileSync(path.join(world, name), 'test-fixture');
  const studio = new Studio({directory:library, vault:{get:noModel}, model:noModel, connectorFactory:noModel,
    autoEnrollNewWithdrawals:true});
  const fish = studio.family.ensure().members.find(member => member.key === 'fish').id;
  const launcher = createFriendWorldLauncher(studio, {resourcesPath, profileDirectory});
  t.after(async () => {
    try { await launcher.close(); }
    finally {
      try { studio.shutdown(); studio.db.close(); }
      finally { fs.rmSync(root, {recursive:true, force:true, maxRetries:3, retryDelay:80}); }
    }
  });
  return {root, profileDirectory, library, resourcesPath, world, studio, fish, launcher};
}

function spawnLoopbackProbe(t, callback, script) {
  t.mock.method(childProcess, 'spawn', (exe, args, options) => {
    callback(exe, args, options);
    // This replacement runs only in the test: no dependence on a Godot install.
    return spawn(process.execPath, ['--input-type=module','--eval',script], options);
  });
}

async function waitFor(predicate, timeout = 6000) {
  const ends = Date.now() + timeout;
  while (Date.now() < ends) {
    if (await predicate()) return;
    await delay(25);
  }
  assert.fail('小屋进程或家庭状态未在预期时间内更新。');
}

const probe = `
  const session=JSON.parse(process.env.${FRIEND_WORLD_SESSION_ENV});
  const reply=await fetch(session.url+'/v1/home/apply',{
    method:'POST',headers:{Authorization:'Bearer '+session.token,'Content-Type':'application/json'},
    body:JSON.stringify({roleId:session.roleId,action:'move',place:'park'}),
  });
  if(!reply.ok||!(await reply.json()).ok)process.exit(7);
`;

async function health(session) {
  return fetch(session.url + '/v1/health', {headers:{Authorization:'Bearer ' + session.token}, signal:AbortSignal.timeout(2000)});
}

test('固定包内路径启动，隔离环境，进程与回环会话同时收回', async t => {
  const {profileDirectory, world, studio, fish, launcher} = createFixture(t);
  const data = path.join(profileDirectory, 'world-client');
  const seen = [];
  const original = process.env.CONEST_LAUNCH_TEST_PARENT_SECRET;
  process.env.CONEST_LAUNCH_TEST_PARENT_SECRET = 'not-in-child';
  t.after(() => {
    if (original === undefined) delete process.env.CONEST_LAUNCH_TEST_PARENT_SECRET;
    else process.env.CONEST_LAUNCH_TEST_PARENT_SECRET = original;
  });
  spawnLoopbackProbe(t, (exe, args, options) => {
    assert.equal(exe, path.join(world, 'CoNestWorld.exe'));
    assert.deepEqual(args, []);
    assert.equal(options.cwd, world);
    assert.equal(options.shell, false);
    assert.equal(options.detached, false);
    assert.equal(options.windowsHide, false);
    assert.equal(options.env.CONEST_LAUNCH_TEST_PARENT_SECRET, undefined);
    assert.equal(options.env.HTTPS_PROXY, undefined);
    for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP']) assert.equal(options.env[key], data);
    seen.push(JSON.parse(options.env[FRIEND_WORLD_SESSION_ENV]));
  }, `import fs from 'node:fs';import path from 'node:path';
    fs.writeFileSync(path.join(process.env.APPDATA,'owned-cache.txt'),'isolated');${probe} setInterval(()=>{},1000);`);
  assert.deepEqual(launcher.status(), {available:true,active:false,phase:'idle'});
  const starting = launcher.start();
  assert.equal(launcher.status().phase, 'starting');
  assert.equal(launcher.start(), starting);
  assert.deepEqual(await starting, {available:true,active:true,phase:'open'});
  await waitFor(() => studio.home.snapshot(fish).actor.place === 'park');
  assert.equal(fs.readFileSync(path.join(data, 'owned-cache.txt'), 'utf8'), 'isolated');
  assert.equal((await health(seen[0])).status, 200);
  assert.equal(JSON.stringify(launcher.status()).includes(seen[0].token), false);
  const ending = launcher.stop();
  assert.equal(launcher.status().active, false);
  await ending;
  await assert.rejects(health(seen[0]));
  await launcher.start();
  assert.notEqual(seen[0].token, seen[1].token);
  assert.equal((await health(seen[1])).status, 200);
  const final = launcher.close();
  assert.equal(launcher.status().phase, 'closed');
  assert.equal(launcher.status().active, false);
  await final;
  await assert.rejects(health(seen[1]));
  await assert.rejects(launcher.start(), {code:'WORLD_CLOSED'});
  assert.ok(!studio.closed);
  studio.db.executionLock.assert();
});

test('子进程自然退出后撤回原会话，下一次启动不继承令牌', async t => {
  const {launcher, studio, fish} = createFixture(t);
  const launched = [];
  spawnLoopbackProbe(t, (_exe, _args, options) => launched.push(JSON.parse(options.env[FRIEND_WORLD_SESSION_ENV])), probe);
  for (let n = 1; n <= 2; n++) {
    await launcher.start();
    await waitFor(() => launcher.status().phase === 'idle');
    await assert.rejects(health(launched[n - 1]));
    assert.equal(studio.home.snapshot(fish).seq, n);
  }
  assert.notEqual(launched[0].token, launched[1].token);
});

test('缺安装文件、互不相干的资料路径和缓存结点不会启动', async t => {
  const {profileDirectory, resourcesPath, world, studio, launcher} = createFixture(t, {seedFiles:false});
  const forbidden = t.mock.method(childProcess, 'spawn', () => assert.fail('不应执行子进程'));
  assert.equal(launcher.status().available, false);
  await assert.rejects(launcher.start(), {code:'WORLD_UNAVAILABLE'});
  assert.deepEqual(launcher.status(), {available:false,active:false,phase:'idle'});
  const wrongProfile = path.join(profileDirectory, 'other');
  assert.throws(() => createFriendWorldLauncher(studio, {resourcesPath, profileDirectory:wrongProfile}), {code:'WORLD_PATH'});
  const exe = path.join(world, 'CoNestWorld.exe');
  fs.writeFileSync(exe, 'test-fixture');
  const hardLink = path.join(world, 'CoNestWorld.pck');
  fs.linkSync(exe, hardLink);
  assert.equal(launcher.status().available, false);
  await assert.rejects(launcher.start(), {code:'WORLD_UNAVAILABLE'});
  fs.unlinkSync(hardLink);
  fs.writeFileSync(hardLink, 'test-fixture');
  const cache = path.join(profileDirectory, 'world-client');
  fs.writeFileSync(cache, 'not a directory');
  assert.equal(launcher.status().available, true);
  await assert.rejects(launcher.start(), {code:'WORLD_PATH'});
  fs.unlinkSync(cache);
  const userData = path.join(cache, 'CoNestWorld');
  fs.mkdirSync(userData, {recursive:true});
  const unrelated = path.join(profileDirectory, 'unrelated.txt');
  fs.writeFileSync(unrelated, '不应被缓存覆盖');
  fs.linkSync(unrelated, path.join(userData, 'home_visual_state.json'));
  await assert.rejects(launcher.start(), {code:'WORLD_PATH'});
  assert.equal(fs.readFileSync(unrelated, 'utf8'), '不应被缓存覆盖');
  assert.equal(forbidden.mock.callCount(), 0);
});

test('启动正在建立读写会话时关闭，不留下子进程或可用连接', async t => {
  const {launcher} = createFixture(t);
  const forbidden = t.mock.method(childProcess, 'spawn', () => assert.fail('不应执行子进程'));
  const opening = assert.rejects(launcher.start(), {code:'WORLD_CLOSED'});
  const closing = launcher.close();
  await Promise.all([opening,closing]);
  assert.equal(forbidden.mock.callCount(), 0);
  assert.deepEqual(launcher.status(), {available:true,active:false,phase:'closed'});
});

const exported = process.env.CONEST_WORLD_STAGE_RESOURCES;
const python = process.env.CONEST_WORLD_TEST_PYTHON;
function copyExport(world) {
  assert.equal(process.platform, 'win32');
  assert.ok(path.isAbsolute(exported));
  for (const name of ['CoNestWorld.exe','CoNestWorld.pck']) {
    fs.copyFileSync(path.join(exported,'world',name), path.join(world,name), fs.constants.COPYFILE_EXCL);
  }
}

function inspectCache(file, fragment) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).events.some(event => event.text.includes(fragment)); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
}

test('真实 Win64 导出物无头进入同核小屋，表现缓存留在独立档内',
  {skip:exported ? false : '指定可信 CONEST_WORLD_STAGE_RESOURCES 以验收导出物', timeout:25000}, async t => {
    const {root, profileDirectory, world, studio, fish, launcher} = createFixture(t, {seedFiles:false});
    copyExport(world);
    const data = path.join(profileDirectory, 'world-client', 'CoNestWorld');
    const log = path.join(root, 'home_visual.log');
    let session, done;
    t.mock.method(childProcess, 'spawn', (exe,args,options) => {
      assert.equal(exe, path.join(world, 'CoNestWorld.exe'));
      assert.deepEqual(args, []);
      session = JSON.parse(options.env[FRIEND_WORLD_SESSION_ENV]);
      const child = spawn(exe,['--headless','--quit-after','120','--log-file',log],{...options,cwd:root});
      done = new Promise(resolve => child.once('exit',resolve));
      return child;
    });
    await launcher.start();
    assert.equal(await done,0);
    await waitFor(() => launcher.status().phase === 'idle');
    await assert.rejects(health(session));
    assert.equal(studio.home.snapshot(fish).seq, 0);
    assert.equal(inspectCache(path.join(data,'home_visual_state.json'),'这是大肥鱼的家'),true);
    const output = fs.readFileSync(log,'utf8');
    assert.doesNotMatch(output, /(?:SCRIPT ERROR|^ERROR|Parse Error|Couldn't load)/mu);
    assert.equal(output.includes(session.token), false);
  });

const windowAction = `
import ctypes as c
from ctypes import wintypes as w
import sys,time
pid,action=int(sys.argv[1]),sys.argv[2]
u=c.WinDLL('user32',use_last_error=True)
enum_cb=c.WINFUNCTYPE(w.BOOL,w.HWND,w.LPARAM)
u.EnumWindows.argtypes=[enum_cb,w.LPARAM]
u.IsWindowVisible.argtypes=[w.HWND]
u.GetWindowThreadProcessId.argtypes=[w.HWND,c.POINTER(w.DWORD)]
u.PostMessageW.argtypes=[w.HWND,w.UINT,w.WPARAM,w.LPARAM]
u.MapVirtualKeyW.argtypes=[w.UINT,w.UINT]
windows=[]
@enum_cb
def collect(hwnd,lparam):
    actual=w.DWORD()
    if u.IsWindowVisible(hwnd) and u.GetWindowThreadProcessId(hwnd,c.byref(actual)) and actual.value==pid:
        windows.append(hwnd)
    return True
while not windows:
    u.EnumWindows(collect,0)
    if windows:break
    time.sleep(0.075)
assert len(windows)==1, 'expected a single owned Godot window'
hwnd=windows[0]
if action=='close':
    assert u.PostMessageW(hwnd,0x0010,0,0)
else:
    assert action=='door'
    key=ord('E')
    scan=u.MapVirtualKeyW(key,0)
    assert u.PostMessageW(hwnd,0x0100,key,1 | (scan<<16))
    time.sleep(0.10)
    assert u.PostMessageW(hwnd,0x0101,key,1 | (scan<<16) | 0xC0000000)
`;

test('成品可视窗口按 E 走进公园，原核心落盘，自然关闭后撤回会话',
  {skip:exported && python ? false : '指定可信导出物和仅用于验收的 CONEST_WORLD_TEST_PYTHON', timeout:25000}, async t => {
    const {profileDirectory, world, studio, fish, launcher} = createFixture(t, {seedFiles:false});
    copyExport(world);
    assert.ok(path.isAbsolute(python) && fs.statSync(python).isFile());
    const data = path.join(profileDirectory,'world-client','CoNestWorld');
    let session, activeChild, done;
    t.mock.method(childProcess,'spawn',(exe,args,opts) => {
      assert.equal(exe,path.join(world,'CoNestWorld.exe'));
      assert.deepEqual(args,[]);
      session = JSON.parse(opts.env[FRIEND_WORLD_SESSION_ENV]);
      activeChild = spawn(exe,args,opts);
      done = new Promise(resolve => activeChild.once('exit',resolve));
      return activeChild;
    });
    studio.home.apply({roleId:fish,action:'move',room:'living',x:753,y:555,source:'desktop'});
    await launcher.start();
    await waitFor(() => inspectCache(path.join(data,'home_visual_state.json'),'这是大肥鱼的家'));
    assert.equal(launcher.status().active,true);
    const press = action => promisify(execFile)(python,['-I','-B','-c',windowAction,String(activeChild.pid),action],
      {windowsHide:true,timeout:5000,encoding:'utf8'});
    await press('door');
    await waitFor(() => inspectCache(path.join(data,'park_state.json'),'去了小屋旁的公园'));
    assert.equal(studio.home.snapshot(fish).actor.place,'park');
    const park = studio.home.snapshot(fish).events.filter(event => event.type === 'place.enter');
    assert(park.length >= 1 && park.every(event => event.source === 'godot' && event.payload.place === 'park'));
    await press('close');
    assert.equal(await done,0);
    await waitFor(() => launcher.status().phase === 'idle');
    await assert.rejects(health(session));
    for (const name of ['home_visual_state.json','park_state.json']) {
      assert.equal(fs.readFileSync(path.join(data,name),'utf8').includes(session.token),false);
    }
  });
