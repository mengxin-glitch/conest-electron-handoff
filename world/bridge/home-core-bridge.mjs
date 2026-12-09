import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appCore = path.resolve(here, '..', '..', 'app', 'core');
const {Store} = await import(pathToFileURL(path.join(appCore, 'database.mjs')).href);
const {HomeState} = await import(pathToFileURL(path.join(appCore, 'home-state.mjs')).href);

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const library = path.resolve(arg('library', path.join(here, '..', 'data', 'home-library')));
const explicitRoles = String(arg('role', arg('roles', '')) || '').split(',').map(s => s.trim()).filter(Boolean);
const ensureRole = arg('ensure-role', '');
const port = Number(arg('port', '8765'));
const token = arg('token', '');
const configFile = arg('config', '');
const memorySyncOff = process.argv.includes('--no-memory-sync');

if (!token) {
  console.error('需要 --token，例如 --token local-home-token');
  process.exit(2);
}
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
  console.error('端口无效');
  process.exit(2);
}

const store = new Store(library);
if (explicitRoles.length === 0 && ensureRole) {
  const existing = store.roles().find(r => r.name === ensureRole);
  explicitRoles.push((existing || store.saveRole({name: ensureRole, persona: '家庭核心桥测试角色。'})).id);
}

// 允许的住户：显式指定的优先，否则用资料库里现有全部角色。
const residents = (explicitRoles.length ? explicitRoles : store.roles().map(r => r.id))
  .map(id => store.role(id))
  .map(role => ({id: role.id, name: role.name}));
if (residents.length === 0) {
  console.error('资料库里没有角色；用 --ensure-role <名字> 先建一个。');
  store.close();
  process.exit(3);
}
const allowed = new Map(residents.map(r => [r.id, r]));
const defaultRoleId = explicitRoles[0] || residents[0].id;

const home = new HomeState({db: store});
if (memorySyncOff) {
  home.setMemorySync(false);
  console.log('memory sync: off');
}

function resolveRole(requested) {
  const id = requested === undefined || requested === null || requested === '' ? defaultRoleId : String(requested);
  if (!allowed.has(id)) throw Object.assign(new Error('这个角色不在这份资料库的住户名单里'), {status: 403});
  return id;
}

const server = http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, {'content-type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET' && req.url === '/v1/health') {
    return send(200, {ok: true, roleId: defaultRoleId, residents: residents.length, library});
  }
  if (req.headers.authorization !== 'Bearer ' + token) return send(401, {ok: false, error: 'unauthorized'});
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/residents') {
      const list = residents.map(r => ({...r, ...store.identity(r.id)}));
      return send(200, {ok: true, residents: list, current: defaultRoleId});
    }
    if (req.method === 'GET' && url.pathname === '/v1/role') {
      const roleId = resolveRole(url.searchParams.get('roleId'));
      return send(200, {ok: true, role: store.identity(roleId)});
    }
    if (req.method === 'GET' && url.pathname === '/v1/home') {
      const roleId = resolveRole(url.searchParams.get('roleId'));
      return send(200, {ok: true, roleId, state: home.snapshot(roleId)});
    }
    if (req.method === 'GET' && url.pathname === '/v1/home/events') {
      const roleId = resolveRole(url.searchParams.get('roleId'));
      return send(200, {
        ok: true,
        roleId,
        events: home.events(roleId, {
          after: Number(url.searchParams.get('after') || 0),
          limit: Number(url.searchParams.get('limit') || 50),
        }),
      });
    }
    if (req.method === 'POST' && url.pathname === '/v1/home/apply') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body || '{}');
      const roleId = resolveRole(input.roleId);
      const result = home.apply({...input, roleId});
      return send(200, {ok: true, roleId, ...result});
    }
    return send(404, {ok: false, error: 'not found'});
  } catch (error) {
    return send(error?.status === 403 ? 403 : 400, {ok: false, error: String(error.message || error)});
  }
});

server.listen(port, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + port;
  console.log('home core bridge:', url, 'residents=', residents.map(r => r.name).join('、'), 'default=', defaultRoleId);
  const config = {url, token, roleId: defaultRoleId, residents};
  const target = configFile ? path.resolve(configFile) : path.join(here, '..', 'data', 'home-bridge.json');
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, JSON.stringify(config, null, 2), 'utf8');
  console.log('config:', target);
});

function close() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
