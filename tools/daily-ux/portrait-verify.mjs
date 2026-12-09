import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {deflateSync} from 'node:zlib';

const exec = promisify(execFile);
const editor = 'dialog[data-portrait-editor][open]';
const action = name => `${editor} [data-portrait-${name}]`;
const roleAttr = id => `[data-role-id=${JSON.stringify(id)}]`;
const roleTrigger = id => `[data-portrait-trigger="role"]${roleAttr(id)}`;
const roleImage = id => `img[data-portrait-image="role"]${roleAttr(id)}`;
const brandTrigger = '[data-portrait-trigger="brand"]';
const brandImage = 'img[data-portrait-image="brand"]';
const prefix = 'conest.avatar.v1.';
const brandKey = `${prefix}brand`;
const pngNames = {role: '鱼书签.png', brand: '星星门牌.png'};
const webpPrefix = 'data:image/webp;base64,';

function pngChunk(name, data) {
  const body = Buffer.concat([Buffer.from(name, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(data.length);
  body.copy(chunk, 4);
  chunk.writeUInt32BE((~crc) >>> 0, body.length + 4);
  return chunk;
}

export function fixturePng(kind) {
  assert(Object.hasOwn(pngNames, kind));
  const size = 128;
  const stride = size * 3 + 1;
  const rows = Buffer.alloc(size * stride);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - 64, dy = y - 64;
      let color;
      if (kind === 'role') {
        const body = ((x - 67) / 32) ** 2 + (dy / 23) ** 2 < 1;
        const tail = x >= 17 && x <= 44 && Math.abs(dy) < (45 - x) * 0.8;
        const eye = (x - 83) ** 2 + (y - 58) ** 2 < 12;
        color = eye ? [19, 48, 64] : body || tail ? [252, 224, 153] : [24, 99 + Math.floor(y / 4), 136];
      } else {
        const star = Math.abs(dx) + Math.abs(dy) < 30 || (Math.abs(dx) < 4 && Math.abs(dy) < 42) ||
          (Math.abs(dy) < 4 && Math.abs(dx) < 42);
        color = star ? [255, 216, 121] : [104 + Math.floor(x / 5), 48, 109];
      }
      rows.set(color, y * stride + x * 3 + 1);
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))]);
}

