import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import '../app/core/features/index.mjs';
import {createBackup, restoreBackup, tableEvidence} from '../app/core/backup.mjs';
import {validateSchema} from '../app/core/schema.mjs';
import {storyKeys, storyReceipt, storySetting} from '../app/core/story-evidence.mjs';
import {familyCandidates, familySeats} from '../app/core/family-policy.mjs';

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const profiles = path.join(project, 'profiles');
const daily = path.join(profiles, 'daily-copy');
const source = path.resolve(process.env.APPDATA, 'CohabitStudio', 'library', 'life.sqlite');
const retained = ['roles', 'role_aliases', 'family_home', 'conversations', 'scenes', 'messages',
  'content_sources', 'memories', 'memory_versions', 'withdrawal_state', 'withdrawal_effects', 'attachments'];
const sha = buffer => createHash('sha256').update(buffer).digest('hex');

function checkClosed() {
  const item = fs.lstatSync(source);
  assert(item.isFile() && !item.isSymbolicLink(), '请核对原日用库的位置。');
  assert(item.size > 0 && item.size < 128 * 1024 * 1024, '原日用库的大小超出当前复制规则。');
  assert(['-wal','-shm','-journal'].every(ext => !fs.existsSync(source+ext)),
    '原共栖仍有 SQLite 活动文件，请先正常关闭原版。');
  const library = path.dirname(source);
  assert(!fs.existsSync(library+'.withdrawal-ledger') && !fs.existsSync(library+'.withdrawal-head.sqlite'),
    '原版存在独立撤回记录。请保留其原有范围，先按原版的恢复核对流程处理。');
}

function collect(file) {
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    validateSchema(db);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    const names = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
    const evidence = tableEvidence(Object.fromEntries(retained.filter(table=>names.has(table))
      .map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()])));
    const family = db.prepare('SELECT * FROM family_home').get();
    const roleStore = {roles:()=>db.prepare('SELECT id,name FROM roles').all(),
      aliases:id=>db.prepare('SELECT display FROM role_aliases WHERE role_id=?').all(id).map(row=>row.display)};
    const memberInfo = familySeats.map(seat => {
      const found = familyCandidates(roleStore, seat);
      assert.equal(found.length, 1, `${seat.name} 的身份需要核对。`);
      const {id, name} = found[0];
      const conversation = db.prepare("SELECT id FROM conversations WHERE role_id=? AND room='desktop' AND channel='desktop'").get(id);
      const currentId = conversation && storySetting(db, storyKeys.head(conversation.id));
      const work = currentId && storySetting(db, storyKeys.work(currentId));
      const draftTasks = work ? db.prepare("SELECT json_extract(value,'$.taskId') taskId FROM settings WHERE key LIKE 'story.turn.v1:%' AND json_extract(value,'$.storyId')=? AND json_extract(value,'$.draft.number') IS NOT NULL ORDER BY json_extract(value,'$.draft.number')").all(work.id) : [];
      for (const row of draftTasks) {
        const receipt = storyReceipt(db, row.taskId);
        assert(receipt.draft && receipt.event.roleId === id && receipt.event.conversationId === conversation.id);
      }
      return {seat:seat.key, stableRoleId:id, name, aliases:roleStore.aliases(id),
        originalPrivateConversationId:conversation?.id||null,
        originalPrivateMessageCount:db.prepare("SELECT count(*) n FROM messages WHERE role_id=? AND room='desktop'").get(id).n,
        privateMemoryRecords:db.prepare("SELECT count(*) n FROM memories WHERE role_id=? AND room='desktop'").get(id).n,
        savedDraftsWithReceipt:draftTasks.length};
    });
    assert.equal(evidence.attachments.count,0,'本版本复制方案需先核对附件。');
    assert.equal(evidence.withdrawal_effects?.count || 0,0,'需从原版核对独立撤回记录。');
    const archival = storySetting(db, 'p0.restoreIsolation');
    return {schema:db.prepare('PRAGMA user_version').get().user_version, evidence, memberInfo,
      existingFamily:!!family,
      encryptedSettings:db.prepare("SELECT count(*) n FROM settings WHERE key LIKE 'secret:%'").get().n,
      accountRepliesEnabled:db.prepare('SELECT count(*) n FROM accounts WHERE reply_enabled=1').get().n,
      isolation:archival?.isolated===true, verifiedWithdrawalHistory:archival?.revocationHistoryVerified===true};
  } finally { db.close(); }
}

assert(!fs.existsSync(daily), '日用副本已存在，保留当前整合版资料。');
checkClosed();
const before = fs.readFileSync(source);
const beforeHash = sha(before);
const stage = fs.mkdtempSync(path.join(profiles, '.import-'));
try {
  const snapshot = path.join(stage,'snapshot');
  fs.mkdirSync(snapshot);
  const raw = path.join(snapshot,'life.sqlite');
  fs.writeFileSync(raw,before,{flag:'wx'});
  assert.equal(sha(fs.readFileSync(raw)),beforeHash);
  const first = collect(raw);
  const saved = await createBackup(snapshot,path.join(stage,'backup'));
  const parent = path.join(stage,'daily');
  const restored = await restoreBackup(saved.directory,path.join(parent,'library'));
  const second = collect(path.join(restored.directory,'life.sqlite'));
  assert.deepEqual(first.evidence,second.evidence,'角色等资料的记录指纹必须一致。');
  assert.deepEqual(first.memberInfo,second.memberInfo,'身份、原私聊与稿件来源必须一致。');
  assert(Object.values(restored.report.comparison).every(t=>t.equal));
  assert(second.isolation && !second.verifiedWithdrawalHistory && !second.encryptedSettings && !second.accountRepliesEnabled);
  checkClosed();
  assert.equal(sha(fs.readFileSync(source)),beforeHash,'原库在复制时有变化，尚未发布。');
  fs.renameSync(parent,daily);
  const report = {ok:true, schema:second.schema, sourceUnchanged:true, sourceSha256:beforeHash,
    copiedProfile:'profiles/daily-copy/library/life.sqlite', tableCounts:Object.fromEntries(Object.entries(second.evidence).map(([k,v])=>[k,v.count])),
    preservedTableFingerprints:true, officialBackupRestoreTables:Object.keys(restored.report.comparison).length,
    originalFamily:second.existingFamily, members:second.memberInfo,
    credentialRecordsRemoved:first.encryptedSettings, originalIsolatedCopy:second.isolation,
    revocationHistoryVerified:second.verifiedWithdrawalHistory, retainedAutomaticReplies:second.accountRepliesEnabled};
  fs.writeFileSync(path.join(project,'preview','profile-audit.json'),JSON.stringify(report,null,2)+'\n','utf8');
  console.log(JSON.stringify({ok:report.ok,schema:report.schema,tableCounts:report.tableCounts,
    preservedRoles:report.members.map(({seat,originalPrivateMessageCount,privateMemoryRecords,savedDraftsWithReceipt})=>({seat,originalPrivateMessageCount,privateMemoryRecords,savedDraftsWithReceipt})),sourceUnchanged:true},null,2));
} finally {
  fs.rmSync(stage,{recursive:true,force:true});
}
