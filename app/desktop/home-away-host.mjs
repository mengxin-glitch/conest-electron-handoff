import {createHomeAway} from '../core/home-away.mjs';

const methods = new Map([
  ['home.away.status', 'status'],
  ['home.away.leave', 'leave'],
  ['home.away.return', 'returnHome'],
  ['home.away.read', 'read'],
]);

export const isHomeAwayCommand = action => methods.has(action);

export function mountHomeAway(
  studio,
  integration,
  {power, clock = {}, period = 30000, readingChoices = false, shortReading = false} = {}
) {
  const domain = createHomeAway(studio, {...clock, readingChoices, shortReading, roomFor: () => integration.view()});
  let closed = false,
    suspended = false,
    error = false;
  const unavailable = () =>
    Object.assign(Error('小屋日常暂时停用，请检查当前资料和时间。'), {code: 'HOME_AWAY_UNAVAILABLE'});
  const tick = (announce = true) => {
    if (closed || suspended || studio.closed) return false;
    let changed;
    try {
      changed = domain.tick() || error;
      error = false;
    } catch {
      changed = !error;
      error = true;
    }
    if (changed && announce) studio.update();
    return changed;
  };
  const status = () => {
    if (closed || studio.closed) return null;
    try {
      const current = domain.status();
      return error ? {...current, canLeave: false, warning: current.warning || unavailable().message} : current;
    } catch {
      return {
        revision: 0,
        active: null,
        recent: [],
        paused: true,
        clockIssue: false,
        canLeave: false,
        roleName: null,
        warning: unavailable().message,
      };
    }
  };
  const recentActivity = (current = status()) => {
    if (suspended || error) return null;
    if (!current?.active || current.paused || current.clockIssue) return null;
    const latest = domain.read({visitId: current.active.id})?.events.at(-1);
    if (!latest) return null;
    const {title, room, at, source} = latest;
    return {roleId: current.active.roleId, title, room, at, source};
  };
  // Timers never stand in for a clock: the domain checks elapsed time and stamps provenance.
  const suspend = () => {
    suspended = true;
    domain.interrupt();
  };
  const resume = () => {
    suspended = false;
    domain.interrupt();
    tick();
  };
  const beforeScope = () => tick(false);
  const afterScope = () => tick(false); // The originating action already emits the UI update.
  power?.on('suspend', suspend);
  power?.on('resume', resume);
  studio.on('scope:before-change', beforeScope);
  studio.on('scope:changed', afterScope);
  const observeSafe = () => {
    if (studio.db.setting('safe.mode', null)?.active) domain.fence();
  };
  studio.on('change', observeSafe);
  const timer = setInterval(tick, period);
  timer.unref();
  tick(false);

  return Object.freeze({
    status,
    recentActivity,
    tick,
    invoke(action, args) {
      const method = methods.get(action);
      if (closed || suspended || !method) throw unavailable();
      if (method === 'status') {
        if (Reflect.ownKeys(args).length) throw Error('小屋日常状态不接受参数。');
        return status();
      }
      if (method === 'read') return domain.read(args);
      const before = status()?.revision;
      const current = domain[method](args);
      if (current.revision !== before) {
        if (method === 'leave') tick(false);
        studio.update();
        return status();
      }
      return current;
    },
    close() {
      if (closed) return;
      // A clean exit records only this last observed window. It does not end the trip.
      tick(false);
      closed = true;
      clearInterval(timer);
      power?.off('suspend', suspend);
      power?.off('resume', resume);
      studio.off('scope:before-change', beforeScope);
      studio.off('scope:changed', afterScope);
      studio.off('change', observeSafe);
    },
  });
}
