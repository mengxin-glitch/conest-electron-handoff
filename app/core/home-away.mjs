import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {assertExecutionLock} from './executor-lock.mjs';
import {transaction} from './role-models.mjs';
import {isPrivateCandidate} from './offline-environment.mjs';
import {
  activitySeed,
  addReadingChoices,
  advanceBook,
  AFTERNOON_READING,
  BOOK,
  BOOK_PAGES,
  DAY,
  describeChoice,
  ISO,
  isReadingSlot,
  isShortReading,
  latestReadingChoice,
  matchesReadingChoice,
  previousBook,
  SHANGHAI,
  SHORT_READING,
  slotKey,
  slotOffset,
  SLOTS,
  startingBook,
  validReadingDate,
} from './home-away-reading.mjs';

const KEY = 'home.away.v1';
const WINDOW = 14 * DAY;
const RECENT_LIMIT = 5;
const MAX_BYTES = 48 * 1024;
const LIVE_GAP = 45_000; // A 30-second heartbeat, with limited scheduling jitter.
const LIVE_DRIFT = 2_000;
const MAX_WALL = Date.UTC(9999, 11, 31) - DAY;
export const HOME_AWAY_ROOMS = Object.freeze(['厨房', '客厅', '走廊', '女儿房', '主卧', '门廊', '浴室']);
const DEFAULT_ROOM = '客厅';
const count = n => Number.isSafeInteger(n) && n >= 0;
const wallTime = n => count(n) && n <= MAX_WALL;
const boundedText = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
const identifier = value => boundedText(value, 160) && !/[\s\x00-\x1f\x7f]/u.test(value);
const visitUUID = value =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const keys = (value, fields) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
const error = (code, message) => Object.assign(new Error(message), {code});
const stateError = () => error('HOME_AWAY_STATE', '离家日常的存档格式有异常，原记录已保留。');
const empty = () => ({format: 1, revision: 0, active: null, recent: []});
const visitFields = [
  'id',
  'roleId',
  'roleName',
  'sceneId',
  'room',
  'startedAt',
  'cursor',
  'endedAt',
  'hadClockIssue',
  'gate',
  'paused',
  'events',
];
const continuingVisitFields = [...visitFields, 'startPage'];
const choiceVisitFields = [...continuingVisitFields, 'reading'];

function validReadingStart(visit) {
  const {reading, startPage, startedAt} = visit;
  const priorReading = at => wallTime(at) && at <= startedAt && validReadingDate(reading.version, at);
  return (
    keys(reading, ['version', 'lastReadAt', 'putAwayAt']) &&
    [AFTERNOON_READING, SHORT_READING].includes(reading.version) &&
    (reading.lastReadAt === null || (startPage > 0 && priorReading(reading.lastReadAt))) &&
    (reading.putAwayAt === null ||
      (startPage === BOOK_PAGES &&
        wallTime(reading.putAwayAt) &&
        reading.putAwayAt <= startedAt &&
        slotOffset(reading.putAwayAt) === SLOTS[1] &&
        (reading.lastReadAt === null || reading.putAwayAt > reading.lastReadAt)))
  );
}

function validGate(gate) {
  return gate === null || (Array.isArray(gate) && gate.length === 4 && gate.every(count) && gate[0] > 0);
}

function validVisitEvents(visit, withChoice) {
  if (
    !Array.isArray(visit.events) ||
    visit.events.length > 14 * SLOTS.length + Number(visit.reading?.version === SHORT_READING)
  )
    return false;
  const book = withChoice ? startingBook(visit) : null;
  let lastSlot = visit.startedAt;
  let lastFill = visit.startedAt;
  const through = Math.min(visit.cursor, visit.startedAt + WINDOW);
  return visit.events.every(event => {
    if (!event || !wallTime(event.at)) return false;
    const short = isShortReading(visit, event.at);
    const chooses = withChoice && isReadingSlot(visit, event.at);
    if (
      !keys(event, chooses ? ['at', 'filledAt', 'source', 'choice'] : ['at', 'filledAt', 'source']) ||
      event.at <= lastSlot ||
      event.at > through ||
      !(short ? lastSlot === visit.startedAt : SLOTS.includes(slotOffset(event.at))) ||
      !wallTime(event.filledAt) ||
      event.filledAt < event.at ||
      event.filledAt < lastFill ||
      event.filledAt > visit.cursor ||
      (event.source !== 'catchup' && (event.source !== 'live' || event.filledAt - event.at > LIVE_GAP))
    )
      return false;
    if (chooses && !matchesReadingChoice(visit, book, event)) return false;
    lastSlot = event.at;
    lastFill = event.filledAt;
    return true;
  });
}

