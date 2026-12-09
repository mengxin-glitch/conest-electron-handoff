import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '../..');
const app = process.env.CONEST_PORTRAIT_UNIT_APP;
if (!app) {
  const oldProject = path.resolve(process.argv[2] ?? path.join(os.homedir(), 'Documents', 'ChatGPT', '猫之茗bug', 'cohabit-studio'));
  const edition = path.resolve(process.argv[3] ?? path.join(root, 'release', 'daily-ux-0.26.1-lamplight.3'));
  const asar = await import(pathToFileURL(path.join(oldProject, 'node_modules/@electron/asar/lib/asar.js')).href);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-portrait-unit-'));
  try {
    asar.extractAll(path.join(edition, 'resources/app.asar'), scratch);
    const result = spawnSync(process.execPath, ['--no-warnings', self], {
      env: {...process.env, CONEST_PORTRAIT_UNIT_APP: scratch}, stdio: 'inherit', windowsHide: true, timeout: 45000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally { fs.rmSync(scratch, {recursive: true, force: true, maxRetries: 4}); }
} else {
  const {createPortraitService, normalizePortrait} = await import(pathToFileURL(path.join(app, 'desktop/portrait-service.mjs')).href);
  const sharpFolder = path.join(app, 'node_modules/sharp');
  const sharpManifest = JSON.parse(fs.readFileSync(path.join(sharpFolder,'package.json'), 'utf8'));
  const {default:sharp} = await import(pathToFileURL(path.join(sharpFolder, sharpManifest.exports['.'].import.default)).href);
  const fish = {kind: 'role', roleId: 'old-role-a'};
  const second = {kind: 'role', roleId: 'old-role-b'};
  const brand = {kind: 'brand'};
  const createImage = () => sharp({create: {width: 520, height: 300, channels: 3, background: '#4b8a48'}});
  const png = await createImage().png().toBuffer();

  function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conest-portrait-fixture-'));
    const file = path.join(directory, 'local-photo.png');
    fs.writeFileSync(file, png);
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE roles (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    db.prepare('INSERT INTO roles VALUES (?,?),(?,?)').run(fish.roleId, '大肥鱼', second.roleId, '同名大肥鱼');
    let isIsolated = false, clock = 100, chooseResult = null, pickerCalls = 0;
    const store = {
      db,
      setting(key, fallback = null) { const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row ? JSON.parse(row.value) : fallback; },
      setSetting(key, value) { db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); },
      recoveryStatus() { return {isolated: isIsolated}; },
      executionLock: {assert() {}},
    };
    const studio = {db: store, family: {record: () => ({members: [{key:'fish', id:fish.roleId}, {key:'dragon', id:'missing-id'}]})}};
    const dialog = {async showOpenDialog(_window, options) {
      pickerCalls++;
      assert.deepEqual(options.properties, ['openFile']);
      assert.deepEqual(options.filters[0].extensions, ['png', 'jpg', 'jpeg', 'webp']);
      return chooseResult ?? {canceled: false, filePaths: [file]};
    }};
    const newService = () => createPortraitService({studio, dialog, window:{isDestroyed:()=>false}, now:()=>clock});
    t.after(() => { db.close(); fs.rmSync(directory,{force:true,recursive:true,maxRetries:3}); });
    return {db, store, directory, newService, count: () => pickerCalls,
      editClock: value => {clock = value;}, isolate: value => {isIsolated = value;},
      chooser: value => {chooseResult = value;}};
  }

  test('像素居中裁切，输出 256×256 WebP 并去掉来源元数据', async () => {
    const jpeg = await createImage().withMetadata({orientation:6}).jpeg().toBuffer();
    assert((await sharp(jpeg).metadata()).exif);
    const output = Buffer.from(await normalizePortrait(jpeg), 'base64');
    const meta = await sharp(output).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 256);
    assert.equal(meta.height, 256);
    assert(!meta.exif && !meta.orientation);
    const sample = await sharp(output).raw().toBuffer();
    assert(sample[1] > sample[0] && sample[1] > sample[2]);
  });

  test('坏图片、非图片、像素超限与大文件被截住', async () => {
    await assert.rejects(() => normalizePortrait(Buffer.from('<svg><script>x</script></svg>')), /静态 PNG/);
    const truncated = Buffer.concat([png.subarray(0, 28), Buffer.alloc(20)]);
    await assert.rejects(() => normalizePortrait(truncated), /静态 PNG/);
    const large = await sharp({create:{width:4100,height:4000,channels:3,background:'blue'}}).png().toBuffer();
    await assert.rejects(() => normalizePortrait(large), /1600 万/);
    await assert.rejects(() => normalizePortrait(Buffer.alloc(8*1024*1024+1)), /8 MB/);
  });

  test('一个头像草稿只可用于指定角色，独立门牌不串档，重开可读回', async t => {
    const f = fixture(t), service = f.newService();
    assert.deepEqual(service.summary(), {brand:null, roles:[], seats:[{id:fish.roleId,key:'fish'}], readOnly:false});
    const pending = await service.pick(fish);
    assert(pending.image.startsWith('data:image/webp;base64,'));
    assert(!JSON.stringify(pending).includes('local-photo'));
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM settings').get().n, 0);
    assert.throws(() => service.save({...second,ticket:pending.ticket}), /别的头像/);
    assert.throws(() => service.save({...brand,ticket:pending.ticket}), /别的头像/);
    const image = service.save({...fish,ticket:pending.ticket});
    assert.throws(() => service.save({...fish,ticket:pending.ticket}), /过期/);
    assert.equal(service.read({...second,revision:image.revision}), null);
    assert.equal(service.read({...brand,revision:image.revision}), null);
    const brandPick = await service.pick(brand);
    const brandSaved = service.save({...brand,ticket:brandPick.ticket});
    const reopened = f.newService();
    assert.deepEqual(reopened.read({...fish,revision:image.revision}), image);
    assert.deepEqual(reopened.read({...brand,revision:brandSaved.revision}), brandSaved);
    assert.throws(() => reopened.restore({...fish,revision:brandSaved.revision}), /已更新/);
    assert.deepEqual(reopened.restore({...fish,revision:image.revision}), {revision:null});
    assert.equal(reopened.read({...fish,revision:image.revision}), null);
    assert.deepEqual(reopened.read({...brand,revision:brandSaved.revision}), brandSaved);
    assert.deepEqual(f.db.prepare('SELECT id FROM roles ORDER BY id').all().map(row=>row.id), [fish.roleId,second.roleId]);
  });

  test('取消、丢弃或过期的预览均不写入显示设置', async t => {
    const f = fixture(t), service = f.newService();
    f.chooser({canceled:true,filePaths:[]});
    assert.deepEqual(await service.pick(fish), {cancelled:true});
    f.chooser(null);
    const draft = await service.pick(fish);
    assert.equal(service.discard({...fish,ticket:draft.ticket}), true);
    assert.throws(() => service.save({...fish,ticket:draft.ticket}), /过期/);
    const timed = await service.pick(brand);
    f.editClock(100 + 5*60*1000);
    assert.throws(() => service.save({...brand,ticket:timed.ticket}), /过期/);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM settings').get().n, 0);
  });

  test('只接受本机对话框选择，不读前端提供的路径；隔离副本只读', async t => {
    const f = fixture(t), service = f.newService();
    await assert.rejects(() => service.pick({...fish,filePath:path.join(f.directory,'secret.png')}), /未识别/);
    await assert.rejects(() => service.pick({kind:'role',roleId:'gone'}), /没有找到/);
    assert.equal(f.count(), 0);
    f.chooser({canceled:false,filePaths:['not-local.png']});
    await assert.rejects(() => service.pick(brand), /本地图片/);
    f.chooser(null);
    const draft = await service.pick(fish);
    f.isolate(true);
    assert.equal(service.summary().readOnly, true);
    await assert.rejects(() => service.pick(brand), /只供查看/);
    assert.throws(() => service.save({...fish,ticket:draft.ticket}), /只供查看/);
    assert.throws(() => service.restore({...brand,revision:null}), /只供查看/);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM settings').get().n, 0);
  });

  test('覆盖时拒绝较早预览，坏的头像记录不影响其他设置', async t => {
    const f = fixture(t), service = f.newService();
    const obsolete = await service.pick(fish);
    const current = await service.pick(fish);
    const selected = service.save({...fish,ticket:current.ticket});
    assert.throws(() => service.save({...fish,ticket:obsolete.ticket}), /已更新/);
    f.store.setSetting('conest.avatar.v1.brand', {format:1,revision:randomUUID(),webp:'QUJDRA=='});
    f.db.prepare('INSERT INTO settings VALUES(?,?)').run('conest.avatar.v1.role:'+second.roleId, '{invalid-json');
    assert.equal(service.summary().roles.length,1);
    assert.equal(service.read({...brand,revision:service.summary().brand}), null);
    assert.deepEqual(service.read({...fish,revision:selected.revision}), selected);
  });
}
