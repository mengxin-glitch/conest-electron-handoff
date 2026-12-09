import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {transformApp} from './ui-overlay.mjs';

const tools = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(tools, '../..');
const args = process.argv.slice(2);
const flags = ['--lamplight', '--residence', '--lamplight-wide', '--portraits', '--continuity', '--generation', '--timeline'];
const selectedFlags = args.filter(arg => flags.includes(arg));
const [selectedFlag] = selectedFlags;
const residence = selectedFlag === '--residence';
const lamplightWide = selectedFlag === '--lamplight-wide';
const portraits = selectedFlag === '--portraits';
const continuity = selectedFlag === '--continuity';
const generation = selectedFlag === '--generation';
const timeline = selectedFlag === '--timeline';
const lamplight = residence || selectedFlag === '--lamplight';
const positional = args.filter(arg => !flags.includes(arg));
assert(selectedFlags.length <= 1 && positional.length <= 1 && !positional[0]?.startsWith('--'),
  '用法：package.mjs [原日用工程] [--lamplight | --residence | --lamplight-wide | --portraits | --continuity | --generation]');
const project = path.resolve(positional[0] ?? path.join(os.homedir(), 'Documents', 'ChatGPT', '猫之茗bug', 'cohabit-studio'));
const release = path.join(repository, 'release');
const original = timeline ? path.join(release, 'daily-ux-0.26.1-lamplight.5')
  : generation ? path.join(release, 'daily-ux-0.26.1-lamplight.4')
    : continuity ? path.join(release, 'daily-ux-0.26.1-lamplight.3')
      : portraits ? path.join(release, 'daily-ux-0.26.1-lamplight.2')
        : lamplightWide ? path.join(release, 'daily-ux-0.26.1-lamplight.1')
          : path.join(project, 'release-story-input-jump-beta1', 'CohabitStudio-win32-x64');
const output = path.join(release, timeline ? 'daily-ux-0.26.1-lamplight.6'
  : generation ? 'daily-ux-0.26.1-lamplight.5'
    : continuity ? 'daily-ux-0.26.1-lamplight.4'
      : portraits ? 'daily-ux-0.26.1-lamplight.3' : lamplightWide ? 'daily-ux-0.26.1-lamplight.2'
        : residence ? 'daily-ux-0.26.1-home.1' : lamplight ? 'daily-ux-0.26.1-lamplight.1' : 'daily-ux-0.26.1-preview.1');
const exe = 'CohabitStudio.exe';
const archive = path.join('resources', 'app.asar');
const pinnedExe = 'ec90a27a859536bfbd04f65ea5f5263430f4a47fdf9cc7ddb0b1972fdde38baa';
const pinnedAsar = timeline ? '7940ea75916bffa705d04bfaa4d5e58b5503825e2ed8302b2ceddb7b808bcfa0'
  : generation ? '1aa995c0e6331a544e36e2ca738997c2f55bb0c541d16161e849e946174ed42b'
    : continuity ? '1a329e13b1fdd734ff9a98fe5fad522790f66d94dfe25b3a2be1c84e1067e1ea'
      : portraits ? '6f05c2a8d96208f950b9eaea809bdb8c27bee5ded734a2206b0a0475049002f0'
        : lamplightWide ? '5d5a87ae10f35c92557f257d91466fea8d4b230b57b36b1c5710994f60b55ac0'
          : 'a0efac0f3301e222549c8f555f236f1a66472b0b78d87362d9787f8cc05bb513';
const nativeDirectory = 'node_modules/@img/sharp-win32-x64';
const changedFiles = new Set(['ui/app.js', 'ui/home-theme.css']);
const addedFiles = new Set(timeline ? ['core/timeline.mjs']
  : generation ? ['core/generation-profile.mjs', 'core/memory-proposal.mjs']
    : continuity ? ['desktop/continuity-service.mjs'] : portraits ? ['desktop/portrait-service.mjs'] : []);
if (!lamplightWide && !continuity && !generation && !timeline) changedFiles.add('ui/index.html');
if (portraits || continuity || generation || timeline) changedFiles.add('desktop/commands.mjs');
if (continuity) for (const file of ['desktop/main.mjs', 'desktop/preload.cjs', 'core/task-runner.mjs']) changedFiles.add(file);
if (timeline) changedFiles.add('desktop/main.mjs');
if (generation) for (const file of ['core/role-models.mjs', 'core/service.mjs', 'core/model.mjs',
  'core/memory-candidates.mjs', 'core/memory-store.mjs', 'core/memory-candidate-evidence.mjs']) changedFiles.add(file);
