import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {teaSend, teaTurns} from './seed.mjs';
import {draftKey, firstTurn, secondTurn, storyReply} from './continuity-fixture.mjs';

const tools = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(tools, '../..');
const exec = promisify(execFile);
const python = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe');
const argv = process.argv.slice(2);
const paths = argv.filter(arg => !arg.startsWith('--'));
const [oldProject, editionDir] = paths;
const flags = argv.filter(arg => arg.startsWith('--'));
const portraits = flags.includes('--portraits');
const panorama = portraits || flags.includes('--panorama');
const lamplight = panorama || flags.includes('--lamplight');
const seedOnly = flags.includes('--seed-only');
const continuity = flags.includes('--continuity');
assert(paths.length <= 2 && flags.every(flag => ['--lamplight','--panorama','--portraits','--seed-only','--continuity'].includes(flag)) &&
  (!continuity || !lamplight) && (!seedOnly || continuity || (lamplight && !panorama)),
  '用法：verify.mjs [<old-project> [<edition-dir>]] [--lamplight [--seed-only] | --panorama | --portraits | --continuity [--seed-only]]');
const project = path.resolve(oldProject ?? path.join(os.homedir(), 'Documents', 'ChatGPT', '猫之茗bug', 'cohabit-studio'));
const edition = path.resolve(editionDir ?? path.join(root, 'release', continuity ? 'daily-ux-0.26.1-lamplight.4' : portraits ? 'daily-ux-0.26.1-lamplight.3' : 'daily-ux-0.26.1-preview.1'));
const output = path.join(root, 'preview', 'daily-ux');
fs.mkdirSync(output, {recursive: true});
const evidence = fs.mkdtempSync(path.join(output, 'run-'));
const scratch = fs.mkdtempSync(path.join(output, '.fixture-'));
const profile = path.join(scratch, 'profile');
const library = path.join(profile, 'library');
const appFiles = path.join(scratch, 'app');
const testText = '晚上把蓝色的书签放在桌上。';
const note = '这条是原私聊里已保存的测试记忆。';
const rejectedText = '请模拟一次模型额度不足。';
const replyText = '好，书签就放在那里。';
const input = 'textarea[data-daily-chat-input]';
const send = 'button[data-daily-chat-send]';
const history = '[data-daily-chat-history]';
const homeChat = '[data-daily-home-chat]';
const providerCalls = [];
let providerRequests = 0;
const groupReplies = new Map([...teaTurns, teaSend]);
const seedCalls = teaTurns.map(([text]) => text);
const checks = [];
const layouts = {};

async function until(probe, label, timeout = 16000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await probe();
    if (value) return value;
    await delay(65);
  }
  throw new Error(`验收超时：${label}`);
}

const server = http.createServer(async (req, res) => {
  providerRequests++;
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, undefined);
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, 'conest-daily-ux-fixture');
    const text = body.messages.at(-1).content;
    if (continuity) {
      const turn = [secondTurn,firstTurn].find(candidate => typeof text === 'string' && text.includes(candidate));
      assert(turn, '未知的合成共创请求');
      if (turn === secondTurn) {
        const db = new DatabaseSync(path.join(library,'life.sqlite'),{readOnly:true});
        try {
          const accepted = db.prepare(`SELECT c.id FROM messages m JOIN conversations c ON c.role_id=m.role_id AND c.room=m.room
            WHERE m.room='desktop' AND m.speaker='user' AND m.content=?`).all(secondTurn);
          assert.equal(accepted.length,1,'回环推理开始前来信已持久化且仅一条');
          assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(draftKey(accepted[0].id)),undefined,
            '回环推理开始前，同一来信事务已经消费草稿');
        } finally { db.close(); }
      }
      providerCalls.push(turn);
      res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({
        model:body.model, choices:[{message:{content:storyReply(turn)}}], usage:{prompt_tokens:14,completion_tokens:8},
      }));
      return;
    }
    const groupText = lamplight && [...groupReplies.keys()].find(candidate => typeof text === 'string' && text.includes(candidate));
    if (lamplight) assert(groupText || text === testText || text === rejectedText, '未知的合成请求');
    providerCalls.push(groupText || text);
    if (text === rejectedText) res.writeHead(429, {'Content-Type': 'application/json'}).end('{}');
    else res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
      model: body.model, choices: [{message: {content: groupText ? groupReplies.get(groupText) : replyText}}], usage: {prompt_tokens: 14, completion_tokens: 8},
    }));
  } catch (error) {
    console.error(`回环替身请求未通过检查：${error.code ?? error.name}`);
    res.writeHead(400).end('{}');
  }
});

async function seed(baseUrl) {
  const asar = await import(pathToFileURL(path.join(project, 'node_modules/@electron/asar/lib/asar.js')).href);
  fs.mkdirSync(appFiles);
  asar.extractAll(path.join(edition, 'resources', 'app.asar'), appFiles);
  const args = ['--no-warnings', path.join(tools, 'seed.mjs'), scratch, baseUrl, note];
  if (continuity) args.push('--continuity');
  else if (lamplight) args.push('--lamplight');
  const child = await exec(process.execPath, args, {timeout: continuity ? 45000 : 25000, windowsHide: true});
  return JSON.parse(child.stdout);
}

