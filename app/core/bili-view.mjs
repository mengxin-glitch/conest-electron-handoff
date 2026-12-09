import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';

const biliHome = 'https://www.bilibili.com/';
export function siteUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const u = new URL(value);
    if (
      u.protocol !== 'https:' ||
      u.port ||
      u.username ||
      u.password ||
      !(u.hostname === 'bilibili.com' || u.hostname.endsWith('.bilibili.com'))
    )
      return null;
    return u.href;
  } catch {
    return null;
  }
}
export function videoPage(value) {
  const raw = siteUrl(value);
  if (!raw) return null;
  const u = new URL(raw),
    match = /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(u.pathname);
  if (!match || !['www.bilibili.com', 'bilibili.com'].includes(u.hostname)) return null;
  const part = u.searchParams.get('p') || '1';
  if (!/^[1-9]\d{0,3}$/.test(part) || u.searchParams.getAll('p').length > 1) return null;
  return {
    bvid: match[1],
    part: Number(part),
    url: biliHome + 'video/' + match[1] + '/' + (part === '1' ? '' : '?p=' + part),
  };
}
export function browserPartition(directory, identity, roleId) {
  if (typeof identity !== 'string' || !identity || typeof roleId !== 'string' || !roleId)
    throw Error('无法核对资料库和角色身份。');
  const dir = path.resolve(directory),
    scope = process.platform === 'win32' ? dir.toLowerCase() : dir;
  return (
    'persist:cohabit-bili-' +
    createHash('sha256')
      .update(JSON.stringify([scope, identity, roleId]))
      .digest('hex')
  );
}
export function biliOwner(studio, roleId) {
  if (studio.closed || studio.db.setting('offline.profile') || studio.db.recoveryStatus()?.isolated)
    throw Error('B 站窗口仅可在普通资料中打开。');
  const role = studio.db.role(roleId);
  studio.db.runtime.assertGate(role.id, null);
  return role;
}
export function allowBiliRequest({url, method, resourceType}, mode) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!['owner', 'watch'].includes(mode)) return false;
  if (mode === 'watch') {
    // The browser and the application server may decode a route differently.
    // Opaque encoded paths cannot authorize a request in the read-only view.
    const route = u.pathname.replace(/\/{2,}/g, '/').toLowerCase();
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(method) ||
      (u.protocol === 'https:' && /[%\\;]/.test(u.pathname)) ||
      /^\/x\/v2\/(?:reply\/add|dm\/post)(?:\/|$)/.test(route)
    )
      return false;
  }
  if (resourceType === 'mainFrame') return mode === 'owner' ? !!siteUrl(url) : method === 'GET' && !!videoPage(url);
  if (u.protocol === 'blob:') return !!siteUrl(u.origin) && resourceType !== 'subFrame';
  if (u.protocol === 'data:') return ['image', 'font', 'media'].includes(resourceType);
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const domains = [
    'bilibili.com',
    'hdslb.com',
    'biliimg.com',
    'bilivideo.com',
    'bilivideo.cn',
    'biliapi.net',
    'biliapi.com',
    'b23.tv',
  ];
  if (mode === 'owner') domains.push('geetest.com', 'geevisit.com');
  return domains.some(host => u.hostname === host || u.hostname.endsWith('.' + host));
}
export function recordPlayback(store, roleId, page, sample) {
  if (
    !page ||
    !sample?.ok ||
    ![sample.from, sample.to, sample.elapsed, sample.frames].every(Number.isFinite) ||
    sample.from < 0 ||
    sample.to <= sample.from ||
    sample.elapsed < 1500 ||
    sample.elapsed > 6000 ||
    sample.frames < 1 ||
    sample.to - sample.from > (sample.elapsed / 1000) * 4 + 0.5
  )
    throw Error('无法核对连续播放进度。');
  const item = {
    id: randomUUID(),
    at: store.runtime.now(),
    bvid: page.bvid,
    part: page.part,
    url: page.url,
    from: Math.floor(sample.from * 10) / 10,
    to: Math.floor(sample.to * 10) / 10,
    frames: Math.floor(sample.frames),
  };
  const key = 'bili.playback.' + roleId;
  store.setSetting(key, [item, ...store.setting(key, [])].slice(0, 40));
  return item;
}
