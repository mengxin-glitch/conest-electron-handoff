import {randomUUID} from 'node:crypto';
import {lstat, open, realpath} from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {imageType, validateStaticImage} from '../core/media.mjs';

const PORTRAIT_PREFIX = 'conest.avatar.v1.';
const ROLE_PREFIX = PORTRAIT_PREFIX + 'role:';
const BRAND_KEY = PORTRAIT_PREFIX + 'brand';
const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const MAX_RESULT_BYTES = 128 * 1024;
const MAX_STORED_CHARS = 4 * Math.ceil(MAX_RESULT_BYTES / 3);
const IMAGE_PREFIX = 'data:image/webp;base64,';
const SIZE = 256;
const DRAFT_TTL = 5 * 60 * 1000;
const DRAFT_COUNT = 8;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
const SEATS = ['mom', 'dragon', 'fish'];

const usableRoleId = value =>
  typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value);
const token = value => typeof value === 'string' && UUID.test(value);
const localPath = value =>
  typeof value === 'string' &&
  path.isAbsolute(value) &&
  !value.includes('\0') &&
  (process.platform !== 'win32' || (/^[a-z]:[\\/]/iu.test(value) && !value.slice(2).includes(':')));

async function readChosenImage(filename) {
  if (!localPath(filename)) throw new Error('请选择电脑上的本地图片。');
  try {
    const before = await lstat(filename);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('选择的图片不是普通文件。');
    const canonical = await realpath(filename);
    if (!localPath(canonical)) throw new Error('请选择电脑上的本地图片。');
    const fd = await open(canonical, 'r');
    try {
      const info = await fd.stat();
      if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || info.size !== before.size) {
        throw new Error('选择的图片发生变化，请重新选择。');
      }
      if (info.size < 12 || info.size > MAX_INPUT_BYTES) throw new Error('图片须小于或等于 8 MB，且内容完整。');
      const result = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < result.length) {
        const {bytesRead} = await fd.read(result, length, result.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== info.size) throw new Error('选择的图片发生变化，请重新选择。');
      return result.subarray(0, length);
    } finally {
      await fd.close();
    }
  } catch (error) {
    if (error.code) throw new Error('这张图片读取失败，请重新选择本地副本。');
    throw error;
  }
}

export async function normalizePortrait(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > MAX_INPUT_BYTES) {
    throw new Error('图片须小于或等于 8 MB，且内容完整。');
  }
  try {
    const type = imageType(bytes);
    if (!['png', 'jpeg', 'webp'].includes(type)) throw new Error('Unsupported image format');
    await validateStaticImage(bytes, type);
    // Re-encode pixels; do not copy EXIF, filenames, GPS or other source metadata.
    const scaled = await sharp(bytes, {limitInputPixels: MAX_PIXELS, failOn: 'warning'})
      .autoOrient()
      .resize(SIZE, SIZE, {fit: 'cover', position: 'centre'})
      .toColourspace('srgb')
      .webp({quality: 88, alphaQuality: 85})
      .toBuffer();
    if (!scaled.length || scaled.length > MAX_RESULT_BYTES) throw new Error('Output limit');
    return scaled.toString('base64');
  } catch {
    throw new Error('请选可正常打开的静态 PNG、JPG 或 WebP，图片不超过 1600 万像素。');
  }
}

function apiTarget(store, args, extra = []) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('没有指定更换头像的对象。');
  const role = args.kind === 'role';
  if (!role && args.kind !== 'brand') throw new Error('请选择伙伴头像或共栖门牌。');
  const allowed = new Set(['kind', ...(role ? ['roleId'] : []), ...extra]);
  if (Object.keys(args).some(key => !allowed.has(key))) throw new Error('头像请求含未识别的字段。');
  if (!role) return {key: BRAND_KEY, kind: 'brand'};
  if (!usableRoleId(args.roleId) || !store.db.prepare('SELECT 1 FROM roles WHERE id=?').get(args.roleId)) {
    throw new Error('没有找到要换头像的伙伴。');
  }
  return {key: ROLE_PREFIX + args.roleId, kind: 'role'};
}

function publicImage(record) {
  return {revision: record.revision, image: IMAGE_PREFIX + record.webp};
}

