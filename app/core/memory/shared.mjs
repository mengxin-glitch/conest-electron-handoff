import {contentHash} from '../memory-policy.mjs';

export const text = (v, n = 1600) =>
  String(v ?? '')
    .trim()
    .slice(0, n);

export const memoryText = value => {
  const content = String(value ?? '').trim();
  if (content.length > 1600) throw new Error('记忆内容最多 1600 字，请分成多条保存');
  return content;
};

export const json = value => {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('来源或权限记录格式无效');
  }
};

export const digest = value => contentHash(JSON.stringify(value));

export const proofDigest = rows => digest([...rows].sort((a, b) => a.source_key.localeCompare(b.source_key)));

export const invalid = () =>
  Object.assign(new Error('来源或授权已变化，本轮内容已停止使用'), {code: 'CONTEXT_INVALIDATED'});

export const sameProof = (a, b) =>
  !!a && !!b && a.source_key === b.source_key && a.version === b.version && a.fingerprint === b.fingerprint;

export const MAX_PROOFS = 256;

export const contextStamp = c =>
  digest([
    c.id,
    c.role_id,
    c.conversation_id,
    c.scene_id,
    c.scene_version,
    c.audience_json,
    c.route_json,
    c.dependencies_hash,
    c.status,
  ]);
