import {createLifeMemory} from './life-memory.mjs';
import {createLifeState} from './life-state.mjs';
import {createLifeDays} from './life-days.mjs';
import {createLifeRecords} from './life-records.mjs';
import {createLifeToday} from './life-today.mjs';

// Finished away visits are the only simulated entries the review may show. The
// reader stays lazy so a closed window or a stopped host never blocks a view.
const readAwayVisit = (homeAway, visitId) => homeAway.invoke('home.away.read', {visitId});

function awayVisitReader(homeAway) {
  if (!homeAway) return () => [];
  return roleId =>
    (homeAway.status()?.recent ?? [])
      .filter(visit => visit.roleId === roleId)
      .map(visit => readAwayVisit(homeAway, visit.id))
      .filter(visit => visit.endedAt && visit.roleId === roleId);
}

/** One edition-scoped host owns these services. They share the Studio database. */
export function createCoreLife(studio, homeAway) {
  const readAwayVisits = awayVisitReader(homeAway);
  const records = createLifeRecords(studio, {readAwayVisits});
  const memory = createLifeMemory(studio);
  const state = createLifeState(studio, {acceptedStory: roleId => memory.acceptedStory(roleId)});
  const days = createLifeDays(studio, {readAwayVisits, records});
  const today = createLifeToday(studio, {records, homeAway});

  // A review is derived from a committed receipt. It never affects whether the
  // original response or a return home is committed.
  const reportOnce = new Set();
  function derived(kind, action) {
    if (studio.closed) return;
    try {
      return action();
    } catch {
      if (reportOnce.has(kind)) return;
      reportOnce.add(kind);
      try {
        studio.db.log(null, 'life-review', '本机生活记录整理未完成，请在记忆书架核对。');
      } catch {
        /* Keep the authority of the transaction that already committed. */
      }
    }
  }

  return Object.freeze({
    memory,
    state,
    days,
    today,
    afterTurn: taskId => derived('turn', () => memory.onTurn(taskId)),
    afterReturn: visitId => derived('return', () => memory.onReturn(readAwayVisit(homeAway, visitId))),
  });
}

/**
 * The read-only half of the same host. Standard and daily editions mount this so
 * 「他的今天」「回顾」work without a story and without any writable life service.
 */
export function createLifeReads(studio, homeAway) {
  const readAwayVisits = awayVisitReader(homeAway);
  const records = createLifeRecords(studio, {readAwayVisits});
  return Object.freeze({
    days: createLifeDays(studio, {records}),
    today: createLifeToday(studio, {records, homeAway}),
  });
}
