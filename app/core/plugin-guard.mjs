import {spawn} from 'node:child_process';
import readline from 'node:readline';

// 核心侧调用器：给插件调用加超时、熔断和重启，插件怎么炸都炸不到核心。
const STATE = Object.freeze({
  stopped: 'stopped',
  running: 'running',
  crashed: 'crashed',
  open: 'open',
});

export class PluginGuard {
  constructor({
    hostPath,
    pluginsDir,
    nodePath = process.execPath,
    timeoutMs = 3000,
    maxFailures = 3,
    openMs = 30_000,
    restartDelayMs = 150,
    isBlocked = null,
    log = () => {},
  }) {
    Object.assign(this, {
      hostPath,
      pluginsDir,
      nodePath,
      timeoutMs,
      maxFailures,
      openMs,
      restartDelayMs,
      isBlocked,
      log,
    });
    this.child = null;
    this.ready = null;
    this.state = STATE.stopped;
    this.failures = 0;
    this.restarts = 0;
    this.openUntil = 0;
    this.lastError = '';
    this.pending = new Map();
    this.seq = 0;
    this.queue = Promise.resolve();
  }

  status() {
    return {
      state: this.state,
      failures: this.failures,
      restarts: this.restarts,
      circuitOpen: this.state === STATE.open,
      openUntil: this.openUntil || null,
      lastError: this.lastError,
    };
  }

  _spawn() {
    if (this.child) return this.ready;
    const child = spawn(this.nodePath, [this.hostPath, '--plugins', this.pluginsDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('宿主启动超时')), Math.max(2000, this.timeoutMs));
      const rl = readline.createInterface({input: this.child.stdout});
      let settled = false;
      rl.on('line', line => {
        if (!line.trim()) return;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          return;
        }
        if (frame.ready && !settled) {
          settled = true;
          clearTimeout(timer);
          this.state = STATE.running;
          resolve(frame);
          return;
        }
        const slot = this.pending.get(frame.seq);
        if (slot) {
          this.pending.delete(frame.seq);
          slot.resolve(frame);
        }
      });
      this.child.stderr.on('data', chunk => this.log(String(chunk).trim()));
      this.child.on('exit', code => {
        const wasReady = settled;
        if (this.child === child) {
          this.child = null;
          this.ready = null;
        }
        for (const slot of this.pending.values()) slot.reject(new Error('宿主已退出'));
        this.pending.clear();
        if (wasReady) {
          this.state = STATE.crashed;
          this.lastError = '宿主退出，代码 ' + code;
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('宿主启动失败，代码 ' + code));
        }
      });
      this.child.on('error', error => {
        this.lastError = String(error?.message || error);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
    }).catch(error => {
      this.child = null;
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  _kill() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    if (!child) return;
    try {
      child.stdin?.destroy();
    } catch {}
    try {
      child.stdout?.destroy();
    } catch {}
    try {
      child.stderr?.destroy();
    } catch {}
    try {
      child.kill('SIGKILL');
    } catch {}
    try {
      child.unref?.();
    } catch {}
  }

  _trip() {
    if (this.failures >= this.maxFailures) {
      this.state = STATE.open;
      this.openUntil = Date.now() + this.openMs;
    }
  }

  /** 调用一个插件方法。成功返回值，失败抛出带 code 的错误。 */
  call(pluginId, method, args = {}, {timeoutMs} = {}) {
    const run = () => this._callOnce(pluginId, method, args, timeoutMs ?? this.timeoutMs);
    const task = this.queue.then(run, run);
    this.queue = task.catch(() => {});
    return task;
  }

  async _callOnce(pluginId, method, args, timeoutMs) {
    if (typeof this.isBlocked === 'function' && this.isBlocked()) {
      throw Object.assign(new Error('插件已停用'), {code: 'PLUGIN_BLOCKED'});
    }
    if (this.state === STATE.open && Date.now() < this.openUntil) {
      throw Object.assign(new Error('插件暂时停用：连续失败过多'), {code: 'circuit_open'});
    }
    if (this.state === STATE.open) {
      this.state = STATE.stopped; // 冷却结束，允许再试
      this.failures = 0;
    }
    if (this.child && this.state === STATE.crashed) {
      await new Promise(resolve => setTimeout(resolve, this.restartDelayMs));
      this.restarts += 1;
    }
    await this._spawn();

    const seq = ++this.seq;
    const frame = JSON.stringify({seq, plugin: pluginId, method, args});
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(Object.assign(new Error('插件超时，已重启宿主'), {code: 'plugin_timeout'}));
      }, timeoutMs);
      this.pending.set(seq, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(frame + '\n', error => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(seq);
          reject(error);
        }
      });
    });

    try {
      const result = await response;
      if (!result.ok) {
        this.lastError = String(result.error || '插件报错');
        throw Object.assign(new Error(this.lastError), {code: 'plugin_error'});
      }
      this.failures = 0;
      return result.value;
    } catch (error) {
      this.failures += 1;
      this.lastError = String(error?.message || error);
      // 超时多半是插件卡住，杀掉宿主让它重来，不让核心一起卡。
      if (error?.code === 'plugin_timeout') this._kill();
      this._trip();
      throw error;
    }
  }

  async stop() {
    this._kill();
    this.state = STATE.stopped;
    this.pending.clear();
  }
}