const windowHelper = String.raw`
import sys
import time
import ctypes as c
from ctypes import wintypes as w

user = c.WinDLL('user32', use_last_error=True)
pid = int(sys.argv[1])
action = sys.argv[2]
found = []
visit_type = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
user.EnumWindows.argtypes = [visit_type, w.LPARAM]
user.IsWindowVisible.argtypes = [w.HWND]
user.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, c.c_int]

@visit_type
def visit(window, _):
    owner = w.DWORD()
    user.GetWindowThreadProcessId(window, c.byref(owner))
    if owner.value == pid and user.IsWindowVisible(window):
        title = c.create_unicode_buffer(256)
        user.GetWindowTextW(window, title, len(title))
        if title.value.startswith('\u5171\u6816') and '\u684c\u9762\u4f19\u4f34' not in title.value:
            found.append(window)
    return True

user.EnumWindows(visit, 0)
if len(found) != 1:
    raise RuntimeError('Expected exactly one visible main window for the test process')
window = found[0]
if action == 'resize':
    user.SetWindowPos.argtypes = [w.HWND, w.HWND, c.c_int, c.c_int, c.c_int, c.c_int, w.UINT]
    result = user.SetWindowPos(window, None, 0, 0, int(sys.argv[3]), int(sys.argv[4]), 0x0002 | 0x0004 | 0x0010)
elif action in ('maximize', 'restore'):
    user.ShowWindow.argtypes = [w.HWND, c.c_int]
    user.IsZoomed.argtypes = [w.HWND]
    user.IsZoomed.restype = w.BOOL
    maximized = action == 'maximize'
    # ShowWindow returns the previous visibility, not success.
    user.ShowWindow(window, 3 if maximized else 9)  # SW_MAXIMIZE / SW_RESTORE
    deadline = time.monotonic() + 2
    while bool(user.IsZoomed(window)) != maximized:
        if time.monotonic() >= deadline:
            raise RuntimeError(f'IsZoomed did not reach the expected state after {action}')
        time.sleep(0.025)
    print('true' if maximized else 'false')
    result = True
elif action == 'close':
    user.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    result = user.PostMessageW(window, 0x0010, 0, 0)
else:
    raise ValueError(action)
if not result:
    raise c.WinError(c.get_last_error())
`;

async function nativeWindow(pid, action, ...args) {
  assert(Number.isInteger(pid) && pid > 0);
  const {stdout} = await exec(python, ['-I','-B','-c',windowHelper,String(pid),action,...args.map(String)], {timeout: 6000, windowsHide: true});
  return stdout.trim();
}

async function connectDebugger(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', e => {
    const packet = JSON.parse(e.data);
    if (!packet.id || !pending.has(packet.id)) return;
    const item = pending.get(packet.id);
    clearTimeout(item.timer);
    pending.delete(packet.id);
    if (packet.error) item.reject(new Error(packet.error.message));
    else item.resolve(packet.result);
  });
  socket.addEventListener('close', () => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('测试窗口已退出')); }
    pending.clear();
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('测试窗口调试连接超时')), 5000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, {once: true});
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('测试窗口调试连接失败')); }, {once: true});
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`测试窗口未响应 ${method}`)); }, 6000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({id, method, params}));
  });
  const run = async (fn, ...args) => {
    const response = await request('Runtime.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)})`, returnByValue: true, awaitPromise: true,
    });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  };
  return {request, run, close: () => socket.close()};
}

async function withWindow(label, work, {restored = false, exitFromPet = false} = {}) {
  assert(!restored || (continuity && !exitFromPet));
  assert(!exitFromPet || continuity);
  const activeProfile = restored ? path.join(scratch, 'restored-profile') : profile;
  if (restored) {
    assert.equal(fs.realpathSync.native(activeProfile).toLowerCase(), activeProfile.toLowerCase());
    assert(fs.lstatSync(path.join(activeProfile,'library','life.sqlite')).isFile());
  }
  const temp = path.join(scratch, 'temp');
  fs.mkdirSync(temp, {recursive: true});
  const log = fs.openSync(path.join(evidence, `${label}.log`), 'wx');
  const env = {SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
    PATH: path.join(process.env.SystemRoot, 'System32'), TEMP: temp, TMP: temp,
    APPDATA: activeProfile, LOCALAPPDATA: activeProfile, USERPROFILE: activeProfile, COHABIT_DATA_DIR: activeProfile};
  const child = spawn(path.join(edition, 'CohabitStudio.exe'), ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--enable-logging=stderr'],
    {cwd: edition, env, stdio: ['ignore', log, 'pipe']});
  fs.closeSync(log);
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({code, signal}));
  });
  done.catch(() => {});
  let received = '', debuggerPage;
  const stderr = fs.createWriteStream(path.join(evidence, `${label}-stderr.log`), {flags: 'wx'});
  child.stderr.on('data', chunk => { received = (received + chunk.toString('utf8')).slice(-32000); stderr.write(chunk); });
  child.stderr.once('end', () => stderr.end());
  try {
    const port = await until(() => {
      if (child.exitCode !== null) throw new Error(`测试窗口提前退出 ${child.exitCode}`);
      return received.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//u)?.[1];
    }, '本次启动的回环调试连接');
    const attach = async (matches, label) => {
      const url = await until(async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(1200)});
          const pages = await response.json();
          return pages.find(page => page.type === 'page' && matches(page.url))?.webSocketDebuggerUrl;
        } catch { return null; }
      }, label);
      const checked = new URL(url);
      assert(checked.protocol === 'ws:' && checked.hostname === '127.0.0.1' && checked.port === port && checked.pathname.startsWith('/devtools/page/'));
      return connectDebugger(checked.href);
    };
    debuggerPage = await attach(url => /^cohabit:\/\/app(?:\/|\b)/u.test(url), '共栖自用客厅');
    if (continuity) debuggerPage.withPet = async workWithPet => {
      const pet = await attach(url => url === 'cohabit://pets/index.html', '本次合成档的桌面伙伴');
      try { return await workWithPet(pet); }
      finally { pet.close(); }
    };
    debuggerPage.testPid = child.pid;
    debuggerPage.resize = (width, height) => nativeWindow(child.pid, 'resize', width, height);
    debuggerPage.maximize = () => nativeWindow(child.pid, 'maximize');
    debuggerPage.restore = () => nativeWindow(child.pid, 'restore');
    try { await work(debuggerPage); }
    catch (error) {
      try { await screenshot(debuggerPage, `${label}-失败.png`); } catch { /* Preserve the original failure. */ }
      throw error;
    }
    if (exitFromPet) {
      await debuggerPage.withPet(pet => pet.run(() => {
        const quit = document.querySelector('#quit');
        if (!quit || quit.disabled) throw new Error('未找到测试桌面伙伴的退出按钮');
        quit.click();
        return true;
      }));
    } else {
      await nativeWindow(child.pid, 'close');
    }
    const result = await Promise.race([done, delay(6000).then(() => null)]);
    assert.deepEqual(result, {code: 0, signal: null}, `正常退出：${label}`);
  } finally {
    debuggerPage?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { await nativeWindow(child.pid, 'close'); } catch { /* A failed startup may have no main window. */ }
      await Promise.race([done.catch(() => {}), delay(1200)]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([done.catch(() => {}), delay(1200)]);
    }
  }
}

