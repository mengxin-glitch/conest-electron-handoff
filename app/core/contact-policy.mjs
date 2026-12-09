import {preferences} from './contact-time.mjs';

export const DEFAULT_CONTACT_RULES = Object.freeze({
  timeZone: 'Asia/Shanghai',
  start: '10:00',
  end: '21:00',
  minIntervalMinutes: 240,
  dailyLimit: 1,
});
const error = message => Object.assign(new Error(message), {code: 'CONTACT_ARGUMENTS'});
const policyFields = new Set([
  'format',
  'authority',
  'timeZone',
  'start',
  'end',
  'minIntervalMinutes',
  'dailyLimit',
  'version',
  'enabled',
  'dndUntil',
  'configId',
  'budgetId',
  'sceneId',
  'sceneVersion',
  'profile',
  'grantedAt',
  'trigger',
]);
const requestFields = {
  status: ['roleId'],
  budget: ['roleId', 'expectedBudgetId'],
  save: ['roleId', 'expectedVersion', 'expectedConfigId', 'expectedBudgetId', 'enabled', 'rules'],
  dnd: ['roleId', 'expectedVersion', 'until', 'today'],
  review: ['roleId', 'id', 'decision', 'note'],
};

export function assertContactRequest(action, args) {
  const fields = Object.hasOwn(requestFields, action) ? requestFields[action] : null;
  if (
    !fields ||
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Object.keys(args).some(key => !fields.includes(key))
  )
    throw error('联系请求包含不支持的范围或参数。');
  if (typeof args.roleId !== 'string' || !args.roleId || args.roleId.length > 120) throw error('请指定有效的伙伴。');
  if (
    action === 'dnd' &&
    ((args.today !== undefined && typeof args.today !== 'boolean') ||
      (args.today === true && Object.hasOwn(args, 'until')))
  )
    throw error('请只指定一种有效的勿扰时间。');
  if (
    action === 'budget' &&
    args.expectedBudgetId !== null &&
    (typeof args.expectedBudgetId !== 'string' || !args.expectedBudgetId)
  )
    throw error('工作区运行限额参数无效。');
}

function validGrant(policy) {
  return (
    ['configId', 'budgetId', 'sceneId'].every(
      key => typeof policy[key] === 'string' && policy[key].length > 0 && policy[key].length <= 120
    ) &&
    Number.isSafeInteger(policy.sceneVersion) &&
    policy.sceneVersion >= 1 &&
    Number.isSafeInteger(policy.grantedAt) &&
    policy.grantedAt >= 0
  );
}

export function validContactPolicy(policy) {
  if (
    !policy ||
    typeof policy !== 'object' ||
    Array.isArray(policy) ||
    Object.keys(policy).some(key => !policyFields.has(key)) ||
    policy.format !== 1 ||
    policy.authority !== 'scheduled-contact-v1' ||
    typeof policy.enabled !== 'boolean' ||
    !Number.isSafeInteger(policy.version) ||
    policy.version < 1 ||
    !Number.isSafeInteger(policy.dndUntil) ||
    policy.dndUntil < 0 ||
    !/^[a-f0-9]{64}$/u.test(policy.profile || '')
  )
    return false;
  try {
    preferences({
      ...Object.fromEntries(Object.keys(DEFAULT_CONTACT_RULES).map(key => [key, policy[key]])),
      ...(Object.hasOwn(policy, 'trigger') ? {trigger: policy.trigger} : {}),
    });
    return !policy.enabled || validGrant(policy);
  } catch {
    return false;
  }
}
