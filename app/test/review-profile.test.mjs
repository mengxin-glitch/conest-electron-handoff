import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Store} from '../core/database.mjs';
import {FamilyRoom} from '../core/family-room.mjs';
import {complete} from '../core/model.mjs';
import {INITIAL_SCHEMA, SCHEMA_VERSION} from '../core/schema.mjs';
import {enrollmentSetting} from '../core/withdrawal-ledger.mjs';
import {Studio} from '../core/service.mjs';
import {openReviewProfile, prepareReviewPaths} from '../desktop/review-profile.mjs';

const workspace = fs.realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)));
const profileError = {code: 'REVIEW_PROFILE'};
const lockName = '.cohabit-executor.sqlite';
const markerName = 'conest-review-profile.json';
const key = 'review.profile.v1';
const modelSettings = {baseUrl: 'https://review-test.invalid/v1', model: 'synthetic-tiny', authMode: 'none'};
const noFetch = t => t.mock.method(globalThis, 'fetch', () => assert.fail('测试未安装模型响应夹具'));
const fileAt = library => path.join(library, 'life.sqlite');
const identity = file => {
  const stat = fs.lstatSync(file, {bigint: true});
  return `${stat.dev}:${stat.ino}`;
};

function fixture(t, {prepare = true} = {}) {
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-review-profile-'));
  const paths = prepare ? prepareReviewPaths(localAppData) : null;
  let session;
  t.after(() => { try { session?.close(); } finally { fs.rmSync(localAppData, {recursive: true, force: true}); } });
  return {localAppData, paths, file: paths && fileAt(paths.library), marker: paths && path.join(paths.profile, markerName),
    open(options) { return session = openReviewProfile(paths, options); },
    close() { session?.close(); session = undefined; }};
}

function database(file, callback, {readOnly = false} = {}) {
  const input = readOnly ? pathToFileURL(file).href + '?mode=ro&immutable=1' : file;
  const db = new DatabaseSync(input, {readOnly});
  try { return callback(db); } finally { db.close(); }
}