const sha = value => createHash('sha256').update(value).digest('hex');
const pathIdentity = value => path.normalize(value).toLowerCase();

function ordinary(file, directory = false) {
  const info = fs.lstatSync(file);
  assert(directory ? info.isDirectory() : info.isFile(), `发行文件类型不符：${file}`);
  assert.equal(pathIdentity(fs.realpathSync.native(file)), pathIdentity(file), `发行路径指向其他位置：${file}`);
}

function copyTree(from, to) {
  ordinary(from, true);
  fs.mkdirSync(to);
  for (const entry of fs.readdirSync(from, {withFileTypes: true})) {
    const input = path.join(from, entry.name), destination = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(input, destination);
    else {
      ordinary(input);
      fs.copyFileSync(input, destination, fs.constants.COPYFILE_EXCL);
    }
  }
}

function walkArchive(tree, prefix = '', output = new Map()) {
  const siblings = new Set();
  for (const [name, entry] of Object.entries(tree.files)) {
    assert(name && !/[\\/:*?"<>|\x00-\x1f]/u.test(name) && !/[ .]$/u.test(name) &&
      !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(name) && !siblings.has(name.toLowerCase()), `归档路径异常：${prefix}${name}`);
    siblings.add(name.toLowerCase());
    const relative = prefix + name;
    assert(!entry.link, `归档中存在链接：${relative}`);
    if (entry.files) walkArchive(entry, `${relative}/`, output);
    else output.set(relative, entry);
  }
  return output;
}

assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
ordinary(release, true);
assert(!fs.existsSync(output), `发行目录已存在：${output}`);
const originalArchive = path.join(original, archive);
ordinary(path.join(original, exe));
ordinary(originalArchive);
assert.equal(sha(fs.readFileSync(path.join(original, exe))), pinnedExe, '原日用运行时哈希发生变化。');
assert.equal(sha(fs.readFileSync(originalArchive)), pinnedAsar, '原日用 ASAR 哈希发生变化。');
const asar = await import(pathToFileURL(path.join(project, 'node_modules/@electron/asar/lib/asar.js')).href);
const originalEntries = walkArchive(asar.getRawHeader(originalArchive).header);
assert([...changedFiles].every(name => originalEntries.has(name)));
assert(![...originalEntries.keys()].some(name => /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]+\.(?:sqlite|sqlite-wal|sqlite-shm|db))$/iu.test(name)), '原发行归档发现本机配置或资料库文件。');
for (const [name, entry] of originalEntries) {
  if (!entry.unpacked) continue;
  assert(name.startsWith(nativeDirectory + '/'), `额外的包外文件：${name}`);
  const native = path.join(originalArchive + '.unpacked', ...name.split('/'));
  ordinary(native);
  assert.equal(sha(fs.readFileSync(native)), entry.integrity.hash, `原生依赖内容变化：${name}`);
}

