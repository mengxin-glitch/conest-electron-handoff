// Share contract. GroupStore constructs facts from current
// persisted sources/ACLs and adapter capabilities, never accepted from a model
// or from the renderer's approval payload. Hashes compare records; they are not authority.
import {createHash} from 'node:crypto';
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail = message => {
  throw Object.assign(Error(message), {code: 'SHARE_NOT_ALLOWED'});
};
const integer = x => Number.isSafeInteger(x) && x >= 0;
const freeze = x => {
  if (x && typeof x === 'object') {
    for (const v of Object.values(x)) freeze(v);
    Object.freeze(x);
  }
  return x;
};
const principals = list => {
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.length > 100 ||
    list.some(
      x => typeof x !== 'string' || !/^(?:role:[A-Za-z0-9_-]{1,100}|human:local-owner|human:qq:[1-9]\d{4,14})$/.test(x)
    )
  )
    fail('需要明确的接收人');
  return [...new Set(list)].sort();
};
function sourceSnapshot(source) {
  if (
    !source?.usable ||
    !source.id ||
    !source.libraryId ||
    !integer(source.version) ||
    source.version < 1 ||
    !source.ownerRoleId ||
    !Array.isArray(source.dependencies) ||
    !source.dependencies.length
  )
    fail('来源不可用');
  const dependencies = source.dependencies
    .map(p => {
      if (!p.key || typeof p.version !== 'string' || !/^[a-f0-9]{64}$/.test(p.fingerprint)) fail('来源证明无效');
      return {key: p.key, version: p.version, fingerprint: p.fingerprint};
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  if (new Set(dependencies.map(x => x.key)).size !== dependencies.length) fail('来源证明重复');
  if (
    !['observation', 'external', 'inference', 'fiction'].includes(source.kind) ||
    (source.kind === 'fiction' && !source.worldId)
  )
    fail('来源性质无效');
  return {
    id: source.id,
    libraryId: source.libraryId,
    ownerRoleId: source.ownerRoleId,
    version: source.version,
    dependencies,
    kind: source.kind,
    worldId: source.kind === 'fiction' ? source.worldId : null,
    expiresAt: source.expiresAt ?? null,
  };
}
function targetSnapshot(target) {
  if (
    !target?.id ||
    target.state !== 'active' ||
    !target.libraryId ||
    !integer(target.sceneVersion) ||
    target.sceneVersion < 1 ||
    !integer(target.policyVersion) ||
    target.policyVersion < 1 ||
    !target.audienceVerified
  )
    fail('目标场景或受众尚未核对');
  const capability = target.capability;
  if (!capability?.exactAudienceAtSubmit || !integer(capability.version) || capability.version < 1)
    fail('没有受众约束能力');
  if (target.channel === 'desktop-group') {
    if (capability.kind !== 'local-controlled') fail('桌面受众能力不匹配');
  } else if (['qq-group', 'onebot-simulation'].includes(target.channel)) {
    if (capability.kind !== 'simulated-exact' || target.environment !== 'test') fail('真实QQ的指定受众能力尚未证实');
  } else fail('不支持这个分享目标');
  return {
    id: target.id,
    libraryId: target.libraryId,
    channel: target.channel,
    sceneVersion: target.sceneVersion,
    policyVersion: target.policyVersion,
    audience: principals(target.audience),
    worldId: target.worldId ?? null,
    capability: {kind: capability.kind, version: capability.version, exactAudienceAtSubmit: true},
    environment: target.environment ?? 'production',
  };
}
function snapshots(facts) {
  if (!integer(facts.now)) fail('缺少当前时间');
  const source = sourceSnapshot(facts.source),
    target = targetSnapshot(facts.target);
  if (source.libraryId !== target.libraryId) fail('跨资料库分享尚未开放');
  if (source.expiresAt !== null && (!integer(source.expiresAt) || facts.now >= source.expiresAt)) fail('来源已过期');
  if (source.kind === 'fiction' && source.worldId !== target.worldId) fail('剧情不能混入另一现实或剧情范围');
  return {source, target};
}
export function proposeShare({id, revision, summary, attachments = []}, facts) {
  const {source, target} = snapshots(facts);
  if (
    !id ||
    !integer(revision) ||
    revision < 1 ||
    typeof summary !== 'string' ||
    !summary.trim() ||
    summary.length > 4000
  )
    fail('摘要提案无效');
  if (!Array.isArray(attachments) || attachments.length) fail('本轮只批准文字摘要，附件审批尚未接入');
  const payload = {
    id,
    revision,
    summary,
    attachments: [],
    source,
    target,
    createdAt: facts.now,
    expiresAt: Math.min(facts.now + 300000, source.expiresAt ?? Number.MAX_SAFE_INTEGER),
    claim: {
      kind: source.kind === 'fiction' ? 'fiction' : 'inference',
      verification: source.kind === 'fiction' ? 'fiction' : 'unverified',
      sourceKind: source.kind,
      worldId: source.worldId,
    },
  };
  return freeze({...payload, reviewHash: hash(payload)});
}
function checkDraft(draft, facts, {preview = true} = {}) {
  const {reviewHash, ...payload} = draft;
  if (hash(payload) !== reviewHash) fail('摘要提案已变化');
  const current = snapshots(facts);
  if (
    facts.now < draft.createdAt ||
    (preview && facts.now >= draft.expiresAt) ||
    hash(current.source) !== hash(draft.source) ||
    hash(current.target) !== hash(draft.target)
  )
    fail('来源、受众或期限已变化，需要重新展示');
}
export function approveShare(draft, confirmation, facts) {
  if (facts.operatorPrincipal !== 'human:local-owner' || facts.canShare !== true) fail('没有真实管理者的分享权限');
  checkDraft(draft, facts);
  if (
    confirmation?.accepted !== true ||
    confirmation.id !== draft.id ||
    confirmation.revision !== draft.revision ||
    confirmation.reviewHash !== draft.reviewHash
  )
    fail('确认不对应当前展示的提案');
  const record = {
    id: draft.id,
    revision: draft.revision,
    draft,
    approvedBy: facts.operatorPrincipal,
    approvedAt: facts.now,
  };
  return freeze({...record, recordHash: hash(record)});
}
export function recipientView(grant, roleId, facts) {
  const {recordHash, ...record} = grant;
  if (
    hash(record) !== recordHash ||
    facts.approvalHash !== recordHash ||
    facts.approvalId !== grant.id ||
    grant.approvedBy !== 'human:local-owner' ||
    !integer(grant.approvedAt) ||
    facts.now < grant.approvedAt
  )
    fail('批准记录不匹配');
  if (facts.approvalState !== 'active' || facts.approvalRevision !== grant.revision) fail('分享已撤销或变化');
  checkDraft(grant.draft, facts, {preview: false});
  if (!grant.draft.target.audience.includes('role:' + roleId)) fail('角色不在批准的接收范围');
  return freeze({
    shareId: grant.id,
    summary: grant.draft.summary,
    sceneId: grant.draft.target.id,
    claim: structuredClone(grant.draft.claim),
    sourceLabel: '经管理者批准的摘要；私人原文不在接收范围内',
  });
}
