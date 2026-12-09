// Unified adapter registry and standard health contract for optional external capabilities.
// Pure ESM module with zero Electron or concrete external-adapter imports.

const ADAPTER_STATUSES = Object.freeze(['available', 'degraded', 'unavailable', 'unchecked']);

function safeStatus(value, available) {
  if (ADAPTER_STATUSES.includes(value)) return value;
  return available ? 'available' : 'unavailable';
}

export function normalizeAdapterHealth(id, raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const available = source.available === true;
  const status = safeStatus(source.status, available);
  const detail = typeof source.detail === 'string' && source.detail.trim() ? source.detail.trim() : null;
  const capabilities =
    source.capabilities && typeof source.capabilities === 'object' && !Array.isArray(source.capabilities)
      ? Object.freeze({...source.capabilities})
      : Object.freeze({});
  return Object.freeze({
    id,
    available,
    status,
    ...(detail ? {detail} : {}),
    capabilities,
  });
}

export function createUnavailableAdapter(id, detail, capabilities = {}) {
  const snapshot = normalizeAdapterHealth(id, {
    available: false,
    status: 'unavailable',
    detail,
    capabilities,
  });
  return Object.freeze({
    id,
    get available() {
      return false;
    },
    health: () => snapshot,
    probe: async () => snapshot,
    close: async () => {},
  });
}

export function createAdapterRegistry(initial = []) {
  const entries = new Map();

  function register(adapter) {
    if (!adapter || typeof adapter !== 'object' || typeof adapter.id !== 'string' || !adapter.id.trim()) {
      throw TypeError('适配器必须声明非空字符串 id。');
    }
    if (typeof adapter.health !== 'function') {
      throw TypeError(`适配器 ${adapter.id} 必须实现 health() 方法。`);
    }
    entries.set(adapter.id, adapter);
    return adapter;
  }

  for (const item of initial) {
    if (item) register(item);
  }

  function safeHealth(id, adapter) {
    try {
      return normalizeAdapterHealth(id, adapter.health());
    } catch (error) {
      return normalizeAdapterHealth(id, {
        available: false,
        status: 'unavailable',
        detail: String(error?.message || '健康探测异常').slice(0, 200),
      });
    }
  }

  function health() {
    const adapters = {};
    const available = [];
    const degraded = [];
    const unavailable = [];
    for (const [id, adapter] of entries) {
      const info = safeHealth(id, adapter);
      adapters[id] = info;
      if (info.status === 'available') available.push(id);
      else if (info.status === 'degraded') degraded.push(id);
      else if (info.status === 'unavailable') unavailable.push(id);
    }
    return Object.freeze({
      adapters: Object.freeze(adapters),
      available: Object.freeze(available),
      degraded: Object.freeze(degraded),
      unavailable: Object.freeze(unavailable),
    });
  }

  async function probeAll() {
    await Promise.allSettled(
      [...entries.values()].map(adapter => (typeof adapter.probe === 'function' ? adapter.probe() : null))
    );
    return health();
  }

  async function closeAll() {
    const results = await Promise.allSettled(
      [...entries.values()].map(adapter => (typeof adapter.close === 'function' ? adapter.close() : null))
    );
    const failed = results.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
  }

  return Object.freeze({
    register,
    get: id => entries.get(id) ?? null,
    has: id => entries.has(id),
    list: () => [...entries.keys()],
    health,
    probeAll,
    closeAll,
  });
}