const shown = (d, selector) => d.run(q => !!document.querySelector(q), selector);
const click = (d, selector) => until(() => d.run(q => {
  const element = document.querySelector(q);
  if (!element || element.disabled) return false;
  element.click();
  return true;
}, selector), `点击 ${selector}`);
const draft = d => d.run(q => document.querySelector(q)?.value, input);
const setDraft = (d, value) => d.run((q, text) => {
  const box = document.querySelector(q);
  box.focus(); box.value = text; box.setSelectionRange(text.length, text.length);
  box.dispatchEvent(new InputEvent('input', {bubbles: true}));
}, input, value);
const scoped = (d, role, room = 'desktop') => d.run((r, s) => document.querySelector('.page-content')?.dataset.chatScope === JSON.stringify([r,s]), role, room);
const enter = async (d, shift = false) => {
  const key = {key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: shift ? 8 : 0};
  await d.request('Input.dispatchKeyEvent', {type:'keyDown', ...key, text:'\r', unmodifiedText:'\r'});
  await d.request('Input.dispatchKeyEvent', {type:'keyUp', ...key});
};
const goHome = d => click(d, '#nav [data-view="family"]');
const screenshot = async (d, filename) => {
  await d.run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const shot = await d.request('Page.captureScreenshot', {format: 'png', fromSurface: true});
  fs.writeFileSync(path.join(evidence, filename), Buffer.from(shot.data, 'base64'), {flag:'wx'});
};
const inHistory = (d, text, speaker = 'assistant') => d.run((q, t) => [...document.querySelectorAll(q)].some(el => el.textContent === t), `${history} .message.${speaker} p`, text);

const groupNav = '#nav [data-view="groups"]';
const groupSelect = '[data-group-space-select]';
const groupHistory = '[data-group-history]';
const groupInput = '[data-group-input]';
const groupSend = '[data-group-send]';
const roomHeading = '.lamplight-hero h2';
const openGroups = d => click(d, groupNav);
const groupDraft = d => d.run(q => document.querySelector(q)?.value, groupInput);
const setGroupDraft = (d, text) => d.run((q, value) => {
  const box = document.querySelector(q);
  box.focus(); box.value = value;
  box.dispatchEvent(new InputEvent('input', {bubbles:true}));
}, groupInput, text);
const groupSelected = (d, space) => d.run((q, heading, {id, name}) =>
  document.querySelector(q)?.value === id && document.querySelector(heading)?.textContent.trim() === name,
  groupSelect, roomHeading, space);
const selectGroup = async (d, space) => {
  await until(() => d.run((q, id) => {
    const select = document.querySelector(q);
    if (!select || ![...select.options].some(option => option.value === id)) return false;
    select.value = id;
    select.dispatchEvent(new Event('change', {bubbles:true}));
    return true;
  }, groupSelect, space.id), `切换到 ${space.name}`);
  await until(() => groupSelected(d, space), `当前空间 ${space.name}`);
};
const groupRows = d => d.run(q => [...document.querySelectorAll(`${q} [data-group-post]`)].map(el => ({id:el.dataset.groupPost, text:el.textContent})), groupHistory);
const checkGroupHistory = async (d, name, expected) => {
  await until(async () => (await groupRows(d)).length === expected.length, `历史条数 ${name} / ${expected.length}`);
  const rows = await groupRows(d);
  expected.forEach((post, i) => {
    const {id, body} = typeof post === 'string' ? {body:post} : post;
    if (id) assert.equal(rows[i].id, id, `${name} 第 ${i + 1} 条原始记录 ID`);
    assert(rows[i].text.includes(body), `${name} 第 ${i + 1} 条正文：${body}`);
  });
};
const openMenu = async (d, menu, label) => {
  await until(() => d.run((q, expected) => {
    const details = document.querySelector(q);
    const summary = details?.querySelector('summary');
    if (!summary) return false;
    if (expected && ![summary.textContent, summary.title, summary.getAttribute('aria-label')].some(text => text?.trim() === expected)) {
      throw new Error(`菜单名称不匹配：${expected}`);
    }
    if (!details.open) summary.click();
    return details.open;
  }, menu, label), `展开菜单 ${menu}`);
};
const menuAction = (d, menu, label) => until(() => d.run((q, text) => {
  const button = [...document.querySelectorAll(`${q}[open] button`)].find(el => el.textContent.trim() === text);
  if (!button || button.disabled || !button.getClientRects().length) return false;
  button.click();
  return true;
}, menu, label), `菜单操作 ${label}`);
const verifyEditor = async (d, title) => {
  await until(() => d.run(text => document.querySelector('#editor[open] #editor-title')?.textContent.trim() === text, title), title);
  await click(d, '#editor-close');
  await until(async () => !(await shown(d, '#editor[open]')), `关闭 ${title}`);
};

