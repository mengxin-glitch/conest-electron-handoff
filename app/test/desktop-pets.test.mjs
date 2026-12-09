import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  PET_ALLOWED_PATHS,
  buildPetAssetMap,
  isAllowedPetDevUrl,
  ownedFrame,
  petBounds,
} from '../desktop/pet-policy.mjs';
import {resolveWebTarget} from '../desktop/window-shell.mjs';
import {makeTestTempDir} from './test-temp.mjs';

test('buildPetAssetMap prefers built Vue web/dist/pet.html and falls back cleanly to legacy ui/pets.html', () => {
  const root = makeTestTempDir('conest-pet-assets-');
  fs.mkdirSync(path.join(root, 'ui'), {recursive: true});
  fs.writeFileSync(path.join(root, 'ui', 'index.html'), '<h1>legacy</h1>');
  fs.writeFileSync(path.join(root, 'ui', 'pets.html'), '<h1>legacy pets</h1>');

  // Without web/dist, falls back to legacy ui/pets.html
  const legacyTarget = resolveWebTarget({appRoot: root, entry: 'pet.html', env: {}});
  const legacyAssets = buildPetAssetMap(root, legacyTarget);
  assert.equal(legacyAssets.entryUrl, 'cohabit://pets/index.html');
  assert.equal(legacyAssets.files.get('cohabit://pets/index.html')?.[0], path.join(root, 'ui', 'pets.html'));

  // With web/dist/pet.html built, serves Vue 3 transparent pet entry and hashed assets
  fs.mkdirSync(path.join(root, 'web', 'dist', 'assets'), {recursive: true});
  fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html>');
  fs.writeFileSync(
    path.join(root, 'web', 'dist', 'pet.html'),
    '<!doctype html><script type="module" src="./assets/pet.js"></script>'
  );
  fs.writeFileSync(path.join(root, 'web', 'dist', 'assets', 'pet.js'), 'console.log("pet");');

  const distTarget = resolveWebTarget({appRoot: root, entry: 'pet.html', env: {}, isPackaged: true});
  const distAssets = buildPetAssetMap(root, distTarget);
  assert.equal(distAssets.entryUrl, 'cohabit://pets/pet.html');
  assert.equal(distAssets.files.get('cohabit://pets/pet.html')?.[0], path.join(root, 'web', 'dist', 'pet.html'));
  assert.equal(
    distAssets.files.get('cohabit://pets/assets/pet.js')?.[0],
    path.join(root, 'web', 'dist', 'assets', 'pet.js')
  );
});

test('isAllowedPetDevUrl and ownedFrame enforce strict localhost dev origin and pet.html path boundaries', () => {
  assert.equal(
    isAllowedPetDevUrl('http://127.0.0.1:5173/pet.html', 'http://127.0.0.1:5173', 'ws://127.0.0.1:5173'),
    true
  );
  assert.equal(isAllowedPetDevUrl('ws://127.0.0.1:5173/', 'http://127.0.0.1:5173', 'ws://127.0.0.1:5173'), true);
  assert.equal(
    isAllowedPetDevUrl('https://evil.example/pet.html', 'http://127.0.0.1:5173', 'ws://127.0.0.1:5173'),
    false
  );
  assert.equal(
    isAllowedPetDevUrl('http://127.0.0.1:9999/pet.html', 'http://127.0.0.1:5173', 'ws://127.0.0.1:5173'),
    false
  );

  const webContents = {mainFrame: {url: 'cohabit://pets/pet.html'}};
  const win = {webContents, isDestroyed: () => false};
  const event = {sender: webContents, senderFrame: webContents.mainFrame};
  assert.equal(ownedFrame(event, win, 'pets', {allowedPaths: PET_ALLOWED_PATHS}), true);
  assert.equal(ownedFrame(event, win, 'app', {allowedPaths: PET_ALLOWED_PATHS}), false);

  const rect = petBounds(null, [{id: 1, workArea: {x: 0, y: 0, width: 1920, height: 1040}}]);
  assert.equal(rect.width, 480);
  assert.equal(rect.height, 300);
  assert.equal(rect.x, 1920 - 480 - 16);
  assert.equal(rect.y, 1040 - 300 - 16);
});

test('the single-companion view shrinks the window and keeps its corner inside the current display', () => {
  const display = {id: 2, workArea: {x: -1280, y: 12, width: 1280, height: 720}};
  const panel = petBounds(null, [display]);
  const companion = petBounds(panel, [display], {compact: true});

  assert.ok(companion.width < panel.width / 2);
  assert.ok(companion.height < panel.height * 0.6);
  assert.equal(companion.x + companion.width, panel.x + panel.width);
  assert.equal(companion.y + companion.height, panel.y + panel.height);
  assert.deepEqual(petBounds(companion, [display]), panel);

  const moved = petBounds({...companion, x: 500, y: 900}, [display], {compact: true});
  assert.equal(moved.x + moved.width, 0);
  assert.equal(moved.y + moved.height, 732);
});
