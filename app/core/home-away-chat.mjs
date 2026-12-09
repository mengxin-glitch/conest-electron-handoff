import {HOME_AWAY_ROOMS, readCompletedHomeVisits} from './home-away.mjs';
import {DAY, SHANGHAI} from './home-away-reading.mjs';
import {HOME_AWAY_ORIGIN} from './memory-policy.mjs';
import {acknowledgeTiredness, quietPresence} from './quiet-reply.mjs';
import {prepareRead} from './read-statement.mjs';

export const HOME_AWAY_UNAVAILABLE = '这段小屋活动没有可核对的记录。';
const owner = 'human:local-owner';
const returnGreeting = /^(?:我)?(?:回来(?:了|啦|咯)?|到家(?:了|啦))[\s，,。！!]*/u;
const speaker = /^你[\s，,]*/u;
const aboutAway = /^(?:趁|在)?我(?:出门|出去|不在(?:家)?|离开)(?:的时候|的那段时间|那会儿|期间|时)?[\s，,]*/u;
const activityTime = /^(?:(?<today>今天|今儿)|刚(?:才|刚)?|那会儿)[\s，,]*/u;
const roomNames = HOME_AWAY_ROOMS.join('|');
const activityPlace = `(?:小屋(?:里|中)?(?:的(?<houseRoom>${roomNames}))?|家里|(?<room>${roomNames})(?:里|中)?)`;
const activityVerb = '(?:干[嘛吗]|(?:干|做|忙)了?(?:点儿?|些)?(?:什么|啥))';
// “有没有” can appear on either side of the location.
const askActivity = new RegExp(
  `^(?:都)?(?:有没有|有没)?(?:在${activityPlace}[\\s，,]*)?(?:都)?(?:有没有|有没)?在?${activityVerb}了?(?:呢|呀|啊|吗)?$`,
  'u'
);
const askProgress =
  /^(?:(?:那|所以)[,\s，]*)?(?:你)?(?:刚才|刚刚)?(?:那本书|这本书|《窗边小事》|书)?(?:读到|看到|翻到)(?:第)?(?:几|哪一?)页(?:了|呢|呀)?$|^(?:小屋的)?书签(?:夹|留|放)?(?:在)?(?:第)?(?:几|哪一?)页(?:了|呢|呀)?$/u;
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function readHomeQuestion(query) {
  const question = query
    .trim()
    .normalize('NFKC')
    .replace(/[？?。！!.]+$/u, '')
    .trimEnd();
  const afterGreeting = question.replace(returnGreeting, '');
  const addressed = afterGreeting.replace(speaker, '');
  const afterAway = addressed.replace(aboutAway, '');
  const body = afterAway.replace(speaker, '');
  const asksAboutVisit = afterGreeting !== question || afterAway !== addressed;
  if (askProgress.test(body)) {
    return {kind: asksAboutVisit || /小屋的|《窗边小事》/u.test(body) ? 'progress' : 'followup'};
  }
  const when = activityTime.exec(body);
  if (!asksAboutVisit && !when) return null;
  const activity = askActivity.exec(body.slice(when?.[0].length ?? 0).replace(speaker, ''));
  if (!activity) return null;
  return {kind: when?.groups.today ? 'today' : 'activity', room: activity.groups.room ?? activity.groups.houseRoom};
}

function readHomeRequest(query) {
  const direct = readHomeQuestion(query);
  if (direct) return direct;
  const parts = query.split(/(?<=[。！？!?])|\r?\n/u);
  const questions = parts.flatMap((part, index) => {
    if (!/[？?]\s*$/u.test(part)) return [];
    const question = readHomeQuestion(part);
    return question && ['activity', 'today'].includes(question.kind) ? [{question, index}] : [];
  });
  if (questions.length !== 1) return null;
  const [{question, index}] = questions;
  const remaining = parts
    .filter((_, partIndex) => partIndex !== index)
    .map(part => part.trim())
    .filter(Boolean);
  const acknowledgment = quietPresence(remaining.join('\n'));
  if (acknowledgment) return {...question, acknowledgment};
  const feeling = remaining.length ? acknowledgeTiredness(remaining[0]) : null;
  const other = feeling ? remaining.slice(1) : remaining;
  if (!other.length) return {...question, acknowledgment: feeling};
  const additionalQuestion = other.length === 1 && /[？?]$/u.test(other[0]) ? other[0] : null;
  return {...question, contextual: true, acknowledgment: feeling, additionalQuestion};
}

