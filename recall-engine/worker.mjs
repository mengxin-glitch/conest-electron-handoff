import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Tokenizer } from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-node';

const MAX_TOKENS = 192;
const MAX_CACHE_ITEMS = 512;
const DIMENSIONS = 512;
const OUTPUT = 'last_hidden_state';
const cache = new Map();

async function checkedAsset(assets, name) {
  const asset = assets[name];
  const bytes = await readFile(new URL(`./model/${name}`, import.meta.url));
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (!asset || bytes.length !== asset.size || hash !== asset.sha256) throw new Error('ASSET_INTEGRITY');
  return bytes;
}

async function loadEncoder() {
  const { files } = JSON.parse(await readFile(new URL('./model-manifest.json', import.meta.url), 'utf8'));
  const [model, tokenizerBytes, configBytes] = await Promise.all([
    checkedAsset(files, 'model_quantized.onnx'),
    checkedAsset(files, 'tokenizer.json'),
    checkedAsset(files, 'tokenizer_config.json'),
  ]);
  const tokenizerJSON = JSON.parse(tokenizerBytes.toString('utf8'));
  const tokenizerConfig = JSON.parse(configBytes.toString('utf8'));
  const tokenizer = new Tokenizer(tokenizerJSON, tokenizerConfig);
  const clsId = tokenizerJSON.model.vocab[tokenizerConfig.cls_token];
  const sepId = tokenizerJSON.model.vocab[tokenizerConfig.sep_token];

  ort.env.logLevel = 'fatal';
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ['cpu'],
    executionMode: 'sequential',
    graphOptimizationLevel: 'all',
    intraOpNumThreads: 2,
    interOpNumThreads: 1,
    logSeverityLevel: 4,
  });
  if (!session.outputNames.includes(OUTPUT)) throw new Error('MODEL_OUTPUT');
  return { tokenizer, clsId, sepId, session };
}

async function embed({ tokenizer, clsId, sepId, session }, text) {
  let ids = tokenizer.encode(text, { add_special_tokens: true }).ids;
  if (ids.length > MAX_TOKENS) ids = [...ids.slice(0, MAX_TOKENS - 1), sepId];
  if (ids[0] !== clsId || ids.at(-1) !== sepId) throw new Error('TOKENIZER_LAYOUT');
  const shape = [1, ids.length];
  const feeds = {
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), shape),
    attention_mask: new ort.Tensor('int64', new BigInt64Array(ids.length).fill(1n), shape),
    token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), shape),
  };
  let output;
  try {
    output = (await session.run(feeds, [OUTPUT]))[OUTPUT];
    if (output.type !== 'float32' || output.dims[0] !== 1 || output.dims[1] !== ids.length || output.dims[2] !== DIMENSIONS) {
      throw new Error('MODEL_SHAPE');
    }
    const vector = output.data.slice(0, DIMENSIONS); // BGE uses the first ([CLS]) representation.
    let squaredNorm = 0;
    for (const value of vector) squaredNorm += value * value;
    const norm = Math.sqrt(squaredNorm);
    if (!Number.isFinite(norm) || norm <= 0) throw new Error('MODEL_VECTOR');
    for (let i = 0; i < vector.length; i++) vector[i] /= norm;
    return vector;
  } finally {
    output?.dispose();
    for (const tensor of Object.values(feeds)) tensor.dispose();
  }
}

async function rowVector(encoder, { key, text }) {
  let vector = cache.get(key);
  if (vector) cache.delete(key);
  else vector = await embed(encoder, text);
  cache.set(key, vector);
  if (cache.size > MAX_CACHE_ITEMS) cache.delete(cache.keys().next().value);
  return vector;
}

function cosine(query, row) {
  let dot = 0;
  for (let i = 0; i < query.length; i++) dot += query[i] * row[i];
  return Math.min(1, Math.max(-1, dot));
}

function reply(message) {
  if (process.connected) process.send(message, () => {});
}

let encoder;
let failed = false;
let queue = Promise.resolve();

async function score({ requestId, query, rows }) {
  if (failed) return;
  if (!encoder) {
    try {
      encoder = await loadEncoder();
    } catch {
      failed = true;
      reply({ kind: 'unavailable' });
      return;
    }
  }
  try {
    const queryVector = await embed(encoder, query);
    const entries = [];
    // Independent runs preserve a row's quantized result regardless of candidate composition.
    for (const row of rows) entries.push([row.id, cosine(queryVector, await rowVector(encoder, row))]);
    reply({ kind: 'scores', requestId, entries });
  } catch {
    reply({ kind: 'scores', requestId, entries: [] });
  }
}

if (typeof process.send === 'function') {
  process.on('message', message => {
    queue = queue.then(() => score(message)).catch(() => {});
  });
  process.on('disconnect', () => process.exit(0));
}
