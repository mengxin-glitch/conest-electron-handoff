import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const WINDOWS_APP_ICON =
  process.platform === 'win32' ? fileURLToPath(new URL('./assets/conest.ico', import.meta.url)) : undefined;

const BASE_UI_FILES = Object.freeze([
  'index.html',
  'app.js',
  'views/chat.js',
  'views/family.js',
  'views/friend-panels.js',
  'views/groups.js',
  'views/maintenance.js',
  'views/memory-social.js',
  'views/runtime.js',
  'views/settings.js',
  'views/study-bili.js',
  'style.css',
  'companion-figure.js',
  'home-theme.css',
  'home-away.js',
  'home-away.css',
  'daily-convergence.js',
  'daily-convergence.css',
  'core-edition.js',
  'core-edition.css',
  'art/home-doorway.webp',
  'art/home-mom.webp',
  'art/home-dragon.webp',
  'art/home-fish.webp',
  'integration-room.js',
  'integration-room.css',
  'integration-art/living.webp',
  'integration-art/kitchen.webp',
  'integration-art/hall.webp',
  'integration-art/daughter.webp',
  'integration-art/bedroom.webp',
  'integration-art/porch.webp',
  'integration-art/bathroom.webp',
  'integration-art/whale.png',
  'integration-pet-art/blue-whale-pet.png',
]);

export const REVIEW_EXTRA_UI_FILES = Object.freeze([
  'review.css',
  'review-recovery.html',
  'review-recovery.js',
  'review-recovery.css',
]);

const MEDIA_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

const PROD_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

const ALLOWED_DEV_HOSTS = new Set(['127.0.0.1', 'localhost']);

function isValidDevUrl(parsed) {
  const port = Number(parsed.port);
  const validPort = Boolean(parsed.port) && Number.isInteger(port) && port >= 1 && port <= 65535;
  const cleanOriginOnly = !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  const rootPath = parsed.pathname === '/' || parsed.pathname === '';
  return (
    parsed.protocol === 'http:' && ALLOWED_DEV_HOSTS.has(parsed.hostname) && validPort && cleanOriginOnly && rootPath
  );
}

export function parseDevServerUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('开发态前端地址无效，仅允许 http://127.0.0.1:<端口> 或 http://localhost:<端口>。');
  }
  if (!isValidDevUrl(parsed)) {
    throw new Error('开发态前端地址仅允许本机 http://127.0.0.1:<端口> 或 http://localhost:<端口>。');
  }
  return {
    devOrigin: `${parsed.protocol}//${parsed.host}`,
    wsOrigin: `ws://${parsed.host}`,
    hostname: parsed.hostname,
    port: Number(parsed.port),
  };
}

export function buildAppCsp({mode = 'prod', devOrigin = null} = {}) {
  if (mode !== 'dev') return PROD_CSP;
  const parsed = parseDevServerUrl(devOrigin);
  if (!parsed) throw new Error('开发态 CSP 需要有效的本机 Vite 地址。');
  return (
    `default-src 'none'; script-src 'self' ${parsed.devOrigin} 'unsafe-inline'; ` +
    `style-src 'self' ${parsed.devOrigin} 'unsafe-inline'; ` +
    `img-src 'self' ${parsed.devOrigin} data: blob:; font-src 'self' ${parsed.devOrigin} data:; ` +
    `connect-src ${parsed.devOrigin} ${parsed.wsOrigin}; ` +
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
  );
}

export function buildUiFileMap(extraFiles = []) {
  const map = new Map([...BASE_UI_FILES, ...extraFiles].map(file => ['/' + file, file]));
  map.set('/', 'index.html');
  return map;
}

function walkDistFiles(rootDir, currentDir, map) {
  for (const entry of fs.readdirSync(currentDir, {withFileTypes: true})) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkDistFiles(rootDir, full, map);
    } else if (entry.isFile() && MEDIA_TYPES.has(path.extname(entry.name).toLowerCase())) {
      const relative = path.relative(rootDir, full).split(path.sep).join('/');
      map.set('/' + relative, relative);
    }
  }
}