function one(db, sql, ...args) { return Object.values(db.prepare(sql).get(...args) ?? {})[0]; }
function digestTree(directory) {
  return Object.fromEntries(fs.readdirSync(directory, {withFileTypes: true}).map(item => {
    const file = path.join(directory, item.name);
    return [item.name, item.isSymbolicLink() ? fs.readlinkSync(file) : item.isDirectory() ? digestTree(file) :
      createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  }));
}

function unmodifiedFailure(fixture, action = () => fixture.open(), error = profileError) {
  const before = digestTree(fixture.localAppData);
  assert.throws(action, error);
  assert.deepEqual(digestTree(fixture.localAppData), before);
}

function ordinaryLibrary(directory, setting) {
  const store = new Store(directory);
  try {
    const role = store.saveRole({name: '仅用于隔离测试的旧库角色', persona: '合成设定'});
    store.addMessage(role.id, 'desktop', 'user', '仅合成的外来记录');
    if (setting) store.setSetting(...setting);
  } finally { store.close(); }
}

function installMarker(f, state) {
  const marker = {format: 1, state: 'initializing', instanceId: randomUUID()};
  const allocation = path.join(f.paths.library, '.conest-review-allocate-' + marker.instanceId);
  if (state !== 'claimed') {
    fs.mkdirSync(f.paths.library);
    fs.writeFileSync(allocation, '', {flag: 'wx'});
    if (state !== 'allocated') marker.database = identity(allocation);
    if (state === 'paired' || state === 'published') fs.linkSync(allocation, f.file);
    if (state === 'published') fs.unlinkSync(allocation);
  }
  fs.writeFileSync(f.marker, JSON.stringify(marker), {flag: 'wx'});
  return {marker, allocation};
}

function assertEmptyHome(studio) {
  const {db} = studio.db;
  const view = studio.family.view();
  const preview = studio.family.view('preview');
  assert.equal(view.mode, 'model');
  assert.notEqual(view.sceneId, preview.sceneId);
  assert.deepEqual(view.members.map(m => [m.key, m.name]), [['mom', 'GPT 妈妈'], ['dragon', '龙娘'], ['fish', '大肥鱼']]);
  assert.deepEqual(view.members.map(m => m.id), preview.members.map(m => m.id));
  assert.deepEqual(view.posts, []);
  assert.deepEqual(preview.posts, []);
  assert.deepEqual(studio.db.roles().map(r => r.id).sort(), view.members.map(m => m.id).sort());
  const home = studio.family.record();
  for (const [name, scene] of [['家庭客厅', home.model], ['家庭客厅 · 本地试聊', home.preview]]) {
    assert.equal(studio.db.groups.space(scene).name, name);
    assert.deepEqual(studio.db.groups.participants(scene).map(p => p.role_id).sort(), view.members.map(m => m.id).sort());
  }
  for (const {id} of view.members) {
    const {settings, status, credentialRef} = studio.db.modelConfig(id);
    assert.equal(status, 'unconfigured');
    assert.equal(settings.baseUrl, '');
    assert.equal(settings.model, '');
    assert.equal(credentialRef, null);
    assert.deepEqual(studio.db.history(id), []);
  }
  for (const table of ['messages', 'memories', 'memory_versions', 'group_posts', 'runtime_tasks', 'model_requests', 'usage',
    'accounts', 'attachments', 'events', 'study_drafts', 'withdrawal_effects']) {
    assert.equal(one(db, `SELECT count(*) FROM ${table}`), 0, table);
  }
  const settings = ['family.lastMode', 'p1b.libraryIdentity', key, enrollmentSetting, 'boot.inProgress'];
  if (studio.db.setting('boot.crashCount', null) !== null) settings.push('boot.crashCount');
  assert.deepEqual(db.prepare('SELECT key FROM settings ORDER BY key').all().map(row => row.key), settings.sort());
  assert.equal(studio.db.setting('boot.inProgress').inProgress, true);
  assert.equal(studio.db.setting('boot.crashCount', 0), 0);
  assert.equal(studio.db.withdrawals.status().state, 'active');
  assert.equal(studio.db.withdrawals.status().appliedSequence, 1);
  assert.equal(studio.db.setting(enrollmentSetting).state, 'bound');
  assert.equal(studio.snapshot().hasModelTemplate, false);
}

test('评审只从 CoNestReview 建立真正的空白家庭，首次和复开均不提交模型', async t => {
  const f = fixture(t);
  const fetch = noFetch(t);
  assert.deepEqual(f.paths, {profile: path.join(f.localAppData, 'CoNestReview', 'profile'),
    windowData: path.join(f.localAppData, 'CoNestReview', 'profile', 'window'),
    library: path.join(f.localAppData, 'CoNestReview', 'profile', 'library')});
  assert.equal(fs.existsSync(f.paths.windowData), true);
  assert.equal(fs.existsSync(f.paths.library), false);
  for (const name of ['CoNest', 'CoNestIntegrated', 'CoNestFriendTrial']) {
    const dir = path.join(f.localAppData, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'sentinel'), '隔离证明');
  }
  const siblings = () => Object.fromEntries(Object.entries(digestTree(f.localAppData)).filter(([name]) => name !== 'CoNestReview'));
  const before = siblings();
  const first = f.open();
  assert.ok(first.studio instanceof Studio);
  assert.equal(first.studio.model, complete);
  assert.equal(first.studio.simulation, null);
  await Promise.resolve();
  assertEmptyHome(first.studio);
  const home = first.studio.family.record();
  const marker = JSON.parse(fs.readFileSync(f.marker, 'utf8'));
  assert.equal(marker.state, 'ready');
  assert.equal(marker.database, identity(f.file));
  assert.equal(marker.libraryId, first.studio.db.setting('p1b.libraryIdentity'));
  assert.equal(first.studio.db.setting(key).instanceId, marker.instanceId);
  const roleId = home.members[0].id;
  await assert.rejects(first.studio.chat({roleId, content: '没有配置时不发送的合成文字'}), /保存自己的模型设置/u);
  assert.equal(fetch.mock.callCount(), 0);
  assertEmptyHome(first.studio);
  assert.throws(() => openReviewProfile(f.paths), {code: 'EXECUTOR_BUSY'});
  first.close();
  first.close();
  const again = f.open();
  assert.deepEqual(again.studio.family.ensure(), home);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.marker, 'utf8')), marker);
  assertEmptyHome(again.studio);
  assert.deepEqual(siblings(), before);
});

