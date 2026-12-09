import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createPrivateCandidate, isPrivateCandidate, PRIVATE_CANDIDATE} from '../core/offline-environment.mjs';
import {validateSchema, SCHEMA_VERSION} from '../core/schema.mjs';
import {transaction} from '../core/role-models.mjs';
import {rehearsalModel} from './integration-profile.mjs';

const MARKER = 'desktop.daily-candidate.fixture.v1';
const OWNER = 'human:local-owner';
const FILE = 'life.sqlite';
const LOCK = '.cohabit-executor.sqlite';
const NOTE = '下次在公园散步时，带上蓝色保温杯。';
const unavailable = () =>
  Object.assign(Error('自用候选只打开本机单独登记的合成资料；其他资料未被接管。'), {code: 'DAILY_CANDIDATE_PROFILE'});
const statIdentity = stat => `${stat.dev}:${stat.ino}`;
const identifier = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);

function entry(file, directory = false) {
  const stat = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  if (!stat) return null;
  if (
    stat.ino === 0n ||
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
    path.relative(file, fs.realpathSync.native(file)) !== ''
  )
    throw unavailable();
  return stat;
}

function readBinding(db, directory, file) {
  if (validateSchema(db) !== SCHEMA_VERSION) throw unavailable();
  const get = key => JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');
  const offline = get('offline.profile'),
    marker = get(MARKER);
  if (
    offline?.kind !== PRIVATE_CANDIDATE ||
    !identifier(offline.realmId) ||
    get('p0.restoreIsolation') ||
    db.prepare("SELECT 1 FROM settings WHERE key LIKE 'secret:%' LIMIT 1").get() ||
    db.prepare('SELECT 1 FROM accounts LIMIT 1').get()
  )
    throw unavailable();
  const count = db.prepare('SELECT count(*) AS n FROM roles').get().n;
  if (!marker) {
    if (count || db.prepare('SELECT 1 FROM messages LIMIT 1').get() || db.prepare('SELECT 1 FROM family_home').get())
      throw unavailable();
    return {realmId: offline.realmId, ready: false};
  }
  if (
    marker.format !== 1 ||
    marker.realmId !== offline.realmId ||
    marker.libraryId !== get('p1b.libraryIdentity') ||
    marker.directory !== statIdentity(directory) ||
    marker.file !== statIdentity(file) ||
    !Array.isArray(marker.members) ||
    marker.members.length !== 3 ||
    count !== 3 ||
    new Set(marker.members.map(member => member.roleId)).size !== 3
  )
    throw unavailable();
  const record = db.prepare('SELECT mom,dragon,fish FROM family_home WHERE id=1').get();
  const query =
    db.prepare(`SELECT c.id,c.audience_json,c.route_json FROM conversations c JOIN scenes s ON s.id=c.scene_id
    WHERE c.id=? AND c.role_id=? AND c.room='desktop' AND c.channel='desktop' AND c.audience_verified=1 AND s.kind='private'`);
  for (const key of ['mom', 'dragon', 'fish']) {
    const member = marker.members.find(member => member.key === key);
    if (!member || !identifier(member.roleId) || !identifier(member.conversationId) || record?.[key] !== member.roleId)
      throw unavailable();
    const row = query.get(member.conversationId, member.roleId);
    if (
      !row ||
      JSON.stringify(JSON.parse(row.audience_json)) !== JSON.stringify([OWNER, 'role:' + member.roleId].sort())
    )
      throw unavailable();
    const route = JSON.parse(row.route_json);
    if (route.kind !== 'desktop' || route.room !== 'desktop' || route.owner !== OWNER) throw unavailable();
  }
  return {realmId: offline.realmId, ready: true, marker};
}