function validVisit(visit, completed) {
  const withChoice = keys(visit, choiceVisitFields);
  const withPage = withChoice || keys(visit, continuingVisitFields);
  const shape = withPage ? count(visit.startPage) && visit.startPage <= BOOK_PAGES : keys(visit, visitFields);
  if (
    !shape ||
    !visitUUID(visit.id) ||
    !identifier(visit.roleId) ||
    !identifier(visit.sceneId) ||
    !boundedText(visit.roleName, 60) ||
    !visit.roleName.trim() ||
    !HOME_AWAY_ROOMS.includes(visit.room) ||
    !wallTime(visit.startedAt) ||
    !wallTime(visit.cursor) ||
    visit.cursor < visit.startedAt ||
    visit.endedAt !== (completed ? visit.cursor : null) ||
    typeof visit.hadClockIssue !== 'boolean' ||
    !validGate(visit.gate) ||
    typeof visit.paused !== 'boolean' ||
    (visit.gate === null && !visit.paused) ||
    (withChoice && !validReadingStart(visit))
  )
    return false;
  return validVisitEvents(visit, withChoice);
}

function load(db) {
  const row = db
    .prepare('SELECT CASE WHEN length(CAST(value AS BLOB)) <= ? THEN value END AS value FROM settings WHERE key=?')
    .get(MAX_BYTES, KEY);
  if (!row) return empty();
  if (typeof row.value !== 'string') return null;
  let state;
  try {
    state = JSON.parse(row.value);
  } catch {
    return null;
  }
  if (
    !keys(state, ['format', 'revision', 'active', 'recent']) ||
    state.format !== 1 ||
    !count(state.revision) ||
    state.revision >= Number.MAX_SAFE_INTEGER ||
    !Array.isArray(state.recent) ||
    state.revision % 2 !== Number(state.active !== null) ||
    state.recent.length !== Math.min(RECENT_LIMIT, Math.floor(state.revision / 2)) ||
    (state.active !== null && !validVisit(state.active, false))
  )
    return null;
  const ids = new Set(state.active ? [state.active.id] : []);
  let newerStart = state.active?.startedAt ?? Infinity;
  for (const visit of state.recent) {
    if (!validVisit(visit, true) || ids.has(visit.id) || visit.endedAt > newerStart) return null;
    ids.add(visit.id);
    newerStart = visit.startedAt;
  }
  return state;
}

function save(db, state) {
  const value = JSON.stringify(state);
  if (Buffer.byteLength(value) > MAX_BYTES) throw stateError();
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
    KEY,
    value
  );
}

function summary(visit) {
  const {id, roleId, roleName, startedAt, endedAt, cursor, events, hadClockIssue} = visit;
  const liveCount = events.filter(event => event.source === 'live').length;
  const elapsed = cursor - startedAt;
  const view = {
    id,
    roleId,
    roleName,
    startedAt: ISO(startedAt),
    endedAt: endedAt === null ? null : ISO(endedAt),
    days: Math.floor(elapsed / DAY),
    elapsedMinutes: Math.floor(elapsed / 60_000),
    liveCount,
    catchupCount: events.length - liveCount,
    truncated: elapsed > WINDOW,
    hadClockIssue,
  };
  if (visit.reading) view.latestChoice = latestReadingChoice(visit);
  return view;
}

