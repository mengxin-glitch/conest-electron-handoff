import {createHash} from 'node:crypto';
import {outcomeLabel} from './model-outcome.mjs';

export const MEMORY_KINDS = Object.freeze(['observation', 'external', 'inference', 'fiction']);
export const HOME_AWAY_ORIGIN = '小屋离家活动';
const OPERATION_STATES = Object.freeze(['proposed', 'authorized', 'submitted', 'succeeded', 'failed', 'unknown']);
const clean = (value, max = 1600) =>
  String(value ?? '')
    .trim()
    .slice(0, max);
const unique = values => [...new Set(values)];
export const contentHash = value => createHash('sha256').update(String(value)).digest('hex');
export function principalList(values) {
  if (!Array.isArray(values) || !values.length || values.length > 100) throw new Error('需要明确的可见人群');
  if (
    values.some(
      v =>
        typeof v !== 'string' ||
        v.length > 160 ||
        v !== v.trim() ||
        !/^(?:role:[A-Za-z0-9_-]{1,100}|human:local-owner|human:qq:[1-9]\d{4,14}|test-human:[A-Za-z0-9_-]{1,80})$/.test(
          v
        )
    )
  )
    throw new Error('成员标识无效');
  return unique(values).sort();
}
export function operationObservation(evidence) {
  if (
    evidence?.trusted !== true ||
    !OPERATION_STATES.includes(evidence.state) ||
    typeof evidence.id !== 'string' ||
    !evidence.id ||
    typeof evidence.action !== 'string' ||
    !evidence.action
  )
    throw new Error('缺少可信操作证据');
  const states = {
    proposed: '仅提议',
    authorized: '已授权',
    submitted: '已发起',
    succeeded: '成功',
    failed: '失败',
    unknown: '结果未知',
  };
  const certainty =
    evidence.localOutcome !== undefined || evidence.externalOutcome !== undefined ? '；' + outcomeLabel(evidence) : '';
  return (
    '操作：' +
    evidence.action +
    '；执行者：' +
    (evidence.actor || '系统') +
    '；目标：' +
    (evidence.target || '未指定') +
    '；状态：' +
    states[evidence.state] +
    certainty +
    '；记录：' +
    evidence.id
  );
}
/** Evidence is supplied by the trusted storage/adapter, never parsed from text. */
export function classifyMemory(input, {source = null, operationEvidence = null, legacy = false} = {}) {
  const content = clean(input.content);
  if (!content) throw new Error('记忆内容不能为空');
  const kind = legacy ? 'inference' : input.kind || 'inference';
  if (!MEMORY_KINDS.includes(kind)) throw new Error('请选择明确的记忆性质');
  const claim = {
    kind,
    verification: 'unverified',
    reviewState: legacy ? 'needs_review' : 'ready',
    sourceKind: legacy ? 'legacy_unknown' : source?.kind || 'owner_note',
    speaker: clean(source?.speaker, 160) || '未注明',
    occurredAt: null,
    eventTimeText: clean(input.eventTimeText, 160) || '不详',
    worldId: clean(input.worldId, 160) || null,
    expiresAt: null,
    operation: null,
    origin: clean(source?.origin, 1500) || null,
    excerpt: null,
  };
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt < 0) throw new Error('有效期无效');
    claim.expiresAt = input.expiresAt;
  }
  if (input.occurredAt !== undefined && input.occurredAt !== null) {
    if (!Number.isSafeInteger(input.occurredAt) || input.occurredAt < 0) throw new Error('事件时间无效');
    claim.occurredAt = input.occurredAt;
  }
  if (legacy) return claim;
  if (input.verification && input.verification !== 'unverified')
    throw new Error('核实状态由实际来源决定，不能自行标记已证实');
  if (kind === 'observation') {
    if (operationEvidence) {
      if (content !== operationObservation(operationEvidence))
        throw new Error('操作观察正文必须来自对应执行记录，自由描述不能由另一项操作背书');
      // Operation identity and state come from the adapter record, not the claim.
      claim.operation = {
        id: operationEvidence.id,
        action: operationEvidence.action,
        state: operationEvidence.state,
        actor: operationEvidence.actor || '系统',
        target: operationEvidence.target || null,
        ...(operationEvidence.localOutcome !== undefined
          ? {
              phase: operationEvidence.phase,
              localOutcome: operationEvidence.localOutcome,
              externalOutcome: operationEvidence.externalOutcome,
            }
          : {}),
      };
      claim.verification = 'system_evidence';
      claim.sourceKind = 'operation_result';
    } else {
      if (source?.kind === 'home_event') {
        if (typeof source.body !== 'string' || source.body !== content) throw new Error('家事记录必须与事件正文一致');
        claim.verification = 'system_evidence';
        claim.sourceKind = 'home_event';
      } else {
        if (!source || !['message', 'owner_note'].includes(source.kind) || typeof source.body !== 'string')
          throw new Error('交流观察需要可核对的原话');
        const start = source.body.indexOf(content);
        if (start < 0) throw new Error('交流观察需保留原话；改写请选待确认判断');
        claim.verification = 'observed_statement';
        claim.excerpt = {start, end: start + content.length, partial: content !== source.body};
      }
    }
  }
  if (input.operationStatus) {
    if (!OPERATION_STATES.includes(input.operationStatus)) throw new Error('操作状态无效');
    if (
      ['succeeded', 'failed', 'submitted', 'authorized'].includes(input.operationStatus) &&
      claim.operation?.state !== input.operationStatus
    )
      throw new Error('这项操作状态没有对应的可信执行证据');
    if (!claim.operation)
      claim.operation = {
        id: null,
        action: clean(input.operationName, 120) || '未执行的提议',
        state: input.operationStatus,
      };
  }
  if (kind === 'fiction') {
    if (!claim.worldId) throw new Error('虚构记录必须选择具体剧情实例');
    claim.verification = 'fiction';
  }
  if (kind !== 'fiction' && claim.worldId) throw new Error('剧情实例只适用于虚构记录');
  return claim;
}
/** Visibility is independent from truth/verification. Inputs must be DB facts. */
export function canUseMemory(record, context) {
  if (!record || !context || record.status !== 'active' || record.reviewState !== 'ready') return false;
  if (!MEMORY_KINDS.includes(record.kind)) return false;
  if (context.sceneState !== 'active' || context.verifiedAudience !== true || !context.roleId || !context.sceneId)
    return false;
  if (
    record.sceneId !== context.sceneId ||
    !Array.isArray(record.readableRoles) ||
    !record.readableRoles.includes(context.roleId)
  )
    return false;
  const audience = context.audience,
    members = context.activeMembers,
    allowed = record.audience;
  if (
    !Array.isArray(audience) ||
    !audience.length ||
    !Array.isArray(members) ||
    !Array.isArray(allowed) ||
    !allowed.length
  )
    return false;
  if (
    !members.includes('role:' + context.roleId) ||
    audience.some(id => !members.includes(id) || !allowed.includes(id))
  )
    return false;
  if (
    record.expiresAt !== undefined &&
    record.expiresAt !== null &&
    (!Number.isSafeInteger(record.expiresAt) || !Number.isSafeInteger(context.now) || record.expiresAt <= context.now)
  )
    return false;
  if (record.kind === 'fiction' && (!record.worldId || record.worldId !== context.worldId)) return false;
  return true;
}
export function memoryLabel(claim) {
  if (!claim || !MEMORY_KINDS.includes(claim.kind)) return '性质未知，暂不用于回忆';
  if (claim.reviewState === 'needs_review') return '旧记录待整理，来源与说法未独立核实';
  if (claim.kind === 'fiction') return '虚构剧情 · 实例 ' + claim.worldId + '，不得作为现实经历';
  if (claim.kind === 'external') return '外部资料 · ' + (claim.origin ? '有来源定位，内容未自动核实' : '来源未核实');
  if (claim.kind === 'inference')
    return (
      '待确认判断，不能当作已证实事实' +
      (claim.operation ? ' · ' + (claim.operation.state === 'proposed' ? '操作仅是提议' : '操作结果未知') : '')
    );
  if (claim.operation) {
    if (claim.operation.localOutcome !== undefined)
      return '操作观察 · ' + claim.operation.action + ' · ' + outcomeLabel(claim.operation);
    if (claim.operation.action === '处理模型回复请求' && claim.operation.state === 'failed')
      return '旧操作观察 · 尚未区分本地失败和外部结果，需重新核对';
    const labels = {
      proposed: '仅提议',
      authorized: '已授权，尚不能证明完成',
      submitted: '已发起，尚不能证明完成',
      succeeded: '有对应成功证据',
      failed: '有对应失败证据',
      unknown: '结果未知',
    };
    return '操作观察 · ' + claim.operation.action + ' · ' + labels[claim.operation.state];
  }
  if (claim.sourceKind === 'home_event') {
    return claim.origin === HOME_AWAY_ORIGIN
      ? '小屋活动 · 按本机记录核对'
      : '家里发生的事 · 你自己经历的日常，来源可核对';
  }
  if (claim.creationMethod === 'role_proposal_owner_accepted' && claim.proposal?.format === 2)
    return '角色公开选择 · 记录当时的完整表达及条件，执行情况未核实';
  return '交流观察 · 只确认说过或记录过这段话，现实主张未独立核实' + (claim.excerpt?.partial ? ' · 原话摘录' : '');
}
