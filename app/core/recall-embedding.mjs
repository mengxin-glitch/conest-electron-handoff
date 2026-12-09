import {fork} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync, realpathSync, statSync} from 'node:fs';
import {join, isAbsolute, relative, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_IN_FLIGHT = 4;
const MAX_ROWS = 64;
const MAX_TEXT_UNITS = 8192;
const REQUIRED_FILES = [
  'worker.mjs',
  'model-manifest.json',
  'model/model_quantized.onnx',
  'model/tokenizer.json',
  'model/tokenizer_config.json',
  'node_modules/@huggingface/tokenizers/package.json',
];
const CPU_RUNTIMES = ['node_modules/onnxruntime-node/package.json', 'node_modules/onnxruntime-web/package.json'];

function ownFile(file) {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && stat.nlink === 1 && stat.size > 0 && relative(file, realpathSync.native(file)) === '';
  } catch {
    return false;
  }
}

function hasLocalFiles(engine, dedicated) {
  const exists = file => {
    const location = resolve(engine, file);
    if (dedicated) return ownFile(location);
    try {
      return statSync(location).isFile();
    } catch {
      return false;
    }
  };
  return REQUIRED_FILES.every(exists) && (dedicated ? CPU_RUNTIMES.some(exists) : exists(CPU_RUNTIMES[0]));
}

function textForModel(value) {
  return value.trim().slice(0, MAX_TEXT_UNITS);
}

function isIdentifier(value) {
  return (typeof value === 'string' && value.length > 0) || Number.isFinite(value);
}

function prepareRows(rows) {
  const unique = new Map();
  for (const row of rows.slice(0, MAX_ROWS)) {
    if (!row || !isIdentifier(row.id) || !isIdentifier(row.version) || typeof row.content !== 'string') continue;
    const {id, version, content} = row;
    const text = textForModel(content);
    if (!text) continue;
    const key = createHash('sha256')
      .update(JSON.stringify([id, version]))
      .update('\0')
      .update(content, 'utf16le')
      .digest('hex');
    unique.set(id, {id, key, text});
  }
  return [...unique.values()];
}

function childEnv(dedicated) {
  const env = {};
  if (process.platform === 'win32' && isAbsolute(process.env.SystemRoot || '')) {
    env.SystemRoot = process.env.SystemRoot;
    if (dedicated) {
      env.WINDIR = env.SystemRoot;
      env.PATH = join(env.SystemRoot, 'System32');
    }
  }
  if (dedicated) env.PATH ??= '';
  else if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/** Local scoring only. Candidate snapshots have already passed role/source checks.
 * On a release build, the trusted host supplies its dedicated executable.
 */
export function createRecallEmbedder(projectRoot, options = {}) {
  const engine = typeof projectRoot === 'string' && projectRoot ? resolve(projectRoot, 'recall-engine') : null;
  const dedicated = Object.hasOwn(options || {}, 'execPath');
  const executable =
    dedicated && typeof options.execPath === 'string' && isAbsolute(options.execPath)
      ? resolve(options.execPath)
      : null;
  const requestedTimeout = options?.timeoutMs;
  const timeoutMs =
    Number.isInteger(requestedTimeout) && requestedTimeout >= 1 && requestedTimeout <= 30000
      ? requestedTimeout
      : DEFAULT_TIMEOUT_MS;
  let enabled = Boolean(
    engine && (!dedicated || (executable && ownFile(executable))) && hasLocalFiles(engine, dedicated)
  );
  let closed = false;
  let current = null;
  let closing;
  let sequence = 0;

  function finish(state, id, result) {
    const request = state.pending.get(id);
    if (!request) return;
    state.pending.delete(id);
    clearTimeout(request.timer);
    request.resolve(result);
  }

  function failPending(state) {
    for (const id of state.pending.keys()) finish(state, id, new Map());
  }

  function stop(state, disable = false) {
    if (disable) enabled = false;
    if (state.stopping) return;
    state.stopping = true;
    failPending(state);
    state.child.ref();
    state.child.channel?.ref();
    try {
      if (!state.child.kill('SIGKILL') && state.child.connected) state.child.disconnect();
    } catch {
      // Child exit may have already closed the channel. Its close event owns reaping.
    }
  }

  function start() {
    let child;
    try {
      if (dedicated && (!ownFile(executable) || !hasLocalFiles(engine, true))) {
        enabled = false;
        return null;
      }
      child = fork(resolve(engine, 'worker.mjs'), [], {
        cwd: engine,
        ...(dedicated ? {execPath: executable} : {}),
        execArgv: dedicated ? ['--no-global-search-paths'] : [],
        env: childEnv(dedicated),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      });
    } catch {
      enabled = false;
      return null;
    }
    const state = {child, pending: new Map(), stopping: false, done: null};
    state.done = new Promise(resolveDone => {
      child.once('close', () => {
        if (!state.stopping) enabled = false;
        failPending(state);
        if (current === state) current = null;
        resolveDone();
      });
    });
    child.on('error', () => {
      if (!state.stopping) stop(state, true);
    });
    child.on('message', message => {
      if (state.stopping || !message || typeof message !== 'object') return;
      if (message.kind === 'unavailable') {
        stop(state, true);
        return;
      }
      if (message.kind !== 'scores' || !Array.isArray(message.entries)) return;
      const request = state.pending.get(message.requestId);
      if (!request) return;
      if (performance.now() >= request.deadline) {
        stop(state);
        return;
      }
      const result = new Map();
      for (const entry of message.entries) {
        if (!Array.isArray(entry)) continue;
        const [id, value] = entry;
        if (request.ids.has(id) && Number.isFinite(value) && value >= -1 && value <= 1) result.set(id, value);
      }
      finish(state, message.requestId, result);
    });
    // Outstanding score timers or stop() hold the event loop as needed.
    child.unref();
    child.channel?.unref();
    return state;
  }

  async function score(query, rows) {
    if (!enabled || closed || typeof query !== 'string' || !Array.isArray(rows)) return new Map();
    if (current?.stopping || current?.pending.size >= MAX_IN_FLIGHT) return new Map();
    const deadline = performance.now() + timeoutMs;
    let text;
    let prepared;
    try {
      text = textForModel(query);
      if (!text) return new Map();
      prepared = prepareRows(rows);
    } catch {
      return new Map();
    }
    const firstBudget = deadline - performance.now();
    if (!prepared.length || firstBudget <= 0) return new Map();
    const state = current ?? (current = start());
    if (!state) return new Map();
    const requestId = ++sequence;
    const budget = deadline - performance.now();
    if (budget <= 0) {
      stop(state);
      return new Map();
    }
    return new Promise(resolveResult => {
      const timer = setTimeout(() => stop(state), Math.ceil(budget));
      state.pending.set(requestId, {
        resolve: resolveResult,
        timer,
        deadline,
        ids: new Set(prepared.map(row => row.id)),
      });
      try {
        state.child.send({requestId, query: text, rows: prepared}, error => {
          if (error && !state.stopping && state.pending.has(requestId)) stop(state, true);
        });
      } catch {
        stop(state, true);
      }
    });
  }

  function close() {
    if (!closed) {
      closed = true;
      if (current) {
        const state = current;
        stop(state);
        closing = state.done;
      } else {
        closing = Promise.resolve();
      }
    }
    return closing;
  }

  return {
    get available() {
      return enabled && !closed;
    },
    score,
    close,
  };
}
