import {startCoreShare} from './core-share.mjs';

const inactive = () => ({active: false, expiresAt: null});
const closedError = () => Object.assign(Error('桌面共享已经关闭。'), {code: 'CORE_SHARE_CLOSED'});
const cancelledError = () => Object.assign(Error('这次共享已停止，请重新开启。'), {code: 'CORE_SHARE_CANCELLED'});

export function createCoreShareControl(api, {beforeOpen = () => {}} = {}) {
  let server = null,
    closed = false,
    generation = 0,
    tail = Promise.resolve();

  function assertOpening(attempt) {
    if (closed) throw closedError();
    if (attempt !== generation) throw cancelledError();
    beforeOpen();
  }

  function stopNow() {
    const previous = server;
    server = null;
    return previous?.close();
  }

  function state() {
    return server?.isOpen() ? {active: true, expiresAt: server.expiresAt} : inactive();
  }

  function open() {
    const attempt = generation;
    const pending = tail.then(async () => {
      assertOpening(attempt);
      await stopNow();
      assertOpening(attempt);
      const next = await startCoreShare(api);
      try {
        assertOpening(attempt);
      } catch (error) {
        await next.close();
        throw error;
      }
      server = next;
      return {...state(), pairing: next.pairing};
    });
    tail = pending.catch(() => {});
    return pending;
  }

  async function stop() {
    generation++;
    // Detach a live pairing synchronously and invalidate any queued open.
    // Drain both paths so a closed host leaves no transient listener alive.
    await Promise.all([stopNow(), tail]);
    return inactive();
  }

  function close() {
    closed = true;
    return stop();
  }

  return Object.freeze({state, open, stop, close});
}
