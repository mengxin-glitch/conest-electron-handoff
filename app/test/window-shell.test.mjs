import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  REVIEW_EXTRA_UI_FILES,
  buildAppCsp,
  buildDistFileMap,
  createWebPreferences,
  installRendererSecurity,
  lockWindow,
  parseDevServerUrl,
  resolveWebTarget,
} from '../desktop/window-shell.mjs';
import {ownedFrame} from '../desktop/pet-policy.mjs';
import {makeTestTempDir} from './test-temp.mjs';

function makeMockElectron() {
  const protocolHandlers = new Map();
  let beforeRequest = null;
  let headersReceived = null;
  let permissionRequest = null;
  let permissionCheck = null;
  let downloadBlocked = false;
  let spellCheckDisabled = false;
  const session = {
    defaultSession: {
      setSpellCheckerEnabled(enabled) {
        spellCheckDisabled = enabled === false;
      },
      setPermissionRequestHandler(fn) {
        permissionRequest = fn;
      },
      setPermissionCheckHandler(fn) {
        permissionCheck = fn;
      },
      on(event, fn) {
        if (event === 'will-download') downloadBlocked = typeof fn === 'function';
      },
      webRequest: {
        onBeforeRequest(fn) {
          beforeRequest = fn;
        },
        onHeadersReceived(fn) {
          headersReceived = fn;
        },
      },
    },
  };
  const protocol = {
    handle(scheme, fn) {
      protocolHandlers.set(scheme, fn);
    },
  };
  return {
    protocol,
    session,
    getHandler: scheme => protocolHandlers.get(scheme),
    checkRequest(url, method = 'GET') {
      let result;
      beforeRequest({url, method}, value => {
        result = value;
      });
      return result;
    },
    checkHeaders(url, responseHeaders = {}) {
      let result;
      headersReceived({url, responseHeaders}, value => {
        result = value;
      });
      return result;
    },
    checkPermission() {
      let allowed = true;
      permissionRequest(null, 'media', value => {
        allowed = value;
      });
      return {allowed, check: permissionCheck ? permissionCheck() : null, downloadBlocked, spellCheckDisabled};
    },
  };
}

function makeMockWindow(frameUrl) {
  const listeners = new Map();
  let openHandler = null;
  const webContents = {
    mainFrame: {url: frameUrl},
    setWindowOpenHandler(fn) {
      openHandler = fn;
    },
    on(name, fn) {
      listeners.set(name, fn);
    },
  };
  return {
    webContents,
    isDestroyed: () => false,
    trigger(name, targetUrl) {
      let prevented = false;
      listeners.get(name)?.({preventDefault: () => (prevented = true)}, targetUrl);
      return prevented;
    },
    openAction: () => openHandler?.(),
  };
}

test('parseDevServerUrl accepts only explicit local 127.0.0.1/localhost HTTP ports', () => {
  assert.deepEqual(parseDevServerUrl('http://127.0.0.1:5173'), {
    devOrigin: 'http://127.0.0.1:5173',
    wsOrigin: 'ws://127.0.0.1:5173',
    hostname: '127.0.0.1',
    port: 5173,
  });
  assert.deepEqual(parseDevServerUrl('http://localhost:4173/'), {
    devOrigin: 'http://localhost:4173',
    wsOrigin: 'ws://localhost:4173',
    hostname: 'localhost',
    port: 4173,
  });
  assert.equal(parseDevServerUrl(''), null);

  for (const invalid of [
    'https://127.0.0.1:5173',
    'http://127.0.0.1',
    'http://localhost',
    'http://example.com:5173',
    'http://192.168.1.5:5173',
    'http://0.0.0.0:5173',
    'http://127.0.0.1.evil.com:5173',
    'http://user:pass@127.0.0.1:5173',
    'http://127.0.0.1:5173/subpath',
    'http://127.0.0.1:5173/?x=1',
    'http://127.0.0.1:5173/#hash',
    'file:///C:/index.html',
    'not-a-url',
  ]) {
    assert.throws(() => parseDevServerUrl(invalid), /开发态前端地址/);
  }
});