test('真实默认 complete 只在明确配置和发言后执行，并经过 OpenAI 兼容请求成形', async t => {
  const f = fixture(t), {studio} = f.open();
  const roleId = studio.family.record().members[1].id;
  const fetch = t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    assert.equal(endpoint, 'https://review-test.invalid/v1/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, undefined);
    const received = JSON.parse(options.body);
    assert.equal(received.model, modelSettings.model);
    assert.equal(received.messages.at(-1).content, '评审员显式发送的合成文字');
    return new Response(JSON.stringify({choices: [{message: {content: '本机测试响应'}}],
      usage: {prompt_tokens: 1, completion_tokens: 1}, model: modelSettings.model}));
  });
  assert.equal(fetch.mock.callCount(), 0);
  await studio.saveModel({roleId, settings: modelSettings});
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await studio.chat({roleId, content: '评审员显式发送的合成文字'}), '本机测试响应');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(studio.db.modelRequests(roleId)[0].status, 'completed');
});

test('合成模型覆盖、新增/修改角色和使用记录可持久化，家庭席位保持同 ID', async t => {
  const f = fixture(t);
  const fetch = noFetch(t);
  let calls = 0;
  const model = async ({beforeSubmit}) => {
    calls++;
    assert.equal(beforeSubmit(), true);
    return {answer: '来自测试 stub 的回应', usage: {prompt_tokens: 1, completion_tokens: 1}};
  };
  let {studio} = f.open({model});
  assert.equal(studio.model, model);
  const home = studio.family.record();
  const generated = studio.saveRole({name: '评审员后来新增的角色', persona: '新角色设定'});
  const changed = studio.saveRole({id: home.members[0].id, name: '妈妈改名后的显示名', persona: '评审员后来修改的设定'});
  await studio.saveModel({roleId: generated.id, settings: modelSettings});
  assert.equal(calls, 0);
  assert.equal(await studio.chat({roleId: generated.id, content: '测试持久化'}), '来自测试 stub 的回应');
  studio.family.switchMode('preview');
  f.close();
  ({studio} = f.open({model}));
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(studio.family.ensure(), home);
  assert.equal(studio.family.view().mode, 'preview');
  assert.equal(studio.db.roles().length, 4);
  assert.equal(studio.db.role(changed.id).name, changed.name);
  assert.equal(studio.db.role(changed.id).persona, changed.persona);
  assert.equal(studio.db.role(generated.id).name, generated.name);
  assert.equal(studio.db.modelConfig(generated.id).settings.model, modelSettings.model);
  assert.deepEqual(studio.db.history(generated.id).map(message => message.content), ['测试持久化', '来自测试 stub 的回应']);
});

test('模型密钥使用注入的系统凭证接口，保护不可用时不保存，QQ 不建立连接', async t => {
  const f = fixture(t);
  noFetch(t);
  const plain = 'synthetic-only-secret-' + randomUUID(), cipher = randomBytes(32);
  let canEncrypt = false, encryptions = 0, decryptions = 0;
  const storage = {
    async isAsyncEncryptionAvailable() { return canEncrypt; },
    async encryptStringAsync(value) { assert.equal(value, plain); encryptions++; return cipher; },
    async decryptStringAsync(value) { assert.deepEqual(value, cipher); decryptions++; return {result: plain}; }
  };
  let {studio} = f.open({storage});
  const roleId = studio.family.record().members[0].id;
  const settings = {...modelSettings, authMode: 'bearer'};
  await assert.rejects(studio.saveModel({roleId, settings, key: plain}), /设置没有保存/u);
  assert.equal(studio.db.modelConfig(roleId).status, 'unconfigured');
  assert.equal(encryptions, 0);
  canEncrypt = true;
  const publicConfig = await studio.saveModel({roleId, settings, key: plain});
  assert.equal(publicConfig.hasCredential, true);
  assert.equal(Object.hasOwn(publicConfig, 'credentialRef'), false);
  assert.equal(encryptions, 1);
  const {credentialRef} = studio.db.modelConfig(roleId);
  assert.equal(studio.db.setting('secret:' + credentialRef), cipher.toString('base64'));
  assert.equal(JSON.stringify(studio.snapshot()).includes(plain), false);
  const accountId = await studio.saveAccount({roleId, wsUrl: 'wss://review-test.invalid'});
  await assert.rejects(studio.connect(accountId), {code: 'REVIEW_QQ_DISABLED'});
  assert.equal(studio.connections.size, 0);
  f.close();
  assert.equal(fs.readFileSync(f.file).includes(Buffer.from(plain)), false);
  ({studio} = f.open({storage}));
  assert.equal((await studio.checkCredential(roleId)).readable, true);
  assert.equal(decryptions, 1);
});