async function jumpToLatest(d) {
  const top = await d.run(q => {
    const log = document.querySelector(q);
    log.scrollTop = 0;
    return {top:log.scrollTop, range:log.scrollHeight - log.clientHeight};
  }, groupHistory);
  assert(top.range > 10 && top.top <= 2, '长历史可以滚到开头');
  await until(() => d.run(() => {
    const button = document.querySelector('[data-group-jump]');
    if (!button || button.disabled || !button.getClientRects().length) return false;
    button.click();
    return true;
  }), '跳转到最新消息');
  await until(() => d.run(q => {
    const log = document.querySelector(q);
    const last = [...log.querySelectorAll('[data-group-post]')].at(-1);
    return log.scrollHeight - log.clientHeight - log.scrollTop <= 3 &&
      last.getBoundingClientRect().bottom <= log.getBoundingClientRect().bottom + 3;
  }, groupHistory), '历史实际滚动到底并露出末条');
}

async function checkGroupLayout(d, names, width, height, file) {
  await d.resize(width, height);
  // Win32 outer size includes the title bar and borders. Allow layout differences due to DPI.
  await until(() => d.run((w, h) => innerWidth >= w - 90 && innerWidth <= w && innerHeight >= h - 110 && innerHeight <= h, width, height), `Windows 窗口 ${width}×${height}`);
  await d.run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const layout = await d.run((logSelector, buttonSelector, roles) => {
    const log = document.querySelector(logSelector);
    const button = document.querySelector(buttonSelector);
    const sendRect = button.getBoundingClientRect();
    const members = [...document.querySelectorAll('.lamplight-member')];
    const underPointer = document.elementFromPoint(sendRect.left+sendRect.width/2,sendRect.top+sendRect.height/2);
    return {
      viewport:[innerWidth, innerHeight], devicePixelRatio,
      send:sendRect.toJSON(), sendNotCovered:underPointer===button||button.contains(underPointer),
      history:{height:log.clientHeight, overflowY:getComputedStyle(log).overflowY},
      members:roles.map(name => {
        const cards = members.filter(card => card.textContent.includes(name));
        const label = cards.flatMap(card => [card,...card.querySelectorAll('*')])
          .reverse().find(el => el.textContent.trim() === name);
        if (!label) return {name, found:false};
        const range = document.createRange(); range.selectNodeContents(label);
        const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
        const bounds = range.getBoundingClientRect();
        const card = label.closest('.lamplight-member').getBoundingClientRect();
        return {name, found:true, writingMode:getComputedStyle(label).writingMode,
          lines:new Set(rects.map(rect => Math.round(rect.top))).size,
          width:bounds.width, left:bounds.left, right:bounds.right, cardLeft:card.left, cardRight:card.right};
      }),
    };
  }, groupHistory, groupSend, names);
  layouts[`${width}×${height}`] = layout;
  await jumpToLatest(d);
  await screenshot(d, file);
  const [w, h] = layout.viewport;
  const b = layout.send;
  assert(b.width > 0 && b.height > 0 && b.left >= 0 && b.top >= 0 && b.right <= w + 1 && b.bottom <= h + 1 &&
    layout.sendNotCovered, `${file}：发送按钮在首屏且没有被遮挡`);
  assert(layout.history.height > 70 && layout.history.overflowY === 'auto', `${file}：历史区域独立 overflow-y:auto`);
  for (const role of layout.members) {
    assert(role.found && role.writingMode === 'horizontal-tb' && role.lines === 1 && role.width > 0 &&
      role.left >= role.cardLeft - 1 && role.right <= role.cardRight + 1 && role.left >= 0 && role.right <= w + 1,
    `${file}：${role.name}完整横排`);
  }
}