test('buildAppCsp keeps production CSP strict and pins dev HMR CSP to the exact localhost port', () => {
  const prod = buildAppCsp({mode: 'prod'});
  assert.match(prod, /script-src 'self';/);
  assert.match(prod, /connect-src 'none';/);
  assert.doesNotMatch(prod, /script-src[^;]*unsafe-inline/);
  assert.doesNotMatch(prod, /unsafe-eval/);
  assert.doesNotMatch(prod, /127\.0\.0\.1|localhost|ws:/);

  const dev = buildAppCsp({mode: 'dev', devOrigin: 'http://127.0.0.1:5173'});
  assert.match(dev, /script-src 'self' http:\/\/127\.0\.0\.1:5173 'unsafe-inline';/);
  assert.match(dev, /connect-src http:\/\/127\.0\.0\.1:5173 ws:\/\/127\.0\.0\.1:5173;/);
  assert.doesNotMatch(dev, /unsafe-eval/);

  assert.throws(() => buildAppCsp({mode: 'dev', devOrigin: 'https://evil.example'}), /开发态前端地址/);
  assert.throws(() => buildAppCsp({mode: 'dev', devOrigin: ''}), /本机 Vite/);
});

test('resolveWebTarget never relaxes CSP in packaged or hardened modes and prefers web/dist over legacy ui', () => {
  const root = makeTestTempDir('conest-window-shell-');
  fs.mkdirSync(path.join(root, 'ui'), {recursive: true});
  fs.writeFileSync(path.join(root, 'ui', 'index.html'), '<h1>legacy</h1>');

  // 1. Transition fallback to legacy app/ui when app/web/dist does not exist
  const fallback = resolveWebTarget({appRoot: root, env: {}, hash: '#family'});
  assert.equal(fallback.mode, 'prod');
  assert.equal(fallback.source, 'legacy-ui');
  assert.equal(fallback.url, 'cohabit://app/#family');
  assert.equal(fallback.uiRoot, path.join(root, 'ui'));
  assert.equal(fallback.csp, buildAppCsp({mode: 'prod'}));

  // 2. Dev mode when CONEST_WEB_DEV_URL is set in unpackaged non-hardened dev run
  const dev = resolveWebTarget({
    appRoot: root,
    env: {CONEST_WEB_DEV_URL: 'http://127.0.0.1:5173'},
    hash: '#family',
  });
  assert.equal(dev.mode, 'dev');
  assert.equal(dev.source, 'vite-dev');
  assert.equal(dev.url, 'http://127.0.0.1:5173/#family');
  assert.equal(dev.devOrigin, 'http://127.0.0.1:5173');
  assert.equal(dev.wsOrigin, 'ws://127.0.0.1:5173');
  assert.match(dev.csp, /connect-src http:\/\/127\.0\.0\.1:5173 ws:\/\/127\.0\.0\.1:5173;/);

  // 3. Packaged or hardened production ignores CONEST_WEB_DEV_URL and keeps strict CSP
  for (const flags of [{isPackaged: true}, {hardened: true}]) {
    const locked = resolveWebTarget({
      appRoot: root,
      env: {CONEST_WEB_DEV_URL: 'http://127.0.0.1:5173'},
      ...flags,
    });
    assert.equal(locked.mode, 'prod');
    assert.equal(locked.devOrigin, null);
    assert.equal(locked.csp, buildAppCsp({mode: 'prod'}));
    assert.match(locked.csp, /connect-src 'none';/);
  }

  // 4. Reject non-localhost CONEST_WEB_DEV_URL in dev
  assert.throws(
    () => resolveWebTarget({appRoot: root, env: {CONEST_WEB_DEV_URL: 'https://remote.example.com'}}),
    /开发态前端地址/
  );

  // 5. Explicit web mode fails before dist is built
  assert.throws(() => resolveWebTarget({appRoot: root, env: {CONEST_UI_MODE: 'web'}}), /app\/web\/dist\/index\.html/);

  // 6. Once app/web/dist is built, prod auto-loads dist/ with strict allowlist (excluding unknown extensions & dotfiles)
  const distAssets = path.join(root, 'web', 'dist', 'assets');
  fs.mkdirSync(distAssets, {recursive: true});
  fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<h1>vue</h1>');
  fs.writeFileSync(path.join(root, 'web', 'dist', 'pet.html'), '<h1>pet</h1>');
  fs.writeFileSync(path.join(distAssets, 'app-abc123.js'), 'console.log(1);');
  fs.writeFileSync(path.join(distAssets, 'app-abc123.js.map'), '{}');
  fs.writeFileSync(path.join(root, 'web', 'dist', '.hidden.js'), 'nope');

  const distTarget = resolveWebTarget({appRoot: root, env: {}, isPackaged: true});
  assert.equal(distTarget.mode, 'prod');
  assert.equal(distTarget.source, 'web-dist');
  assert.equal(distTarget.uiRoot, path.join(root, 'web', 'dist'));
  assert.equal(distTarget.filesMap.get('/'), 'index.html');
  assert.equal(distTarget.filesMap.get('/assets/app-abc123.js'), 'assets/app-abc123.js');
  assert.equal(distTarget.filesMap.get('/pet.html'), 'pet.html');
  assert.equal(distTarget.filesMap.has('/assets/app-abc123.js.map'), false);
  assert.equal(distTarget.filesMap.has('/.hidden.js'), false);
  assert.equal(distTarget.csp, buildAppCsp({mode: 'prod'}));

  const petTarget = resolveWebTarget({appRoot: root, env: {}, entry: 'pet.html'});
  assert.equal(petTarget.url, 'cohabit://app/pet.html');
  assert.throws(() => resolveWebTarget({appRoot: root, env: {}, entry: '../secret.html'}), /渲染入口路径无效/);

  // 7. Explicit legacy override still selects app/ui
  const legacyForced = resolveWebTarget({appRoot: root, env: {CONEST_UI_MODE: 'legacy'}});
  assert.equal(legacyForced.source, 'legacy-ui');
  assert.equal(buildDistFileMap(path.join(root, 'missing')), null);
});