for (const state of ['claimed', 'allocated', 'bound', 'paired', 'published']) {
  test('首开可以恢复已登记的第一阶段：' + state, t => {
    const f = fixture(t);
    const {marker, allocation} = installMarker(f, state);
    assertEmptyHome(f.open().studio);
    const ready = JSON.parse(fs.readFileSync(f.marker, 'utf8'));
    assert.equal(ready.state, 'ready');
    assert.equal(ready.instanceId, marker.instanceId);
    assert.equal(ready.database, identity(f.file));
    if (marker.database) assert.equal(ready.database, marker.database);
    assert.equal(fs.existsSync(allocation), false);
  });
}

test('家庭种子事务失败会回滚，撤回覆盖保留，重试可完整建立', t => {
  const f = fixture(t);
  const original = FamilyRoom.prototype.ensure;
  const hook = t.mock.method(FamilyRoom.prototype, 'ensure', function (...args) {
    original.apply(this, args);
    throw Error('模拟种子尚未提交就中断');
  });
  assert.throws(() => f.open(), /模拟种子尚未提交就中断/u);
  hook.mock.restore();
  const marker = JSON.parse(fs.readFileSync(f.marker, 'utf8'));
  assert.equal(marker.state, 'initializing');
  database(f.file, db => {
    assert.equal(one(db, 'PRAGMA user_version'), SCHEMA_VERSION);
    assert.equal(one(db, 'SELECT value FROM settings WHERE key=?', key), undefined);
    assert.equal(one(db, "SELECT count(*) FROM settings WHERE key LIKE 'boot.%'"), 0);
    for (const table of ['roles', 'group_spaces', 'family_home', 'model_configs', 'conversations']) {
      assert.equal(one(db, `SELECT count(*) FROM ${table}`), 0);
    }
    assert.equal(one(db, 'SELECT applied_sequence FROM withdrawal_state'), 1);
  }, {readOnly: true});
  assertEmptyHome(f.open().studio);
  assert.equal(JSON.parse(fs.readFileSync(f.marker, 'utf8')).database, marker.database);
});

test('已登记的旧首启空档只容许合法启动残留，畸形或外来设置保持拒开', t => {
  const good = fixture(t), bad = fixture(t);
  const hook = t.mock.method(FamilyRoom.prototype, 'ensure', () => { throw Error('中断种子事务'); });
  assert.throws(() => good.open(), /中断种子事务/u);
  assert.throws(() => bad.open(), /中断种子事务/u);
  hook.mock.restore();
  const boot = {inProgress: false, at: Date.now()};
  for (const f of [good, bad]) database(f.file, db => {
    const put = db.prepare('INSERT INTO settings VALUES(?,?)');
    put.run('boot.inProgress', JSON.stringify(f === good ? boot : {...boot, unexpected: true}));
    put.run('boot.crashCount', '0');
  });
  assertEmptyHome(good.open().studio);
  unmodifiedFailure(bad);
  database(bad.file, db => {
    db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(boot), 'boot.inProgress');
    db.prepare('INSERT INTO settings VALUES(?,?)').run('p0.restoreIsolation', '{"isolated":true}');
  });
  unmodifiedFailure(bad);
});

test('恢复种子已提交、外部 ready 标记尚未发布的库时保留所有家庭 ID', t => {
  const f = fixture(t);
  const rename = fs.renameSync;
  const hook = t.mock.method(fs, 'renameSync', function (source, target) {
    if (target === f.marker && JSON.parse(fs.readFileSync(source, 'utf8')).state === 'ready') {
      throw Error('模拟 ready 标记发布中断');
    }
    rename(source, target);
  });
  assert.throws(() => f.open(), /模拟 ready 标记发布中断/u);
  hook.mock.restore();
  const oldMarker = JSON.parse(fs.readFileSync(f.marker, 'utf8'));
  assert.equal(oldMarker.state, 'initializing');
  const binding = database(f.file, db => JSON.parse(one(db, 'SELECT value FROM settings WHERE key=?', key)), {readOnly: true});
  const {studio} = f.open();
  const home = studio.family.record();
  assert.deepEqual([...home.members.map(member => member.id), home.preview, home.model], binding.familyIds);
  assert.equal(JSON.parse(fs.readFileSync(f.marker, 'utf8')).instanceId, oldMarker.instanceId);
  assertEmptyHome(studio);
});