// Do not start SQLite writable recovery on an unknown (or copied) database.
export function preflightDailyCandidate(directory) {
  const dir = entry(directory, true);
  if (
    !dir ||
    !/^daily-candidate(?:-verify-[a-f0-9]{12})?$/.test(path.basename(path.dirname(directory))) ||
    path.basename(directory) !== 'library'
  )
    throw unavailable();
  const file = path.join(directory, FILE),
    record = entry(file);
  entry(path.join(directory, LOCK));
  for (const name of [FILE, LOCK])
    for (const suffix of ['-wal', '-shm', '-journal']) entry(path.join(directory, name + suffix));
  for (const name of ['BACKUP_BUNDLE.json', 'RESTORE_INCOMPLETE.json', 'INCOMPLETE.json'])
    if (fs.existsSync(path.join(directory, name))) throw unavailable();
  if (!record) {
    if (fs.readdirSync(directory).some(name => ![LOCK, LOCK + '-journal'].includes(name))) throw unavailable();
    return null;
  }
  let db;
  try {
    db = new DatabaseSync(file, {readOnly: true});
    return {...readBinding(db, dir, record), fileIdentity: statIdentity(record)};
  } catch {
    throw unavailable();
  } finally {
    db?.close();
  }
}

export const candidateVault = Object.freeze({
  async get() {
    throw unavailable();
  },
  async encrypt() {
    throw unavailable();
  },
});

async function dailyCandidateModel(request) {
  request.signal?.throwIfAborted();
  for (const message of request.messages)
    if (Array.isArray(message.content) && message.content.some(part => part.type !== 'text')) throw unavailable();
  // Exercise the same turn, story, receipt and withdrawal paths; do not call out.
  if (String(request.messages[0]?.content).includes('你与用户正在同一私人会话里共创一段短故事。'))
    return rehearsalModel(request);
  request.beforeSubmit?.();
  const latest = request.messages.at(-1)?.content;
  const text = typeof latest === 'string' ? latest : (latest?.map(item => item.text).join('') ?? '');
  const evidence = String(request.messages[0]?.content ?? '')
    .split('\n')
    .filter(line => line.startsWith('{"性质":'))
    .map(line => {
      try {
        return JSON.parse(line).内容;
      } catch {
        return null;
      }
    });
  const relevant =
    /杯|散步|约定/.test(text) && evidence.find(line => typeof line === 'string' && line.includes('保温杯'));
  const answer = relevant ? `（本机合成）查到这条约定：${relevant}` : '（本机合成）这轮已在原私聊处理。';
  return {answer, usage: {prompt_tokens: 0, completion_tokens: 0}, reportedModel: '本机自用候选'};
}

export function candidateAuthority(directory, preflight) {
  return createPrivateCandidate({
    directory,
    realmId: preflight?.realmId ?? randomUUID(),
    model: dailyCandidateModel,
    initialize: !preflight,
  });
}

export function prepareDailyCandidate(studio) {
  const {db: store} = studio;
  if (!isPrivateCandidate(store)) throw unavailable();
  const checked = preflightDailyCandidate(store.directory);
  if (!checked) throw unavailable();
  if (store.withdrawals.status().state !== 'active') throw unavailable();
  if (checked.ready) return checked.marker;
  const file = entry(path.join(store.directory, FILE));
  const dir = entry(store.directory, true);
  return transaction(store.db, () => {
    const home = studio.family.ensure();
    const members = home.members.map(({key, id}) => {
      const role = store.role(id);
      store.saveRole({
        id,
        name: role.name,
        persona: role.persona + ' 本资料为独立合成验收。',
        aliases: role.aliases,
        dailyLimit: 1000000,
      });
      store.memory.setPersonaPermission(id, store.memory.scope(id, 'desktop').sceneId, true);
      store.publishModel({
        roleId: id,
        settings: {baseUrl: 'http://127.0.0.1:9/v1', model: 'candidate-local-fixture', authMode: 'none'},
      });
      return {key, roleId: id, conversationId: store.memory.scope(id, 'desktop').conversation.id};
    });
    const fish = members.find(m => m.key === 'fish');
    const sourceId = store.addMessage(fish.roleId, 'desktop', 'user', NOTE);
    studio.saveMemory({roleId: fish.roleId, room: 'desktop', kind: 'observation', sourceId, content: NOTE});
    const marker = {
      format: 1,
      realmId: checked.realmId,
      libraryId: store.withdrawals.libraryId,
      directory: statIdentity(dir),
      file: statIdentity(file),
      members,
    };
    store.setSetting(MARKER, marker);
    return marker;
  });
}
