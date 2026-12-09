import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const keyword = '琥珀纸船';
export const original = `合成原话：${keyword}折好以后，放在窗边晾干。`;
export const firstTurn = '合成共创：请写纸船找到灯的第一稿。';
export const secondTurn = '合成共创：请续写纸船送灯回家的第二稿。';
export const firstDraft = '合成第一稿：纸船在窗边找到一盏灯。';
export const secondDraft = '合成第二稿：纸船沿窗沿把灯送回家。';
export const alternateDraft = '合成支线草稿：只留在另一间私聊。';
export const retainedDraft = '合成原私聊草稿：备份时仍未发送。';
export const targetCount = 150;
export const draftKey = id => `conest.draft.v1:${id}`;
export const avatarKey = id => `conest.avatar.v1.role:${id}`;
const day = 86_400_000;

export function storyReply(turn) {
  const first = turn === firstTurn;
  assert(first || turn === secondTurn, '合成共创请求未匹配');
  return JSON.stringify({
    format:'conest-story-v1', reply:'合成回环替身已续写。', decision:'continue', reason:'沿用纸船和小灯。',
    plan:first ? {title:'合成共创：纸船和灯', steps:['找到灯', '送灯回家']} : null,
    draft:first ? firstDraft : secondDraft, remember:false,
  });
}

export function fixturePath(input) {
  const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const temporary = fs.realpathSync.native(input);
  const parent = fs.realpathSync.native(path.join(workspace, 'preview', 'daily-ux'));
  assert.equal(path.dirname(temporary).toLowerCase(), parent.toLowerCase());
  assert(path.basename(temporary).startsWith('.fixture-'));
  return temporary;
}

export async function seedContinuity({studio, family, roleId, alternate, baseUrl, yesterday, advance, temporary}) {
  const {db:store} = studio;
  const otherRoleId = family.members.find(member => member.key === 'mom').id;
  const add = (r, room, content, speaker = 'user') => store.addMessage(r, room, speaker, content, 'desktop');
  const ids = [];
  for (let i = 0; i < targetCount; i++) {
    advance(yesterday - (3 - Math.floor(i / 50)) * day + i * 1000);
    ids.push(add(roleId, 'desktop', i === 5 ? original : `合成私聊记录 ${String(i + 1).padStart(3, '0')}，纸上小灯。`,
      i % 2 && i !== 5 ? 'assistant' : 'user'));
  }
  advance(yesterday);
  const group = store.groups.create({name:'隔夜验收合成群', roleIds:family.members.map(member => member.id), cooldownMs:0});
  const accepted = store.groups.accept({sceneId:group.scene_id, content:`群阴性原话：${keyword}只留在合成群。`});
  assert(accepted.postId && !accepted.task, '未配模型的群种子只写入原话');
  const groupRoom = store.groups.room(group.scene_id);
  const alternateId = add(roleId, alternate.room, `会话阴性原话：${keyword}只留在支线。`);
  const otherId = add(otherRoleId, 'desktop', `角色阴性原话：${keyword}只留在另一位伙伴。`);
  const {createPortraitService} = await import(pathToFileURL(path.join(temporary, 'app', 'desktop', 'portrait-service.mjs')));
  const filename = path.join(temporary, 'synthetic.png');
  const sharp = createRequire(path.join(temporary, 'app', 'package.json'))('sharp');
  await sharp({create:{width:64,height:64,channels:3,background:'#648f93'}}).png().toFile(filename);
  const portraits = createPortraitService({studio, dialog:{showOpenDialog:async () => ({filePaths:[filename]})}});
  const target = {kind:'role', roleId};
  const {ticket} = await portraits.pick(target);
  const {revision:avatarRevision} = portraits.save({...target,ticket});
  await studio.saveModel({roleId, baseUrl, model:'conest-daily-ux-fixture', authMode:'none'});
  const start = studio.story.start({roleId, allowMemory:false, expectedStoryId:null, expectedVersion:0});
  await studio.chat({roleId, room:'desktop', content:firstTurn});
  const view = studio.story.view({roleId});
  assert(view.usable && view.work.id === start.work.id && view.work.draftCount === 1, `合成首稿未保存：${view.reason ?? view.execution?.state ?? 'unknown'}`);
  assert(studio.story.draft({roleId, storyId:view.work.id, taskId:view.drafts[0].taskId}).body.includes(firstDraft));
  assert.equal(studio.story.homeResume({})?.storyId, view.work.id);
  return {roleId, otherRoleId, conversationId:view.work.conversationId,
    alternativeRoom:alternate.room, alternateConversationId:store.memory.conversation(roleId,alternate.room).id,
    ids, originalMessageId:ids[5], alternateId, otherId, groupRoom, groupPostId:accepted.postId,
    avatarRevision, storyId:view.work.id, yesterday};
}

export function readLibrary(library, read) {
  const db = new DatabaseSync(path.join(library,'life.sqlite'), {readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
    return read(db);
  } finally { db.close(); }
}

export function capture(db) {
  const select = sql => db.prepare(sql).all();
  return {
    roles:select('SELECT * FROM roles ORDER BY id'),
    conversations:select('SELECT * FROM conversations ORDER BY id'),
    messages:select('SELECT * FROM messages ORDER BY id'),
    memories:select('SELECT * FROM memories ORDER BY id'),
    settings:select("SELECT * FROM settings WHERE key GLOB 'conest.draft.v1:*' OR key GLOB 'conest.avatar.v1.*' ORDER BY key"),
  };
}

async function backupFixture(input) {
  const temporary = fixturePath(input);
  const load = name => import(pathToFileURL(path.join(temporary, 'app', 'core', name)));
  const {createBackup, restoreBackup} = await load('backup.mjs');
  const {Store} = await load('database.mjs');
  const library = path.join(temporary,'profile','library');
  const restoredProfile = path.join(temporary,'restored-profile');
  fs.mkdirSync(restoredProfile);
  const before = readLibrary(library, capture);
  const saved = await createBackup(library,path.join(temporary,'continuity-backup'));
  const result = await restoreBackup(saved.directory,path.join(restoredProfile,'library'));
  assert.equal(result.report.isolation.isolated,true);
  assert.equal(result.report.isolation.requiresCredentialReentry,true);
  assert.notEqual(fs.realpathSync.native(result.directory),fs.realpathSync.native(library));
  assert.deepEqual(readLibrary(saved.directory,capture),before,'生产备份快照内容与原档一致');
  assert.deepEqual(readLibrary(result.directory,capture),before,'分离恢复副本中持续数据一致');
  assert.deepEqual(readLibrary(library,capture),before,'恢复操作保持原档持续数据原样');
  const store = new Store(result.directory);
  try {
    assert.equal(store.recoveryStatus()?.isolated,true);
    assert.throws(() => store.assertExternalAllowed(),/隔离/u);
    assert.equal(store.db.prepare("SELECT count(*) AS count FROM settings WHERE key GLOB 'secret:*'").get().count,0);
  } finally { try { store.close(); } finally { store.executionLock.close(); } }
  console.log(JSON.stringify({isolated:true, roles:before.roles.length, messages:before.messages.length, memories:before.memories.length,
    persistedDrafts:before.settings.filter(row => row.key.startsWith('conest.draft.v1:')).length}));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  assert.equal(process.argv.length,4);
  assert.equal(process.argv[2],'backup');
  await backupFixture(process.argv[3]);
}
