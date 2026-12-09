import fs from 'node:fs';
import path from 'node:path';

const API_VERSION = 1;

// 插件登记处：只管「有哪些插件、哪个开着」，不负责加载。
// 默认全关；开启状态存在核心设置里，重启后保留。
export class PluginRegistry {
  constructor(studio, {directory} = {}) {
    this.studio = studio;
    this.db = studio.db;
    const base = studio?.db?.directory || '';
    this.directory = directory || (base ? path.join(path.dirname(base), 'plugins') : '');
  }

  key(id) {
    return 'plugins.enabled.' + id;
  }

  enabled(id) {
    return this.db.setting(this.key(id), false) === true;
  }

  setEnabled(id, on) {
    if (!this.entry(id)) throw new Error('没有这个插件');
    this.db.setSetting(this.key(id), on === true);
    return this.enabled(id);
  }

  /** 读目录里的清单，坏掉的只记录原因，不抛错。 */
  scan() {
    const found = [];
    const broken = [];
    if (!this.directory || !fs.existsSync(this.directory)) return {found, broken};
    for (const name of fs.readdirSync(this.directory)) {
      const base = path.join(this.directory, name);
      const manifestPath = path.join(base, 'plugin.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (!manifest.id || typeof manifest.id !== 'string') throw new Error('清单缺少 id');
        if (!Number.isSafeInteger(manifest.apiVersion)) throw new Error('清单缺少接口版本');
        if (manifest.apiVersion > API_VERSION)
          throw new Error('接口版本 ' + manifest.apiVersion + ' 高于当前支持的 ' + API_VERSION);
        const entry = path.join(base, manifest.entry || 'index.js');
        if (!fs.existsSync(entry)) throw new Error('找不到入口文件');
        found.push({
          id: manifest.id,
          name: manifest.name || manifest.id,
          apiVersion: manifest.apiVersion,
          capabilities: Array.isArray(manifest.capabilities) ? manifest.capabilities : [],
          directory: base,
        });
      } catch (error) {
        broken.push({directory: name, error: String(error?.message || error)});
      }
    }
    return {found, broken};
  }

  entry(id) {
    return this.scan().found.find(item => item.id === id) || null;
  }

  list() {
    const {found, broken} = this.scan();
    return {
      plugins: found.map(item => ({...item, enabled: this.enabled(item.id)})),
      broken,
    };
  }
}
