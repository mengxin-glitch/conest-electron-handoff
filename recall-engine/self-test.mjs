import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRecallEmbedder } from '../app/core/recall-embedding.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const row = (id, content, version = 1) => ({ id, version, content });
const scenarios = [
  {
    name: '单车补胎', query: '自行车轮胎没气怎么处理',
    target: '单车爆胎后要找到内胎漏气的地方，再贴补胎片。',
    distractor: '电动汽车充电桩通常安装在停车场附近。',
    unrelated: '图书馆新设了一个民俗摄影展位。',
  },
  {
    name: '豆沙浓稠', query: '做出来的红豆沙太稀了怎么补救',
    target: '豆馅含水过多的时候回锅小火收干，持续用木铲翻动。',
    distractor: '烤面包前可以在表面刷一层蛋液。',
    unrelated: '暴雨过后要检查山路是否出现落石。',
  },
  {
    name: '猫咪磨爪', query: '小猫总抓沙发，有什么办法',
    target: '给幼年猫咪放置磨爪板，能减少它对布艺家具的破坏。',
    distractor: '幼年猫咪的饮水碗需要经常清洁。',
    unrelated: '冬天可以在室外观测猎户座。',
  },
];

function rounded(value) {
  return Number(value.toFixed(4));
}

async function timed(fn) {
  const start = performance.now();
  return { value: await fn(), ms: Math.round(performance.now() - start) };
}

function validateScores(result, size) {
  assert.ok(result instanceof Map);
  assert.equal(result.size, size);
  for (const value of result.values()) assert.ok(Number.isFinite(value) && value >= -1 && value <= 1);
}

const embedder = createRecallEmbedder(root);
assert.equal(embedder.available, true, '本机模型和隔离依赖必须已安装');
let coldStartMs;
let candidate64Ms;
let cacheHit64Ms;
const scores = [];
try {
  for (const scenario of scenarios) {
    const { name, query, target, distractor, unrelated } = scenario;
    const { value, ms } = await timed(() => embedder.score(query, [
      row('distractor', distractor), row('unrelated', unrelated), row('target', target), row('identical', query),
    ]));
    coldStartMs ??= ms;
    validateScores(value, 4);
    assert.ok(value.get('identical') > 0.9999, name);
    assert.ok(value.get('target') > value.get('distractor') + 0.02, name);
    assert.ok(value.get('target') > value.get('unrelated') + 0.1, name);
    scores.push({ name, identical: rounded(value.get('identical')), target: rounded(value.get('target')),
      distractor: rounded(value.get('distractor')), unrelated: rounded(value.get('unrelated')) });
  }

  const { query, target, unrelated } = scenarios[0];
  const original = await embedder.score(query, [row('edited', target, 1)]);
  const changedBody = await embedder.score(query, [row('edited', unrelated, 1)]);
  const changedVersion = await embedder.score(query, [row('edited', unrelated, 2)]);
  validateScores(original, 1);
  validateScores(changedBody, 1);
  validateScores(changedVersion, 1);
  assert.ok(original.get('edited') > changedBody.get('edited') + 0.2, '同 ID 同版本正文变化不应命中旧向量');
  assert.ok(Math.abs(changedBody.get('edited') - changedVersion.get('edited')) < 1e-6, '仅更新版本不改变同正文评分');

  const candidates = Array.from({ length: 65 }, (_, i) => row(i, `合成候选 ${i}，${i % 2 ? target : unrelated}`));
  const all = await timed(() => embedder.score(query, candidates));
  const warm = await timed(() => embedder.score(query, candidates));
  validateScores(all.value, 64);
  assert.ok(!all.value.has(64), '最多处理前 64 条');
  assert.deepEqual(warm.value, all.value, '进程内缓存命中保留相同评分');
  candidate64Ms = all.ms;
  cacheHit64Ms = warm.ms;

  validateScores(await embedder.score('   ', candidates), 0);
  validateScores(await embedder.score(query, [row('blank', ' ')]), 0);

  const pending = embedder.score(query, [row('closing', target)]);
  const closing = embedder.close();
  assert.equal(closing, embedder.close(), '关闭应幂等');
  validateScores(await pending, 0);
  await closing;
  assert.equal(embedder.available, false);
  validateScores(await embedder.score(query, [row('closed', target)]), 0);
} finally {
  await embedder.close();
}

const missing = createRecallEmbedder(resolve(root, 'recall-engine', 'not-installed-fixture'));
assert.equal(missing.available, false);
validateScores(await missing.score('合成测试', [row('missing', '合成候选')]), 0);
await missing.close();

const timeout = createRecallEmbedder(root, { timeoutMs: 100 });
let timeoutMs;
try {
  const text = '合成测试用长文本，描述架空的植物观察与整理方法。'.repeat(20);
  const requests = [
    timeout.score(text, Array.from({ length: 64 }, (_, i) => row(i, `${i}${text}`))),
    timeout.score('总是排在长请求后面的测试查询', [row('queued', text)]),
  ];
  const expired = await timed(() => Promise.all(requests));
  timeoutMs = expired.ms;
  for (const result of expired.value) validateScores(result, 0);
  assert.ok(expired.ms < 2500, '超时返回应及时，不依赖正在运行的原生推理结束');
  assert.equal(timeout.available, true, '超时属于可恢复状态');
} finally {
  await timeout.close();
}

console.log(JSON.stringify({ status: 'passed', node: process.version, platform: `${process.platform}-${process.arch}`,
  scores, coldStartMs, candidate64Ms, cacheHit64Ms, timeoutMs, exercised: ['missing', 'empty', 'content-version', '64-limit', 'timeout-queue', 'close'] }, null, 2));