function boundToOwner(scope) {
  return (
    scope.verifiedAudience &&
    scope.sceneState === 'active' &&
    scope.scene.kind === 'private' &&
    scope.worldId === null &&
    scope.conversation.channel === 'desktop' &&
    scope.conversation.room === 'desktop' &&
    scope.route.owner === owner &&
    scope.activeMembers.length === 2 &&
    scope.activeMembers.includes(owner) &&
    scope.activeMembers.includes('role:' + scope.roleId)
  );
}

function recordedLine(event) {
  const origin = event.source === 'live' ? '运行时记录' : '按时间补记';
  return `${event.slot.replace('T', ' ')} · ${event.room} · ${origin}\n${event.title}\n${event.text}`;
}

function activityReply(event) {
  const when = time.format(new Date(event.at));
  return event.source === 'live'
    ? `${when}，我在小屋的${event.room}。${event.text}`
    : `小屋按时间补记了${when}的活动，地点是${event.room}。${event.text}`;
}

function bookmarkReply({title, page}, source) {
  const answer = `《${title}》的书签夹在第 ${page} 页。`;
  return source === 'live' ? answer : `按小屋的补记，${answer}`;
}

function bookmarkEvent(visit) {
  if (!visit.bookmark) return null;
  return visit.events.findLast(
    event =>
      (event.choice || event.title.includes(`《${visit.bookmark.title}》`)) &&
      event.text.includes(`第 ${visit.bookmark.page} 页`)
  );
}

function canonicalEvents(visit) {
  const latest = visit.events.at(-1);
  if (!latest) return [];
  const reading = bookmarkEvent(visit);
  return reading && latest !== reading ? [reading, latest] : [latest];
}

function rememberVisit(store, scope, visit) {
  const {db, memory, withdrawals} = store;
  // The visit keeps its source identity even when an older library is restored.
  const stableId = visit.id;
  const eventId = 'away:' + stableId;
  const content = canonicalEvents(visit).map(recordedLine).join('\n\n');
  return memory.withdrawalRead(() => {
    const row = prepareRead(db, 'SELECT role_id,conversation_id,ref_id,status FROM content_sources WHERE id=?').get(
      stableId
    );
    try {
      withdrawals?.assertUsable('source', stableId);
    } catch (error) {
      if (error?.code === 'CONTENT_WITHDRAWN') return null;
      throw error;
    }
    if (
      row &&
      (row.role_id !== scope.roleId ||
        row.conversation_id !== scope.conversation.id ||
        row.ref_id !== eventId ||
        row.status !== 'active')
    )
      return null;
    const {sourceId, memoryId} = memory.saveHomeEvent({
      roleId: scope.roleId,
      eventId,
      sourceId: stableId,
      eventType: 'away.visit',
      origin: HOME_AWAY_ORIGIN,
      content,
      at: Date.parse(visit.events.at(-1).at),
    });
    return memoryId && sourceId === stableId ? {memoryId, content} : null;
  });
}

function todayActivity(store, scope, visits, wall, {progress, room}) {
  const start = Math.floor((wall + SHANGHAI) / DAY) * DAY - SHANGHAI;
  const inScope = event => {
    const at = Date.parse(event.at);
    return at >= start && at <= wall && (!room || event.room === room);
  };
  const unavailable = progress ? HOME_AWAY_UNAVAILABLE : '今天还没有可核对的小屋活动记录。';
  const entries = [];
  for (const visit of visits) {
    if (visit.hadClockIssue || Date.parse(visit.endedAt) > wall) continue;
    const reading = bookmarkEvent(visit);
    const events = (progress ? [reading].filter(Boolean) : canonicalEvents(visit)).filter(inScope);
    if (!events.length) continue;
    const saved = rememberVisit(store, scope, visit);
    if (saved) {
      const answer = progress ? bookmarkReply(visit.bookmark, reading.source) : events.map(activityReply).join('\n');
      entries.push({...saved, answer});
    }
    if (progress) break;
  }
  return {period: 'today', replies: entries.reverse(), unavailable};
}