test('createWebPreferences and lockWindow enforce sandbox and origin boundaries in dev and prod', () => {
  const stdPrefs = createWebPreferences('/preload.cjs');
  assert.deepEqual(stdPrefs, {
    preload: '/preload.cjs',
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  });
  const hardPrefs = createWebPreferences('/preload.cjs', {hardened: true});
  assert.equal(hardPrefs.sandbox, true);
  assert.equal(hardPrefs.nodeIntegration, false);
  assert.equal(hardPrefs.contextIsolation, true);
  assert.equal(hardPrefs.devTools, false);

  const prodWin = makeMockWindow('cohabit://app/#family');
  lockWindow(prodWin, {hardened: true, allowedOrigin: 'http://127.0.0.1:5173'});
  assert.deepEqual(prodWin.openAction(), {action: 'deny'});
  assert.equal(prodWin.trigger('will-navigate', 'http://127.0.0.1:5173/'), true);
  assert.equal(prodWin.trigger('will-navigate', 'https://evil.example'), true);

  const devWin = makeMockWindow('http://127.0.0.1:5173/#family');
  lockWindow(devWin, {allowedOrigin: 'http://127.0.0.1:5173'});
  assert.deepEqual(devWin.openAction(), {action: 'deny'});
  assert.equal(devWin.trigger('will-navigate', 'http://127.0.0.1:5173/index.html'), false);
  assert.equal(devWin.trigger('will-navigate', 'http://127.0.0.1:5174/'), true);
  assert.equal(devWin.trigger('will-navigate', 'https://evil.example/'), true);
});

test('a packaged Vue main window can load only the explicitly mapped legacy recovery resources', async () => {
  const root = makeTestTempDir('conest-window-recovery-');
  const legacy = path.join(root, 'ui');
  const dist = path.join(root, 'web', 'dist');
  fs.mkdirSync(legacy);
  fs.mkdirSync(dist, {recursive: true});
  fs.writeFileSync(path.join(dist, 'index.html'), '<h1>Vue</h1>');
  for (const name of [...REVIEW_EXTRA_UI_FILES, 'app.js']) fs.writeFileSync(path.join(legacy, name), name);

  const target = resolveWebTarget({
    appRoot: root,
    isPackaged: true,
    hardened: true,
    extraFiles: REVIEW_EXTRA_UI_FILES,
    env: {CONEST_WEB_DEV_URL: 'http://127.0.0.1:5173'},
  });
  const electron = makeMockElectron();
  installRendererSecurity({...electron, target, hardened: true});
  const handle = electron.getHandler('cohabit');
  for (const name of ['review-recovery.html', 'review-recovery.js', 'review-recovery.css']) {
    const url = `cohabit://app/${name}`;
    const response = await handle({url, method: 'GET'});
    assert.equal(response.status, 200, name);
    assert.equal(await response.text(), name);
    assert.equal(response.headers.get('Content-Security-Policy'), buildAppCsp({mode: 'prod'}));
    assert.equal(electron.checkRequest(url).cancel, false);
  }
  assert.equal(electron.checkRequest('cohabit://app/app.js').cancel, true);
  assert.equal(electron.checkRequest('http://127.0.0.1:5173/').cancel, true);
});

