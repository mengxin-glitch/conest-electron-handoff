import {createCoreTurnApi} from '../core/core-turn-api.mjs';
import {prepareRehearsal} from './integration-profile.mjs';

export const CORE_TURN_LAB_MARKER = 'desktop.integration.core-turn.fixture.v1';

function scopeOf(studio) {
  const roleId = studio.family.record()?.members.find(member => member.key === 'fish')?.id;
  const scope =
    roleId &&
    studio.db.db
      .prepare(
        `SELECT c.id AS conversationId FROM conversations c
    JOIN scenes s ON s.id=c.scene_id AND s.kind='private'
    WHERE c.role_id=? AND c.room='desktop' AND c.channel='desktop'`
      )
      .get(roleId);
  if (!scope?.conversationId) throw Error('接口演练资料缺少小鲸鱼的原桌面对话。');
  return {roleId, conversationId: scope.conversationId};
}

export async function prepareCoreTurnLab(studio) {
  if (studio.db.recoveryStatus()?.isolated) throw Error('接口演练使用单独的合成资料。');
  if (studio.db.setting(CORE_TURN_LAB_MARKER) === true) {
    scopeOf(studio);
    return;
  }
  if (studio.db.roles().length) throw Error('已有资料未登记为接口演练档，请保留这份资料并另建演练档。');
  await prepareRehearsal(studio);
  scopeOf(studio);
  studio.db.setSetting(CORE_TURN_LAB_MARKER, true);
}

export function describeCoreTurnLab(studio) {
  if (studio.db.setting(CORE_TURN_LAB_MARKER) !== true || studio.db.recoveryStatus()?.isolated) {
    throw Error('接口演练资料尚未登记。');
  }
  return scopeOf(studio);
}

export function bindCoreTurnLab(studio) {
  return createCoreTurnApi(studio, {...describeCoreTurnLab(studio), principal: 'human:local-owner'});
}
