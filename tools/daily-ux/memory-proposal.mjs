// 让她有机会自己提议记忆，而不必每次都由用户勾选。
// 只做频率与开关判断，不解析内容、不判定风险。

export const PROPOSAL_MODES = Object.freeze(['manual', 'auto']);

export function normalizeProposalSettings(input, {allowEmpty = false} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    if (allowEmpty) return {mode: 'manual', everyN: 8, autoAccept: false};
    throw new Error('请明确记忆提议的方式。');
  }
  const allowed = ['mode', 'everyN', 'autoAccept'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('记忆提议设置包含未知字段。');
  const mode = input.mode === undefined ? 'manual' : input.mode;
  if (!PROPOSAL_MODES.includes(mode)) throw new Error('记忆提议方式无效。');
  const everyN = input.everyN === undefined ? 8 : Number(input.everyN);
  if (!Number.isInteger(everyN) || everyN < 2 || everyN > 100) throw new Error('提议间隔须为 2 至 100 轮。');
  if (input.autoAccept !== undefined && typeof input.autoAccept !== 'boolean') throw new Error('自动采纳开关无效。');
  return {mode, everyN, autoAccept: input.autoAccept === true};
}

export const PROPOSAL_KEY = roleId => 'memory.proposal.v1:' + roleId;
export const PROPOSAL_CLOCK_KEY = roleId => 'memory.proposal.clock.v1:' + roleId;

/** 这一轮是否应该给她一次提议机会。不改变任何状态。 */
export function shouldOffer(store, roleId, {explicit} = {}) {
  if (explicit === true) return true;          // 用户主动勾选，永远优先
  if (explicit === false) return false;        // 用户明确没勾，尊重
  let settings;
  try { settings = normalizeProposalSettings(store.setting(PROPOSAL_KEY(roleId), null), {allowEmpty: true}); }
  catch { return false; }
  if (settings.mode !== 'auto') return false;
  const clock = store.setting(PROPOSAL_CLOCK_KEY(roleId), null);
  const turns = Number.isInteger(clock?.turns) && clock.turns >= 0 ? clock.turns : 0;
  return turns >= settings.everyN - 1;
}

/** 记录一次普通往返：没提议就累计，提议了就清零。 */
export function noteTurn(store, roleId, {offered}) {
  const clock = store.setting(PROPOSAL_CLOCK_KEY(roleId), null);
  const turns = Number.isInteger(clock?.turns) && clock.turns >= 0 ? clock.turns : 0;
  const next = offered ? 0 : Math.min(turns + 1, 100000);
  if (next === turns) return;
  store.setSetting(PROPOSAL_CLOCK_KEY(roleId), {turns: next, updatedAt: Date.now()});
}

/** 自动采纳：只对角色自己公开的选择开放，且必须是低温轮次。 */
export function autoAcceptAllowed(store, roleId, {format, temperature}) {
  if (format !== 2) return false;              // 转述用户话语的候选一律人工确认
  let settings;
  try { settings = normalizeProposalSettings(store.setting(PROPOSAL_KEY(roleId), null), {allowEmpty: true}); }
  catch { return false; }
  if (!settings.autoAccept) return false;
  return Number.isFinite(temperature) && temperature <= 0.85;
}