export function createPortraitService({studio, dialog, window, now = Date.now}) {
  const store = studio.db;
  const drafts = new Map();
  let pickerBusy = false;
  // Return only revision tokens in the regular snapshot, never transfer image bytes
  // with chat updates. The explicit reader returns normalized bytes for one scope.
  const revisions = store.db.prepare(`SELECT key, CASE WHEN json_valid(value) THEN
    CASE WHEN json_type(value,'$.format')='integer' AND json_extract(value,'$.format')=1
      AND json_type(value,'$.webp')='text' AND length(json_extract(value,'$.webp')) BETWEEN 1 AND ${MAX_STORED_CHARS}
      THEN json_extract(value,'$.revision') END END AS revision
    FROM settings WHERE key GLOB ?`);
  const revisionOf = key => {
    let item;
    try {
      item = store.setting(key, null);
    } catch {
      return null;
    }
    return item?.format === 1 &&
      token(item.revision) &&
      typeof item.webp === 'string' &&
      item.webp.length > 0 &&
      item.webp.length <= MAX_STORED_CHARS
      ? item.revision
      : null;
  };
  function readOnly() {
    return !!(
      studio.closed ||
      window?.isDestroyed?.() ||
      store.recoveryStatus()?.isolated ||
      store.setting('safe.mode', null)?.active === true ||
      (store.setting('offline.profile', null) && !studio.simulation?.active())
    );
  }
  function assertEditable() {
    if (readOnly()) throw new Error('这份资料当前只供查看。回到日用档后可以更换。');
    store.executionLock.assert();
  }
  const prune = () => {
    const time = now();
    for (const [id, draft] of drafts) if (draft.expires <= time) drafts.delete(id);
  };
  return {
    summary() {
      const roles = [];
      let brand = null;
      const roleIds = new Set(
        store.db
          .prepare('SELECT id FROM roles')
          .all()
          .map(row => row.id)
      );
      for (const {key, revision} of revisions.all(PORTRAIT_PREFIX + '*')) {
        if (!token(revision)) continue;
        if (key === BRAND_KEY) brand = revision;
        if (key.startsWith(ROLE_PREFIX)) {
          const roleId = key.slice(ROLE_PREFIX.length);
          if (roleIds.has(roleId)) roles.push({roleId, revision});
        }
      }
      const seats = (studio.family.record()?.members || [])
        .filter(member => roleIds.has(member.id) && SEATS.includes(member.key))
        .map(({id, key}) => ({id, key}));
      return {brand, roles, seats, readOnly: readOnly()};
    },
    read(args) {
      const target = apiTarget(store, args, ['revision']);
      if (!token(args.revision) || revisionOf(target.key) !== args.revision) return null;
      const record = store.setting(target.key, null);
      if (record.webp.length % 4 || !BASE64.test(record.webp)) return null;
      const bytes = Buffer.from(record.webp, 'base64');
      if (
        bytes.length > MAX_RESULT_BYTES ||
        bytes.length < 16 ||
        bytes.toString('ascii', 0, 4) !== 'RIFF' ||
        bytes.toString('ascii', 8, 12) !== 'WEBP'
      )
        return null;
      return publicImage(record);
    },
    async pick(args) {
      const target = apiTarget(store, args);
      assertEditable();
      if (pickerBusy) throw new Error('图片选择窗口已经打开。');
      const revision = revisionOf(target.key);
      pickerBusy = true;
      try {
        const picked = await dialog.showOpenDialog(window, {
          title: target.kind === 'role' ? '选择伙伴头像' : '选择共栖门牌',
          properties: ['openFile'],
          filters: [{name: '静态图片 (PNG / JPG / WebP)', extensions: ['png', 'jpg', 'jpeg', 'webp']}],
        });
        if (picked.canceled) return {cancelled: true};
        if (picked.filePaths?.length !== 1) throw new Error('请一次只选一张图片。');
        assertEditable();
        const normalized = await normalizePortrait(await readChosenImage(picked.filePaths[0]));
        assertEditable();
        prune();
        while (drafts.size >= DRAFT_COUNT) drafts.delete(drafts.keys().next().value);
        const ticket = randomUUID();
        drafts.set(ticket, {key: target.key, webp: normalized, previous: revision, expires: now() + DRAFT_TTL});
        return {ticket, image: IMAGE_PREFIX + normalized};
      } finally {
        pickerBusy = false;
      }
    },
    save(args) {
      const target = apiTarget(store, args, ['ticket']);
      assertEditable();
      prune();
      const draft = token(args.ticket) ? drafts.get(args.ticket) : null;
      if (!draft || draft.key !== target.key) throw new Error('这个预览已过期或属于别的头像，请重新选择。');
      if (draft.previous !== revisionOf(target.key)) {
        drafts.delete(args.ticket);
        throw new Error('这个头像已更新，请重新选择图片。');
      }
      const record = {format: 1, revision: randomUUID(), webp: draft.webp};
      store.setSetting(target.key, record);
      drafts.delete(args.ticket);
      return publicImage(record);
    },
    restore(args) {
      const target = apiTarget(store, args, ['revision']);
      assertEditable();
      if (!(args.revision === null || token(args.revision)) || revisionOf(target.key) !== args.revision) {
        throw new Error('这个头像已更新，请重新打开设置。');
      }
      store.db.prepare('DELETE FROM settings WHERE key=?').run(target.key);
      for (const [id, draft] of drafts) if (draft.key === target.key) drafts.delete(id);
      return {revision: null};
    },
    discard(args) {
      const target = apiTarget(store, args, ['ticket']);
      prune();
      const draft = token(args.ticket) ? drafts.get(args.ticket) : null;
      if (draft?.key === target.key) drafts.delete(args.ticket);
      return true;
    },
  };
}
