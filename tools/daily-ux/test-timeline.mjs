import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  MAX_TEXT_CHARS, archiveDay, catchUp, composeDiary, groupByDay, localParts,
  normalizeMoment, periodOf, readTimeline, timelineKey,
} from './timeline.mjs';

// 极简 settings 存储，模拟 Store.setting/setSetting
function fakeStore() {
  const rows = new Map();
  return {
    rows,
    setting(key, fallback = null) { return rows.has(key) ? rows.get(key) : fallback; },
    setSetting(key, value) { rows.set(key, value); },
  };
}

const T = (day, hour) => Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00+08:00`);

test('本地日期与时段按北京时间切分', () => {
  assert.equal(localParts(T('2026-11-08', 0)).day, '2026-11-08');
  assert.equal(localParts(T('2026-11-08', 23)).day, '2026-11-08');
  // 跨零点前后必须落在正确的日期
  assert.equal(localParts(Date.parse('2026-11-08T16:30:00Z')).day, '2026-11-09');
  assert.equal(periodOf(T('2026-11-08', 3)), '凌晨');
  assert.equal(periodOf(T('2026-11-08', 8)), '早上');
  assert.equal(periodOf(T('2026-11-08', 14)), '午后');
  assert.equal(periodOf(T('2026-11-08', 21)), '晚上');
});

test('短句规范化会压空白、去尾标点、截断', () => {
  assert.equal(normalizeMoment('  今天  去了 公园 。 '), '今天 去了 公园');
  assert.equal(normalizeMoment(''), '');
  const long = '字'.repeat(MAX_TEXT_CHARS + 20);
  const cut = normalizeMoment(long);
  assert.equal(cut.length, MAX_TEXT_CHARS);
  assert(cut.endsWith('…'));
});

test('日结按早中晚分组，每组最多两件', () => {
  const text = composeDiary([
    {at: T('2026-11-08', 8), room: 'desktop', text: '读了会儿书'},
    {at: T('2026-11-08', 9), room: 'desktop', text: '泡了茶'},
    {at: T('2026-11-08', 10), room: 'desktop', text: '第三件事不该出现'},
    {at: T('2026-11-08', 20), room: 'family', text: '在客厅聊了天'},
  ]);
  assert(text.startsWith('今天早上'));
  assert(text.includes('读了会儿书'));
  assert(text.includes('泡了茶'));
  assert(!text.includes('第三件事'));
  assert(text.includes('还有 1 件小事没写进来'));
  assert(text.endsWith('。'));
});

test('同一条重复内容只算一次', () => {
  const text = composeDiary([
    {at: T('2026-11-08', 8), text: '同一句话'},
    {at: T('2026-11-08', 9), text: '同一句话'},
  ]);
  assert.equal(text, '今天早上同一句话。');
});

test('空事件不产生日结', () => {
  assert.equal(composeDiary([]), '');
  assert.equal(composeDiary([{at: T('2026-11-08', 8), text: '   '}]), '');
  assert.equal(composeDiary(null), '');
});

test('日结长度不超过上限', () => {
  const events = [];
  for (let i = 0; i < 40; i++) events.push({at: T('2026-11-08', 8 + (i % 12)), text: '很长的描述'.repeat(12) + i});
  const text = composeDiary(events);
  assert(text.length <= MAX_TEXT_CHARS);
});

test('归档幂等：同一天只写一行', () => {
  const store = fakeStore();
  const day = '2026-11-08';
  const first = archiveDay(store, 'r1', {day, events: events(), today: '2026-11-09'});
  assert.equal(first.archived, true);
  const second = archiveDay(store, 'r1', {day, events: events(), today: '2026-11-09'});
  assert.equal(second.archived, false);
  assert.equal(second.reason, 'already');
  assert.equal(readTimeline(store, 'r1').length, 1);
});

test('当天的日子不归档，必须等它过去', () => {
  const store = fakeStore();
  const result = archiveDay(store, 'r1', {day: '2026-11-08', events: events(), today: '2026-11-08'});
  assert.equal(result.archived, false);
  assert.equal(result.reason, 'today');
});

test('没消息的日子不产生空行', () => {
  const store = fakeStore();
  const result = archiveDay(store, 'r1', {day: '2026-11-08', events: [], today: '2026-11-09'});
  assert.equal(result.archived, false);
  assert.equal(result.reason, 'empty');
  assert.equal(readTimeline(store, 'r1').length, 0);
});

test('时间线按角色隔离，互不影响', () => {
  const store = fakeStore();
  archiveDay(store, 'r1', {day: '2026-11-08', events: events(), today: '2026-11-09'});
  archiveDay(store, 'r2', {day: '2026-11-08', events: events('另一人'), today: '2026-11-09'});
  assert.equal(readTimeline(store, 'r1').length, 1);
  assert.equal(readTimeline(store, 'r2').length, 1);
  assert.notEqual(timelineKey('r1'), timelineKey('r2'));
});

test('损坏的时间线读出空表而不是抛错', () => {
  const store = fakeStore();
  store.rows.set(timelineKey('r1'), {schemaVersion: 99, entries: [{}]});
  assert.deepEqual(readTimeline(store, 'r1'), []);
  store.rows.set(timelineKey('r1'), 'not an object');
  assert.deepEqual(readTimeline(store, 'r1'), []);
});

test('按天分组，日期倒序', () => {
  const groups = groupByDay([
    {date: '2026-11-08', kind: 'diary', text: 'a', createdAt: 1},
    {date: '2026-11-09', kind: 'diary', text: 'b', createdAt: 2},
  ]);
  assert.deepEqual(groups.map(g => g.day), ['2026-11-09', '2026-11-08']);
});

test('超过上限时裁掉最旧的条目', async () => {
  const {writeTimeline, MAX_ENTRIES} = await import('./timeline.mjs');
  const store = fakeStore();
  const many = Array.from({length: MAX_ENTRIES + 30}, (_, i) => ({
    id: 'x' + i, date: '2026-01-01', kind: 'diary', text: 't' + i, createdAt: i,
  }));
  const kept = writeTimeline(store, 'r1', many);
  assert.equal(kept.length, MAX_ENTRIES);
  assert.equal(kept.at(-1).text, 't' + (many.length - 1));
});

function events(tag = '') {
  return [
    {at: T('2026-11-08', 9), room: 'desktop', text: '早上说了会儿话' + tag},
    {at: T('2026-11-08', 20), room: 'family', text: '晚上一起坐了一会儿' + tag},
  ];
}
