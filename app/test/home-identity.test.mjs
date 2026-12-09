import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../core/database.mjs';
import {canonicalTmpDir} from './test-temp.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(canonicalTmpDir(), 'conest-home-identity-'));
  const store = new Store(path.join(root, 'library'));
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  return store;
}

test('identity exposes the same name, aliases and persona version to every client', t => {
  const store = fixture(t);
  const role = store.saveRole({name: '身份测试角色', aliases: ['小号'], persona: '她说话很慢，喜欢在窗边坐着。'});
  const identity = store.identity(role.id);
  assert.equal(identity.id, role.id);
  assert.equal(identity.name, '身份测试角色');
  assert.deepEqual(identity.aliases, ['小号']);
  assert.equal(identity.personaVersion, 1);
  assert.match(identity.personaSummary, /窗边/u);
  assert.doesNotMatch(identity.personaSummary, /\n/u);
});

test('changing the persona bumps the version instead of silently replacing it', t => {
  const store = fixture(t);
  const role = store.saveRole({name: '身份测试角色', persona: '第一版设定。'});
  assert.equal(store.identity(role.id).personaVersion, 1);
  store.saveRole({id: role.id, name: '身份测试角色', persona: '第二版设定，语气更直接。'});
  const next = store.identity(role.id);
  assert.equal(next.personaVersion, 2);
  assert.match(next.personaSummary, /第二版/u);
  // Identity shown to world clients remains minimal; private history is an owner read.
  assert.equal(Object.hasOwn(next, 'revisions'), false);
  assert.equal(Object.hasOwn(next, 'desktopApproval'), false);
  assert.equal(store.personaRevision(role.id, 1).body, '第一版设定。');
  assert.equal(store.personaRevision(role.id, 2).body, '第二版设定，语气更直接。');
});

test('identity refuses an unknown role instead of inventing one', t => {
  const store = fixture(t);
  assert.throws(() => store.identity('00000000-0000-0000-0000-000000000000'), /角色不存在|不存在/u);
});