async function verifyPanorama(d, space) {
  const syntheticDraft = '全景测试草稿';
  await until(() => d.run(() => document.body.dataset.lamplightLayout === 'window'), '普通窗口布局标记');
  assert.equal(await groupDraft(d), '', '写入合成草稿前，当前空间草稿为空');
  await d.run((input, log, send, select) => {
    window.__dailyUxPanoramaNodes = [input, log, send, select].map(q => document.querySelector(q));
    window.__dailyUxPanoramaNodes[0].focus();
  }, groupInput, groupHistory, groupSend, groupSelect);
  await d.request('Input.insertText', {text:syntheticDraft});
  assert.equal(await groupDraft(d), syntheticDraft, '合成草稿已写入原群聊输入框');

  const inspect = async (mode, isZoomed) => {
    await until(() => d.run(expected => document.body.dataset.lamplightLayout === expected, mode), `窗口布局标记 ${mode}`);
    await d.run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
    const snapshot = await d.run((input, log, send, select) => {
      const nodes = [input, log, send, select].map(q => document.querySelector(q));
      const [box,,button,spaceSelect] = nodes;
      const rect = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON();
      const sendBounds = rect(send);
      const hit = sendBounds && document.elementFromPoint(
        sendBounds.left + sendBounds.width / 2, sendBounds.top + sendBounds.height / 2);
      return {mode:document.body.dataset.lamplightLayout, viewport:[innerWidth, innerHeight], devicePixelRatio,
        screen:[screen.width, screen.height], workArea:[screen.availWidth, screen.availHeight],
        hero:rect('.lamplight-hero'), chat:rect('.group-conversation'), side:rect('.lamplight-side'),
        transcript:rect('.lamplight-transcript'), send:sendBounds,
        sendHit:!!button && !button.matches(':disabled') && button.contains(hit),
        nodesUnchanged:nodes.every((node, i) => node?.isConnected && node === window.__dailyUxPanoramaNodes[i]),
        focused:document.activeElement === box, draft:box?.value, space:spaceSelect?.value};
    }, groupInput, groupHistory, groupSend, groupSelect);
    return {...snapshot, isZoomed};
  };
  const checkState = state => {
    assert(state.nodesUnchanged, `${state.mode}：群聊输入、历史、发送与空间选择沿用原 DOM`);
    assert(state.focused, `${state.mode}：原群聊输入框保持焦点`);
    assert.equal(state.draft, syntheticDraft, `${state.mode}：原草稿保持`);
    assert.equal(state.space, space.id, `${state.mode}：当前空间保持`);
    assert(state.hero?.width > 0 && state.chat?.width > 0 && state.side?.width > 0, `${state.mode}：横幅、聊天和右栏可见`);
  };
  const checkWindow = ({hero, chat, side}) => {
    assert(hero.left <= chat.left + 2 && hero.right >= side.right - 2 &&
      hero.bottom <= Math.min(chat.top, side.top) + 2 && chat.right < side.left,
    '普通窗口横幅跨越聊天与右栏，且位于两栏上方');
  };

  try {
    const before = layouts['window-before-maximize'] = await inspect('window', null);
    checkState(before);
    checkWindow(before);

    assert.equal(await d.maximize(), 'true', 'SW_MAXIMIZE 后 IsZoomed 为真');
    const maximized = layouts.panorama = await inspect('panorama', true);
    checkState(maximized);
    const {hero, chat, side, transcript, send, sendHit, viewport:[width, height]} = maximized;
    assert(Math.abs(hero.left - chat.left) <= 2 && Math.abs(hero.right - chat.right) <= 2 &&
      hero.bottom <= chat.top + 2, '全景横幅与左列聊天对齐');
    assert(Math.abs(side.top - hero.top) <= 2 && side.width >= 260, '全景右栏与横幅同高起排，宽至少 260px');
    assert(chat.left >= -1 && chat.right < side.left && side.right <= width + 1,
      '全景两栏与列间距均在视口内');
    assert(transcript?.width > 0 && transcript.width <= 1000.5 &&
      transcript.left >= chat.left - 1 && transcript.right <= chat.right + 1, '全景对话正文宽度上限 1000px 且留在左列');
    assert(send?.width > 0 && send.height > 0 && send.left >= 0 && send.top >= 0 &&
      send.right <= width + 1 && send.bottom <= height + 1 && sendHit, '全景发送可用，首屏按钮中心命中真实控件');
    await checkGroupHistory(d, space.name, space.posts);
    await screenshot(d, '共同空间全景.png');

    assert.equal(await d.restore(), 'false', 'SW_RESTORE 后 IsZoomed 为假');
    await until(() => d.run(([w,h]) => Math.abs(innerWidth - w) <= 2 && Math.abs(innerHeight - h) <= 2,
      before.viewport), 'Win32 还原到原 1240×840 普通窗口');
    const restored = layouts['window-after-restore'] = await inspect('window', false);
    checkState(restored);
    checkWindow(restored);
    await checkGroupHistory(d, space.name, space.posts);
    await setGroupDraft(d, '');
    assert.equal(await groupDraft(d), '', '合成草稿已清除');
    checks.push('Win32 实际最大化与还原切换全景和普通排版，保持同空间、原群聊节点、草稿及焦点，全景发送在首屏可命中');
  } finally {
    await d.run(() => { delete window.__dailyUxPanoramaNodes; });
  }
}