function fixtureProcess(script, ...args) {
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script, ...args],
    {stdio: 'ignore', timeout: 10000, env: {...process.env, TEMP: workspace, TMP: workspace}});
  if (proc.error) throw proc.error;
  return proc.status;
}

test('同一已绑定评审档两次硬退出后进入安全模式，正常收尾清除启动计数', t => {
  const f = fixture(t);
  const moduleUrl = new URL('../desktop/review-profile.mjs', import.meta.url).href;
  const startAndExit = `
    const [moduleUrl, base] = process.argv.slice(1);
    const {openReviewProfile, prepareReviewPaths} = await import(moduleUrl);
    openReviewProfile(prepareReviewPaths(base), {model: () => { throw Error('本用例不调用模型'); }});
    process.exit(46);
  `;
  for (let run=0; run<2; run++) assert.equal(fixtureProcess(startAndExit, moduleUrl, f.localAppData), 46);
  const {studio} = f.open();
  assert.equal(studio.snapshot().safe.active, true);
  assert.equal(studio.db.setting('boot.crashCount'), 2);
  assert.throws(() => studio.db.assertExternalAllowed(), {code: 'SAFE_MODE'});
  assert.equal(studio.db.roles().length, 3);
  f.close();
  database(f.file, db => {
    assert.equal(one(db, "SELECT json_extract(value,'$.inProgress') FROM settings WHERE key='boot.inProgress'"), 0);
    assert.equal(one(db, "SELECT value FROM settings WHERE key='boot.crashCount'"), '0');
  }, {readOnly: true});
});

test('硬退出留下未检查点的家庭提交时，续开使用 WAL 中原来的 ID', t => {
  const f = fixture(t);
  const idReceipt = path.join(f.localAppData, 'expected-family-ids.json');
  const moduleUrl = new URL('../desktop/review-profile.mjs', import.meta.url).href;
  const status = fixtureProcess(`
    import fs from 'node:fs';
    import path from 'node:path';
    import {DatabaseSync} from 'node:sqlite';
    const [moduleUrl, base, idReceipt] = process.argv.slice(1);
    const {openReviewProfile, prepareReviewPaths} = await import(moduleUrl);
    const paths = prepareReviewPaths(base);
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      if (path.basename(target) === 'conest-review-profile.json' && JSON.parse(fs.readFileSync(source, 'utf8')).state === 'ready') {
        const db = new DatabaseSync(path.join(paths.library, 'life.sqlite'), {readOnly: true});
        const value = db.prepare("SELECT value FROM settings WHERE key='review.profile.v1'").get().value;
        fs.writeFileSync(idReceipt, value);
        process.exit(47);
      }
      rename(source, target);
    };
    openReviewProfile(paths);
  `, moduleUrl, f.localAppData, idReceipt);
  assert.equal(status, 47);
  assert.ok(fs.statSync(f.file + '-wal').size > 0);
  const before = JSON.parse(fs.readFileSync(idReceipt, 'utf8'));
  assert.equal(JSON.parse(fs.readFileSync(f.marker, 'utf8')).state, 'initializing');
  const {studio} = f.open();
  assert.deepEqual(studio.db.setting(key), before);
  assertEmptyHome(studio);
});

test('同 inode 中的外来 WAL 被只读识别，不产生或改写 SHM', t => {
  const f = fixture(t);
  f.open();
  f.close();
  assert.equal(fixtureProcess(`
    import {DatabaseSync} from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.prepare('INSERT INTO settings VALUES(?,?)').run('p0.restoreIsolation', JSON.stringify({isolated: true}));
    process.exit(0);
  `, f.file), 0);
  fs.rmSync(f.file + '-shm', {force: true});
  assert.ok(fs.statSync(f.file + '-wal').size > 0);
  unmodifiedFailure(f);
  assert.equal(fs.existsSync(f.file + '-shm'), false);
});