// Unmarked visits retain their original projection, including variant text and
// legacy page progression. Future rules must use a separate version.
const tea = [
  '烧了一壶水，泡好茶，把茶杯放到窗边。',
  '给自己泡了杯淡茶，等热气散一点再喝。',
  '温过茶杯，泡了一小壶茶，把茶叶罐收回原处。',
];
const evening = [
  {room: '客厅', title: '晚间收拾', text: '把桌上的杯垫摆齐，留了一盏小灯。'},
  {room: '女儿房', title: '晚间休息', text: '拍平枕头，把灯调暗，歇了一会儿。'},
  {room: '厨房', title: '晚间收拾', text: '把茶杯洗净放回架上，顺手擦干了台面。'},
];

function describeReading(room, choice, short) {
  const {action, reason, pageBefore, pageAfter} = choice;
  switch (action) {
    case 'read':
      return {
        room,
        title: short ? `读了几页《${BOOK}》` : `午后${pageBefore ? '接着读' : '开始读'}《${BOOK}》`,
        text: `${reason}。从第 ${pageBefore + 1} 页读到第 ${pageAfter} 页，夹好书签。`,
      };
    case 'defer':
      return {room, title: '午后暂缓阅读', text: `${reason}。书签仍留在第 ${pageAfter} 页。`};
    case 'put-away':
      return {room, title: `午后收起《${BOOK}》`, text: `${reason}。把书收回书架，保留最后一页的书签。`};
    case 'rest':
      return {room, title: '午后休息', text: `${reason}。`};
  }
}

function detail(visit) {
  const book = startingBook(visit);
  const events = visit.events.map(event => {
    const {at, filledAt, source} = event;
    const slot = slotKey(at);
    const id = `${visit.id}:${slot}`;
    const seed = activitySeed(id);
    let activity, choice;
    const short = isShortReading(visit, at);
    switch (short ? SLOTS[1] : slotOffset(at)) {
      case SLOTS[0]:
        activity = {room: '厨房', title: '早间泡茶', text: tea[seed % tea.length]};
        break;
      case SLOTS[1]: {
        const room = ['客厅', '女儿房', '门廊'].includes(visit.room) ? visit.room : seed % 2 ? '客厅' : '女儿房';
        if (visit.reading) {
          choice = describeChoice(book, event, seed);
          activity = describeReading(room, choice, short);
        } else if (book.page === BOOK_PAGES) {
          activity = {room, title: `午后翻看《${BOOK}》`, text: `翻了翻已经读完的《${BOOK}》，合上书，歇了一会儿。`};
        } else {
          const first = book.page + 1;
          advanceBook(book, event, seed);
          activity = {
            room,
            title: `午后读《${BOOK}》`,
            text: `把小屋里的《${BOOK}》翻到第 ${first} 页，读到第 ${book.page} 页，把书签夹了进去。`,
          };
        }
        break;
      }
      default:
        activity = evening.find(entry => entry.room === visit.room) ?? evening[seed % evening.length];
    }
    return {id, slot, at: ISO(at), filledAt: ISO(filledAt), ...activity, source, ...(choice ? {choice} : {})};
  });
  const {page, putAwayAt} = book;
  const bookmark =
    page === 0
      ? null
      : {
          title: BOOK,
          page,
          text:
            putAwayAt !== null
              ? `《${BOOK}》已经收好，书签还留在第 ${page} 页。`
              : page === BOOK_PAGES
                ? `《${BOOK}》读到了最后一页，书签夹在第 ${page} 页。`
                : `《${BOOK}》的书签夹在第 ${page} 页。`,
        };
  return {...summary(visit), events, bookmark};
}

export function readCompletedHomeVisits(db, belongs, limit = 1) {
  const recent = load(db.db ?? db)?.recent ?? [];
  return recent.filter(belongs).slice(0, limit).map(detail);
}

// This reader also serves recovery copies and only exposes completed visits.
export function readHomeAwayArchive(db, belongs = () => true) {
  const recent = load(db.db ?? db)?.recent ?? [];
  const latest = recent.find(belongs);
  return {recent: recent.map(summary), latest: latest ? detail(latest) : null};
}

