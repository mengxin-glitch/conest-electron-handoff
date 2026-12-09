import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PluginGuard} from './plugin-guard.mjs';
import {applyPluginActions} from './plugin-actions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HOST = path.join(HERE, '..', 'plugins', 'host.mjs');

// 插件执行入口：登记处决定「能不能开」，防护层决定「炸了怎么办」，
// 核心决定「它提议的动作做不做」。三者分开，谁都不越界。
export class PluginRunner {
  constructor(studio, {hostPath = DEFAULT_HOST, timeoutMs = 3000, maxFailures = 3} = {}) {
    this.studio = studio;
    this.db = studio.db;
    this.home = studio.home;
    this.registry = studio.plugins;
    this.guard = new PluginGuard({
      hostPath,
      pluginsDir: this.registry.directory,
      timeoutMs,
      maxFailures,
      isBlocked: () => this.safe(),
    });
  }

  safe() {
    return this.db.setting('safe.mode', null)?.active === true;
  }

  /** 调一个已开启的插件。安全模式或未开启时直接拒绝，不惊动宿主。 */
  async call(roleId, pluginId, method, args = {}) {
    if (this.safe()) throw Object.assign(new Error('安全模式：插件暂不可用'), {code: 'SAFE_MODE'});
    if (!this.registry.entry(pluginId)) throw Object.assign(new Error('没有这个插件'), {code: 'PLUGIN_MISSING'});
    if (!this.registry.enabled(pluginId))
      throw Object.assign(new Error('这个插件还没有开启'), {code: 'PLUGIN_DISABLED'});
    const state = this.home.snapshot(roleId);
    const context = {
      roleId,
      place: state.actor?.place ?? null,
      objects: Object.keys(state.furniture || {}),
    };
    const result = await this.guard.call(pluginId, method, {...args, context});
    const applied = applyPluginActions(this.home, roleId, result?.actions, {pluginId});
    return {
      text: typeof result?.text === 'string' ? result.text : '',
      applied: applied.applied,
      rejected: applied.rejected,
      health: this.guard.status(),
    };
  }

  status() {
    return {
      safe: this.safe(),
      plugins: this.registry.list(),
      guard: this.guard.status(),
    };
  }

  async stop() {
    await this.guard.stop();
  }
}
