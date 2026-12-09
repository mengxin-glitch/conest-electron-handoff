import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {imageType} from './media.mjs';
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
function localAsset(store, url) {
  const base = fs.realpathSync.native(store.directory),
    candidate = path.resolve(base, url);
  if (typeof url !== 'string' || !url.replaceAll('\\', '/').startsWith('assets/'))
    throw Error('附件不是本机保存的图片');
  const relative = path.relative(base, fs.realpathSync.native(candidate));
  if (
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    fs.lstatSync(candidate).isSymbolicLink() ||
    fs.statSync(candidate).nlink !== 1
  )
    throw Error('附件路径已变化');
  return candidate;
}
export function storeInputImages(store, roleId, messageId, images) {
  if (!Array.isArray(images) || images.length > 3) throw Error('单条最多3张附图');
  const base = fs.realpathSync.native(store.directory),
    assets = path.join(base, 'assets');
  fs.mkdirSync(assets, {recursive: true});
  const relative = path.relative(base, fs.realpathSync.native(assets));
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('附件目录必须在当前资料库内');
  const refs = [];
  for (const image of images) {
    const buffer = Buffer.from(image.buffer);
    if (buffer.length > 10 * 1024 * 1024) throw Error('单张图片不能超过10MB');
    const kind = imageType(buffer),
      digest = hash(buffer),
      url = 'assets/runtime-' + digest + '.' + kind,
      file = path.join(base, url);
    if (fs.existsSync(file)) {
      if (hash(fs.readFileSync(localAsset(store, url))) !== digest) throw Error('已有附件与指纹不一致');
    } else fs.writeFileSync(file, buffer, {flag: 'wx'});
    const caption = String(image.caption || '').slice(0, 80);
    const [id] = store.attach(roleId, messageId, [{url, speaker: caption || '本轮本机附图'}]);
    refs.push({attachmentId: id, sha256: digest, bytes: buffer.length, ...(caption ? {caption} : {})});
  }
  if (refs.length)
    store.memory.annotateMedia(
      roleId,
      store.db.prepare('SELECT room FROM messages WHERE id=?').get(messageId).room,
      messageId,
      refs.map(r => ({sha256: r.sha256, bytes: r.bytes, ...(r.caption ? {caption: r.caption} : {})}))
    );
  return refs;
}
export function loadInputImages(store, roleId, messageId, refs = []) {
  if (!Array.isArray(refs) || refs.length > 3) throw Error('附图引用无效');
  return refs.map(ref => {
    const row = store.db
      .prepare('SELECT * FROM attachments WHERE id=? AND role_id=? AND message_id=?')
      .get(ref.attachmentId, roleId, messageId);
    if (!row) throw Error('附图不属于本轮角色和输入');
    const file = localAsset(store, row.url),
      size = fs.statSync(file).size;
    if (size !== ref.bytes || size > 10 * 1024 * 1024) throw Error('附图大小已变化');
    const buffer = fs.readFileSync(file);
    if (hash(buffer) !== ref.sha256) throw Error('附图内容已变化');
    imageType(buffer);
    if (ref.caption && ref.caption !== row.speaker) throw Error('附图标注已变化');
    return {buffer, ...(ref.caption ? {caption: row.speaker} : {})};
  });
}
