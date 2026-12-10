// 「他的今天」：把同一条已核对路径上的最近记录拼成一页，不新增任何记录。
// 时段只是按北京时间给界面的称呼，不代表他实际做了什么。
import {
  DAY,
  LIFE_VIEW_FAILURES,
  LIFE_VIEW_MESSAGES,
  SHANGHAI,
  isTime,
  knownFailure,
  localDay,
} from './life-records.mjs';

const ROLE_ID = /^[A-Za-z0-9_-]{1,100}$/u;
const TODAY_LIMIT = 12;

const PERIODS = Object.freeze([
  {until: 5, id: 'night', label: '深夜'},
  {until: 9, id: 'morning', label: '早上'},
  {until: 12, id: 'forenoon', label: '上午'},
  {until: 14, id: 'noon', label: '中午'},
  {until: 18, id: 'afternoon', label: '下午'},
  {until: 23, id: 'evening', label: '晚上'},
  {until: 24, id: 'night', label: '深夜'},
]);

const badArguments = () => Object.assign(Error('请选择要查看今天的伙伴。'), {code: 'LIFE_TODAY_ARGUMENTS'});

export function dayPeriod(at) {
  const hour = new Date(at + SHANGHAI).getUTCHours();
  const {id, label} = PERIODS.find(period => hour < period.until);
  return {id, label, hour};
}

function validArgs(args) {
  return (
    !!args &&
    typeof args === 'object' &&
    !Array.isArray(args) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(args)) &&
    Reflect.ownKeys(args).length === 1 &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(args, 'roleId') ?? {}, 'value') &&
    typeof args.roleId === 'string' &&
    ROLE_ID.test(args.roleId)
  );
}

function awayVisit(homeAway, roleId) {
  try {
    const active = homeAway?.status()?.active;
    if (!active || active.roleId !== roleId) return null;
    const {id, startedAt, days} = active;
    if (typeof id !== 'string' || typeof startedAt !== 'string' || !Number.isSafeInteger(days)) return null;
    return {id, startedAt, days};
  } catch {
    return null;
  }
}

const unknownWhereabouts = () => ({
  place: null,
  placeName: null,
  room: null,
  roomName: null,
  inside: null,
  known: false,
});

/**
 * Where he is, from the same 小屋 snapshot the world reads. An outdoor place has
 * no indoor room, and an unreadable state stays unknown instead of guessing the
 * living room. While an away visit is running the stored position is stale, so
 * the caller must read `away` rather than a leftover room.
 */
function whereabouts(home, roleId, away) {
  if (away) return unknownWhereabouts();
  let state;
  try {
    state = home?.snapshot(roleId);
  } catch {
    return unknownWhereabouts();
  }
  const actor = state?.actor;
  if (!actor || typeof actor !== 'object') return unknownWhereabouts();
  const places = Array.isArray(state.places) ? state.places : [];
  const place = typeof actor.place === 'string' ? places.find(item => item?.id === actor.place) : null;
  if (!place) return unknownWhereabouts();
  const inside = place.id === 'home';
  const rooms = Array.isArray(state.rooms) ? state.rooms : [];
  const room = inside ? rooms.find(item => item?.id === actor.room) : null;
  return {
    place: place.id,
    placeName: typeof place.name === 'string' ? place.name : null,
    room: room?.id ?? null,
    roomName: room?.name ?? null,
    inside,
    known: true,
  };
}

/**
 * @param {object} studio Studio instance (reads db.now and the 小屋 snapshot).
 * @param {{records: object, homeAway?: object}} services `records` is the shared
 *   verified reader; without it there is no day to show.
 */
export function createLifeToday(studio, {records, homeAway} = {}) {
  if (typeof records?.read !== 'function') throw TypeError('今天视图需要已核对的记录读取。');
  const store = studio.db;
  return Object.freeze({
    view(args) {
      if (!validArgs(args)) throw badArguments();
      const {roleId} = args;
      const now = store.now();
      if (!isTime(now)) throw badArguments();
      const dayStart = Math.floor((now + SHANGHAI) / DAY) * DAY - SHANGHAI;
      const away = awayVisit(homeAway, roleId);
      const frame = {
        roleId,
        date: localDay(now),
        period: dayPeriod(now),
        whereabouts: whereabouts(studio.home, roleId, away),
        away,
      };
      try {
        // 多读一条才能可靠判断是否超出上限，避免把“恰好 12 条”误标成截断。
        const {items} = records.read({roleId, start: dayStart, end: now + 1, now, limit: TODAY_LIMIT + 1});
        const truncated = items.length > TODAY_LIMIT;
        const shown = items.slice(0, TODAY_LIMIT);
        return {...frame, items: shown, truncated, empty: shown.length === 0, reason: null};
      } catch (error) {
        const reason = knownFailure(error) ?? {
          code: LIFE_VIEW_FAILURES.unverified,
          message: LIFE_VIEW_MESSAGES[LIFE_VIEW_FAILURES.unverified],
        };
        return {...frame, items: [], truncated: false, empty: true, reason};
      }
    },
  });
}
