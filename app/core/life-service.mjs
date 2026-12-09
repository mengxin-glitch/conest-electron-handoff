import {createLifeMemory} from './life-memory.mjs';
import {createLifeState} from './life-state.mjs';
import {createLifeDays} from './life-days.mjs';

/** One edition-scoped host owns these services. They share the Studio database. */
export function createCoreLife(studio, homeAway) {
  const readAwayVisit = visitId => homeAway.invoke('home.away.read', {visitId});
  const readAwayVisits = roleId =>
    (homeAway.status()?.recent ?? [])
      .filter(visit => visit.roleId === roleId)
      .map(visit => readAwayVisit(visit.id))
      .filter(visit => visit.endedAt && visit.roleId === roleId);
  const memory = createLifeMemory(studio);
  const state = createLifeState(studio, {acceptedStory: roleId => memory.acceptedStory(roleId)});
  const days = createLifeDays(studio, {readAwayVisits, lifeState: state, lifeMemory: memory});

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
    afterTurn: taskId => derived('turn', () => memory.onTurn(taskId)),
    afterReturn: visitId => derived('return', () => memory.onReturn(readAwayVisit(visitId))),
  });
}