async function verifyLamplight(d, groups) {
  const {preview, ordinary, model, members} = groups;
  await openGroups(d);
  await until(() => shown(d, 'body[data-theme="lamplight"]'), '灯下主题 body 标识');
  await selectGroup(d, preview);
  await checkGroupHistory(d, preview.name, preview.posts);
  const previewDraft = '留给本地试聊空间的草稿，暂不发送。';
  await setGroupDraft(d, previewDraft);
  await selectGroup(d, ordinary);
  await checkGroupHistory(d, ordinary.name, ordinary.posts);
  assert.equal(await groupDraft(d), '');
  for (const selector of ['[data-group-shares]', '[data-group-message-menu]', '.lamplight-member']) {
    assert(await shown(d, selector), `共同空间包含 ${selector}`);
  }

  const roomMenu = '[data-group-room-menu]';
  await openMenu(d, roomMenu, '空间管理');
  assert(await shown(d, `${roomMenu}[open] button`));
  assert(await d.run(q => [...document.querySelectorAll(`${q}[open] button`)].some(button =>
    button.textContent.trim() === '关闭空间' && button.getClientRects().length > 0), roomMenu));
  await menuAction(d, roomMenu, '管理成员');
  await verifyEditor(d, '管理共同空间成员');

  const partnerMenu = '.lamplight-member [data-group-member-menu]';
  const partner = await d.run((menu, names) => {
    const text = document.querySelector(menu)?.closest('.lamplight-member')?.textContent;
    return names.find(name => text?.includes(name));
  }, partnerMenu, members.map(member => member.name));
  assert(partner, '伙伴菜单与角色卡关联');
  for (const [label, title] of [['设置', `${partner}在这里的参与方式`], ['公开介绍', `${partner}的公开介绍`]]) {
    await openMenu(d, partnerMenu);
    await menuAction(d, partnerMenu, label);
    await verifyEditor(d, title);
  }
  await openMenu(d, partnerMenu);
  await menuAction(d, partnerMenu, '模型');
  await until(() => shown(d, '[data-page="settings"]'), '伙伴模型设置页面');
  await openGroups(d);
  await until(() => groupSelected(d, ordinary), '回共同空间后保留原来的空间');
  checks.push('空间管理打开成员编辑器，伙伴菜单进入原模型页并可打开参与设置与公开介绍');

  await d.run(() => {const menu=document.querySelector('[data-daily-nav-more]');if(menu)menu.open=false;});
  await until(() => d.run(() => !document.querySelector('#notice')?.textContent.trim()), '旧一次性提示正常消退', 10000);
  await checkGroupLayout(d, members.map(member => member.name), 1240, 840, '共同空间.png');
  if (panorama) await verifyPanorama(d, ordinary);
  await checkGroupLayout(d, members.map(member => member.name), 920, 650, '共同空间小窗.png');
  checks.push('Win32 两个尺寸下三位角色名完整横排、发送按钮在首屏，全部历史可滚到末条');

  await setGroupDraft(d, teaSend[0]);
  await selectGroup(d, preview);
  assert.equal(await groupDraft(d), previewDraft);
  await selectGroup(d, ordinary);
  assert.equal(await groupDraft(d), teaSend[0]);
  const point = await until(() => d.run(q => {
    const button = document.querySelector(q);
    if (!button || button.disabled) return null;
    const rect = button.getBoundingClientRect();
    const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
    return button.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
  }, groupSend), '小窗发送按钮可实际点击');
  await d.request('Input.dispatchMouseEvent', {type:'mousePressed', button:'left', clickCount:1, ...point});
  await d.request('Input.dispatchMouseEvent', {type:'mouseReleased', button:'left', clickCount:1, ...point});
  await checkGroupHistory(d, ordinary.name, [...ordinary.posts, ...teaSend]);
  assert.equal(await groupDraft(d), '');
  await selectGroup(d, preview);
  await checkGroupHistory(d, preview.name, preview.posts);
  assert.equal(await groupDraft(d), previewDraft);
  await selectGroup(d, model);
  await checkGroupHistory(d, model.name, []);
  await selectGroup(d, ordinary);
  await checkGroupHistory(d, ordinary.name, [...ordinary.posts, ...teaSend]);
  checks.push('空间草稿分别保留，小窗真实点击仅在所选普通空间写入一条来信与一条回复');
}