for (const kind of ['空目录', '任意 SQLite', '旧版日用资料', '当前日用资料', '隔离恢复副本', '离线演练资料']) {
  test('未登记的外来库保持原样：' + kind, t => {
    const f = fixture(t);
    fs.mkdirSync(f.paths.library);
    if (kind === '任意 SQLite') database(f.file, db => db.exec("CREATE TABLE other(x); INSERT INTO other VALUES ('合成')"));
    if (kind === '旧版日用资料') database(f.file, db => db.exec(INITIAL_SCHEMA + 'PRAGMA user_version=1'));
    if (kind === '当前日用资料') ordinaryLibrary(f.paths.library);
    if (kind === '隔离恢复副本') ordinaryLibrary(f.paths.library, ['p0.restoreIsolation', {isolated: true}]);
    if (kind === '离线演练资料') ordinaryLibrary(f.paths.library, ['offline.profile', {synthetic: true}]);
    unmodifiedFailure(f);
    assert.equal(fs.existsSync(path.join(f.paths.profile, lockName)), false);
    assert.equal(fs.existsSync(f.marker), false);
  });
}

test('同名文件、复制的评审库及同 inode 外来库均无法继承实例', t => {
  const f = fixture(t), other = fixture(t);
  const firstHome = f.open().studio.family.record();
  const otherHome = other.open().studio.family.record();
  assert.notDeepEqual(firstHome, otherHome);
  f.close();
  other.close();
  const originalIdentity = identity(f.file);
  fs.writeFileSync(f.file, fs.readFileSync(other.file));
  assert.equal(identity(f.file), originalIdentity);
  unmodifiedFailure(f);
  fs.copyFileSync(f.marker, other.marker);
  assert.notEqual(identity(other.file), originalIdentity);
  unmodifiedFailure(other);
});

test('已有正确标记的评审库也不打开隔离恢复、试玩或备份资料', t => {
  for (const [setting, value] of [['p0.restoreIsolation', {isolated: true}], ['offline.profile', {synthetic: true}], ['friendTrial.profile.v1', {format: 1}]]) {
    const f = fixture(t);
    f.open();
    f.close();
    database(f.file, db => db.prepare('INSERT INTO settings VALUES(?,?)').run(setting, JSON.stringify(value)));
    unmodifiedFailure(f);
  }
  for (const filename of ['BACKUP_BUNDLE.json', 'RESTORE_INCOMPLETE.json', 'INCOMPLETE.json']) {
    const f = fixture(t);
    f.open();
    f.close();
    fs.writeFileSync(path.join(f.paths.library, filename), '{}');
    unmodifiedFailure(f);
  }
});

test('绝对路径、独立 Windows 目录、目录链接及 SQLite 硬链接护栏', t => {
  const f = fixture(t, {prepare: false});
  const other = fixture(t);
  assert.throws(() => prepareReviewPaths('relative/path'), profileError);
  if (process.platform === 'win32') assert.throws(() => prepareReviewPaths('\\relative-to-drive'), profileError);
  assert.throws(() => prepareReviewPaths(path.join(f.localAppData, 'missing')), profileError);
  assert.throws(() => openReviewProfile({...other.paths, library: f.localAppData}), profileError);
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const jump = path.join(f.localAppData, 'CoNestReview');
  fs.symlinkSync(other.localAppData, jump, type);
  const otherBefore = digestTree(other.localAppData);
  assert.throws(() => prepareReviewPaths(f.localAppData), profileError);
  assert.deepEqual(digestTree(other.localAppData), otherBefore);
  fs.unlinkSync(jump);
  const paths = prepareReviewPaths(f.localAppData);
  fs.symlinkSync(other.localAppData, paths.library, type);
  assert.throws(() => openReviewProfile(paths), profileError);
  assert.deepEqual(digestTree(other.localAppData), otherBefore);
  fs.unlinkSync(paths.library);
  other.open();
  other.close();
  const outside = path.join(f.localAppData, 'outside.sqlite');
  fs.linkSync(other.file, outside);
  unmodifiedFailure(other);
  fs.unlinkSync(outside);
  fs.linkSync(other.file, other.file + '-wal');
  unmodifiedFailure(other);
});
