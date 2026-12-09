import {createFriendWorldLauncher} from '../friend-world-launch.mjs';
import {normalizeAdapterHealth} from './index.mjs';

const UNAVAILABLE_DETAIL = '当前环境未安装小屋世界客户端，主应用可正常运行。';

/**
 * Standard IWorldAdapter wrapping Godot cabin world launch & bridge lifecycle.
 * Gracefully degrades without throwing when Godot binaries or profile bindings are absent.
 */
export function createWorldAdapter(studio, options = {}) {
  const {worldFactory = createFriendWorldLauncher, resourcesPath, profileDirectory} = options || {};
  let launcher = null;
  let initDetail = null;
  try {
    if (resourcesPath && profileDirectory) {
      launcher = worldFactory(studio, {resourcesPath, profileDirectory});
    } else {
      initDetail = UNAVAILABLE_DETAIL;
    }
  } catch (error) {
    initDetail = String(error?.message || UNAVAILABLE_DETAIL).slice(0, 200);
  }

  function status() {
    if (!launcher) return {available: false, running: false};
    try {
      return launcher.status();
    } catch {
      return {available: false, running: false};
    }
  }

  function health() {
    const current = status();
    const ready = current.available === true;
    return normalizeAdapterHealth('world', {
      available: ready,
      status: ready ? 'available' : 'unavailable',
      detail: ready
        ? current.running
          ? '小屋世界运行中。'
          : '小屋世界已就绪，可按需启动。'
        : initDetail || UNAVAILABLE_DETAIL,
      capabilities: {
        running: current.running === true,
      },
    });
  }

  const unavailableError = () =>
    Object.assign(new Error(initDetail || UNAVAILABLE_DETAIL), {code: 'WORLD_UNAVAILABLE'});

  return Object.freeze({
    id: 'world',
    get available() {
      return status().available === true;
    },
    status,
    health,
    probe: async () => health(),
    start: () => (launcher ? launcher.start() : Promise.reject(unavailableError())),
    stop: () => (launcher ? launcher.stop() : Promise.resolve(status())),
    close: () => (launcher ? launcher.close() : Promise.resolve()),
  });
}
