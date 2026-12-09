import assert from 'node:assert/strict';
import {test} from 'node:test';
import {GENERATION_PRESETS, LOW_RISK_TEMPERATURE, isPresetId, isSteadyGeneration, resolveGeneration} from './generation-profile.mjs';

test('档位映射固定，不随顺序变化', () => {
  assert.equal(GENERATION_PRESETS.steady.temperature, 0.7);
  assert.equal(GENERATION_PRESETS.natural.temperature, 0.9);
  assert.equal(GENERATION_PRESETS.lively.temperature, 1.15);
  assert.deepEqual(Object.keys(GENERATION_PRESETS), ['steady', 'natural', 'lively']);
});

test('未设置档位时保持原行为：沿用自定义温度或交给服务商', () => {
  assert.equal(resolveGeneration({temperature: 1.3}, undefined).temperature, 1.3);
  assert.equal(resolveGeneration({temperature: 1.3}, undefined).generationSource, 'custom');
  assert.equal(resolveGeneration({}, undefined).temperature, null);
  assert.equal(resolveGeneration({}, undefined).generationSource, 'provider-default');
  assert.equal(resolveGeneration(null, undefined).temperature, null);
  assert.equal(resolveGeneration({temperature: null}, undefined).temperature, null);
});

test('设置档位后覆盖自定义温度', () => {
  const config = {temperature: 1.8, temperaturePreset: 'lively'};
  const resolved = resolveGeneration(config, undefined);
  assert.equal(resolved.temperature, 1.15);
  assert.equal(resolved.generationSource, 'preset');
  // 不得就地修改冻结的配置
  assert.equal(config.temperature, 1.8);
  assert.notEqual(resolved, config);
});

test('非法档位被忽略，回落到自定义温度', () => {
  for (const bad of ['wild', 'STEADY', 1, {}, [], true]) {
    const resolved = resolveGeneration({temperature: 1.1, temperaturePreset: bad}, undefined);
    assert.equal(resolved.temperature, 1.1, '拒绝非法档位：' + String(bad));
    assert.equal(resolved.temperaturePreset, null);
  }
  assert.equal(isPresetId('steady'), true);
  assert.equal(isPresetId('wild'), false);
  assert.equal(isPresetId(undefined), false);
});

test('记忆提议无论档位与自定义温度如何，一律固定为稳', () => {
  for (const config of [{temperaturePreset: 'lively'}, {temperature: 1.6}, {}, {temperaturePreset: 'lively', temperature: 1.9}]) {
    const resolved = resolveGeneration(config, 'chat_memory_candidate');
    assert.equal(resolved.temperature, GENERATION_PRESETS.steady.temperature);
    assert.equal(resolved.generationSource, 'mandatory');
  }
});

test('其它任务类型不触发强制低温', () => {
  for (const action of ['story_turn', 'contact_proposal', 'web_summary', 'bili_feedback', undefined, null]) {
    assert.equal(resolveGeneration({temperaturePreset: 'lively'}, action).generationSource, 'preset');
  }
});

test('自动保留的低温门槛', () => {
  assert.equal(LOW_RISK_TEMPERATURE, 0.85);
  assert.equal(isSteadyGeneration(0.7), true);
  assert.equal(isSteadyGeneration(0.85), true);
  assert.equal(isSteadyGeneration(0.86), false);
  assert.equal(isSteadyGeneration(0.9), false);
  assert.equal(isSteadyGeneration(null), false);
  assert.equal(isSteadyGeneration(undefined), false);
  assert.equal(isSteadyGeneration('0.7'), false);
  // 强制低温的记忆提议轮次必然落在门槛内
  assert.equal(isSteadyGeneration(resolveGeneration({temperaturePreset: 'lively'}, 'chat_memory_candidate').temperature), true);
});

test('保留配置的其它字段，供下游继续使用', () => {
  const resolved = resolveGeneration({model: 'x', maxOutputTokens: 900, maxHistoryChars: 5000, temperaturePreset: 'steady'}, undefined);
  assert.equal(resolved.model, 'x');
  assert.equal(resolved.maxOutputTokens, 900);
  assert.equal(resolved.maxHistoryChars, 5000);
  assert.equal(resolved.temperature, 0.7);
});