function recentActivity(store, scope, visit, wall, {kind, room}) {
  const age = wall - Date.parse(visit.endedAt);
  const askForActivity = kind === 'activity';
  const event = askForActivity
    ? canonicalEvents(visit).findLast(entry => !room || entry.room === room)
    : bookmarkEvent(visit);
  if (!event || !(age >= 0 && age <= DAY) || visit.hadClockIssue) return {replies: []};
  const saved = rememberVisit(store, scope, visit);
  if (!saved) return {replies: []};
  const answer = askForActivity ? activityReply(event) : bookmarkReply(visit.bookmark, event.source);
  return {replies: [{...saved, answer}]};
}

function unavailableActivity(home, status) {
  if (!home.memorySyncEnabled()) return '小屋记忆同步已关闭。';
  if (!status?.available || status.clockIssue) return HOME_AWAY_UNAVAILABLE;
  if (status.paused) return '小屋日常已暂停。';
  return status.active ? '这段离家还在进行。回家后可以核对小屋活动。' : null;
}

function homeSeat(studio) {
  const family = studio.family.record();
  return family ? {roleId: family.members.find(member => member.key === 'fish')?.id, sceneId: family.model} : null;
}

export function createHomeAwayContact(studio, homeAway) {
  const {db: store} = studio;
  function readVisit(scope, visitId = null) {
    const seat = homeSeat(studio);
    if (seat?.roleId !== scope.roleId || !boundToOwner(scope) || !studio.home.memorySyncEnabled()) return null;
    const [visit] = readCompletedHomeVisits(
      store,
      row => row.roleId === seat.roleId && row.sceneId === seat.sceneId && (!visitId || row.id === visitId)
    );
    return visit?.hadClockIssue ? null : (visit ?? null);
  }
  return Object.freeze({
    supports: roleId => homeSeat(studio)?.roleId === roleId,
    latest(scope, {at, after, previousId}) {
      if (unavailableActivity(studio.home, homeAway.status())) return null;
      const visit = readVisit(scope);
      if (!visit) return null;
      const event = canonicalEvents(visit).findLast(item => item.source === 'live');
      if (!event || event.id === previousId) return null;
      const observedAt = Date.parse(event.at),
        returnedAt = Date.parse(visit.endedAt);
      if (observedAt <= after || at < returnedAt || returnedAt < at - DAY || !rememberVisit(store, scope, visit))
        return null;
      return {id: event.id, visitId: visit.id, at: observedAt, sourceId: visit.id};
    },
    read(scope, activity) {
      if (activity.sourceId !== activity.visitId) return null;
      const visit = readVisit(scope, activity.visitId);
      const event = visit && canonicalEvents(visit).find(item => item.id === activity.id && item.source === 'live');
      if (!event || Date.parse(event.at) !== activity.at) return null;
      const source = store.memory.readSourceForContext(scope.roleId, 'desktop', activity.sourceId);
      if (source.kind !== 'home_event' || !source.body.split('\n\n').includes(recordedLine(event))) return null;
      return {
        visitId: visit.id,
        title: event.title,
        room: event.room,
        text: event.text,
        at: activity.at,
        greeting: activityReply(event),
      };
    },
  });
}

export function createHomeAwayChat(studio, homeAway, {now = () => studio.db.now()} = {}) {
  return (scope, query, followsHomeActivity) => {
    const question = readHomeRequest(query);
    if (!question || !boundToOwner(scope)) return null;
    const {kind, room, contextual, acknowledgment, additionalQuestion} = question;
    const priorPeriod = kind === 'followup' ? followsHomeActivity() : null;
    if (kind === 'followup' && !priorPeriod) return null;
    const seat = homeSeat(studio);
    if (seat?.roleId !== scope.roleId) return null;
    const status = homeAway.status();
    const unavailable = unavailableActivity(studio.home, status);
    if (unavailable) return {replies: [], unavailable, contextual, acknowledgment, additionalQuestion};
    const wholeDay = kind === 'today' || priorPeriod === 'today';
    const wall = now();
    const visits = readCompletedHomeVisits(
      studio.db,
      visit => visit.roleId === scope.roleId && visit.sceneId === seat.sceneId,
      wholeDay ? status.recent.length : 1
    );
    const result = wholeDay
      ? todayActivity(studio.db, scope, visits, wall, {progress: kind === 'followup', room})
      : visits.length
        ? recentActivity(studio.db, scope, visits[0], wall, question)
        : {replies: []};
    return {...result, contextual, acknowledgment, additionalQuestion};
  };
}
