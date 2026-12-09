import {createRecallEmbedder} from '../../core/recall-embedding.mjs';
import {normalizeAdapterHealth} from './index.mjs';

const DEGRADED_DETAIL = '未检测到本地向量召回资产，已优雅降级为概念与词匹配召回。';
const READY_DETAIL = '本地向量召回引擎已就绪。';

/**
 * Standard IRecallAdapter wrapping core/recall-embedding.mjs with graceful concept fallback.
 */
export function createRecallAdapter(projectRoot, options = {}) {
  const {embedderFactory = createRecallEmbedder, ...embedderOptions} = options || {};
  let embedder = null;
  let initError = null;
  try {
    embedder = embedderFactory(projectRoot, embedderOptions);
  } catch (error) {
    initError = String(error?.message || '向量召回初始化失败').slice(0, 200);
  }

  const isAvailable = () => Boolean(embedder?.available);

  function health() {
    const ready = isAvailable();
    return normalizeAdapterHealth('recall', {
      available: ready,
      status: ready ? 'available' : 'degraded',
      detail: ready ? READY_DETAIL : initError || DEGRADED_DETAIL,
      capabilities: {
        semantic: ready,
        conceptFallback: true,
      },
    });
  }

  return Object.freeze({
    id: 'recall',
    get available() {
      return isAvailable();
    },
    score: (query, rows) => (embedder ? embedder.score(query, rows) : Promise.resolve(new Map())),
    health,
    probe: async () => health(),
    close: () => (embedder ? embedder.close() : Promise.resolve()),
  });
}