function slotsAfter(visit, wall, source) {
  const through = Math.min(wall, visit.startedAt + WINDOW);
  if (through <= visit.cursor) return [];
  const events = [];
  let day = Math.floor((visit.cursor + SHANGHAI) / DAY) * DAY - SHANGHAI;
  for (; day <= through; day += DAY) {
    for (const offset of SLOTS) {
      const at = day + offset;
      if (at > visit.cursor && at <= through) events.push({at, filledAt: wall, source});
    }
  }
  return events;
}

const sameGate = (a, b) => a === b || (a !== null && b !== null && a.every((epoch, index) => epoch === b[index]));

function consecutiveTick(previous, visit, gate, wall, mono) {
  if (previous?.id !== visit.id || previous.wall !== visit.cursor || !sameGate(previous.gate, gate)) return false;
  const elapsed = wall - previous.wall;
  const monotonicElapsed = mono - previous.mono;
  return (
    elapsed > 0 &&
    monotonicElapsed > 0 &&
    elapsed <= LIVE_GAP &&
    monotonicElapsed <= LIVE_GAP &&
    Math.abs(elapsed - monotonicElapsed) <= LIVE_DRIFT
  );
}

function settle(visit, context, wall, source, continuouslyObserved = false) {
  const {gate, paused} = context;
  const stable = !paused && !visit.paused && sameGate(visit.gate, gate);
  const clockIssue = wall === null || wall < visit.cursor;
  const hadClockIssue = visit.hadClockIssue || clockIssue;
  const cursor = clockIssue ? visit.cursor : wall;
  if (
    cursor === visit.cursor &&
    hadClockIssue === visit.hadClockIssue &&
    paused === visit.paused &&
    sameGate(visit.gate, gate)
  )
    return visit;
  // Epoch changes fence the interval even if both toggles happened between
  // ticks. The hosts bracket each toggle, so usually only its boundary is lost.
  const added =
    stable && !clockIssue
      ? addReadingChoices(visit, slotsAfter(visit, cursor, source), cursor, source, continuouslyObserved)
      : [];
  const events = added.length ? [...visit.events, ...added] : visit.events;
  return {...visit, cursor, hadClockIssue, gate, paused, events};
}

