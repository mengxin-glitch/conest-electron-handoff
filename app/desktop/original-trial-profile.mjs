import '../core/features/index.mjs';
import {Studio} from '../core/service.mjs';
import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {createPrivateCandidate, isPrivateCandidate} from '../core/offline-environment.mjs';
import {transaction} from '../core/role-models.mjs';
import {beginBoot, autoSafeModeIfNeeded} from '../core/safe-mode.mjs';
import {localDemoComplete} from './friend-model.mjs';
import {preflightOriginalTrial} from './original-trial-import.mjs';

const noNetwork = () => {
  throw Error('原档试接只使用本机示例，外部渠道不可用。');
};
const noVault = Object.freeze({get: noNetwork, encrypt: noNetwork});
const invalid = () =>
  Object.assign(Error('原档试接副本的角色、会话或文件绑定无法核对。'), {code: 'ORIGINAL_TRIAL_BINDING'});

export function openOriginalTrialProfile(paths) {
  const first = preflightOriginalTrial(paths.profile);
  if (!first || first.libraryDirectory !== paths.library) throw invalid();
  const lock = acquireExecutionLock(paths.library);
  let studio,
    closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      studio?.shutdown();
    } finally {
      try {
        studio?.db.close();
      } finally {
        lock.close();
      }
    }
  };
  try {
    const binding = preflightOriginalTrial(paths.profile);
    if (!binding || JSON.stringify(first) !== JSON.stringify(binding)) throw invalid();
    const model = request => {
      if (request.requestContext?.roleId !== binding.roleId) throw invalid();
      return localDemoComplete(request);
    };
    const authority = createPrivateCandidate({directory: paths.library, realmId: binding.realmId, model});
    studio = new Studio({
      directory: paths.library,
      executionLock: lock,
      vault: noVault,
      privateCandidate: authority,
      connectorFactory: noNetwork,
    });
    if (!isPrivateCandidate(studio.db) || studio.db.withdrawals.status().state !== 'unmanaged') throw invalid();
    const story = studio.story.view({roleId: binding.roleId});
    if (
      story.work?.id !== binding.storyId ||
      story.work.conversationId !== binding.conversationId ||
      story.work.systemHold ||
      story.work.draftCount < binding.draftCount
    )
      throw invalid();
    studio.safe = transaction(studio.db.db, () => {
      beginBoot(studio.db);
      return autoSafeModeIfNeeded(studio.db);
    });
    studio.trackBoot = true;
    return Object.freeze({studio, binding, close});
  } catch (error) {
    close();
    throw error;
  }
}