const chooserHelper = String.raw`
import ctypes as c
from ctypes import wintypes as w
import os
import sys
import time

pid, title, root, file = sys.argv[1:]
pid = int(pid)
if title not in ('\u9009\u62e9\u4f19\u4f34\u5934\u50cf', '\u9009\u62e9\u5171\u6816\u95e8\u724c'):
    raise ValueError('Unknown fixture chooser title')
if not os.path.isabs(root) or not os.path.isabs(file) or not os.path.isfile(file) or \
   os.path.normcase(os.path.dirname(os.path.realpath(file))) != os.path.normcase(os.path.realpath(root)):
    raise ValueError('Expected an absolute file directly inside the scratch fixture')

user = c.WinDLL('user32', use_last_error=True)
visit_type = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
ulong_ptr = c.c_size_t

def api(name, result, *args):
    fn = getattr(user, name)
    fn.restype, fn.argtypes = result, args
    return fn

enum_top = api('EnumWindows', w.BOOL, visit_type, w.LPARAM)
enum_child = api('EnumChildWindows', w.BOOL, w.HWND, visit_type, w.LPARAM)
get_pid = api('GetWindowThreadProcessId', w.DWORD, w.HWND, c.POINTER(w.DWORD))
get_title = api('GetWindowTextW', c.c_int, w.HWND, w.LPWSTR, c.c_int)
get_class = api('GetClassNameW', c.c_int, w.HWND, w.LPWSTR, c.c_int)
get_ancestor = api('GetAncestor', w.HWND, w.HWND, w.UINT)
get_id = api('GetDlgCtrlID', c.c_int, w.HWND)
get_item = api('GetDlgItem', w.HWND, w.HWND, c.c_int)
is_visible = api('IsWindowVisible', w.BOOL, w.HWND)
is_enabled = api('IsWindowEnabled', w.BOOL, w.HWND)
is_window = api('IsWindow', w.BOOL, w.HWND)
is_child = api('IsChild', w.BOOL, w.HWND, w.HWND)
post = api('PostMessageW', w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
send = api('SendMessageTimeoutW', w.LPARAM, w.HWND, w.UINT, w.WPARAM, w.LPARAM,
           w.UINT, w.UINT, c.POINTER(ulong_ptr))

def owner_pid(window):
    owner = w.DWORD()
    get_pid(window, c.byref(owner))
    return owner.value

def text(window, fn):
    result = c.create_unicode_buffer(256)
    fn(window, result, len(result))
    return result.value

def windows(parent=None):
    found = []
    @visit_type
    def visit(window, _):
        if owner_pid(window) == pid and is_visible(window):
            found.append(window)
        return True
    if parent is None:
        enum_top(visit, 0)
    else:
        enum_child(parent, visit, 0)
    return found

def app_window(window):
    return (window and owner_pid(window) == pid and is_visible(window) and
            text(window, get_title).startswith('\u5171\u6816') and
            '\u684c\u9762\u4f19\u4f34' not in text(window, get_title) and text(window, get_class) != '#32770')

def chooser(window):
    return (owner_pid(window) == pid and is_visible(window) and text(window, get_class) == '#32770' and
            text(window, get_title) == title and app_window(get_ancestor(window, 3)))  # GA_ROOTOWNER

def send_text(window, msg, size, buf):
    result = ulong_ptr()
    if not send(window, msg, size, c.addressof(buf), 0x0002, 1500, c.byref(result)):
        raise RuntimeError(f'Chooser edit message {msg:#x} failed: Win32 error={c.get_last_error()}')
    return result.value

deadline = time.monotonic() + 9
while time.monotonic() < deadline:
    visible = windows()
    candidates = [window for window in visible if chooser(window)]
    if len(candidates) > 1:
        raise RuntimeError('Multiple verified fixture choosers')
    if candidates:
        dialog = candidates[0]
        children = windows(dialog)
        # Explorer IFileDialog uses a File name combo (cmb13) or edit (edt1).
        hosts = [item for item in children if get_id(item) == 1148]
        edits = [item for item in children if text(item, get_class).lower() == 'edit' and is_enabled(item)]
        fields = [item for item in edits if any(item == host or is_child(host, item) for host in hosts)]
        if not fields:
            fields = [item for item in edits if get_id(item) == 1152]
        button = get_item(dialog, 1)  # IDOK
        if len(fields) == 1 and button and owner_pid(button) == pid and is_visible(button) and is_enabled(button):
            break
    time.sleep(.08)
else:
    observed = [(ascii(text(item, get_title)), text(item, get_class),
                 bool(app_window(get_ancestor(item, 3)))) for item in visible]
    controls = [(text(item, get_class), get_id(item)) for item in children] if candidates else []
    raise RuntimeError(f'Chooser or unique filename edit unavailable: windows={observed}, controls={controls}')

field = fields[0]
if not chooser(dialog) or owner_pid(field) != pid or not is_child(dialog, field) or get_item(dialog, 1) != button:
    raise RuntimeError('Chooser changed before setting filename')
value = c.create_unicode_buffer(file)
if not send_text(field, 0x000C, 0, value):  # WM_SETTEXT
    raise RuntimeError('Chooser edit did not accept fixture filename')
actual = c.create_unicode_buffer(len(file) + 16)
send_text(field, 0x000D, len(actual), actual)  # WM_GETTEXT
if actual.value != file or not chooser(dialog) or get_item(dialog, 1) != button or not is_enabled(button):
    raise RuntimeError('Chooser filename readback or dialog/button validation failed')
# Deliver the Open button notification only to the verified dialog.
if not post(dialog, 0x0111, 1, button):  # WM_COMMAND, MAKEWPARAM(IDOK, BN_CLICKED)
    raise c.WinError(c.get_last_error())

end = time.monotonic() + 5
while time.monotonic() < end:
    if not is_window(dialog) or not is_visible(dialog):
        print('selected')
        break
    time.sleep(.08)
else:
    raise RuntimeError('Verified chooser still open after Open: ' + repr([
        (ascii(text(item, get_title)), text(item, get_class)) for item in windows()]))
`;