// Only the trusted host selects the rule for a new visit. Reopening a visit
// continues its saved rule, even if the next host has a different default.
export function createHomeAway(
  studio,
  {
    roomFor = () => null,
    now = () => studio.db.now(),
    monotonic = () => performance.now(),
    readingChoices = false,
    shortReading = false,
  } = {}
) {
  const store = studio.db;
  const db = store.db;
  let previousTick = null;
  let observedVisit = null;
  const readWall = () => {
    const value = now();
    return wallTime(value) ? value : null;
  };
  const readMono = () => {
    const value = monotonic();
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const isolated = () =>
    !!(store.recoveryStatus()?.isolated || (store.setting('offline.profile', null) && !isPrivateCandidate(store)));
  const readOnly = () => store.setting('safe.mode', null)?.active === true;
  // Do not recreate activity in the protected interval when the user exits it.
  let resumeNeedsFence = readOnly();
  const own = () => {
    if (studio.closed) throw error('HOME_AWAY_CLOSED', '程序正在退出。');
    assertExecutionLock(store.executionLock, store.directory);
    if (db.isTransaction) throw error('HOME_AWAY_BUSY', '正在提交其他资料，请稍后再试。');
  };

  function context(state) {
    if (studio.closed) return {binding: null, isolated: true, paused: true, gate: null};
    const profile = isolated();
    const home = studio.family.record();
    const roleId = home?.members.find(member => member.key === 'fish')?.id;
    const sceneId = home?.model;
    const bound =
      identifier(roleId) && identifier(sceneId) && sceneId !== home.preview
        ? db
            .prepare(
              `
      SELECT r.name, s.version, s.state FROM roles r
      JOIN scenes s ON s.id=? AND s.kind='family'
      JOIN group_spaces g ON g.scene_id=s.id AND g.channel='desktop-group'
      JOIN scene_members m ON m.scene_id=s.id AND m.principal='role:'||r.id AND m.state='active'
      WHERE r.id=? AND NOT EXISTS(SELECT 1 FROM simulation_groups x WHERE x.scene_id=s.id)
    `
            )
            .get(sceneId, roleId)
        : null;
    const binding =
      bound && boundedText(bound.name, 60) && bound.name.trim() ? {roleId, roleName: bound.name, sceneId} : null;
    const matched = binding && (!state?.active || (state.active.roleId === roleId && state.active.sceneId === sceneId));
    const platform = store.runtime.control('platform', 'all');
    const role = matched ? store.runtime.control('role', roleId) : null;
    const scene = matched ? store.runtime.control('scene', sceneId) : null;
    const gate = matched ? [bound.version, platform.epoch, role.epoch, scene.epoch] : null;
    const barred =
      profile ||
      readOnly() ||
      (matched && (store.turnOrderStatus().externalBlocked || store.withdrawals.status({refresh: false}).blocked));
    const paused = !!(
      barred ||
      platform.paused ||
      role?.paused ||
      scene?.paused ||
      (matched && (bound.state !== 'active' || !validGate(gate))) ||
      (state?.active && !matched)
    );
    return {binding, isolated: profile, paused, gate: validGate(gate) ? gate : null};
  }

  function show(state, policy, wall) {
    const active = policy.isolated ? null : state?.active;
    const watermark = active?.cursor ?? state?.recent[0]?.endedAt;
    const clockIssue = !policy.isolated && (wall === null || (watermark !== undefined && wall < watermark));
    const available = !!(state && policy.binding && !policy.isolated);
    const warning = !state
      ? stateError().message
      : policy.isolated
        ? '这份资料只保留已结束的离家片段。'
        : !policy.binding
          ? '请先在小屋确认小鲸鱼的家庭席位。'
          : null;
    return {
      revision: state?.revision ?? 0,
      active: active ? summary(active) : null,
      recent: state?.recent.map(summary) ?? [],
      paused: !state || policy.paused,
      clockIssue,
      canLeave: available && !policy.paused && !active && !clockIssue,
      roleName: policy.binding?.roleName ?? null,
      available,
      warning,
    };
  }

  function status() {
    const state = studio.closed ? empty() : load(db);
    return show(state, context(state), readWall());
  }

  let lastVisible = JSON.stringify(status());
  function announce(view) {
    const signature = JSON.stringify(view);
    const changed = signature !== lastVisible;
    lastVisible = signature;
    return changed;
  }

  function request(input, key, allowed) {
    if (!keys(input, [key]) || !allowed(input[key]))
      throw error('HOME_AWAY_ARGUMENTS', '离家日常请求参数无效，请刷新后重试。');
    return input[key];
  }

  function mutate(op) {
    own();
    store.assertWritable('推进离家日常');
    const result = transaction(db, () => {
      const state = load(db);
      if (!state) throw stateError();
      const wall = readWall();
      const policy = context(state);
      const next = op(state, policy, wall);
      if (!next) return {changed: false, view: show(state, policy, wall)};
      save(db, next);
      return {changed: true, view: show(next, context(next), wall)};
    });
    if (result.changed) {
      previousTick = null;
      observedVisit = result.view.active?.id ?? null;
      resumeNeedsFence = false;
      announce(result.view);
    }
    return result.view;
  }

  function leave(input) {
    const revision = request(input, 'expectedRevision', count);
    return mutate((state, policy, wall) => {
      if (state.active || revision !== state.revision) return null;
      if (policy.isolated) throw error('HOME_AWAY_PROFILE', '请在普通共栖资料中开启离家日常。');
      if (!policy.binding) throw error('HOME_AWAY_BINDING', '请先在小屋确认小鲸鱼的家庭席位。');
      if (policy.paused) throw error('HOME_AWAY_PAUSED', '小屋日常已暂停，请检查当前运行范围。');
      if (wall === null || wall < (state.recent[0]?.endedAt ?? 0))
        throw error('HOME_AWAY_CLOCK', '本机时钟有异常，请校准后再开启离家日常。');
      if (state.revision > Number.MAX_SAFE_INTEGER - 2) throw stateError();
      const {roleId, sceneId} = policy.binding;
      const book = previousBook(state.recent, roleId, sceneId);
      const hasShortBookmark = book.lastReadAt !== null && !validReadingDate(AFTERNOON_READING, book.lastReadAt);
      const version = shortReading || hasShortBookmark ? SHORT_READING : AFTERNOON_READING;
      const reading =
        readingChoices || shortReading ? {version, lastReadAt: book.lastReadAt, putAwayAt: book.putAwayAt} : null;
      // The host may relay the location or the original IntegrationState.view().
      const snapshot = roomFor(roleId);
      const location =
        typeof snapshot === 'string'
          ? snapshot
          : Array.isArray(snapshot?.residents)
            ? snapshot.residents.find(resident => resident?.roleId === roleId)?.location
            : null;
      const active = {
        id: randomUUID(),
        ...policy.binding,
        room: HOME_AWAY_ROOMS.includes(location) ? location : DEFAULT_ROOM,
        startedAt: wall,
        cursor: wall,
        endedAt: null,
        hadClockIssue: false,
        gate: policy.gate,
        paused: false,
        startPage: book.page,
        ...(reading ? {reading} : {}),
        events: [],
      };
      return {...state, revision: state.revision + 1, active};
    });
  }

  function returnHome(input) {
    const id = request(input, 'visitId', identifier);
    return mutate((state, policy, wall) => {
      if (state.active?.id !== id) return null;
      if (policy.isolated) throw error('HOME_AWAY_PROFILE', '这份资料只保留已结束的离家片段。');
      // A return action is not a heartbeat. Any slot this call settles is a supplement.
      const visit = settle(resumeNeedsFence ? {...state.active, paused: true} : state.active, policy, wall, 'catchup');
      return {
        ...state,
        revision: state.revision + 1,
        active: null,
        recent: [{...visit, endedAt: visit.cursor}, ...state.recent].slice(0, RECENT_LIMIT),
      };
    });
  }

  function read(input) {
    const id = request(input, 'visitId', identifier);
    if (studio.closed) return null;
    const state = load(db);
    const visit = state?.active?.id === id && !isolated() ? state.active : state?.recent.find(entry => entry.id === id);
    return visit ? detail(visit) : null;
  }

  function tick() {
    if (studio.closed || db.isTransaction) {
      interrupt();
      return false;
    }
    const wall = readWall();
    const state = load(db);
    if (!state?.active || isolated() || readOnly()) {
      interrupt();
      if (readOnly()) resumeNeedsFence = true;
      return announce(show(state, context(state), wall));
    }
    own();
    const mono = readMono();
    const {nextTick, view, stillObserved} = transaction(db, () => {
      const current = load(db);
      const policy = context(current);
      const visit = current?.active;
      if (!visit || policy.isolated) return {nextTick: null, view: show(current, policy, wall)};
      const running = !policy.paused && wall !== null && wall >= visit.cursor && mono !== null;
      const source = running && consecutiveTick(previousTick, visit, policy.gate, wall, mono) ? 'live' : 'catchup';
      const stillObserved =
        running &&
        observedVisit === visit.id &&
        sameGate(visit.gate, policy.gate) &&
        (!previousTick || source === 'live' || previousTick.wall === wall);
      const active = settle(resumeNeedsFence ? {...visit, paused: true} : visit, policy, wall, source, stillObserved);
      const updated = active === visit ? current : {...current, active};
      if (updated !== current) save(db, updated);
      return {
        nextTick: running ? {id: visit.id, wall, mono, gate: policy.gate} : null,
        view: show(updated, policy, wall),
        stillObserved,
      };
    });
    resumeNeedsFence = false;
    previousTick = nextTick;
    if (!stillObserved) observedVisit = null;
    return announce(view);
  }

  // An OS suspend/resume notice interrupts only the local execution evidence.
  const interrupt = () => {
    previousTick = null;
    observedVisit = null;
  };
  const fence = () => {
    resumeNeedsFence = true;
    interrupt();
  };
  return Object.freeze({status, leave, returnHome, read, tick, interrupt, fence});
}
