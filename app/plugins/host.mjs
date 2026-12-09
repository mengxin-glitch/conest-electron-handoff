// 插件宿主：独立进程，只通过标准输入输出和核心说话。
// 插件出错、卡死、甚至自己退出，都只影响这个进程。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {pathToFileURL} from 'node:url';

const API_VERSION = 1;

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const dir = path.resolve(arg('plugins', '.'));
const plugins = new Map();
const errors = new Map();

function log(...parts) {
  process.stderr.write('[host] ' + parts.join(' ') + '\n');
}

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n');
}

async function loadAll() {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    log('插件目录读不了：' + error.message);
    return;
  }
  for (const name of names) {
    const base = path.join(dir, name);
    const manifestPath = path.join(base, 'plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!manifest.id) throw new Error('清单缺少 id');
      if (!Number.isSafeInteger(manifest.apiVersion)) throw new Error('清单缺少 apiVersion');
      if (manifest.apiVersion > API_VERSION) throw new Error('不支持的接口版本 ' + manifest.apiVersion);
      const entry = path.join(base, manifest.entry || 'index.js');
      if (!fs.existsSync(entry)) throw new Error('找不到入口文件');
      const mod = await import(pathToFileURL(entry).href);
      const factory = mod.default ?? mod;
      const api = {
        log: (...parts) => log(String(manifest.id), ...parts),
        now: () => Date.now(),
        capabilities: Array.isArray(manifest.capabilities) ? [...manifest.capabilities] : [],
      };
      let handler = null;
      if (typeof factory === 'function') handler = await factory(api);
      else if (factory && typeof factory.run === 'function') handler = factory;
      else throw new Error('插件没有导出 run()');
      if (!handler || typeof handler.run !== 'function') throw new Error('插件没有提供 run()');
      plugins.set(manifest.id, {manifest, handler});
    } catch (error) {
      errors.set(name, String(error?.message || error));
    }
  }
}

async function handle(frame) {
  const plugin = plugins.get(frame.plugin);
  if (plugin) {
    try {
      const value = await plugin.handler.run(frame.method, frame.args ?? {});
      return send({seq: frame.seq, ok: true, value});
    } catch (error) {
      return send({seq: frame.seq, ok: false, error: String(error?.message || error)});
    }
  }
  const loadError = errors.get(frame.plugin);
  return send({seq: frame.seq, ok: false, error: loadError ? '插件加载失败：' + loadError : '没有这个插件'});
}

await loadAll();
send({ready: true, plugins: [...plugins.keys()], errors: Object.fromEntries(errors)});

const rl = readline.createInterface({input: process.stdin});
rl.on('line', line => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return send({seq: null, ok: false, error: '请求无法解析'});
  }
  Promise.resolve(handle(frame)).catch(error =>
    send({seq: frame.seq, ok: false, error: String(error?.message || error)})
  );
});
rl.on('close', () => process.exit(0));
