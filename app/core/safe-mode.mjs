// 安全模式：关掉插件和对外调用，数据只读，先能进来看清楚再决定怎么办。
const KEY = 'safe.mode';
const BOOT = 'boot.inProgress';
const CRASH = 'boot.crashCount';
const THRESHOLD = 2;

// Renderer/IPC policy only: callers must still check profile, provenance, and ownership.
// Allow exact commands, not prefixes (a future command is blocked until reviewed).
const inspectionCommands = new Set([
  'snapshot',
  'history',
  'diag.snapshot',
  'safe.status',
  'story.view',
  'story.homeResume',
  'story.draft',
  'contact.status',
  'persona.revision',
  'family.view',
  'family.notes',
  'family.note.view',
  'family.note.source',
  'bili.publish.status',
  'bili.feedback.list',
  'bili.feedback.view',
  'bili.feedback.frame',
  'bili.status',
  'draft.status',
  'plan.status',
  'web.list',
  'web.topics',
  'web.view',
  'maintenance.status',
  'maintenance.withdrawals.status',
  'maintenance.turnRepair.status',
  'maintenance.turnRepair.preview',
  'simulation.status',
  'group.list',
  'group.view',
  'group.participant.ownerInfo',
  'group.share.ownerList',
  'memory.candidates',
  'memory.candidate.source',
  'memory.source',
  'memory.export',
  'model.requests',
  'model.checkCredential',
  'home.snapshot',
  'home.events',
  'home.memory',
  'home.digest',
  'home.audit',
  'plugins.list',
  'plugins.status',
  'runtime.status',
  'home.away.status',
  'home.away.read',
  'integration.view',
  'adapters.health',
  'pets.status',
  'review.backup.open',
  'turn.status',
  'turn.read',
  'review.turn.status',
  'review.turn.read',
  'core.turn.status',
  'core.turn.read',
  'core.share.state',
  'private.history.page',
  'private.history.search',
  'private.history.around',
  'private.history.recap',
  'private.resume.get',
  'private.draft.get',
  'portraits.read',
  'life.state.view',
  'life.memory.view',
  'life.days.view',
  'life.journey.view',
  'life.today.view',
  'recall.basis',
  'recall.source',
  'qq.status',
  'qq.inbox',
  'activities.journal',
]);
const stopOrBackupCommands = new Set([
  'safe.enter',
  'safe.exit',
  'maintenance.backup',
  'chat.stop',
  'turn.stop',
  'family.stop',
  'runtime.stop',
  'plan.pause',
  'account.disconnect',
  'bili.close',
  'pets.close',
  'core.share.stop',
  'friend.voice.stop',
  'friend.voice.disable',
  'private.voice.stop',
  'friend.world.stop',
  'qq.disconnect',
  'activities.nudges.dismiss',
]);
// Several model-free reads call memory.scope(), which can initialize an unfamiliar room.
const existingConversationReads = new Set([
  'history',
  'story.view',
  'story.draft',
  'contact.status',
  'memory.candidates',
  'memory.candidate.source',
  'memory.export',
  'home.digest',
]);

export function assertSafeModeCommand(store, action, args) {
  if (!safeModeStatus(store).active || stopOrBackupCommands.has(action)) return;
  const blocked = message => Object.assign(Error(message), {code: 'SAFE_MODE'});
  if (action === 'recall.mode' && args?.mode === undefined) return;
  if (!inspectionCommands.has(action)) {
    throw blocked('安全模式只读：仅可查看已有资料、备份或停止运行。');
  }
  if (existingConversationReads.has(action)) {
    const role = args?.roleId;
    const room = action === 'contact.status' || action === 'home.digest' ? 'desktop' : args?.room || 'desktop';
    if (
      typeof role !== 'string' ||
      typeof room !== 'string' ||
      !store.db.prepare('SELECT 1 FROM conversations WHERE role_id=? AND room=?').get(role, room)
    ) {
      throw blocked('安全模式只读：只可查看已存在的会话。');
    }
  }
}

export function safeModeStatus(store) {
  const stored = store.setting(KEY, null);
  return stored && stored.active === true ? {...stored} : {active: false, reason: null, since: null};
}

export function enterSafeMode(store, reason = '手动进入') {
  store.setSetting(KEY, {active: true, reason: String(reason).slice(0, 200), since: Date.now()});
  return safeModeStatus(store);
}

// Recognize only the exact residue of an older build that tracked boot before
// seeding. Profile callers must separately prove ownership and emptiness.
export function isUnseededBootResidue(rows) {
  if (rows.length === 0) return true;
  const values = new Map();
  try {
    for (const {key, value} of rows) {
      if (key !== BOOT && key !== CRASH) return false;
      values.set(key, JSON.parse(value));
    }
  } catch {
    return false;
  }
  const boot = values.get(BOOT);
  return (
    !!boot &&
    typeof boot.inProgress === 'boolean' &&
    Number.isSafeInteger(boot.at) &&
    boot.at >= 0 &&
    Object.keys(boot).length === 2 &&
    (!values.has(CRASH) || values.get(CRASH) === 0)
  );
}

export function exitSafeMode(store) {
  store.setSetting(KEY, {active: false, reason: null, since: null});
  store.setSetting(CRASH, 0);
  return safeModeStatus(store);
}

/** 开始一次启动：上次没正常收尾就算一次异常退出。 */
export function beginBoot(store, now = Date.now()) {
  const previous = store.setting(BOOT, null);
  if (previous?.inProgress) {
    store.setSetting(CRASH, (Number(store.setting(CRASH, 0)) || 0) + 1);
  }
  store.setSetting(BOOT, {inProgress: true, at: now});
  return {crashes: Number(store.setting(CRASH, 0)) || 0};
}

/** 正常收尾：清掉标记和计数。 */
export function finishBoot(store) {
  store.setSetting(BOOT, {inProgress: false, at: Date.now()});
  store.setSetting(CRASH, 0);
}

/** 连续异常退出达到阈值就自动进安全模式。 */
export function autoSafeModeIfNeeded(store) {
  const crashes = Number(store.setting(CRASH, 0)) || 0;
  if (crashes >= THRESHOLD) return enterSafeMode(store, '连续 ' + crashes + ' 次异常退出');
  return safeModeStatus(store);
}
