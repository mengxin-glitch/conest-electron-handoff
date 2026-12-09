import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {safeStorage} from 'electron';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const roles = {mom: 'GPT 妈妈', dragon: '龙娘', fish: '大肥鱼'};
const AWAY_START = Date.parse('2026-11-24T08:29:45+08:00');
const LIVE_TICK_MS = 30_000;
const AWAY_REOPEN = AWAY_START + LIVE_TICK_MS + 3 * 86_400_000 + 60_000;
const AWAY_KEY = 'home.away.v1';
const AWAY_PNG = 'home-away-review.png';
const iso = ms => new Date(ms).toISOString();
const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23',
});
const selector = (part, value) => `[data-review-${part}${value === undefined ? '' : '=' + JSON.stringify(value)}]`;
const recovery = (part, value) => selector('recovery-' + part, value);
const away = part => `[data-home-away-${part}]`;
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
export const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sleep = ms => delay(ms);

function checkRoot(verifyRoot) {
  assert.equal(process.defaultApp, true, '验证驱动仅支持源码模式。');
  assert.equal(process.env.CONEST_REVIEW_VERIFY, '1');
  assert.equal(process.platform, 'win32');
  const root = path.resolve(verifyRoot);
  assert.equal(path.isAbsolute(root), true);
  assert.equal(path.relative(path.resolve(workspace, 'profiles', 'verify-review'), path.dirname(root)), '');
  assert.match(path.basename(root), /^test-[a-zA-Z0-9_-]{6,40}$/u);
  assert.equal(path.relative(root, fs.realpathSync.native(root)), '');
  assert.equal(path.relative(root, path.resolve(process.env.LOCALAPPDATA)), '');
  return root;
}

function fixturePath(root, ...segments) {
  const file = path.resolve(root, ...segments);
  const relative = path.relative(root, file);
  assert(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
  return file;
}

function existingFixturePath(root, ...segments) {
  const file = fixturePath(root, ...segments);
  assert.equal(path.relative(file, fs.realpathSync.native(file)), '', '合成文件应留在自建资料目录。');
  return file;
}

export function singleArtifact(root, directory, filename) {
  const parent = existingFixturePath(root, directory);
  const found = fs.readdirSync(parent, {withFileTypes: true}).filter(entry => entry.isDirectory())
    .map(entry => path.join(parent, entry.name, filename)).filter(file => fs.existsSync(file));
  assert.equal(found.length, 1, '应只有一份已发布的合成产物：' + filename);
  return existingFixturePath(root, path.relative(root, found[0]));
}

// The host injects this clock only for a fresh, source-mode verification profile.
export function fixtureAwayClock(verifyRoot, {coreEdition = false} = {}) {
  checkRoot(verifyRoot);
  const phase = process.env.CONEST_REVIEW_FIXTURE_PHASE;
  assert(['first', 'reopen'].includes(phase));
  let wall = phase === 'first' ? AWAY_START : AWAY_REOPEN;
  if (coreEdition) {
    const {start} = readJson(existingFixturePath(verifyRoot, 'core-clock.json'));
    assert(Number.isSafeInteger(start) && Math.abs(start - Date.now()) < 3 * 86400000);
    wall = phase === 'first' ? start : start + 2 * 86400000 + 90000;
  }
  let mono = 0;
  return Object.freeze({
    now: () => wall,
    monotonic: () => mono,
    advance(wallDelta, monoDelta = wallDelta) {
      for (const delta of [wallDelta, monoDelta]) assert(Number.isSafeInteger(delta) && delta >= 0);
      wall += wallDelta;
      mono += monoDelta;
    },
  });
}

function expectedAwayEvents(visitId, completed) {
  const slots = [
    '2026-11-24T08:30', '2026-11-24T14:30', '2026-11-24T21:00',
    '2026-11-25T08:30', '2026-11-25T14:30', '2026-11-25T21:00',
    '2026-11-26T08:30', '2026-11-26T14:30', '2026-11-26T21:00', '2026-11-27T08:30',
  ];
  return (completed ? slots : slots.slice(0, 1)).map((slot, index) => ({
    id: `${visitId}:${slot}`, slot, at: iso(Date.parse(slot + ':00+08:00')),
    filledAt: iso(index === 0 ? AWAY_START + LIVE_TICK_MS : AWAY_REOPEN), source: index === 0 ? 'live' : 'catchup',
  }));
}

function checkAwayVisit(visit, {id, roleId}, {withCatchup = false, ended = false} = {}) {
  const {events, bookmark, ...summary} = visit;
  const expected = expectedAwayEvents(id, withCatchup);
  assert.deepEqual(summary, {id, roleId, roleName: roles.fish, startedAt: iso(AWAY_START),
    endedAt: ended ? iso(AWAY_REOPEN) : null, days: withCatchup ? 3 : 0, elapsedMinutes: withCatchup ? 4321 : 0,
    liveCount: 1, catchupCount: expected.length - 1, truncated: false, hadClockIssue: false});
  assert.deepEqual(events.map(({id, slot, at, filledAt, source}) => ({id, slot, at, filledAt, source})), expected);
  assert(events.every(({room, title, text}) => room && title && text), '小屋日常应有明确的地点、活动和正文。');
  assert.equal(bookmark?.title ?? null, withCatchup ? '窗边小事' : null);
  return summary;
}

// Only the native picker is replaced; the UI, IPC, restore verification and SQLite remain in production code.
export function fixtureDialog(verifyRoot, {daily = false} = {}) {
  const root = checkRoot(verifyRoot);
  return Object.freeze({
    async showOpenDialog(_window, options) {
      let file;
      switch (options.title) {
        case '选择伙伴头像':
        case '选择共栖门牌':
          if (!daily) throw Error('验收意外调用头像选择器。');
          file = existingFixturePath(root, 'portrait.png'); break;
        case '选择备份存放位置（会创建一个新目录）': file = existingFixturePath(root, 'backups'); break;
        case '选择备份目录中的 manifest.json': file = singleArtifact(root, 'backups', 'manifest.json'); break;
        case '选择恢复副本存放位置（不会覆盖当前资料）': file = existingFixturePath(root, 'restores'); break;
        case '打开本评审版已生成的隔离恢复副本': file = singleArtifact(root, 'restores', path.join('library', 'life.sqlite')); break;
        default: throw Error('验收意外调用了其他文件选择器。');
      }
      return {canceled: false, filePaths: [file]};
    },
  });
}

export function driver(win) {
  const run = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
  const ipc = (action, args = {}) => run((name, fields) => window.studio.invoke(name, fields), action, args);
  const call = async (action, args = {}) => {
    const reply = await ipc(action, args);
    assert(reply?.ok, `${action}：${reply?.code || ''} ${reply?.error || '缺少 IPC 回执'}`);
    return reply.value;
  };
  const diagnostics = () => run(() => ({page: document.body?.dataset.page, notice: document.querySelector('#notice')?.textContent,
    editorError: document.querySelector('#editor-error')?.textContent})).catch(() => ({}));
  const wait = async (test, description, ms = 12000) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      const value = await test();
      if (value) return value;
      await sleep(45);
    }
    throw Error(`等待${description}超时。${JSON.stringify(await diagnostics())}`);
  };
  const visible = query => run(s => {
    const el = document.querySelector(s);
    return !!el && !el.disabled && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  }, query);
  const click = query => wait(() => run(s => {
    const el = document.querySelector(s);
    if (!el || el.disabled || el.getClientRects().length === 0) return false;
    el.click();
    return true;
  }, query), query);
  const clickButton = (under, label) => wait(() => run((scope, name) => {
    const el = [...document.querySelectorAll(scope + ' button')].find(e => e.textContent.trim() === name &&
      !e.disabled && e.getClientRects().length > 0);
    if (!el) return false;
    el.click();
    return true;
  }, under, label), label);
  const fill = (query, value) => wait(() => run((s, value) => {
    const el = document.querySelector(s);
    if (!el || el.disabled || el.readOnly || el.getClientRects().length === 0) return false;
    if (el instanceof HTMLSelectElement && ![...el.options].some(option => option.value === value && !option.disabled)) return false;
    el.value = value;
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  }, query, value), query);
  const field = query => run(s => document.querySelector(s)?.value ?? null, query);
  const text = query => run(s => document.querySelector(s)?.textContent ?? null, query);
  const hasText = (query, value) => run((s, expected) => [...document.querySelectorAll(s)].some(el =>
    el.getClientRects().length > 0 && el.textContent.includes(expected)), query, value);
  const nav = (page, ready) => click(selector('nav', page)).then(() => wait(() => visible(ready), page));
  return {run, ipc, call, wait, visible, click, clickButton, fill, field, text, hasText, nav};
}

