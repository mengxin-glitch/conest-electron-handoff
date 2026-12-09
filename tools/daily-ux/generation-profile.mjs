// 纯逻辑：把「发挥度」翻译成实际生成温度。不读写数据库，不做 IO。
// 设计约束：风险判断只看配置与任务类型，绝不读对话文本。

export const GENERATION_PRESETS = Object.freeze({
  steady: Object.freeze({label: '稳', temperature: 0.7}),
  natural: Object.freeze({label: '自然', temperature: 0.9}),
  lively: Object.freeze({label: '活泼', temperature: 1.15}),
});

export const PRESET_IDS = Object.freeze(Object.keys(GENERATION_PRESETS));

// 低于等于这个温度，才允许「自动保留记忆」这类不可逆操作。
export const LOW_RISK_TEMPERATURE = 0.85;

// 这几类任务的内容会直接变成证据，必须固定低温，不允许跟随用户档位。
const MANDATORY = Object.freeze({
  chat_memory_candidate: 'steady',
});

export function isPresetId(value) {
  return typeof value === 'string' && Object.hasOwn(GENERATION_PRESETS, value);
}

/**
 * 根据角色配置与该轮任务类型，算出这一轮真正要提交的温度。
 * @param {object|null} config  model_configs.settings（已冻结）
 * @param {string|undefined} action  task.input_json.action，普通聊天为 undefined
 * @returns {object} 新的 config 副本，temperature 已被替换
 */
export function resolveGeneration(config, action) {
  const source = config && typeof config === 'object' ? config : {};
  const presetId = isPresetId(source.temperaturePreset) ? source.temperaturePreset : null;
  const presetTemperature = presetId ? GENERATION_PRESETS[presetId].temperature : null;
  const customTemperature = Number.isFinite(source.temperature) ? source.temperature : null;
  const mandatoryId = typeof action === 'string' && Object.hasOwn(MANDATORY, action) ? MANDATORY[action] : null;
  const mandatoryTemperature = mandatoryId ? GENERATION_PRESETS[mandatoryId].temperature : null;
  const temperature = mandatoryTemperature ?? presetTemperature ?? customTemperature;
  return {
    ...source,
    temperature,
    temperaturePreset: presetId,
    generationSource: mandatoryId ? 'mandatory' : presetId ? 'preset' : customTemperature !== null ? 'custom' : 'provider-default',
  };
}

/** 这一轮是否稳到可以作为「自动保留」的依据。 */
export function isSteadyGeneration(temperature) {
  return Number.isFinite(temperature) && temperature <= LOW_RISK_TEMPERATURE;
}

/** 给界面用的档位说明，避免两边文案漂移。 */
export function presetChoices() {
  return [
    {value: '', label: '跟随自定义温度'},
    ...PRESET_IDS.map(id => ({value: id, label: GENERATION_PRESETS[id].label + ' · ' + {
      steady: '复述事实、确认约定',
      natural: '日常聊天',
      lively: '写稿、玩闹',
    }[id]})),
  ];
}