test('installRendererSecurity enforces dev/prod network filtering, CSP headers, and ownedFrame checks', async () => {
  const root = makeTestTempDir('conest-window-sec-');
  fs.mkdirSync(path.join(root, 'web', 'dist'), {recursive: true});
  fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html><h1>ok</h1>');

  // 1. Dev mode security wiring
  const devTarget = resolveWebTarget({appRoot: root, env: {CONEST_WEB_DEV_URL: 'http://127.0.0.1:5173'}});
  const devMock = makeMockElectron();
  assert.throws(
    () =>
      installRendererSecurity({
        protocol: devMock.protocol,
        session: devMock.session,
        target: devTarget,
        hardened: true,
      }),
    /强化生产模式禁止/
  );
  installRendererSecurity({protocol: devMock.protocol, session: devMock.session, target: devTarget});
  assert.equal(devMock.checkRequest('http://127.0.0.1:5173/src/main.ts').cancel, false);
  assert.equal(devMock.checkRequest('ws://127.0.0.1:5173/').cancel, false);
  assert.equal(devMock.checkRequest('http://127.0.0.1:9999/other').cancel, true);
  assert.equal(devMock.checkRequest('https://cdn.example.com/vue.js').cancel, true);
  assert.equal(devMock.checkRequest('wss://evil.example/hmr').cancel, true);
  assert.equal(devMock.checkPermission().allowed, false);
  const devHeaders = devMock.checkHeaders('http://127.0.0.1:5173/index.html', {'content-security-policy': ['weak']});
  assert.deepEqual(devHeaders.responseHeaders['Content-Security-Policy'], [devTarget.csp]);
  assert.equal(Object.hasOwn(devHeaders.responseHeaders, 'content-security-policy'), false);

  // 2. Hardened production mode serves dist/ with strict PROD_CSP and blocks everything else
  const prodTarget = resolveWebTarget({appRoot: root, env: {}, hardened: true});
  const prodMock = makeMockElectron();
  installRendererSecurity({protocol: prodMock.protocol, session: prodMock.session, target: prodTarget, hardened: true});
  const handler = prodMock.getHandler('cohabit');
  const okRes = await handler({url: 'cohabit://app/', method: 'GET'});
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('Content-Security-Policy'), buildAppCsp({mode: 'prod'}));
  assert.match(okRes.headers.get('Content-Security-Policy'), /connect-src 'none'/);
  const missRes = await handler({url: 'cohabit://app/../secret', method: 'GET'});
  assert.equal(missRes.status, 404);
  assert.equal(prodMock.checkRequest('cohabit://app/index.html', 'GET').cancel, false);
  assert.equal(prodMock.checkRequest('http://127.0.0.1:5173/', 'GET').cancel, true);
  assert.equal(prodMock.checkRequest('https://api.example.com/', 'GET').cancel, true);

  // 3. ownedFrame rejects dev URL unless exact allowedOrigin is passed
  const devWin = makeMockWindow('http://127.0.0.1:5173/#family');
  const devEvent = {sender: devWin.webContents, senderFrame: devWin.webContents.mainFrame};
  assert.equal(ownedFrame(devEvent, devWin, 'app'), false);
  assert.equal(ownedFrame(devEvent, devWin, 'app', {allowedOrigin: 'http://127.0.0.1:5173'}), true);
  assert.equal(ownedFrame(devEvent, devWin, 'app', {allowedOrigin: 'http://127.0.0.1:5174'}), false);

  // 4. ownedFrame supports explicit allowedPaths for pet.html while keeping default strict
  const petProdWin = makeMockWindow('cohabit://pets/pet.html');
  const petProdEvent = {sender: petProdWin.webContents, senderFrame: petProdWin.webContents.mainFrame};
  assert.equal(ownedFrame(petProdEvent, petProdWin, 'pets'), false);
  assert.equal(ownedFrame(petProdEvent, petProdWin, 'pets', {allowedPaths: ['/', '/index.html', '/pet.html']}), true);
  const petDevWin = makeMockWindow('http://127.0.0.1:5173/pet.html');
  const petDevEvent = {sender: petDevWin.webContents, senderFrame: petDevWin.webContents.mainFrame};
  assert.equal(
    ownedFrame(petDevEvent, petDevWin, 'pets', {
      allowedOrigin: 'http://127.0.0.1:5173',
      allowedPaths: ['/', '/index.html', '/pet.html'],
    }),
    true
  );
  assert.equal(ownedFrame(petDevEvent, petDevWin, 'app', {allowedOrigin: 'http://127.0.0.1:5173'}), false);
});