export function buildDistFileMap(distRoot) {
  const indexFile = path.join(distRoot, 'index.html');
  if (!fs.existsSync(indexFile)) return null;
  const stat = fs.lstatSync(indexFile);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const map = new Map();
  walkDistFiles(distRoot, distRoot, map);
  if (!map.has('/index.html')) return null;
  map.set('/', 'index.html');
  return map;
}

function normalizeEntry(entry) {
  const clean = String(entry || 'index.html').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes('\\') || !/^[a-zA-Z0-9._/-]+$/.test(clean)) {
    throw new Error('渲染入口路径无效。');
  }
  return clean;
}

function resolveProdTarget({appRoot, extraFiles, requestedMode, entrySuffix, hash}) {
  const distRoot = path.join(appRoot, 'web', 'dist');
  const distFiles = requestedMode === 'legacy' ? null : buildDistFileMap(distRoot);
  if (requestedMode === 'web' && !distFiles) {
    throw new Error('未找到 app/web/dist/index.html，请先构建前端产物。');
  }
  const useDist = Boolean(distFiles);
  const legacyRoot = path.join(appRoot, 'ui');
  return {
    mode: 'prod',
    source: useDist ? 'web-dist' : 'legacy-ui',
    devOrigin: null,
    wsOrigin: null,
    url: `cohabit://app/${entrySuffix}${hash}`,
    csp: buildAppCsp({mode: 'prod'}),
    uiRoot: useDist ? distRoot : legacyRoot,
    filesMap: useDist ? distFiles : buildUiFileMap(extraFiles),
    extraLegacyFiles: useDist
      ? new Map(extraFiles.map(normalizeEntry).map(file => ['/' + file, path.join(legacyRoot, file)]))
      : null,
  };
}

function buildDevTarget(rawDev, entrySuffix, hash) {
  const parsed = parseDevServerUrl(rawDev);
  return {
    mode: 'dev',
    source: 'vite-dev',
    devOrigin: parsed.devOrigin,
    wsOrigin: parsed.wsOrigin,
    url: `${parsed.devOrigin}/${entrySuffix}${hash}`,
    csp: buildAppCsp({mode: 'dev', devOrigin: parsed.devOrigin}),
    uiRoot: null,
    filesMap: null,
  };
}

function readEnvString(env, key, fallback = '') {
  return env && typeof env[key] === 'string' ? env[key].trim() : fallback;
}

export function resolveWebTarget(options = {}) {
  const env = options.env || process.env;
  const cleanEntry = normalizeEntry(options.entry);
  const entrySuffix = cleanEntry === 'index.html' ? '' : cleanEntry;
  const hash = options.hash || '';
  const allowDev = !options.isPackaged && !options.hardened;
  const rawDev = allowDev ? readEnvString(env, 'CONEST_WEB_DEV_URL') : '';
  if (rawDev) return buildDevTarget(rawDev, entrySuffix, hash);
  const requestedMode = String(options.uiMode || readEnvString(env, 'CONEST_UI_MODE', 'auto')).toLowerCase();
  return resolveProdTarget({
    appRoot: options.appRoot,
    extraFiles: options.extraFiles || [],
    requestedMode,
    entrySuffix,
    hash,
  });
}

export function createWebPreferences(preloadPath, {hardened = false} = {}) {
  const base = {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  };
  if (!hardened) return base;
  return {
    ...base,
    webSecurity: true,
    webviewTag: false,
    spellcheck: false,
    devTools: false,
  };
}

function isSameOriginUrl(url, origin) {
  if (!origin) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

export function lockWindow(win, {hardened = false, allowedOrigin = null} = {}) {
  const devOrigin = hardened ? null : allowedOrigin;
  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  const events = hardened
    ? ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']
    : ['will-navigate', 'will-redirect'];
  for (const name of events) {
    win.webContents.on(name, (event, targetUrl) => {
      if (devOrigin && ['will-navigate', 'will-redirect'].includes(name) && isSameOriginUrl(targetUrl, devOrigin)) {
        return;
      }
      event.preventDefault();
    });
  }
}

function resolveAppResource(url, method, filesMap) {
  if (method !== 'GET') return null;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'cohabit:' ||
      parsed.host !== 'app' ||
      parsed.username ||
      parsed.password ||
      parsed.search
    ) {
      return null;
    }
    return filesMap.get(parsed.pathname) ?? null;
  } catch {
    return null;
  }
}

