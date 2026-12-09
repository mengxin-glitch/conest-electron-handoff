import {createHash} from 'node:crypto';

export const DAY = 86_400_000;
export const SHANGHAI = 8 * 3_600_000;
export const SLOTS = [8 * 60 + 30, 14 * 60 + 30, 21 * 60].map(minutes => minutes * 60_000);
export const BOOK = '窗边小事';
export const BOOK_PAGES = 120;
export const AFTERNOON_READING = 1;
export const SHORT_READING = 2;
const SHORT_DELAY = 10 * 60_000;

export const slotOffset = at => (at + SHANGHAI) % DAY;
const afternoon = at => slotOffset(at) === SLOTS[1];
const dayOf = at => Math.floor((at + SHANGHAI) / DAY);
export const ISO = at => new Date(at).toISOString();
export const slotKey = at => ISO(at + SHANGHAI).slice(0, 16);
export const activitySeed = id => createHash('sha256').update(id).digest().readUInt32BE(0);

export function isShortReading(visit, at) {
  return (
    visit.reading?.version === SHORT_READING && at === visit.startedAt + SHORT_DELAY && !SLOTS.includes(slotOffset(at))
  );
}

export const isReadingSlot = (visit, at) => afternoon(at) || isShortReading(visit, at);

export function validReadingDate(version, at) {
  return version === SHORT_READING || afternoon(at);
}

export function startingBook(visit) {
  return {
    page: visit.startPage ?? 0,
    lastReadAt: visit.reading?.lastReadAt ?? null,
    putAwayAt: visit.reading?.putAwayAt ?? null,
  };
}

function chooseReading(visit, book, at) {
  if (book.putAwayAt !== null) return 'rest';
  if (book.page === BOOK_PAGES) return 'put-away';
  const last = book.lastReadAt;
  const recentlyRead =
    visit.reading.version === SHORT_READING ? last !== null && dayOf(at) - dayOf(last) <= 1 : last === at - DAY;
  return recentlyRead ? 'defer' : 'read';
}

export function advanceBook(book, {at, choice}, seed) {
  if (choice === 'put-away') book.putAwayAt = at;
  else if ((choice === undefined || choice === 'read') && book.page < BOOK_PAGES) {
    book.page = Math.min(BOOK_PAGES, book.page + 2 + (seed % 3));
    book.lastReadAt = at;
  }
}

const readingSeed = (visit, at) => activitySeed(`${visit.id}:${slotKey(at)}`);

export function matchesReadingChoice(visit, book, event) {
  if (event.choice !== chooseReading(visit, book, event.at)) return false;
  if (isShortReading(visit, event.at) && (event.source !== 'live' || event.choice !== 'read')) return false;
  advanceBook(book, event, readingSeed(visit, event.at));
  return true;
}

function bookAfter(visit, before = Infinity) {
  const book = startingBook(visit);
  for (const event of visit.events) {
    if (event.at >= before) break;
    if (isReadingSlot(visit, event.at)) advanceBook(book, event, readingSeed(visit, event.at));
  }
  return book;
}

export function previousBook(recent, roleId, sceneId) {
  const matching = recent.filter(visit => visit.roleId === roleId && visit.sceneId === sceneId);
  if (!matching.length) return startingBook({});
  const book = bookAfter(matching[0]);
  // An old visit may carry a page without the date of the reading that set it.
  for (const visit of matching.slice(1)) {
    if (book.lastReadAt !== null && (book.page !== BOOK_PAGES || book.putAwayAt !== null)) break;
    const earlier = bookAfter(visit);
    if (earlier.page !== book.page) break;
    book.lastReadAt ??= earlier.lastReadAt;
    if (
      book.putAwayAt === null &&
      earlier.putAwayAt !== null &&
      (book.lastReadAt === null || earlier.putAwayAt > book.lastReadAt)
    )
      book.putAwayAt = earlier.putAwayAt;
  }
  return book;
}

function dueForShortReading(visit, wall, firstScheduled) {
  const at = visit.startedAt + SHORT_DELAY;
  return (
    isShortReading(visit, at) &&
    visit.events.length === 0 &&
    visit.cursor < at &&
    at <= wall &&
    (firstScheduled === undefined || at < firstScheduled)
  );
}

export function addReadingChoices(visit, events, wall, source, continuouslyObserved) {
  if (!visit.reading) return events;
  const shortDue = continuouslyObserved && source === 'live' && dueForShortReading(visit, wall, events[0]?.at);
  if (!shortDue && events.length === 0) return events;
  const book = bookAfter(visit);
  if (shortDue) {
    const at = visit.startedAt + SHORT_DELAY;
    if (chooseReading(visit, book, at) === 'read') events.unshift({at, filledAt: wall, source});
  }
  for (const event of events) {
    if (!isReadingSlot(visit, event.at)) continue;
    event.choice = chooseReading(visit, book, event.at);
    advanceBook(book, event, readingSeed(visit, event.at));
  }
  return events;
}

export function describeChoice(book, event, seed) {
  const {page: pageBefore, lastReadAt, putAwayAt} = book;
  advanceBook(book, event, seed);
  const data = (reason, basis) => ({
    action: event.choice,
    reason,
    basedOnAt: basis === null ? null : ISO(basis),
    pageBefore,
    pageAfter: book.page,
  });
  switch (event.choice) {
    case 'read':
      return pageBefore
        ? data(`书还没读完，书签留在第 ${pageBefore} 页`, lastReadAt)
        : data('书还没开始读，先翻几页', null);
    case 'defer': {
      if (dayOf(lastReadAt) === dayOf(event.at)) return data('今天已经读过，先歇一歇', lastReadAt);
      const when = afternoon(lastReadAt) ? '昨天午后' : '昨天';
      return data(`${when}已经读过，今天先歇一歇`, lastReadAt);
    }
    case 'put-away':
      return data('书已经读到最后一页，可以结束这次阅读安排', lastReadAt);
    case 'rest':
      return data('这本书已经读完收好，午后留给休息', putAwayAt);
  }
}

export function latestReadingChoice(visit) {
  const event = visit.events.findLast(event => event.choice !== undefined);
  if (!event) return null;
  const choice = describeChoice(bookAfter(visit, event.at), event, readingSeed(visit, event.at));
  return {...choice, at: ISO(event.at), filledAt: ISO(event.filledAt), source: event.source};
}
