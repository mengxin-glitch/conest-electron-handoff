// 共栖 · 时间线与日结（Node 版）
// 移植自 Python 重构版的 timeline.py，保留其核心约束：
//   · 一天只留一行，不是逐句转写
//   · 日结由规则拼装，不调用模型，不产生幻觉
//   · 同一天反复归档是幂等的，不会写第二条
//   · 归档后仍能被正确重放，改不了也编不出

export const TIMELINE_VERSION = 1;
export const MAX_ENTRIES = 600;
export const MAX_TEXT_CHARS = 160;
export const STORED_KINDS = Object.freeze(['move-in', 'day', 'diary', 'milestone']);

const PERIODS = Object.freeze(['凌晨', '早上', '午后', '晚上']);
const PERIOD_RANK = Object.freeze({'凌晨': 0, '早上': 1, '午后': 2, '晚上': 3});

export const timelineKey = roleId => 'conest.timeline.v1:' + roleId;

/** 把毫秒时间戳换成北京时间的日期与整点。 */
export function localParts(ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('时间戳无效。');
  // 固定 +8：与共栖其它按天统计的模块保持一致，不跟随系统时区漂移。
  const shifted = new Date(ms + 8 * 3600 * 1000);
  return {
    day: shifted.toISOString().slice(0, 10),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

export function periodOf(ms) {
  const {hour} = localParts(ms);
  if (hour < 5) return '凌晨';
  if (hour < 11) return '早上';
  if (hour < 17) return '午后';
  return '晚上';
}

/** 一条事件的短句：去重、压空白、截断到固定长度。 */
export function normalizeMoment(text, limit = MAX_TEXT_CHARS) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/[。！？，、\s]+$/u, '');
  if (!cleaned) return '';
  return cleaned.length > limit ? cleaned.slice(0, limit - 1) + '…' : cleaned;
}

const ROOM_LABELS = Object.freeze({
  desktop: '小屋',
  'family': '客厅',
});

function withRoom(text, room, first) {
  const label = ROOM_LABELS[room];
  if (first && label && !text.startsWith('在')) return '在' + label + text;
  return text;
}

/**
 * 把某一天的原始事件折成一行。
 * 规则与 Python 版一致：按凌晨/早上/午后/晚上分组，每组最多两件，
 * 拼成「今天早上……，午后……。」，超出的部分如实说明没写进来。
 */
export function composeDiary(events) {
  const groups = new Map();
  const seen = new Set();
  let total = 0;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    const text = normalizeMoment(event.text);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    total += 1;
    const label = periodOf(event.at);
    if (!groups.has(label)) groups.set(label, []);
    const bucket = groups.get(label);
    if (bucket.length < 2) bucket.push(withRoom(text, event.room, bucket.length === 0));
  }
  const order = [...groups.keys()].sort((a, b) => (PERIOD_RANK[a] ?? 4) - (PERIOD_RANK[b] ?? 4));
  if (!order.length) return '';
  const fragments = order.filter(label => groups.get(label).length)
    .map(label => label + groups.get(label).join('、'));
  let text = '今天' + fragments.join('，') + '。';
  const written = order.reduce((n, label) => n + groups.get(label).length, 0);
  if (written < total) {
    const tail = `还有 ${total - written} 件小事没写进来。`;
    if (text.length + tail.length <= MAX_TEXT_CHARS) text += tail;
  }
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS - 1) + '…' : text;
}

/** 读出某角色的时间线；结构损坏时返回空表而不是抛错，避免打不开。 */
export function readTimeline(store, roleId) {
  const raw = store.setting(timelineKey(roleId), null);
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== TIMELINE_VERSION || !Array.isArray(raw.entries)) {
    return [];
  }
  return raw.entries.filter(entry => entry && typeof entry.date === 'string' &&
    STORED_KINDS.includes(entry.kind) && typeof entry.text === 'string');
}

export function writeTimeline(store, roleId, entries) {
  const trimmed = entries.slice(-MAX_ENTRIES);
  store.setSetting(timelineKey(roleId), {schemaVersion: TIMELINE_VERSION, entries: trimmed});
  return trimmed;
}

/**
 * 归档一天。幂等：同一天已经有一行就直接返回 false。
 * 只归档「早于今天」的日子，正在过的这一天先不折。
 */
export function archiveDay(store, roleId, {day, events, today}) {
  const entries = readTimeline(store, roleId);
  if (entries.some(entry => entry.date === day && (entry.kind === 'day' || entry.kind === 'diary'))) {
    return {archived: false, reason: 'already', entries};
  }
  if (day >= today) return {archived: false, reason: 'today', entries};
  const text = composeDiary(events);
  if (!text) return {archived: false, reason: 'empty', entries};
  const next = [...entries, {
    id: cryptoRandomId(),
    date: day,
    kind: 'diary',
    text,
    createdAt: Date.now(),
  }];
  return {archived: true, text, entries: writeTimeline(store, roleId, next)};
}

/** 从消息表里取出某一天、某角色的对话事件。 */
export function eventsOfDay(db, roleId, day) {
  const rows = db.prepare(`SELECT speaker, content, created, room FROM messages
    WHERE role_id=? AND created>0
      AND date(created/1000,'unixepoch','+8 hours')=?
    ORDER BY created, rowid`).all(roleId, day);
  return rows.map(row => ({
    at: row.created,
    room: row.room === 'desktop' ? 'desktop' : 'family',
    text: row.speaker === 'user' ? row.content : row.content,
  }));
}

/** 找出该角色所有「有消息但还没归档」的过去日期，按时间升序。 */
export function pendingDays(store, roleId, today) {
  const rows = store.db.prepare(`SELECT DISTINCT date(created/1000,'unixepoch','+8 hours') AS day
    FROM messages WHERE role_id=? AND created>0
      AND date(created/1000,'unixepoch','+8 hours') < ?
    ORDER BY day`).all(roleId, today);
  const entries = readTimeline(store, roleId);
  const done = new Set(entries.filter(e => e.kind === 'diary' || e.kind === 'day').map(e => e.date));
  return rows.map(r => r.day).filter(day => !done.has(day));
}

/** 打开软件时补归档：把之前漏掉的每一天各折一行。 */
export function catchUp(store, roleId, {today, limit = 60} = {}) {
  const days = pendingDays(store, roleId, today).slice(0, limit);
  const results = [];
  for (const day of days) {
    const result = archiveDay(store, roleId, {day, events: eventsOfDay(store.db, roleId, day), today});
    results.push({day, ...result});
  }
  return results;
}

function cryptoRandomId() {
  // 不引入额外依赖：用时间 + 随机数足够做本地条目标识。
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** 按天分组，供界面展示；同一天内，当天条目在前，其余按时间倒序。 */
export function groupByDay(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.date)) groups.set(entry.date, []);
    groups.get(entry.date).push(entry);
  }
  return [...groups.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, items]) => ({day, items: items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))}));
}