async function choose(python, pid, kind, scratch, file) {
  assert(Number.isInteger(pid) && pid > 0, '使用本次启动的测试 PID');
  assert(path.isAbsolute(scratch) && path.isAbsolute(file));
  assert.equal(path.dirname(file), scratch);
  assert.equal(path.basename(file), pngNames[kind]);
  const title = kind === 'role' ? '选择伙伴头像' : '选择共栖门牌';
  const {stdout} = await exec(python, ['-I', '-B', '-c', chooserHelper, String(pid), title, scratch, file],
    {timeout: 20000, windowsHide: true});
  assert.equal(stdout.trim(), 'selected', `${title}关闭并提交合成文件`);
}

function readDb(library, inspect) {
  const db = new DatabaseSync(path.join(library, 'life.sqlite'), {readOnly: true});
  try { return inspect(db); }
  finally { db.close(); }
}

export function createPortraitVerification({scratch, library, python, marker, until, screenshot,
  goHome, openPrivate, scoped, openGroups, selectGroup, modelCount, checks}) {
  const fish = marker.roleId;
  const roles = marker.groups.members.map(({id}) => id);
  assert(roles.includes(fish) && roles.some(id => id !== fish), '原 fish 与至少一个其他合成角色');
  const roleKey = `${prefix}role:${fish}`;
  const files = Object.fromEntries(Object.entries(pngNames).map(([kind, name]) => {
    const file = path.join(scratch, name);
    fs.writeFileSync(file, fixturePng(kind), {flag: 'wx'});
    return [kind, file];
  }));
  const settings = () => readDb(library, db => Object.fromEntries(db.prepare(
    'SELECT key,value FROM settings WHERE key LIKE ? ORDER BY key').all(`${prefix}%`).map(row => [row.key, JSON.parse(row.value)])));
  const core = () => readDb(library, db => ['roles', 'memories'].map(table => db.prepare(
    `SELECT * FROM ${table} ORDER BY id`).all()));
  let originalCore, originalRequests, committed, fishSrc, brandSrc;

  async function shownSrc(d, selector, expected, label) {
    return until(() => d.run((q, src) => {
      const images = [...document.querySelectorAll(q)];
      if (src === null) return images.length === 0;
      return images.length > 0 && images.every(img => img.complete && img.naturalWidth === 256 &&
        img.naturalHeight === 256 && img.getClientRects().length > 0 && img.currentSrc === src);
    }, selector, expected), label);
  }

  async function assertOthersDefault(d, container) {
    for (const id of roles.filter(id => id !== fish)) {
      assert.equal(await d.run(q => document.querySelectorAll(q).length, `${container} ${roleImage(id)}`), 0,
        `其他角色维持默认头像：${id}`);
    }
  }

  const viewPrivate = async d => {
    await goHome(d);
    await openPrivate(d);
    await until(() => scoped(d, fish), '换图验收仍进入原 fish / desktop 私聊');
  };
  const group = async d => {
    await openGroups(d);
    await selectGroup(d, marker.groups.ordinary);
  };
  const editorClosed = d => until(() => d.run(q => !document.querySelector(q), editor), '头像编辑器关闭');

  async function point(d, selector) {
    return until(() => d.run(q => {
      const element = document.querySelector(q);
      if (!element || element.matches(':disabled,[aria-disabled="true"]')) return null;
      element.scrollIntoView({block: 'nearest', inline: 'nearest'});
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return element.contains(document.elementFromPoint(x, y)) ? {x, y} : null;
    }, selector), `可命中 ${selector}`);
  }
  async function press(d, selector) {
    const position = await point(d, selector);
    const event = {button: 'left', clickCount: 1, ...position};
    await d.request('Input.dispatchMouseEvent', {type: 'mousePressed', ...event});
    await d.request('Input.dispatchMouseEvent', {type: 'mouseReleased', ...event});
  }
  async function openEditor(d, trigger) {
    await press(d, trigger);
    await until(() => d.run(q => document.querySelectorAll(q).length === 1, editor), '唯一头像编辑器');
    await point(d, action('pick'));
    await point(d, action('cancel'));
  }
  async function preview(d, kind, file) {
    const result = await Promise.allSettled([press(d, action('pick')), choose(python, d.testPid, kind, scratch, file)]);
    if (result[1].status === 'rejected') throw result[1].reason;
    if (result[0].status === 'rejected') throw result[0].reason;
    return until(() => d.run((q, save, prefix) => {
      const images = [...document.querySelectorAll(q)].flatMap(node =>
        node instanceof HTMLImageElement ? [node] : [...node.querySelectorAll('img')]);
      const image = images.find(img => img.currentSrc.startsWith(prefix) && img.complete &&
        img.naturalWidth === 256 && img.naturalHeight === 256);
      const button = document.querySelector(save);
      return image && button && !button.disabled ? image.currentSrc : null;
    }, `${action('preview')}:not([data-portrait-preview="current"])`, action('save'), webpPrefix),
    '本地合成 PNG 生成 256×256 WebP 待保存预览');
  }
  async function save(d) {
    await press(d, action('save'));
    await editorClosed(d);
  }
  function rowSrc(row, label) {
    assert(row, `${label}设置存在`);
    assert.deepEqual(Object.keys(row).sort(), ['format','revision','webp'], `${label}仅含规范化数据及版本`);
    assert.equal(row.format, 1, `${label}设置版本`);
    assert.match(row.revision, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu, `${label} revision`);
    assert.match(row.webp, /^[A-Za-z0-9+/]+={0,2}$/u, `${label} WebP base64`);
    const bytes = Buffer.from(row.webp, 'base64');
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF', label);
    assert.equal(bytes.toString('ascii', 8, 12), 'WEBP', label);
    return webpPrefix + row.webp;
  }
  const viewRoles = async d => {
    await press(d, '#nav [data-view="roles"]');
    await point(d, `.role-grid ${roleTrigger(fish)}`);
  };
  async function verifySurfaces(d, roleSrc, captureRoles = false) {
    const stored = settings();
    assert.deepEqual(stored, roleSrc ? committed : {[brandKey]: committed[brandKey]}, '准确 settings 范围与版本');
    await viewRoles(d);
    await shownSrc(d, `.role-grid ${roleImage(fish)}`, roleSrc, '伙伴卡显示同一角色头像');
    await shownSrc(d, brandImage, brandSrc, '伙伴页的独立门牌');
    await assertOthersDefault(d, '.role-grid');
    if (captureRoles) await screenshot(d, '伙伴换头像后.png');
    await viewPrivate(d);
    await shownSrc(d, `.topbar ${roleImage(fish)}`, roleSrc, '原私聊头像');
    await shownSrc(d, brandImage, brandSrc, '原私聊的独立门牌');
    await goHome(d);
    await until(() => d.run(() => !!document.querySelector('.home-cast')), '家庭客厅合成伙伴列表');
    await shownSrc(d, `.home-cast ${roleImage(fish)}`, roleSrc, '家庭客厅同一头像');
    await shownSrc(d, brandImage, brandSrc, '家庭客厅的独立门牌');
    await assertOthersDefault(d, '.home-cast');
    await group(d);
    await until(() => d.run(() => !!document.querySelector('.lamplight-side .lamplight-member')), '共同空间合成伙伴列表');
    await shownSrc(d, `.lamplight-side ${roleImage(fish)}`, roleSrc, '共同空间同一头像');
    await shownSrc(d, brandImage, brandSrc, '共同空间的独立门牌');
    await assertOthersDefault(d, '.lamplight-side');
    assert.deepEqual(core(), originalCore, '原 roles/memories 记录逐行不变');
    assert.equal(modelCount(), originalRequests, '换图及重启零额外模型请求');
  }

  return {
    async saveBoth(d) {
      originalCore = core();
      originalRequests = modelCount();
      assert.deepEqual(settings(), {}, '合成资料起始无自定义头像或门牌');
      await d.resize(1240, 840);
      await viewRoles(d);
      const cardTrigger = `.role-grid ${roleTrigger(fish)}`;
      await openEditor(d, cardTrigger);
      const discarded = await preview(d, 'role', files.role);
      assert.deepEqual(settings(), {}, '生成预览时头像设置为空');
      await screenshot(d, '头像设置.png');
      await press(d, action('cancel'));
      await editorClosed(d);
      await shownSrc(d, `.role-grid ${roleImage(fish)}`, null, '取消后伙伴卡仍显示默认图');
      assert.deepEqual(settings(), {}, '取消编辑后预览未落盘');

      await openEditor(d, cardTrigger);
      assert.equal(await d.run(q => document.querySelector(q)?.disabled, action('save')), true, '重开后没有残留待保存预览');
      const desired = await preview(d, 'role', files.role);
      assert.equal(desired, discarded, '第二次选择同一合成文件产生相同规范化图');
      await save(d);
      const first = settings();
      assert.deepEqual(Object.keys(first), [roleKey], '只写 marker fish 的角色键');
      fishSrc = rowSrc(first[roleKey], 'fish');
      assert.equal(fishSrc, desired, 'fish 保存与预览图一致');
      await shownSrc(d, `.role-grid ${roleImage(fish)}`, fishSrc, '伙伴卡保存后立即显示新头像');
      await viewPrivate(d);
      await shownSrc(d, `.topbar ${roleImage(fish)}`, fishSrc, '私聊显示已保存 fish 头像');
      assert(await scoped(d, fish), '保存后仍是原 fish / desktop 私聊');

      await goHome(d);
      await openEditor(d, brandTrigger);
      const door = await preview(d, 'brand', files.brand);
      assert.notEqual(door, fishSrc, '门牌与角色使用不同合成图');
      assert.deepEqual(settings(), first, '门牌预览不写入并保持 fish 设置');
      await save(d);
      committed = settings();
      assert.deepEqual(Object.keys(committed).sort(), [brandKey, roleKey].sort(), '角色与门牌各有独立设置键');
      assert.deepEqual(committed[roleKey], first[roleKey], '保存门牌保持 fish 数据和 revision');
      brandSrc = rowSrc(committed[brandKey], '共栖门牌');
      assert.equal(brandSrc, door, '门牌保存与预览图一致');
      await verifySurfaces(d, fishSrc, true);

      await d.resize(920, 650);
      await until(() => d.run(() => innerWidth <= 940 && innerHeight <= 655), '头像验收小窗');
      const menu = `.lamplight-side details[data-group-member-menu]:has(${roleTrigger(fish)})`;
      await press(d, `${menu} > summary`);
      await openEditor(d, `${menu}[open] ${roleTrigger(fish)}`);
      await point(d, action('restore'));
      await press(d, action('cancel'));
      await editorClosed(d);
      assert.deepEqual(settings(), committed, '小窗经角色菜单打开并取消保持两份已保存设置');
      checks.push('伙伴页触发 Windows 原生选图，预览后取消未落盘，精确角色 ID 与独立门牌保存，伙伴卡/私聊/客厅/共同空间复用规范化头像，小窗成员菜单可打开编辑器');
    },

    async reloadAndRestore(d) {
      await verifySurfaces(d, fishSrc);
      await viewPrivate(d);
      await openEditor(d, `.topbar ${roleTrigger(fish)}`);
      await press(d, action('restore'));
      await editorClosed(d);
      await verifySurfaces(d, null);
      checks.push('首次重启两份自定义图均回读，恢复 fish 默认只删除精确角色键，门牌原版本保留');
    },

    async reloadRestored(d) {
      await verifySurfaces(d, null);
      checks.push('再次重启仍为默认 fish 与自定义门牌，原角色/记忆逐行保持，头像操作没有额外模型请求');
    },
  };
}