const scratch = fs.mkdtempSync(path.join(release, '.daily-ux-build-'));
try {
  const bundle = path.join(scratch, 'program');
  const app = path.join(scratch, 'extracted');
  copyTree(original, bundle);
  const destinationArchive = path.join(bundle, archive);
  assert.equal(sha(fs.readFileSync(destinationArchive)), pinnedAsar);
  fs.mkdirSync(app);
  asar.extractAll(destinationArchive, app);
  const manifest = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  assert.equal(manifest.version, '0.26.1-beta.1');
  assert.equal(manifest.main, 'desktop/main.mjs');
  const main = fs.readFileSync(path.join(app, manifest.main), 'utf8');
  assert(main.includes("app.setName('CohabitStudio')") && main.includes("path.join(app.getPath('userData'),'library')"), '原日用资料入口与核对结果不符。');

  const uiFile = path.join(app, 'ui/app.js');
  const cssFile = path.join(app, 'ui/home-theme.css');
  const indexFile = path.join(app, 'ui/index.html');
  const source = fs.readFileSync(uiFile, 'utf8');
  if (timeline) {
    const {timelineCommands, timelineMain, timelineUI} = await import('./timeline-build.mjs');
    for (const [member, transform] of [
      ['desktop/commands.mjs', timelineCommands],
      ['desktop/main.mjs', timelineMain],
      ['ui/app.js', timelineUI],
    ]) {
      const file = path.join(app, member);
      fs.writeFileSync(file, transform(fs.readFileSync(file, 'utf8')));
    }
    fs.copyFileSync(path.join(tools, 'timeline.mjs'), path.join(app, 'core/timeline.mjs'), fs.constants.COPYFILE_EXCL);
  } else if (generation) {
    const {generationRoleModels, generationService, generationModel, generationUI} = await import('./generation-build.mjs');
    const {proposalCommands, proposalCandidates, proposalStore, proposalEvidence, proposalUI} = await import('./proposal-build.mjs');
    for (const [member, transform] of [
      ['core/role-models.mjs', generationRoleModels], ['core/service.mjs', generationService],
      ['core/model.mjs', generationModel], ['ui/app.js', generationUI],
    ]) {
      const file = path.join(app, member);
      fs.writeFileSync(file, transform(fs.readFileSync(file, 'utf8')));
    }
    for (const [member, transform] of [
      ['desktop/commands.mjs', proposalCommands], ['core/memory-candidates.mjs', proposalCandidates],
      ['core/memory-store.mjs', proposalStore], ['core/memory-candidate-evidence.mjs', proposalEvidence],
      ['ui/app.js', proposalUI],
    ]) {
      const file = path.join(app, member);
      fs.writeFileSync(file, transform(fs.readFileSync(file, 'utf8')));
    }
    fs.copyFileSync(path.join(tools, 'generation-profile.mjs'), path.join(app, 'core/generation-profile.mjs'), fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(path.join(tools, 'memory-proposal.mjs'), path.join(app, 'core/memory-proposal.mjs'), fs.constants.COPYFILE_EXCL);
  } else if (continuity) {
    const {applyContinuityUI} = await import('./continuity-ui.mjs');
    const {continuityCommands, continuityRunner, continuityMain, continuityPreload} = await import('./continuity-build.mjs');
    for (const [member, transform] of [
      ['desktop/commands.mjs', continuityCommands], ['desktop/main.mjs', continuityMain],
      ['desktop/preload.cjs', continuityPreload], ['core/task-runner.mjs', continuityRunner],
    ]) {
      const file = path.join(app, member);
      fs.writeFileSync(file, transform(fs.readFileSync(file, 'utf8')));
    }
    fs.copyFileSync(path.join(tools, 'continuity-service.mjs'), path.join(app, 'desktop/continuity-service.mjs'), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(uiFile, applyContinuityUI(source));
    fs.appendFileSync(cssFile, '\n' + fs.readFileSync(path.join(tools, 'continuity.css'), 'utf8'));
  } else if (portraits) {
    const {applyPortraitUI, applyPortraitIndex} = await import('./portrait-ui.mjs');
    const {applyPortraitCommands} = await import('./portrait-build.mjs');
    const commands = path.join(app, 'desktop/commands.mjs');
    fs.writeFileSync(commands, applyPortraitCommands(fs.readFileSync(commands, 'utf8')));
    fs.copyFileSync(path.join(tools, 'portrait-service.mjs'), path.join(app, 'desktop/portrait-service.mjs'), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(uiFile, applyPortraitUI(source));
    fs.writeFileSync(indexFile, applyPortraitIndex(fs.readFileSync(indexFile, 'utf8')));
    fs.appendFileSync(cssFile, '\n' + fs.readFileSync(path.join(tools, 'portraits.css'), 'utf8'));
  } else if (lamplightWide) {
    const {applyLamplightWide} = await import('./lamplight-wide.mjs');
    fs.writeFileSync(uiFile, applyLamplightWide(source));
    fs.appendFileSync(cssFile, '\n' + fs.readFileSync(path.join(tools, 'lamplight-wide.css'), 'utf8'));
  } else {
    const patched = transformApp(source);
    assert.notEqual(patched, source, '日用前端变换没有生效。');
    let rendered = lamplight ? (await import('./lamplight-overlay.mjs')).transformLamplight(patched) : patched;
    const cssParts = ['daily.css'];
    if (lamplight) cssParts.push('lamplight.css');
    const index = fs.readFileSync(indexFile, 'utf8');
    const edition = '应用内小屋 · 0.26.1-beta.1';
    assert.equal(index.split(edition).length, 2, '未找到唯一界面版本标签。');
    if (residence) {
      const {transformResidence, residenceIndex} = await import('./residence-overlay.mjs');
      const brand = path.join(os.homedir(), 'Documents', 'ChatGPT', '日常', '共栖-软件图标', '第五版-两侧守护', '共栖-两侧守护-v5-64.png');
      ordinary(brand);
      rendered = transformResidence(rendered, fs.readFileSync(path.join(tools, 'residence-room.svg'), 'utf8'));
      cssParts.push('residence.css', 'residence-dialogue.css', 'residence-panorama.css');
      fs.writeFileSync(indexFile, residenceIndex(index, fs.readFileSync(brand)));
    } else if (lamplight) {
      assert.equal(index.split('<body>').length, 2, '未找到唯一主题入口。');
      fs.writeFileSync(indexFile, index.replace('<body>', '<body data-theme="lamplight">')
        .replace('<small>AI 生活工作台</small>', '<small>灯下小屋</small>')
        .replace(edition, '灯下小屋 · 日用主题'));
    } else fs.writeFileSync(indexFile, index.replace(edition, '日用优化 · 0.26.1-beta.1'));
    fs.writeFileSync(uiFile, rendered);
    fs.appendFileSync(cssFile, '\n' + cssParts.map(name => fs.readFileSync(path.join(tools, name), 'utf8')).join('\n'));
  }

  // Rebuild with Electron's ASAR tooling. Verify pre-existing content and
  // unpack flags, including all native dependencies, before publishing.
  const next = path.join(scratch, 'app.asar');
  await asar.createPackageWithOptions(app, next, {unpackDir: path.normalize(nativeDirectory)});
  const packagedEntries = walkArchive(asar.getRawHeader(next).header);
  assert.deepEqual([...packagedEntries.keys()].sort(), [...originalEntries.keys(), ...addedFiles].sort());
  for (const [name, entry] of packagedEntries) {
    const before = originalEntries.get(name);
    assert.equal(Boolean(entry.unpacked), Boolean(before?.unpacked), `原生解包标识变化：${name}`);
    const member = path.normalize(name);
    const bytes = asar.extractFile(next, member);
    const expected = changedFiles.has(name) || addedFiles.has(name)
      ? fs.readFileSync(path.join(app, member)) : asar.extractFile(originalArchive, member);
    assert(bytes.equals(expected), `归档内容和验收基线不一致：${name}`);
  }
  assert.equal(sha(fs.readFileSync(path.join(bundle, exe))), pinnedExe);
  fs.copyFileSync(next, destinationArchive);
  const guide = residence
    ? '\uFEFF共栖 · 住在这里\r\n\r\n先退出正在使用的共栖，再双击目录里的 CohabitStudio.exe。保留整个程序目录；在这台电脑上沿用原日用角色和资料。\r\n\r\n从客厅的门口直接回原私聊，旁边仍可以到客厅说话。新建角色、模型设置、暂停全部在顶部「小屋设置」，桌面伙伴单独入口保留。\r\n最大化或把窗口拉宽后，空间自动展开；还原就回普通窗口排版。同一场聊天和未发草稿会留在原输入框。\r\n私聊与共同空间为 Enter 发送、Shift+Enter 换行。\r\n\r\n旧「灯下小屋」和日用优化版仍在，退出此版即可打开它们。\r\n'
    : lamplight
      ? '\uFEFF共栖 · 灯下小屋\r\n\r\n请先退出正在使用的共栖，再双击这个目录里的 CohabitStudio.exe。默认沿用这台电脑的日用资料，不会新建示例角色替代原角色。\r\n\r\n进入「共同空间」体验围桌聊天：历史独立滚动，右侧是伙伴；点伙伴旁的三个点可以进入模型、参与方式和公开介绍，空间管理和分享记录仍可展开。\r\n私聊和共同空间均为 Enter 发送、Shift+Enter 换行。切换会话时本次草稿各自保留。\r\n\r\n这是单独的程序目录，关闭后可以直接使用原来的「共栖（日用优化）」或「共栖（日用原档）」。\r\n'
      : '\uFEFF共栖 · 日用优化\r\n\r\n双击 CohabitStudio.exe，默认沿用这台电脑的共栖日用资料。\r\n客厅可直接回到原私聊。私聊按 Enter 发送，Shift+Enter 换行。\r\n在窗口内切换会话时，未发送文字保留在各自输入框里。关闭程序后，此次未发送草稿会清除。\r\n需要切回原界面时，请退出此版，再打开原日用入口。\r\n';
  if (timeline) {
    fs.writeFileSync(path.join(bundle, '时间线说明.txt'),
      '\uFEFF共栖 · 时间线\r\n\r\n记忆书架上方新增「时间线」，按天列出发生过的事。\r\n\r\n每天结束后会自动折成一行：按凌晨、早上、午后、晚上分组，每组最多两件，拼成一句。\r\n这一步不调用模型，不花钱，也不会编造——它只把当天已有的对话压成一句。\r\n同一天重复打开不会写第二条；漏掉的日子可以点「补归档漏掉的日子」补上。\r\n\r\n时间线只记录，不改变任何原有记忆和对话。', {flag: 'wx'});
  } else if (generation) {
    fs.writeFileSync(path.join(bundle, '发挥度说明.txt'),
      '\uFEFF共栖 · 发挥度档位\r\n\r\n设置 → 当前角色的模型设置 → 发挥度，三档：\r\n  稳      复述事实、确认约定时用\r\n  自然    日常聊天（推荐）\r\n  活泼    写稿、玩闹时用\r\n\r\n记忆提议与事实核对无论选哪档，都固定用「稳」，避免把玩笑当事实记下来。\r\n留空「跟随自定义温度」时，行为与原版完全一致。\r\n', {flag: 'wx'});
  } else if (continuity) {
    fs.writeFileSync(path.join(bundle, '日用接续说明.txt'),
      '\uFEFF共栖 · 日用接续版\r\n\r\n先退出正在运行的共栖，再双击 CohabitStudio.exe。沿用你原来使用的本机角色、私聊、记忆、头像和稿件。旧灯下小屋头像版仍可打开。\r\n\r\n单独聊天：可以加载更早消息，或用「搜索原话」（Ctrl+F）按关键词定位。搜索只在选中的本机私聊中进行。\r\n未发送的文字随会话保存在日用资料库里，重新打开原会话即可继续写。图片附件和记忆选项只保留在当前窗口。\r\n\r\n「更多功能 → 备份与恢复」可保存本机资料备份。恢复会创建可独立核对的副本，保留隔离状态，不会自动发言。\r\n', {flag:'wx'});
  } else if (portraits) {
    fs.writeFileSync(path.join(bundle, '头像与门牌说明.txt'),
      '\uFEFF共栖 · 灯下小屋头像版\r\n\r\n先退出正在运行的共栖，再双击 CohabitStudio.exe。角色和原有资料仍沿用日用档。\r\n\r\n伙伴们 → 对应角色的「换头像」→ 选择本机 PNG、JPG 或 WebP → 预览 → 保存。图片最大 8 MB，自动居中裁成方形。头像也会显示在私聊、客厅和共同空间。\r\n点击左上角门牌可单独换图，只改变程序里的标识，桌面快捷方式图标不变。\r\n对话框里的「恢复默认」可回到原立绘、首字或小屋门牌。\r\n\r\n仅保存裁切后的小图；取消编辑不会改变原头像。无需模型或联网。\r\n旧宽屏版仍可启动，同一份资料中的自定义头像仅在支持换头像的新版中显示。\r\n', {flag: 'wx'});
  } else if (lamplightWide) {
    fs.writeFileSync(path.join(bundle, '灯下小屋宽屏说明.txt'),
      '\uFEFF共栖 · 灯下小屋宽屏版\r\n\r\n先退出正在使用的共栖，再双击目录内的 CohabitStudio.exe。\r\n在这台电脑上沿用原来的角色、私聊和记忆。\r\n\r\n普通窗口沿用灯下小屋原来的排版。宽窗中，客厅画面和聊天左右并排，共同空间的伙伴席从顶部排起。\r\n最大化和还原时，仍可接着写同一段草稿。\r\n', {flag: 'wx'});
  } else {
    fs.writeFileSync(path.join(bundle, residence ? '住在这里使用说明.txt' : lamplight ? '灯下小屋使用说明.txt' : '日用优化说明.txt'), guide, {flag: 'wx'});
  }
  fs.renameSync(bundle, output);
  console.log(JSON.stringify({output, archiveSha256: sha(fs.readFileSync(path.join(output, archive))),
    originalExeSha256: pinnedExe, originalArchiveSha256: pinnedAsar, entries: packagedEntries.size,
    changedArchiveFiles: [...changedFiles]}, null, 2));
} finally {
  fs.rmSync(scratch, {recursive: true, force: true, maxRetries: 4});
}
