import assert from 'node:assert/strict';
import test from 'node:test';
import {ESLint} from 'eslint';
import {coreGrowthProblems, growthRules, measureCore} from '../scripts/check-core-growth.mjs';

const file = 'core/growth-fixture.mjs';

function source(branches) {
  const checks = Array.from({length: branches}, (_, index) => `  if (value === ${index}) return ${index};`);
  return ['export function choose(value) {', ...checks, '  return null;', '}', ''].join('\n');
}

test('the core growth check rejects new excess and existing hotspots that grow', async () => {
  const eslint = new ESLint({allowInlineConfig: false, overrideConfig: {rules: growthRules}});
  const measure = async (branches, blankLines) =>
    measureCore(await eslint.lintText('\n'.repeat(blankLines) + source(branches), {filePath: file}));
  const original = await measure(25, 480);
  assert.deepEqual(original[file], {lines: 508, complexity: {"Function 'choose'": [26]}});
  assert.deepEqual(coreGrowthProblems(original, original), []);
  assert.deepEqual(coreGrowthProblems(original, {}), [
    `${file} has 508 lines, above 500.`,
    `${file} Function 'choose' has complexity 26, above 25.`,
  ]);
  const grown = await measure(26, 480);
  assert.deepEqual(coreGrowthProblems(grown, original), [
    `${file} has 509 lines, above 508.`,
    `${file} Function 'choose' has complexity 27, above 26.`,
  ]);
  assert.deepEqual(coreGrowthProblems(await measure(24, 0), original), []);
});
