import {createFriendQq} from '../friend-qq.mjs';
import {normalizeAdapterHealth} from './index.mjs';

const UNCONFIGURED_DETAIL = '本机 OneBot 11（QQ）为可选接入，未配置时不影响主应用运行。';

/**
 * Standard IQqAdapter wrapping the loopback OneBot 11 connector with safe health reporting.
 */
export function createQqAdapter(studio, options = {}) {
  const {qqFactory = createFriendQq, ...qqOptions} = options || {};
  let inner = null;
  let initDetail = null;
  try {
    inner = qqFactory(studio, qqOptions);
  } catch (error) {
    initDetail = String(error?.message || UNCONFIGURED_DETAIL).slice(0, 200);
  }

  function status() {
    if (!inner) return {configured: false, connected: false, state: 'unavailable'};
    try {
      return inner.status();
    } catch {
      return {configured: false, connected: false, state: 'unavailable'};
    }
  }

  function health() {
    const current = status();
    const connected = current.state === 'connected' || current.connected === true;
    const configured = current.configured === true;
    const adapterStatus = connected ? 'available' : configured ? 'degraded' : 'unavailable';
    const detail = connected
      ? '本机 OneBot 11 已连接。'
      : configured
        ? '已配置本机 OneBot 11，当前未连接。'
        : initDetail || UNCONFIGURED_DETAIL;
    return normalizeAdapterHealth('qq', {
      available: connected,
      status: adapterStatus,
      detail,
      capabilities: {
        configured,
        connected,
        state: current.state ?? 'idle',
      },
    });
  }

  const unavailableError = () =>
    Object.assign(new Error(initDetail || UNCONFIGURED_DETAIL), {code: 'FRIEND_QQ_UNCONFIGURED'});

  return Object.freeze({
    id: 'qq',
    get available() {
      return health().available;
    },
    status,
    health,
    probe: async () => health(),
    save: args => (inner ? inner.save(args) : Promise.reject(unavailableError())),
    connect: () => (inner ? inner.connect() : Promise.reject(unavailableError())),
    disconnect: () => (inner ? inner.disconnect() : Promise.resolve(status())),
    inbox: () => (inner ? inner.inbox() : {messages: []}),
    reply: args => (inner ? inner.reply(args) : Promise.reject(unavailableError())),
    close: () => (inner ? inner.close() : Promise.resolve()),
  });
}