function isAllowedDevRequestUrl(url, devOrigin, wsOrigin) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:') return parsed.origin === devOrigin;
    if (parsed.protocol === 'ws:') return parsed.origin === wsOrigin;
    return !/^(?:https?|wss?|ftp):$/i.test(parsed.protocol);
  } catch {
    return false;
  }
}

function applyCspHeader(responseHeaders, csp) {
  const headers = {...(responseHeaders || {})};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-security-policy') delete headers[key];
  }
  headers['Content-Security-Policy'] = [csp];
  return headers;
}

export function installStaticProtocol({
  protocol,
  session,
  uiRoot,
  filesMap,
  extraLegacyFiles,
  net = null,
  csp = PROD_CSP,
  hardened = false,
}) {
  const resources = new Map([...filesMap].map(([url, file]) => [url, path.join(uiRoot, file)]));
  for (const [url, file] of extraLegacyFiles ?? []) resources.set(url, file);
  if (hardened) {
    protocol.handle('cohabit', async request => {
      const file = resolveAppResource(request.url, request.method, resources);
      if (!file) return new Response(null, {status: 404});
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) return new Response(null, {status: 404});
        const bytes = await fs.promises.readFile(file);
        return new Response(bytes, {
          headers: {
            'Content-Type': MEDIA_TYPES.get(path.extname(file).toLowerCase()) || 'application/octet-stream',
            'Content-Security-Policy': csp,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
          },
        });
      } catch {
        return new Response(null, {status: 404});
      }
    });
    const renderer = session.defaultSession;
    renderer.setSpellCheckerEnabled(false);
    renderer.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    renderer.setPermissionCheckHandler(() => false);
    renderer.on('will-download', event => event.preventDefault());
    // Only the main-process Studio can run the explicitly configured model adapter.
    renderer.webRequest.onBeforeRequest((details, callback) =>
      callback({cancel: !resolveAppResource(details.url, details.method, resources)})
    );
    return;
  }

  protocol.handle('cohabit', async request => {
    const file = resolveAppResource(request.url, request.method, resources);
    if (!file) return new Response('Not found', {status: 404});
    const response = await net.fetch(pathToFileURL(file).href);
    const headers = new Headers(response.headers);
    headers.set('Content-Security-Policy', csp);
    return new Response(response.body, {status: response.status, headers});
  });
  session.defaultSession.setPermissionRequestHandler((_w, _p, done) => done(false));
  session.defaultSession.webRequest.onBeforeRequest((detail, done) =>
    done({cancel: /^(?:https?|wss?|ftp):/i.test(detail.url)})
  );
}

export function installRendererSecurity({protocol, session, target, net = null, hardened = false}) {
  if (target.mode === 'dev') {
    if (hardened) throw new Error('强化生产模式禁止加载开发态前端服务。');
    const parsed = parseDevServerUrl(target.devOrigin);
    if (!parsed) throw new Error('开发态前端地址无效。');
    const renderer = session.defaultSession;
    renderer.setPermissionRequestHandler((_w, _p, done) => done(false));
    renderer.setPermissionCheckHandler?.(() => false);
    renderer.webRequest.onBeforeRequest((detail, done) =>
      done({cancel: !isAllowedDevRequestUrl(detail.url, parsed.devOrigin, parsed.wsOrigin)})
    );
    renderer.webRequest.onHeadersReceived((detail, done) => {
      if (!isSameOriginUrl(detail.url, parsed.devOrigin)) {
        done({responseHeaders: detail.responseHeaders});
        return;
      }
      done({responseHeaders: applyCspHeader(detail.responseHeaders, target.csp)});
    });
    return;
  }
  installStaticProtocol({
    protocol,
    session,
    uiRoot: target.uiRoot,
    filesMap: target.filesMap,
    extraLegacyFiles: target.extraLegacyFiles,
    net,
    csp: PROD_CSP,
    hardened,
  });
}
