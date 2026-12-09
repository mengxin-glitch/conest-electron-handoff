import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {prepareRead} from '../core/read-statement.mjs';
import {createCoreShareControl} from '../local-ipc/core-share-control.mjs';

const bindingError = () =>
  Object.assign(Error('请确认小屋里这位伙伴的原私聊，再开启共享。'), {code: 'CORE_SHARE_SCOPE'});
const pausedError = () => Object.assign(Error('当前运行已暂停，请先恢复再开启共享。'), {code: 'CORE_SHARE_PAUSED'});
const fishId = studio => studio.family.record()?.members.find(member => member.key === 'fish')?.id;

/** Main-process binding. Local clients never supply a role or a database. */
export function createFriendCoreShare(studio) {
  const store = studio.db;
  const roleId = fishId(studio);
  const find = prepareRead(
    store.db,
    `SELECT c.id,c.scene_id,s.state
    FROM conversations c JOIN scenes s ON s.id=c.scene_id
    WHERE c.role_id=? AND c.room='desktop' AND c.channel='desktop'`
  );
  const original = roleId && find.get(roleId);
  if (!original || original.state !== 'active') throw bindingError();
  const scope = Object.freeze({roleId, conversationId: original.id});
  const turn = createCoreTurnApi(studio, scope);

  function assertAvailable() {
    if (studio.closed || fishId(studio) !== roleId) throw bindingError();
    const current = find.get(roleId);
    if (!current || current.state !== 'active' || current.id !== original.id || current.scene_id !== original.scene_id)
      throw bindingError();
    store.assertExternalAllowed();
    const runtime = store.runtime;
    if (
      runtime.control('platform', 'all').paused ||
      runtime.control('role', roleId).paused ||
      runtime.control('scene', original.scene_id).paused
    )
      throw pausedError();
  }

  const guarded = Object.freeze(
    Object.fromEntries(
      ['submit', 'status', 'read'].map(method => [
        method,
        args => {
          assertAvailable();
          return turn[method](args);
        },
      ])
    )
  );
  const control = createCoreShareControl(guarded, {
    beforeOpen() {
      assertAvailable();
      turn.status({});
    },
  });
  let opening = 0;
  const changed = () => {
    if (!opening && !control.state().active) return;
    try {
      assertAvailable();
    } catch {
      void control.stop().catch(() => {});
    }
  };
  studio.on('change', changed);

  return Object.freeze({
    scope,
    state: control.state,
    async open() {
      opening++;
      try {
        return await control.open();
      } finally {
        opening--;
      }
    },
    stop: control.stop,
    close() {
      studio.off('change', changed);
      return control.close();
    },
  });
}