function loadFixture(root) {
  const fixture = readJson(existingFixturePath(root, 'fixture.json'));
  const phase = process.env.CONEST_REVIEW_FIXTURE_PHASE;
  const bearer = process.env.CONEST_REVIEW_FIXTURE_BEARER;
  assert(['first', 'reopen'].includes(phase));
  assert(/^review-fixture-[a-f0-9]{40}$/u.test(bearer || ''), '必须使用随机合成凭据。');
  assert.match(fixture.baseUrl, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/u);
  assert.equal(fixture.model, 'review-loopback-fixture');
  return {fixture, phase, bearer};
}

export async function verifyReviewWindow({window, verifyRoot, studio, getRecovery, getPets, homeAway, awayClock, daily, native, coreEdition}) {
  const root = checkRoot(verifyRoot);
  if (daily) {
    const {verifyDailyWindow} = await import('./verify-daily-convergence.mjs');
    return verifyDailyWindow({window,studio,getRecovery,homeAway,awayClock,native,root,coreEdition,
      ui:driver(window),makeDriver:driver});
  }
  assert.equal(path.relative(existingFixturePath(root, 'CoNestReview', 'profile', 'library'), studio.db.directory), '');
  const {fixture, phase, bearer} = loadFixture(root);
  const report = {ok: false, phase, electron: process.versions.electron, pid: process.pid, checks: []};
  const {messages, text} = fixture;
  const ui = driver(window);
  const sql = studio.db.db;
  const requests = () => sql.prepare('SELECT count(*) AS n FROM model_requests').get().n;
  const countText = (roleId, room, speaker, body) => sql.prepare(
    'SELECT count(*) AS n FROM messages WHERE role_id=? AND room=? AND speaker=? AND content=?').get(roleId, room, speaker, body).n;
  const query = (table, where = '') => sql.prepare('SELECT count(*) AS n FROM ' + table + ' ' + where).get().n;
  const activityCounts = () => Object.fromEntries(['model_requests', 'messages', 'group_posts', 'runtime_tasks', 'usage', 'accounts']
    .map(table => [table, query(table)]));
  const rawAway = () => sql.prepare('SELECT value FROM settings WHERE key=?').get(AWAY_KEY)?.value ?? null;
  const awayStatus = async () => {
    const current = await ui.call('home.away.status');
    assert.deepEqual((await ui.call('snapshot')).integration.homeAway, current);
    return current;
  };
  const readAway = visitId => ui.call('home.away.read', {visitId});
  const awaitAwayButton = (part, label, disabled = false) => ui.wait(() => ui.run((s, name, stopped) => {
    const control = document.querySelector(s);
    return !!control?.getClientRects().length && control.textContent.trim() === name && control.disabled === stopped &&
      control.getAttribute('aria-busy') !== 'true';
  }, away(part), label, disabled), label);
  const noDialog = () => ui.run(() => document.querySelectorAll('dialog[open]').length === 0);
  const openAwayReview = async visit => {
    const query = away('review-dialog') + '[open]';
    assert.equal(await ui.text(away('review-open')), '查看回顾');
    await ui.click(away('review-open'));
    const shown = await ui.wait(() => ui.run((dialogSelector, eventSelector) => {
      const dialog = document.querySelector(dialogSelector);
      if (!dialog) return null;
      const times = el => [...el.querySelectorAll('time[datetime]')].map(node => [node.dateTime, node.textContent]);
      const rows = [...dialog.querySelectorAll(eventSelector)].map(row => ({source: row.dataset.homeAwaySource,
        label: row.querySelector('.home-away__event-source')?.textContent, times: times(row),
        room: row.querySelector('.home-away__event-room')?.textContent, title: row.querySelector('strong')?.textContent,
        text: row.querySelector('p')?.textContent}));
      return rows.length ? {title: dialog.querySelector('h3')?.textContent, text: dialog.textContent,
        dates: times(dialog.querySelector('.home-away__review-summary')), rows} : null;
    }, query, away('event') + away('source')), '显示真实离家回顾的事件');
    const displayTime = timestamp => [timestamp, beijingTime.format(new Date(timestamp))];
    assert.equal(shown.title, '你不在的这几天');
    assert(shown.text.includes('小屋模拟日常') && shown.text.includes('北京时间') && shown.text.includes(visit.roleName));
    assert(shown.text.includes('运行时记下 1 条 · 回家补记 9 条'));
    assert(shown.text.includes(visit.bookmark.title) && shown.text.includes(`第 ${visit.bookmark.page} 页`));
    assert.deepEqual(shown.dates, [displayTime(visit.startedAt), displayTime(visit.endedAt)]);
    const expected = visit.events.map(({source, at, filledAt, room, title, text}) => ({source,
      label: source === 'live' ? '运行时记下' : '回家补记',
      times: source === 'live' ? [displayTime(at)] : [displayTime(at), displayTime(filledAt)], room, title, text}));
    assert.deepEqual(shown.rows, expected);
    return shown.rows;
  };
  const closeAwayReview = async () => {
    await ui.click(away('review-close'));
    await ui.wait(noDialog, '回顾关闭');
  };
  const evidence = async (name, perform) => {
    report.lastCheck = name;
    const detail = await perform();
    report.checks.push({name, ...(detail ? {detail} : {})});
    process.stdout.write(`通过 ${phase}: ${name}\n`);
    return detail;
  };
  const openPrivate = async (roleId, goHome = true) => {
    if (goHome) await ui.nav('family', selector('home'));
    await ui.click(selector('home-private', roleId));
    await ui.wait(() => ui.visible(selector('chat-input')), '私聊输入框');
    assert.equal(await ui.field(selector('role-select')), roleId);
    assert.equal(await ui.field(selector('conversation-select')), 'desktop');
  };
  const getScope = async (roleId, room = 'desktop') => {
    const record = await ui.call('history', {roleId, room});
    assert.equal(record.conversation.role_id, roleId);
    assert.equal(record.conversation.room, room);
    assert.equal(record.conversation.channel, 'desktop');
    return {roleId, room, conversationId: record.conversation.id};
  };
  const submitUI = async body => {
    await ui.fill(selector('chat-input'), body);
    await ui.click(selector('chat-send'));
  };
  const editor = '#editor[open]';
  const applyEditor = editor + ' button[type="submit"]';
  const rememberMessage = async (scope, body) => {
    await ui.wait(() => ui.run((expected, s) => {
      const row = [...document.querySelectorAll('.message.user')].find(item => item.querySelector(':scope > p')?.textContent === expected);
      const control = row?.querySelector(s);
      if (!control?.getClientRects().length) return false;
      control.click();
      return true;
    }, body, selector('message-remember')), '在原话上记住这件事');
    await ui.fill(editor + ' select[aria-label="这条记录的性质"]', 'observation');
    assert.equal(await ui.field(editor + ' [aria-label="记忆内容"]'), body);
    await ui.click(applyEditor);
    const saved = await ui.wait(async () => {
      if (await ui.visible(editor)) return null;
      const {memories} = await ui.call('history', {roleId: scope.roleId, room: scope.room});
      return memories.find(item => item.content === body);
    }, '保存原话记忆');
    assert.equal(saved.usable, true);
    assert.equal(saved.version, 1);
    return saved;
  };
  const taskFor = (scope, body) => sql.prepare(`SELECT t.id, t.state FROM runtime_tasks AS t
    JOIN runtime_order AS o ON o.task_id=t.id AND o.kind='task'
    WHERE t.conversation_id=? AND json_extract(t.input_json,'$.text')=? ORDER BY o.sequence DESC LIMIT 1`).get(scope.conversationId, body);
  const turnCall = (method, scope, args = {}) => ui.call('review.turn.' + method, {...scope, ...args});
  const terminal = new Set(['completed', 'cancelled', 'expired', 'failed', 'unknown']);
  const completed = async (scope, bodyName) => {
    const result = await ui.wait(() => {
      const item = taskFor(scope, messages[bodyName]);
      return item && terminal.has(item.state) ? item : null;
    }, `${bodyName} 回合终态`, 20000);
    assert.equal(result.state, 'completed', `回合 ${bodyName} 状态错误。`);
    await ui.wait(() => ui.hasText('.message.user > p', messages[bodyName]), `${bodyName} 原文呈现`);
    assert.equal(countText(scope.roleId, scope.room, 'user', messages[bodyName]), 1);
    return turnCall('status', scope, {turnId: result.id});
  };
  const openDraft = async (taskId, body) => {
    await ui.fill(selector('work-version'), taskId);
    await ui.click(selector('work-read'));
    await ui.wait(() => ui.hasText(selector('work-draft') + '[open] .story-draft-body', body), '保存的稿件正文');
    await ui.clickButton(selector('work-draft') + '[open]', '关闭稿件');
  };
  const credentials = async (roleId, version) => {
    const status = await ui.call('model.checkCredential', {roleId});
    assert.deepEqual(status, {roleId, configVersion: version, authMode: 'bearer', readable: true});
    assert(await safeStorage.isAsyncEncryptionAvailable(), 'Windows 系统凭据保护未启用。');
    const row = sql.prepare(`SELECT c.credential_ref, s.value FROM role_model_heads AS h
      JOIN model_configs AS c ON c.id=h.config_id JOIN settings AS s ON s.key='secret:'||c.credential_ref
      WHERE h.role_id=?`).get(roleId);
    assert(/^model-credential:[a-f\d-]+$/u.test(row?.credential_ref || ''), '独立角色凭据引用缺失。');
    const ciphertext = JSON.parse(row.value);
    assert(typeof ciphertext === 'string' && /^[A-Za-z0-9+/]+={0,2}$/u.test(ciphertext), '凭据栏不是 base64 密文。');
    const encrypted = Buffer.from(ciphertext, 'base64');
    assert(encrypted.length > bearer.length && !encrypted.includes(Buffer.from(bearer)), 'SQLite 凭据没有加密。');
    const decrypted = await safeStorage.decryptStringAsync(encrypted);
    assert(decrypted?.result === bearer, 'Windows 系统凭据解封没有还原合成值。');
    return {backend: 'Electron safeStorage on Windows (DPAPI)', sealedBytes: encrypted.length, readable: true};
  };
  const verifyHome = async () => {
    await ui.wait(() => ui.visible(selector('home')), '家庭客厅');
    const dom = await ui.run(() => Object.fromEntries([...document.querySelectorAll('[data-review-home-member]')]
      .map(el => [el.dataset.reviewHomeMember, {id: el.dataset.roleId, name: el.querySelector('strong')?.textContent}])));
    const family = await ui.call('family.view');
    const snapshot = await ui.call('snapshot');
    const ids = Object.fromEntries(family.members.map(({key, id}) => [key, id]));
    assert.equal(family.mode, 'model');
    assert.equal(snapshot.integration.review, true);
    assert.equal(snapshot.integration.archive, false);
    assert.equal(snapshot.roles.length, 3);
    assert.equal(family.members.length, 3);
    assert.equal(new Set(Object.values(ids)).size, 3);
    assert.deepEqual(Object.fromEntries(Object.entries(dom).map(([key, actor]) => [key, actor.name])), roles);
    assert.deepEqual(Object.fromEntries(Object.entries(dom).map(([key, actor]) => [key, actor.id])), ids);
    const library = studio.db.setting('review.profile.v1');
    assert.deepEqual(library.familyIds.slice(0, 3), Object.values(ids));
    return {ids, libraryId: library.libraryId, family, snapshot};
  };

  window.showInactive();
  try {
    assert(window.isVisible(), '必须显示真实 Electron 主窗口。');
    assert.equal(awayClock.now(), phase === 'first' ? AWAY_START : AWAY_REOPEN);
    assert.equal(awayClock.monotonic(), 0);
    report.clock = {kind: 'trusted-synthetic-wall-and-monotonic', timeZone: 'Asia/Shanghai',
      wallAtLaunch: iso(awayClock.now()), monotonicAtLaunchMs: awayClock.monotonic()};
    if (phase === 'first') {
      let home, scope, normal, memoryId, sourceId, separate, firstStory, stopped, trip, quiet;
      await evidence('first-open-three-real-household-seats-no-credentials', async () => {
        home = await verifyHome();
        assert(home.snapshot.roles.every(r => r.modelConfig?.status === 'unconfigured' &&
          !r.modelConfig.hasCredential && !r.modelConfig.settings.baseUrl && !r.modelConfig.settings.model));
        const emptyTables = ['messages', 'memories', 'group_posts', 'model_requests', 'usage', 'accounts'];
        for (const table of emptyTables) assert.equal(query(table), 0, table);
        assert.equal(query('settings', "WHERE key LIKE 'secret:%'"), 0);
        assert.equal(home.snapshot.withdrawals.state, 'active');
        await ui.wait(() => ui.visible(selector('onboarding') + ' ' + selector('model-open', home.ids.fish)), '首开配置提示');
        assert.equal(await ui.run(() => document.querySelector('[data-review-family-send]')?.disabled), true);
        return {roles, roleIds: home.ids, emptyTables, noCredentials: true};
      });
      const roleId = home.ids.fish;
      await evidence('model-set-through-ui-dpapi-per-role', async () => {
        await ui.click(selector('onboarding') + ' ' + selector('model-open', roleId));
        await ui.wait(() => ui.visible(selector('model-save')), '模型设置表单');
        assert.equal(await ui.field(selector('role-select')), roleId);
        for (const name of ['baseUrl', 'model', 'key', 'ffmpeg']) assert.equal(await ui.field(selector('model-field', name)), '');
        await ui.fill(selector('model-field', 'baseUrl'), fixture.baseUrl);
        await ui.fill(selector('model-field', 'model'), fixture.model);
        await ui.fill(selector('model-field', 'authMode'), 'bearer');
        await ui.fill(selector('model-field', 'key'), bearer);
        await ui.click(selector('model-save'));
        await ui.wait(() => ui.hasText(selector('model-config-state'), 'v2'), '已保存角色模型版本');
        assert.equal(await ui.field(selector('model-field', 'key')), '');
        const current = await ui.call('snapshot');
        assert(!JSON.stringify(current).includes(bearer), '渲染器快照包含合成凭据。');
        assert(current.roles.filter(r => r.id !== roleId).every(r => r.modelConfig?.status === 'unconfigured' && !r.modelConfig.hasCredential));
        assert.equal(requests(), 0);
        const detail = await credentials(roleId, 2);
        await ui.click(selector('model-return'));
        await ui.wait(() => ui.visible(selector('chat-input')), '保存后返回原私聊');
        scope = await getScope(roleId);
        return detail;
      });
      await evidence('ordinary-ui-turn-read-same-submission-reuse', async () => {
        await submitUI(messages.ordinary);
        normal = await completed(scope, 'ordinary');
        await ui.wait(() => ui.hasText('.message.assistant > p', text.ordinary), '原私聊合成回复');
        await ui.wait(() => ui.visible(selector('turn') + `[data-turn-id="${normal.turnId}"][data-state="completed"]`), '回合记录');
        await ui.click(selector('turn-read'));
        await ui.wait(() => ui.hasText(selector('turn-result'), text.ordinary), '读取本轮保存结果');
        const saved = await turnCall('read', scope, {turnId: normal.turnId});
        assert.equal(saved.reply.status, 'available');
        assert.equal(saved.reply.text, text.ordinary);
        const before = requests();
        const same = {submissionId: normal.submissionId, text: messages.ordinary};
        const repeated = await turnCall('submit', scope, same);
        assert.deepEqual(repeated, {...normal, reused: true});
        const conflict = await ui.ipc('review.turn.submit', {...scope, ...same, text: messages.ordinary + '改了一字'});
        assert.equal(conflict.ok, false);
        assert.equal(conflict.code, 'SUBMISSION_CONFLICT');
        assert.equal(before, 1);
        assert.equal(requests(), before);
        assert.equal(countText(roleId, scope.room, 'user', messages.ordinary), 1);
        assert.equal(countText(roleId, scope.room, 'assistant', text.ordinary), 1);
        return {turnId: normal.turnId, submissionId: normal.submissionId, sameSubmissionReused: true, conflict: conflict.code};
      });
      await evidence('memory-save-verbatim-source-revise-and-withdraw', async () => {
        const original = await rememberMessage(scope, messages.ordinary);
        ({id: memoryId, sourceIds: [sourceId]} = original);
        await ui.nav('memory', selector('memory', memoryId));
        const viewOriginal = async () => {
          await ui.click(selector('memory', memoryId) + ' ' + selector('memory-source', sourceId));
          await ui.wait(() => ui.visible(selector('memory-source-body')), '记忆来源原文');
          assert.equal(await ui.text(selector('memory-source-body')), messages.ordinary);
          await ui.clickButton(selector('memory-source-dialog') + '[open]', '关闭');
        };
        await viewOriginal();
        await ui.click(selector('memory-edit', memoryId));
        await ui.fill(editor + ' [aria-label="记忆内容"]', text.revised);
        await ui.click(applyEditor);
        await ui.wait(() => ui.hasText(selector('memory', memoryId), text.revised), '更正版本已显示');
        const revised = (await ui.call('history', {roleId})).memories[0];
        assert.equal(revised.version, 2);
        assert.equal(revised.usable, true);
        assert(revised.sourceIds.includes(sourceId));
        await viewOriginal();
        await ui.nav('chat', selector('chat-input'));
        await submitUI(messages.recall);
        await completed(scope, 'recall');
        await ui.wait(() => ui.hasText('.message.assistant > p', text.recall), '原私聊修正后回应');
        await ui.clickButton('#content .toolbar', '＋ 新会话');
        await ui.fill(editor + ' [aria-label="会话名称"]', text.conversation);
        await ui.click(applyEditor);
        const newRoom = await ui.wait(async () => {
          if (!await ui.visible(selector('chat-input'))) return null;
          const value = await ui.field(selector('conversation-select'));
          return value && value !== 'desktop' ? value : null;
        }, '独立私人会话');
        separate = await getScope(roleId, newRoom);
        assert.notEqual(separate.conversationId, scope.conversationId);
        const separateData = await ui.call('history', {roleId, room: newRoom});
        assert.deepEqual(separateData.messages, []);
        assert.deepEqual(separateData.memories, []);
        assert.equal(separateData.conversation.personaAllowed, false);
        await submitUI(messages.separate);
        await completed(separate, 'separate');
        await ui.wait(() => ui.hasText('.message.assistant > p', text.separate), '独立私聊回应');
        await openPrivate(roleId);
        await ui.nav('memory', selector('memory', memoryId));
        await ui.click(selector('memory-retract', memoryId));
        await ui.wait(() => ui.hasText(selector('memory', memoryId), '已撤回'), '已撤回的书架状态');
        const withdrawn = (await ui.call('history', {roleId})).memories[0];
        assert.equal(withdrawn.version, 3);
        assert.equal(withdrawn.status, 'retracted');
        assert.equal(withdrawn.usable, false);
        await viewOriginal();
        await ui.nav('chat', selector('chat-input'));
        await submitUI(messages.withdrawn);
        await completed(scope, 'withdrawn');
        await ui.wait(() => ui.hasText('.message.assistant > p', text.withdrawn), '撤回后的下一次私聊回应');
        return {memoryId, sourceId, originalVerbatim: true, version: withdrawn.version, usable: withdrawn.usable,
          separateConversationId: separate.conversationId};
      });
      await evidence('household-configured-seat-replies-in-real-model-mode', async () => {
        await ui.nav('family', selector('family-input'));
        await ui.click(selector('home-member', 'fish'));
        await ui.wait(() => ui.visible(selector('family-send')), '客厅发送');
        await ui.fill('select[aria-label="本轮最多"]', '1');
        await ui.fill(selector('family-input'), messages.room);
        await ui.click(selector('family-send'));
        await ui.wait(() => ui.hasText('.family-line.fish .family-bubble', text.room), '大肥鱼客厅接话', 18000);
        const result = await ui.call('family.view');
        const reply = result.posts.find(entry => entry.body === text.room);
        assert.equal(reply?.actor, 'role:' + roleId);
        assert.equal(result.posts.filter(entry => entry.body === text.room).length, 1);
        return {modelMode: result.mode, actorIsFish: true};
      });
      await evidence('story-first-draft-saved-and-readable', async () => {
        await openPrivate(roleId);
        const card = selector('work-card');
        await ui.click(card + ' summary');
        await ui.click(selector('work-start'));
        await ui.wait(async () => await ui.visible(card + '[data-story-active="true"]') &&
          await ui.visible(selector('chat-send')), '共创进入运行状态');
        await submitUI(messages.draft1);
        firstStory = await completed(scope, 'draft1');
        const saved = await turnCall('read', scope, {turnId: firstStory.turnId});
        assert.equal(saved.draft.status, 'available');
        assert.equal(saved.draft.version, 1);
        assert(saved.draft.text.endsWith(text.draft1));
        const project = await ui.call('story.view', {roleId});
        assert.equal(project.work.draftCount, 1);
        assert.equal(project.work.id, saved.draft.storyId);
        await ui.nav('works', selector('work-read'));
        await openDraft(firstStory.turnId, text.draft1);
        return {storyId: project.work.id, taskId: firstStory.turnId, drafts: project.work.draftCount};
      });
      await evidence('runtime-pause-cancels-submitted-turn-and-gates-new-input', async () => {
        await openPrivate(roleId);
        await ui.fill(selector('conversation-select'), separate.room);
        await ui.wait(async () => await ui.field(selector('conversation-select')) === separate.room &&
          await ui.hasText('.message.assistant > p', text.separate), '重新进入独立私聊');
        await submitUI(messages.stop);
        await ui.wait(() => fs.existsSync(fixturePath(root, 'stop-arrived')), '等待合成 HTTP 请求确实到达');
        const before = requests();
        await ui.nav('runtime', '.runtime-summary');
        await ui.click(selector('global-stop'));
        await ui.wait(() => ui.hasText(selector('global-stop'), '恢复运行'), '运行暂停已确认');
        stopped = await turnCall('status', separate);
        assert.equal(stopped.state, 'cancelled');
        assert.equal(taskFor(separate, messages.stop)?.id, stopped.turnId);
        fs.writeFileSync(fixturePath(root, 'stop-release'), '', {flag: 'wx'});
        const failed = await ui.ipc('review.turn.submit', {...separate, submissionId: randomUUID(), text: messages.blocked});
        assert.equal(failed.ok, false);
        assert.equal(failed.code, 'RUNTIME_STOPPED');
        await ui.wait(() => studio.jobs.size === 0, '已暂停调用完成本地收尾');
        assert.equal(requests(), before);
        assert.equal(countText(roleId, separate.room, 'assistant', text.stop), 0);
        assert.equal(countText(roleId, separate.room, 'user', messages.blocked), 0);
        const runtime = await ui.call('runtime.status', {roleId});
        assert(runtime.controls.some(item => item.scope_type === 'platform' && item.paused === 1));
        const saved = await turnCall('read', separate, {turnId: stopped.turnId});
        assert.equal(saved.reply.status, 'none');
        return {turnId: stopped.turnId, state: stopped.state, pausedFreshSubmission: failed.code};
      });
      await evidence('paused-leave-disabled-and-first-draft-readable-then-resume', async () => {
        const before = activityCounts();
        assert.equal(await ui.call('story.homeResume'), null, '运行暂停时不应提供快速续写。');
        await ui.nav('family', selector('home'));
        await awaitAwayButton('leave', '我出门了', true);
        const paused = await awayStatus();
        assert(paused.paused && paused.available);
        assert.equal(paused.canLeave, false);
        assert.equal(paused.active, null);
        const denied = await ui.ipc('home.away.leave', {expectedRevision: paused.revision});
        assert.equal(denied.ok, false);
        assert.equal(denied.code, 'HOME_AWAY_PAUSED');
        assert.equal(rawAway(), null);
        await ui.nav('works', selector('works'));
        await ui.fill(selector('role-select'), roleId);
        await openDraft(firstStory.turnId, text.draft1);
        assert.deepEqual(activityCounts(), before);
        await ui.click(selector('global-stop'));
        await ui.wait(() => ui.hasText(selector('global-stop'), '暂停全部'), '恢复新任务');
        await ui.nav('family', selector('home'));
        await awaitAwayButton('leave', '我出门了');
        const resumed = await awayStatus();
        assert.equal(resumed.paused, false);
        assert.equal(resumed.canLeave, true);
        assert.deepEqual(activityCounts(), before);
        return {pausedLeaveDisabled: true, pausedLeaveCode: denied.code, firstDraftReadable: true, resumed: true};
      });
      await evidence('leave-through-ui-tick-one-live-slot-keep-trip-open-on-exit', async () => {
        quiet = activityCounts();
        const before = await awayStatus();
        assert.equal(before.revision, 0);
        assert.equal(before.active, null);
        assert.deepEqual(before.recent, []);
        const integration = await ui.call('integration.view');
        assert.equal(integration.whale, true);
        assert(integration.residents.some(resident => resident.roleId === roleId));
        assert(await noDialog());
        await ui.click(away('leave'));
        await awaitAwayButton('return', '我回来了');
        assert(await noDialog(), '出门按钮不应打开确认框。');
        const left = await awayStatus();
        assert.equal(left.revision, 1);
        assert.equal(left.active.roleId, roleId);
        assert.equal(left.active.roleName, roles.fish);
        assert.equal(left.active.startedAt, iso(AWAY_START));
        assert.deepEqual((await readAway(left.active.id)).events, []);
        const state = JSON.parse(rawAway());
        assert.equal(state.active.sceneId, home.family.sceneId);
        assert.equal(state.active.endedAt, null);
        assert.equal(state.active.cursor, AWAY_START);
        const story = await ui.call('story.view', {roleId});
        assert.deepEqual(await getScope(roleId), scope);
        assert.equal(story.work.draftCount, 1);
        const firstDraft = await turnCall('read', scope, {turnId: firstStory.turnId});
        assert.equal(story.work.id, firstDraft.draft.storyId);
        trip = {id: left.active.id, roleId, sceneId: state.active.sceneId, storyId: story.work.id};

        awayClock.advance(LIVE_TICK_MS);
        assert.equal(homeAway.tick(), true, '真实宿主计时回调未报告变化。');
        assert.equal(awayClock.monotonic(), LIVE_TICK_MS);
        const visit = await readAway(trip.id);
        const summary = checkAwayVisit(visit, trip);
        assert.deepEqual((await awayStatus()).active, summary);
        assert.deepEqual(activityCounts(), quiet);
        return {trip, conversationId: scope.conversationId, visit, activityCounts: quiet,
          trustedTickMs: LIVE_TICK_MS, wallAfterTick: iso(awayClock.now()), monotonicAfterTickMs: awayClock.monotonic(),
          noConfirmationDialog: true};
      });
      writeJson(fixturePath(root, 'reopen-marker.json'), {pid: process.pid, libraryId: home.libraryId, ids: home.ids, scope,
        ordinary: normal, memoryId, sourceId, separate, firstStory, stopped, requests: requests(), trip, quiet});
    } else {
      const prior = readJson(existingFixturePath(root, 'reopen-marker.json'));
      const {scope, memoryId, sourceId, separate, firstStory, trip, quiet} = prior;
      const {roleId} = scope;
      let secondStory, completedVisit, completedStatus;
      await evidence('reopen-same-profile-dpapi-and-terminal-state', async () => {
        assert.notEqual(process.pid, prior.pid);
        const home = await verifyHome();
        assert.deepEqual(home.ids, prior.ids);
        assert.equal(home.libraryId, prior.libraryId);
        assert.equal(home.snapshot.runtime.paused, false);
        assert.deepEqual(activityCounts(), quiet);
        const sealed = await credentials(roleId, 2);
        assert.deepEqual(await turnCall('status', separate, {turnId: prior.stopped.turnId}), prior.stopped);
        assert.equal(countText(roleId, separate.room, 'assistant', text.stop), 0);
        const repeated = await turnCall('submit', scope, {submissionId: prior.ordinary.submissionId, text: messages.ordinary});
        assert.deepEqual(repeated, {...prior.ordinary, reused: true});
        assert.deepEqual(activityCounts(), quiet);
        return {...sealed, sameLibrary: true, sameRoleIds: true, oldTurnRemainsCancelled: true, restartAvoidsResubmission: true};
      });
      await evidence('return-through-ui-and-read-ten-stable-events-without-new-activity', async () => {
        await awaitAwayButton('return', '我回来了');
        const reopened = await awayStatus();
        assert.equal(reopened.revision, 1);
        assert.deepEqual(reopened.recent, []);
        const stillAway = await readAway(trip.id);
        assert.deepEqual(reopened.active, checkAwayVisit(stillAway, trip, {withCatchup: true}));
        assert(await ui.hasText(away('status'), '已离家 3 天'));
        assert(await noDialog());
        await ui.click(away('return'));
        await awaitAwayButton('leave', '我出门了');
        assert(await noDialog(), '回家按钮不应打开确认框。');
        await ui.wait(() => ui.visible(away('review-open')), '回家后出现查看回顾');
        completedStatus = await awayStatus();
        completedVisit = await readAway(trip.id);
        assert.equal(completedStatus.revision, 2);
        assert.equal(completedStatus.active, null);
        assert.deepEqual(completedStatus.recent, [checkAwayVisit(completedVisit, trip, {withCatchup: true, ended: true})]);
        assert.deepEqual(completedVisit.events, stillAway.events, '回家不能把重开时结算的事件再次写入。');
        const saved = rawAway();
        const rows = await openAwayReview(completedVisit);
        assert.equal(window.isVisible(), true);
        await ui.run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
        await sleep(125);
        const capture = await window.webContents.capturePage();
        assert(!capture.isEmpty(), '真实主窗口截屏为空。');
        fs.writeFileSync(fixturePath(root, AWAY_PNG), capture.toPNG(), {flag: 'wx'});
        await closeAwayReview();
        assert.deepEqual(await ui.call('home.away.return', {visitId: trip.id}), completedStatus);
        assert.deepEqual(await readAway(trip.id), completedVisit);
        assert.deepEqual(await openAwayReview(completedVisit), rows);
        await closeAwayReview();
        assert.equal(rawAway(), saved, '返回与查阅重试应保留同一条 SQLite 设置记录。');
        assert.deepEqual(activityCounts(), quiet);
        return {trip, visit: completedVisit, activityCounts: quiet, rowsVerified: rows.length,
          monotonicAtReopenMs: awayClock.monotonic(), noConfirmationDialog: true, repeatedReturnAndReadsUnchanged: true};
      });
      await evidence('original-draft-read-and-continue-after-reopen', async () => {
        assert.equal(await ui.text('[data-family-focus="home-story-resume"]'), '回到这段共创');
        await ui.click('[data-family-focus="home-story-resume"]');
        const card = selector('work-card') + '[data-home-resumed="true"]';
        await ui.wait(() => ui.visible(card + ' ' + selector('work-read')), '从首屏回到原故事停点');
        assert.deepEqual(await getScope(roleId), scope);
        const project = await ui.call('story.view', {roleId});
        assert.equal(project.work.id, trip.storyId);
        assert.equal(project.work.draftCount, 1);
        await openDraft(firstStory.turnId, text.draft1);
        assert.equal(requests(), prior.requests);
        await submitUI(messages.draft2);
        secondStory = await completed(scope, 'draft2');
        const first = await turnCall('read', scope, {turnId: firstStory.turnId});
        const second = await turnCall('read', scope, {turnId: secondStory.turnId});
        assert.deepEqual([first.draft.version, second.draft.version], [1, 2]);
        assert.equal(first.draft.storyId, second.draft.storyId);
        assert(first.draft.text.endsWith(text.draft1) && second.draft.text.endsWith(text.draft2));
        await ui.nav('works', selector('work-read'));
        await openDraft(secondStory.turnId, text.draft2);
        await openDraft(firstStory.turnId, text.draft1);
        assert.equal(requests(), prior.requests + 1);
        assert.deepEqual(await turnCall('status', separate, {turnId: prior.stopped.turnId}), prior.stopped);
        return {storyId: second.draft.storyId, firstTaskId: firstStory.turnId, secondTaskId: secondStory.turnId, drafts: 2};
      });
      await evidence('backup-restore-and-browse-real-readonly-recovery-window', async () => {
        const before = requests();
        await openPrivate(roleId);
        const archiveMemory = await rememberMessage(scope, messages.withdrawn);
        const archiveSourceId = archiveMemory.sourceIds[0];
        await ui.nav('backup', selector('backup-create'));
        await ui.click(selector('backup-create'));
        await ui.wait(() => ui.hasText(selector('backup-result'), '备份已校验并保存到'), '真实备份完成', 18000);
        const manifestFile = singleArtifact(root, 'backups', 'manifest.json');
        const manifest = readJson(manifestFile);
        assert.equal(manifest.complete, true);
        assert(manifest.files.some(file => file.path === 'life.sqlite' && digest(path.join(path.dirname(manifestFile), 'life.sqlite')) === file.sha256));
        await ui.click(selector('backup-restore'));
        await ui.wait(() => ui.hasText(selector('backup-result'), '记录核对通过'), '真实隔离恢复完成', 18000);
        const restore = singleArtifact(root, 'restores', path.join('library', 'life.sqlite'));
        const restoreReport = path.join(path.dirname(restore), 'restore-report.json');
        const state = readJson(restoreReport);
        assert.equal(state.backupId, manifest.backupId);
        assert.equal(state.isolation.isolated, true);
        assert.equal(state.isolation.requiresCredentialReentry, true);
        assert.equal(state.isolation.revocationHistoryVerified, false);
        const originalBytes = {database: digest(restore), report: digest(restoreReport)};
        const originalFiles = fs.readdirSync(path.dirname(restore)).sort();
        assert(!originalFiles.some(name => /^life\.sqlite-(wal|shm|journal)$/u.test(name)));
        await ui.click(selector('backup-open'));
        const copyWindow = await ui.wait(getRecovery, '隔离恢复实际窗口');
        const copy = driver(copyWindow);
        await copy.wait(() => copy.visible('[data-review-recovery-ready]'), '隔离恢复资料加载');
        assert.equal(copyWindow.webContents.getURL(), 'cohabit://app/review-recovery.html');
        assert.equal(copyWindow.isVisible(), true);
        assert.equal(await copy.text(recovery('status')), '只读 · 隔离中');
        const isolated = await copy.call('recovery.status');
        assert(isolated.verified && isolated.readOnly && isolated.isolated);
        assert.deepEqual((await copy.call('recovery.roles')).map(row => row.id).sort(), Object.values(prior.ids).sort());
        const filter = {roleId, conversationId: scope.conversationId};
        const chats = await copy.call('recovery.conversations', {roleId});
        assert(chats.some(row => row.id === filter.conversationId));
        await copy.fill(recovery('role'), roleId);
        await copy.fill(recovery('conversation'), filter.conversationId);
        await copy.wait(() => copy.hasText(recovery('message-body'), messages.ordinary), '副本显示已保存原话');
        await copy.wait(() => copy.hasText(recovery('message-body'), text.ordinary), '副本显示原回复');
        const entries = (await copy.call('recovery.memories', filter)).items;
        const withdrawnMemory = entries.find(row => row.memoryId === memoryId && row.number === 1);
        assert(withdrawnMemory?.sources.some(source => source.id === sourceId), '副本缺少已撤回记忆曾引用的出处。');
        const withdrawnSource = await copy.call('recovery.source', {...filter, memoryId,
          versionId: withdrawnMemory.versionId, sourceId});
        assert.equal(withdrawnSource.body, messages.ordinary);
        assert.equal(withdrawnSource.state, 'withdrawn');
        assert.equal(withdrawnSource.usable, false);
        await copy.click(recovery('memory', withdrawnMemory.versionId) + ' ' + recovery('open-source', sourceId));
        await copy.wait(() => copy.hasText(recovery('detail-status'), '已停用'), '副本显示已撤回记忆的版本提示');
        assert.equal(await copy.visible(recovery('source-body')), true);
        assert.equal(await copy.text(recovery('source-body')), messages.ordinary);
        await copy.click(recovery('detail-close'));
        const active = entries.find(row => row.memoryId === archiveMemory.id && row.number === 1);
        assert(active?.sources.some(source => source.id === archiveSourceId), '副本缺少归档记忆的精确出处绑定。');
        const source = await copy.call('recovery.source', {...filter, memoryId: archiveMemory.id,
          versionId: active.versionId, sourceId: archiveSourceId});
        assert.equal(source.body, messages.withdrawn);
        assert.equal(source.usable, false);
        await copy.click(recovery('memory', active.versionId) + ' ' + recovery('open-source', archiveSourceId));
        await copy.wait(() => copy.visible(recovery('source-body')), '副本查看有效出处原文');
        assert.equal(await copy.text(recovery('source-body')), messages.withdrawn);
        await copy.click(recovery('detail-close'));
        await copy.click(recovery('open-draft', firstStory.turnId));
        await copy.wait(() => copy.hasText(recovery('draft-body'), text.draft1), '副本阅读第一稿');
        await copy.click(recovery('detail-close'));
        await copy.click(recovery('open-draft', secondStory.turnId));
        await copy.wait(() => copy.hasText(recovery('draft-body'), text.draft2), '副本阅读续稿');
        await copy.click(recovery('detail-close'));
        const archivedAway = await copy.call('recovery.homeAway', {});
        assert.deepEqual(archivedAway, {recent: completedStatus.recent, latest: completedVisit});
        assert.equal(await copy.visible(recovery('home-away')), true);
        assert(await copy.hasText(recovery('home-away-dates'), completedVisit.roleName));
        assert(await copy.hasText(recovery('home-away-dates'), '北京时间'));
        const archivedRows = await copy.run(() => [...document.querySelectorAll('[data-review-recovery-home-away-source]')]
          .map(row => ({source: row.dataset.reviewRecoveryHomeAwaySource, title: row.querySelector('strong')?.textContent,
            meta: row.querySelector('.hint')?.textContent, text: row.querySelector('.record-body')?.textContent})));
        assert.deepEqual(archivedRows, completedVisit.events.map(({source, at, room, title, text}) => ({source, title,
          meta: `${beijingTime.format(new Date(at))} · ${room} · ${source === 'live' ? '运行时记下' : '回家补记'}`, text})));
        assert.equal(await copy.run(s => document.querySelectorAll(s + ' button').length, recovery('home-away')), 0);
        const deniedActions = [
          ['chat.send'], ['model.save'], ['memory.revise'], ['story.start'], ['maintenance.restore'], ['snapshot'],
          ['home.away.leave', {expectedRevision: completedStatus.revision}], ['home.away.return', {visitId: trip.id}],
        ];
        for (const [action, args] of deniedActions) {
          const denied = await copy.ipc(action, args);
          assert.equal(denied.ok, false, action);
          assert.equal(denied.code, 'REVIEW_RECOVERY_ACTION', action);
        }
        assert.equal((await ui.ipc('recovery.roles')).ok, false);
        assert.equal((await ui.ipc('recovery.homeAway')).ok, false);
        assert.equal(await copy.run(() => document.querySelectorAll('textarea, input, [contenteditable], form').length), 0);
        copyWindow.close();
        await ui.wait(() => copyWindow.isDestroyed(), '恢复专窗关闭');
        assert.deepEqual({database: digest(restore), report: digest(restoreReport)}, originalBytes);
        assert.deepEqual(fs.readdirSync(path.dirname(restore)).sort(), originalFiles);
        assert.equal(studio.db.setting('review.profile.v1').libraryId, prior.libraryId);
        assert.equal(requests(), before);
        return {backup: path.relative(root, manifestFile), restored: path.relative(root, restore),
          readOnly: true, credentialsRemoved: true, isolated: true, mutationCommandsDenied: 7,
          awayArchive: {tripId: archivedAway.latest.id, rowsVerified: archivedRows.length,
            liveCount: archivedAway.latest.liveCount, catchupCount: archivedAway.latest.catchupCount,
            denied: ['home.away.leave', 'home.away.return']},
          reopenedDatabaseAndReportSha256Unchanged: originalBytes, noNewSqliteSidecars: true};
      });
      await evidence('desktop-pet-uses-identical-household-role-and-private-history', async () => {
        await ui.nav('family', selector('home'));
        await ui.click(selector('pets-open'));
        const petWindow = await ui.wait(getPets, '实际桌宠窗口');
        const pet = driver(petWindow);
        const fish = `#members [data-role-id="${roleId}"]`;
        await pet.wait(() => pet.visible(fish), '桌宠同角色立绘');
        assert.equal(petWindow.isVisible(), true);
        const petState = await pet.run(() => window.companions.read());
        assert(petState.ok, '桌宠状态 IPC 无回执。');
        assert.deepEqual(Object.fromEntries(petState.value.members.map(({key, id}) => [key, id])), prior.ids);
        assert.equal(petState.value.paused, false);
        await pet.click(fish);
        await pet.click('#private');
        await ui.wait(() => ui.hasText('.message.assistant > p', text.ordinary), '从桌宠回到原私聊历史');
        assert.equal(await ui.field(selector('role-select')), roleId);
        assert.equal(await ui.field(selector('conversation-select')), 'desktop');
        assert.deepEqual(await getScope(roleId), scope);
        await pet.click('#close');
        await ui.wait(() => petWindow.isDestroyed(), '桌宠关闭');
        return {roleId, conversationId: scope.conversationId, sameHouseholdThreeRoles: true};
      });
    }
    report.ok = true;
    report.modelRequests = requests();
    delete report.lastCheck;
    writeJson(fixturePath(root, phase + '.json'), report);
  } catch (error) {
    report.error = String(error?.stack || error).split(bearer).join('[合成凭据省略]');
    report.modelRequests = requests();
    writeJson(fixturePath(root, phase + '.json'), report);
    throw Error(`${report.lastCheck} · ${String(error?.message || error).split(bearer).join('[合成凭据省略]')}`);
  }
}