function checkGroupStorage(db, groups, sent = false) {
  const list = db.prepare('SELECT id,body,kind,status FROM group_posts WHERE scene_id=? ORDER BY number');
  for (const space of [groups.preview, groups.model, groups.ordinary]) {
    const expected = space.posts.map(post => ({...post, status:'active'}));
    const actual = list.all(space.id).map(row => ({...row}));
    assert.deepEqual(actual.slice(0, expected.length), expected, `原历史未变：${space.name}`);
    if (sent && space === groups.ordinary) {
      assert.deepEqual(actual.slice(expected.length).map(({body,kind,status}) => ({body,kind,status})), [
        {body:teaSend[0], kind:'human', status:'active'}, {body:teaSend[1], kind:'role', status:'active'},
      ]);
    } else assert.equal(actual.length, expected.length, `其他空间无新增记录：${space.name}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM accounts').get().total, 0, '无外部账号');
}

async function verifyClassicHome(d) {
  await d.resize(1240, 840);
  await until(() => d.run(() => {
    const stage = document.querySelector('.home-room .home-room-art');
    const portraits = [...document.querySelectorAll('.home-cast .home-character-art')];
    const loaded = image => image?.complete && image.naturalWidth > 0;
    return document.body.dataset.lamplightLayout === 'window' && loaded(stage) &&
      portraits.length === 3 && portraits.every(loaded);
  }), '普通窗口载入原客厅画面和三位伙伴');
  const layout = () => d.run(() => {
    const rect = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON();
    return {mode: document.body.dataset.lamplightLayout, room: rect('.home-room'),
      talk: rect('.home-conversation'), art: rect('.home-room-art'), note: rect('.family-notebook'),
      viewport: [innerWidth, innerHeight]};
  });
  const normal = layouts.classicHomeWindow = await layout();
  assert(normal.room.bottom <= normal.talk.top + 2, '普通窗口保持原来的上下排版');
  assert.equal(await d.maximize(), 'true');
  const wide = layouts.classicHomePanorama = await until(async () => {
    const state = await layout();
    return state.mode === 'panorama' && state.room.right < state.talk.left &&
      Math.abs(state.room.top - state.talk.top) <= 2 ? state : null;
  }, '宽屏客厅左右分栏');
  assert(wide.art.height >= normal.art.height && wide.note.top >= wide.room.bottom - 1,
    '宽屏保留大幅房间插画，记事本留在插画一侧');
  await screenshot(d, '共栖客厅全景.png');
  assert.equal(await d.restore(), 'false');
  const restored = await until(async () => {
    const state = await layout();
    return state.mode === 'window' && state.room.bottom <= state.talk.top + 2 ? state : null;
  }, '还原到经典客厅版式');
  assert.deepEqual(restored.viewport, normal.viewport);
  checks.push('普通客厅保留灯下小屋原插画与立绘，最大化左右分栏，Windows 还原恢复原比例');
}

async function verifyResidenceHome(d) {
  await d.resize(1240, 840);
  await until(() => d.run(() => {
    const img = document.querySelector('.residence-home-drawing');
    const logo = document.querySelector('.residence-emblem');
    return document.body.dataset.skin === 'residence' && document.body.dataset.lamplightLayout === 'window' &&
      img?.complete && img.naturalWidth > 0 && logo?.complete && logo.naturalWidth > 0;
  }), '首页线稿、门牌和普通布局');
  const controls = '#residence-controls';
  assert(await d.run(q => !document.querySelector(q).open && !document.querySelector('#model-status').getClientRects().length, controls),
    '首页默认收起模型和管理操作');
  await click(d, `${controls} > summary`);
  assert(await d.run(q => document.querySelector(q).open && ['residence-open-model','new-role','global-stop'].every(id =>
    document.getElementById(id)?.getClientRects().length > 0), controls), '展开后可以访问模型、新建和暂停');
  await click(d, `${controls} > summary`);
  assert.equal(await d.maximize(), 'true');
  await until(() => d.run(() => {
    const entry = document.querySelector('[data-family-view] > .home-room')?.getBoundingClientRect();
    const talk = document.querySelector('[data-family-view] > .home-conversation')?.getBoundingClientRect();
    return document.body.dataset.lamplightLayout === 'panorama' && entry && talk &&
      entry.right < talk.left && Math.abs(entry.top - talk.top) <= 2;
  }), '最大化首页：门口与客厅对话分列');
  await screenshot(d, '共栖客厅全景.png');
  assert.equal(await d.restore(), 'false');
  await until(() => d.run(() => document.body.dataset.lamplightLayout === 'window'), '客厅还原普通窗口');
  checks.push('新首页加载自制线稿和原门牌，管理项默认收起，最大化的门口与客厅对话分列');
}

async function verifyResidenceMemory(d) {
  await click(d, '#nav [data-view="memory"]');
  await until(() => d.run(text => [...document.querySelectorAll('.memory-list .memory-item > p')].some(p => p.textContent === text), note),
    '新书架显示原会话记忆');
  await screenshot(d, '共栖记忆书架.png');
  await until(() => d.run(() => {
    const link = [...document.querySelectorAll('.memory-list .memory-item button')].find(button => button.textContent === '查看来源');
    if (!link) return false;
    link.click();
    return true;
  }), '书架查看来源');
  await until(() => d.run(text => [...document.querySelectorAll('dialog[open] > pre')].some(pre => pre.textContent === text), note),
    '新书架可以回看原私聊原话');
  await click(d, 'dialog[open] > button');
  checks.push('新书架保持原记忆与查看来源操作可达');
}

async function verify() {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  console.log(`实窗证据目录 ${evidence}`);
  const marker = await seed(`http://127.0.0.1:${server.address().port}/v1`);
  if (continuity) {
    const {verifyContinuity} = await import('./continuity-verify.mjs');
    return verifyContinuity({marker, seedOnly, scratch, library, tools, exec, withWindow, until, click, shown,
      goHome, homeChat, scoped, draft, setDraft, enter, screenshot, history, checks,
      calls:() => [...providerCalls], requestCount:() => providerRequests});
  }
  const fixtureRequestCount = providerCalls.length;
  if (lamplight) {
    assert.deepEqual(providerCalls, seedCalls, '本地试聊零模型请求，普通组只发四次合成请求');
    const db = new DatabaseSync(path.join(library, 'life.sqlite'), {readOnly:true});
    try {
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      checkGroupStorage(db, marker.groups);
    } finally { db.close(); }
    checks.push('家庭本地试聊与普通共同空间分别落盘八条记录，三位合成角色、多间距，无外部账号');
    if (seedOnly) return;
  }
  const uiCalls = () => providerCalls.slice(fixtureRequestCount);
  const portrait = portraits ? (await import('./portrait-verify.mjs')).createPortraitVerification({
    scratch, library, python, marker, until, screenshot, goHome, openPrivate: d => click(d, homeChat),
    scoped, openGroups, selectGroup, modelCount: () => providerRequests, checks,
  }) : null;
  await withWindow('首次启动', async d => {
    await until(() => shown(d, homeChat), '首屏原私聊入口');
    const links = await d.run(() => [...document.querySelectorAll('#nav [data-view]')].map(e=>e.dataset.view));
    assert.equal(new Set(links).size, 13, '保留原导航可达性');
    if (panorama) {
      if (await shown(d, 'body[data-skin="residence"]')) await verifyResidenceHome(d);
      else await verifyClassicHome(d);
    }
    await screenshot(d, '共栖客厅.png');
    await click(d, homeChat);
    await until(() => d.run(q => document.activeElement === document.querySelector(q), input), '原私聊输入框自动聚焦');
    assert(await scoped(d, marker.roleId));
    assert(await inHistory(d, note, 'user'));
    assert.equal(await d.run(q => document.querySelector(q).disabled, send), true, '空白发送按钮不可用');
    await enter(d);
    assert.equal(uiCalls().length, 0);

    await setDraft(d, '正在选字');
    await d.run(q => {
      const box = document.querySelector(q);
      box.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
      for (const e of [new KeyboardEvent('keydown', {bubbles:true,cancelable:true,key:'Enter',isComposing:true}),
        new KeyboardEvent('keydown', {bubbles:true,cancelable:true,key:'Enter',keyCode:229})]) box.dispatchEvent(e);
      box.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true,data:'正在选字'}));
      box.dispatchEvent(new KeyboardEvent('keydown', {bubbles:true,cancelable:true,key:'Enter',repeat:true}));
    }, input);
    assert.equal(await draft(d), '正在选字');
    assert.equal(uiCalls().length, 0);
    await setDraft(d, '第一行');
    await enter(d, true);
    assert.equal(await draft(d), '第一行\n');
    assert.equal(uiCalls().length, 0);
    checks.push('中文输入法选字与键盘连按不误发，Shift+Enter 实际换行，空白保持零请求');

    await setDraft(d, '原私聊尚未发送的草稿');
    const switchRoom = room => d.run(value => {
      const selector = [...document.querySelectorAll('select')].find(el => [...el.options].some(o => o.value === value && (o.value === 'desktop' || o.value.startsWith('local:'))));
      if (!selector) throw new Error('找不到会话选择框');
      selector.value = value;
      selector.dispatchEvent(new Event('change', {bubbles:true}));
    }, room);
    await switchRoom(marker.alternativeRoom);
    await until(async () => await scoped(d, marker.roleId, marker.alternativeRoom) && (await draft(d)) === '', '另一会话未继承草稿');
    await setDraft(d, '另一会话的草稿');
    await switchRoom('desktop');
    await until(() => draft(d).then(value => value === '原私聊尚未发送的草稿'), '原会话草稿回显');
    await switchRoom(marker.alternativeRoom);
    await until(() => draft(d).then(value => value === '另一会话的草稿'), '另一会话自己的草稿回显');
    await goHome(d);
    await click(d, homeChat);
    await until(() => draft(d).then(value => value === '原私聊尚未发送的草稿'), '客厅回到实际原私聊');
    assert(await scoped(d, marker.roleId));
    checks.push('客厅直接打开同一个原私聊，角色与会话草稿分别保留');

    await setDraft(d, testText);
    await enter(d);
    await until(() => inHistory(d, replyText), '真实 Enter 发送与模型替身回复');
    assert.deepEqual(uiCalls(), [testText]);
    await d.resize(920, 650);
    await until(() => d.run(() => innerWidth <= 940 && innerHeight <= 655), '最小窗口');
    const visible = await d.run((button, log) => {
      const b = document.querySelector(button)?.getBoundingClientRect();
      const h = document.querySelector(log);
      return !!(b?.width > 0 && b.top >= 0 && b.bottom <= innerHeight && b.right <= innerWidth &&
        h?.clientHeight > 70 && ['auto','scroll'].includes(getComputedStyle(h).overflowY));
    }, send, history);
    assert(visible, '小窗口输入区、发送和独立滚动记录可见');
    await screenshot(d, '共栖小窗私聊.png');
    await d.resize(1240, 840);
    await until(() => d.run(() => innerWidth > 1100), '恢复默认窗口');
    await screenshot(d, '共栖私聊.png');
    checks.push('Enter 提交一次并收到回复，最小窗口仍直接显示发送和历史');

    await setDraft(d, rejectedText);
    await enter(d);
    await until(async () => uiCalls().length === 2 && await inHistory(d, rejectedText, 'user'), '模型报错后的已保存来信');
    assert.equal(await draft(d), '', '已接收的来信不作为待发草稿恢复');
    await enter(d);
    assert.deepEqual(uiCalls(), [testText, rejectedText]);
    checks.push('模型报错保留已写入聊天的一条来信，回车不会重复提交');
    if (lamplight) {
      await verifyLamplight(d, marker.groups);
      assert.deepEqual(uiCalls(), [testText, rejectedText, teaSend[0]], '群发实际模型请求仅一次');
      if (panorama && await shown(d, 'body[data-skin="residence"]')) {
        // The test visited a companion's settings, so return through the original private binding first.
        await goHome(d);
        await click(d, homeChat);
        await until(() => scoped(d, marker.roleId), '返回原角色再打开书架');
        await verifyResidenceMemory(d);
      }
    }
    if (portrait) {
      assert.equal(providerRequests, fixtureRequestCount + 3, '只记录预置与旧私聊/群聊验收的模型请求');
      await portrait.saveBoth(d);
    }
  });
  await withWindow('重开', async d => {
    await until(() => shown(d, homeChat), '重开后的原私聊入口');
    await click(d, homeChat);
    await until(() => inHistory(d, replyText), '重开后的原私聊回复');
    assert(await scoped(d, marker.roleId));
    assert(await inHistory(d, note, 'user'));
    assert.equal(await draft(d), '');
    if (portrait) await portrait.reloadAndRestore(d);
  });
  if (portrait) {
    await withWindow('恢复头像后重开', d => portrait.reloadRestored(d));
    assert.equal(providerRequests, fixtureRequestCount + 3, '头像阶段与两次重启没有额外模型请求');
  }
  const file = path.join(library, 'life.sqlite');
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop'").get(marker.roleId).id, marker.conversationId);
    const contents = db.prepare("SELECT content FROM messages WHERE role_id=? AND room='desktop' ORDER BY created, rowid").all(marker.roleId).map(row => row.content);
    assert.deepEqual(contents, [note,testText,replyText,rejectedText]);
    assert.equal(db.prepare('SELECT source_id FROM memories WHERE role_id=? AND content=?').get(marker.roleId,note).source_id, marker.originalMessageId);
    if (lamplight) checkGroupStorage(db, marker.groups, true);
  } finally { db.close(); }
  checks.push('关闭重开仍是原角色与原会话，原消息和记忆出处匹配');
}

const report = fields => fs.writeFileSync(path.join(evidence,'验收.json'), JSON.stringify({
  mode:continuity ? (seedOnly ? 'continuity-seed' : 'lamplight-continuity') : portraits ? 'lamplight-portraits' : panorama ? 'lamplight-panorama' : lamplight ? (seedOnly ? 'lamplight-seed' : 'lamplight') : 'daily-ux',
  checks, layouts, isolatedFixture:true, modelRequests:providerCalls.length,
  ...(continuity ? {syntheticClock:'seed-only, previous UTC day', loopbackRequests:providerRequests, model:'loopback-stand-in'} : {}), ...fields,
},null,2)+'\n');
try {
  await verify();
  report({ok:true});
  console.log(JSON.stringify({ok:true, evidence, checks},null,2));
} catch (error) {
  report({ok:false, error:String(error), stack:error.stack, ...(error.stderr ? {childStderr:error.stderr} : {})});
  throw error;
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(scratch,{recursive:true,force:true,maxRetries:5});
}
