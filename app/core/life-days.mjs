import {prepareRead} from './read-statement.mjs';
import {
  DAY,
  LIFE_VIEW_FAILURES,
  LIFE_VIEW_MESSAGES,
  SHANGHAI,
  createLifeRecords,
  excerpt,
  isTime,
  knownFailure,
  localDay,
  orderRecords,
} from './life-records.mjs';

const MAX_OFFSET = Object.freeze({week: 520, month: 120, year: 30});
const JOURNEY_YEARS = 30;
const PER_KIND = 6;
const TYPES = ['chat', 'memory', 'home', 'story', 'simulation'];
const ARG_FIELDS = new Set(['roleId', 'period', 'offset']);
const PERIODS = ['week', 'month', 'year'];
const ROLE_ID = /^[A-Za-z0-9_-]{1,100}$/u;

const badArguments = () =>
  Object.assign(Error('回顾只接受当前角色和有效的周、月、年期数。'), {code: 'LIFE_DAYS_ARGUMENTS'});
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function validArgs(args) {
  return (
    isObject(args) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(args)) &&
    Reflect.ownKeys(args).every(
      key => ARG_FIELDS.has(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(args, key), 'value')
    ) &&
    Object.hasOwn(args, 'roleId') &&
    Object.hasOwn(args, 'period')
  );
}

function range(period, offset, now) {
  const local = new Date(now + SHANGHAI);
  if (period === 'week') {
    const today = Math.floor((now + SHANGHAI) / DAY) * DAY - SHANGHAI;
    const sinceMonday = (local.getUTCDay() + 6) % 7;
    const start = today - (sinceMonday + offset * 7) * DAY;
    const end = start + 7 * DAY;
    return {start, end, label: `${localDay(start)} 至 ${localDay(end - 1)}`};
  }
  const year = local.getUTCFullYear();
  if (period === 'year') {
    const start = Date.UTC(year - offset, 0, 1) - SHANGHAI;
    const end = Date.UTC(year - offset + 1, 0, 1) - SHANGHAI;
    return {start, end, label: `${year - offset} 年`};
  }
  const month = local.getUTCMonth() - offset;
  const start = Date.UTC(year, month, 1) - SHANGHAI;
  const end = Date.UTC(year, month + 1, 1) - SHANGHAI;
  return {start, end, label: localDay(start).slice(0, 7)};
}

function chronicle(items) {
  if (!items.length) return ['这段时间暂无可核对的记录。'];
  const highlights = TYPES.map(kind => items.find(item => item.kind === kind))
    .filter(Boolean)
    .sort((a, b) => orderRecords(b, a));
  return highlights
    .map(item => {
      const prefix = `${localDay(item.at)}，${item.title}`;
      return item.text ? `${prefix}：「${excerpt(item.text, 50)}」` : `${prefix}。`;
    })
    .concat(`按当前可核对记录生成，每种最多显示 ${PER_KIND} 条，选中记录可回查出处。`);
}

const unverified = () => ({
  code: LIFE_VIEW_FAILURES.unverified,
  message: LIFE_VIEW_MESSAGES[LIFE_VIEW_FAILURES.unverified],
});

/** A trusted local display service. Every view rebuilds its bounded chronicle. */
export function createLifeDays(studio, {readAwayVisits, records = createLifeRecords(studio, {readAwayVisits})} = {}) {
  const store = studio.db;
  const days = {
    view(args) {
      if (!validArgs(args)) throw badArguments();
      const {roleId, period, offset = 0} = args;
      if (
        typeof roleId !== 'string' ||
        !ROLE_ID.test(roleId) ||
        !PERIODS.includes(period) ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > MAX_OFFSET[period]
      )
        throw badArguments();
      const now = store.now();
      if (!isTime(now)) throw badArguments();
      const {start, end, label} = range(period, offset, now);
      const frame = {period, offset, label};
      const olderFrom = offset < MAX_OFFSET[period] ? range(period, MAX_OFFSET[period], now).start : null;
      try {
        const {items, hasOlder} = records.read({roleId, start, end, now, limit: PER_KIND, olderFrom});
        return {...frame, items, chronicle: chronicle(items), hasOlder, reason: null};
      } catch (error) {
        const reason = knownFailure(error) ?? unverified();
        return {...frame, items: [], chronicle: [reason.message], hasOlder: false, reason};
      }
    },
    journey(args) {
      return journey(store, days.view, args);
    },
  };
  return Object.freeze(days);
}

/**
 * The whole life so far, one bounded year view per calendar year since the
 * role was created. Every year is rebuilt through view(), so it carries the same
 * source, audience and withdrawal checks; nothing here is stored or invented.
 * A year's per-kind counts only count what this window displays (at most
 * PER_KIND each), so they are display samples, never yearly totals.
 */
function journey(store, view, args) {
  if (
    !isObject(args) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Reflect.ownKeys(args).length !== 1 ||
    !Object.hasOwn(Object.getOwnPropertyDescriptor(args, 'roleId') ?? {}, 'value') ||
    typeof args.roleId !== 'string' ||
    !ROLE_ID.test(args.roleId)
  )
    throw badArguments();
  const {roleId} = args;
  const now = store.now();
  const role = prepareRead(store.db, 'SELECT id,name,created FROM roles WHERE id=?').get(roleId);
  if (!role || !isTime(now) || !isTime(role.created) || role.created > now) throw badArguments();
  const yearOf = at => new Date(at + SHANGHAI).getUTCFullYear();
  const span = Math.min(yearOf(now) - yearOf(role.created), MAX_OFFSET.year);
  const shown = Math.min(span + 1, JOURNEY_YEARS);
  const years = [];
  let reason = null;
  for (let offset = 0; offset < shown; offset += 1) {
    const year = view({roleId, period: 'year', offset});
    if (offset === 0) reason = year.reason;
    const counts = Object.fromEntries(TYPES.map(kind => [kind, 0]));
    for (const item of year.items) if (Object.hasOwn(counts, item.kind)) counts[item.kind] += 1;
    years.push({
      year: yearOf(now) - offset,
      label: year.label,
      counts,
      highlights: year.items.length ? year.chronicle.slice(0, -1) : [],
      empty: year.items.length === 0,
    });
  }
  return {
    roleId,
    name: role.name,
    bornAt: role.created,
    bornOn: localDay(role.created),
    daysTogether: Math.floor((now - role.created) / DAY) + 1,
    countLimit: PER_KIND,
    years,
    hasEarlier: span + 1 > shown,
    reason,
  };
}
