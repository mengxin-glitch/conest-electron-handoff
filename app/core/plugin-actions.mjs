// 插件只能「提议」动作，由核心校验后执行。
// 这样插件决定不了记忆怎么写，也碰不到数据库。
const ALLOWED_ACTIONS = new Set(['move', 'use', 'place', 'reset']);

export function normalizePluginActions(value, {limit = 5} = {}) {
  const raw = Array.isArray(value) ? value : value && Array.isArray(value.actions) ? value.actions : [];
  return raw.filter(item => item && typeof item === 'object').slice(0, Math.max(1, limit));
}

/**
 * 依次执行插件提议的动作。单个动作被拒不影响其它动作。
 * @returns {{applied: Array, rejected: Array}}
 */
export function applyPluginActions(home, roleId, actions, {pluginId = 'plugin', limit = 5, note = ''} = {}) {
  const applied = [];
  const rejected = [];
  for (const action of normalizePluginActions(actions, {limit})) {
    const kind = String(action.action || action.type || '').trim();
    if (!ALLOWED_ACTIONS.has(kind)) {
      rejected.push({action: kind, error: '插件不能提交这种动作'});
      continue;
    }
    try {
      const result = home.apply({
        roleId,
        action: kind,
        room: action.room,
        place: action.place,
        object: action.object,
        item: action.item,
        x: action.x,
        y: action.y,
        note: note || '来自插件 ' + pluginId,
        source: 'plugin:' + pluginId,
      });
      applied.push({action: kind, eventId: result.event.id, text: result.event.text});
    } catch (error) {
      rejected.push({action: kind, error: String(error?.message || error)});
    }
  }
  return {applied, rejected};
}
