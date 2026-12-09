import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync,backup as sqliteBackup} from 'node:sqlite';
import {acquireExecutionLock,assertExecutionLockAvailable} from './executor-lock.mjs';
import {planRuntimeRecovery,applyRuntimeRecovery} from './runtime-recovery.mjs';
import {APP_VERSION,SCHEMA_VERSION,TABLE_COLUMNS,tableColumnsFor,validateSchema,databaseVersion,databaseError,openDatabase,initializeDatabase} from './schema.mjs';

const FORMAT=1,MAX_DATABASE=128*1024*1024,MAX_ASSET=50*1024*1024,MAX_ASSETS=256*1024*1024;
const hash=value=>createHash('sha256').update(value).digest('hex');
const fileHash=file=>hash(fs.readFileSync(file));
const digestRows=rows=>hash(JSON.stringify(rows.map(row=>JSON.stringify(row)).sort()));
const isInside=(root,file)=>{const rel=path.relative(root,file);return rel===''||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));};
function fail(code,message){throw databaseError(code,message);}
function regularFile(file){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())fail('BACKUP_LINK','资料文件不能是符号链接或目录。');return stat;}
function boundedFile(root,relative){
  if(typeof relative!=='string'||!relative||relative.includes('\\')||relative.includes(':')||relative.split('/').some(p=>!p||p==='.'||p==='..'))fail('BACKUP_PATH','备份中包含无效的文件路径。');
  const realRoot=fs.realpathSync(root),file=path.resolve(root,...relative.split('/'));if(!isInside(path.resolve(root),file))fail('BACKUP_PATH','备份文件越出目录。');
  if(fs.existsSync(file)){regularFile(file);if(!isInside(realRoot,fs.realpathSync(file)))fail('BACKUP_PATH','备份文件发生目录跳转。');}return file;
}
function destinationStage(destination,excludedRoots=[]){
  const target=path.resolve(destination);try{fs.lstatSync(target);fail('DESTINATION_EXISTS','目标目录已存在，恢复和备份均不会覆盖现有目录。');}catch(e){if(e.code!=='ENOENT')throw e;}
  let ancestor=path.dirname(target);while(!fs.existsSync(ancestor)){try{if(fs.lstatSync(ancestor).isSymbolicLink())fail('BACKUP_PATH','目标目录包含失效链接。');}catch(e){if(e.code!=='ENOENT')throw e;}const next=path.dirname(ancestor);if(next===ancestor)fail('BACKUP_PATH','目标位置不可用。');ancestor=next;}
  const anticipated=path.resolve(fs.realpathSync(ancestor),path.relative(ancestor,target));
  if(excludedRoots.some(r=>isInside(fs.realpathSync(r),anticipated)))fail('DESTINATION_OVERLAP','目标目录不能位于正在备份或恢复的来源目录中。');
  fs.mkdirSync(path.dirname(target),{recursive:true});const parent=fs.realpathSync(path.dirname(target));
  const final=path.join(parent,path.basename(target));
  if(excludedRoots.some(r=>isInside(fs.realpathSync(r),final)))fail('DESTINATION_OVERLAP','目标目录不能位于正在备份或恢复的来源目录中。');
  const stage=path.join(parent,'.'+path.basename(target)+'.partial-'+randomUUID());fs.mkdirSync(stage);
  return{target:final,stage};
}
function publish(stage,target){if(fs.existsSync(target))fail('DESTINATION_EXISTS','目标目录已被占用，未覆盖。');fs.renameSync(stage,target);}
function writeJson(file,value){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function markFailure(stage,error){try{writeJson(path.join(stage,'INCOMPLETE.json'),{complete:false,code:error.code||'OPERATION_FAILED',at:new Date().toISOString()});}catch{}error.partialDirectory=stage;}
export function dumpTables(db){return Object.fromEntries(Object.keys(tableColumnsFor(databaseVersion(db))).map(table=>[table,db.prepare(`SELECT * FROM "${table}"`).all()]));}
export function tableEvidence(rows){return Object.fromEntries(Object.entries(rows).map(([table,data])=>[table,{count:data.length,sha256:digestRows(data)}]));}
function checkIntegrity(db){const integrity=db.prepare('PRAGMA integrity_check').all();if(integrity.some(x=>Object.values(x)[0]!=='ok')||db.prepare('PRAGMA foreign_key_check').all().length)fail('DATABASE_INTEGRITY','资料库完整性或来源归属约束检查失败。');}
function openSnapshot(file){regularFile(file);if(fs.statSync(file).size>MAX_DATABASE)fail('BACKUP_SIZE','本版备份限额为128MB资料库，请先评估大库迁移。');const db=new DatabaseSync(file,{readOnly:true});try{validateSchema(db,{allowUnversioned:true});checkIntegrity(db);return db;}catch(e){db.close();throw e;}}
function compareTables(expected,actual){return Object.fromEntries(Object.keys(TABLE_COLUMNS).map(t=>[t,{count:actual[t].length,expectedSha256:digestRows(expected[t]),actualSha256:digestRows(actual[t]),equal:digestRows(expected[t])===digestRows(actual[t])}]));}
function isSameEvidence(left,right){return JSON.stringify(left)===JSON.stringify(right);}
function classifyAttachment(sourceRoot,row){
  const value=String(row.url||'');if(/^https?:\/\//i.test(value))return{record:{id:row.id,status:'external-reference'}};
  if(!value)return{record:{id:row.id,status:'missing-reference'}};
  let file;try{file=value.startsWith('file:')?fileURLToPath(value):path.resolve(sourceRoot,value);}catch{fail('ATTACHMENT_PATH','附件本地路径无效。');}
  if(!isInside(sourceRoot,path.resolve(file)))return{record:{id:row.id,status:'outside-library-not-included'}};
  if(!fs.existsSync(file))fail('ATTACHMENT_MISSING',`本地附件缺失，备份未发布（附件 ${row.id}）。`);
  regularFile(file);if(!isInside(sourceRoot,fs.realpathSync(file)))fail('ATTACHMENT_PATH','附件链接跳转到资料库范围以外。');
  return{file,record:{id:row.id,status:'local'}};
}

/** SQLite Online Backup API includes committed WAL content; no raw copy of a live main file. */
export async function createBackup(sourceDirectory,destination,{checkpoint=()=>{}}={}){
  const sourceRoot=fs.realpathSync(sourceDirectory),sourceFile=path.join(sourceRoot,'life.sqlite');
  const source=openSnapshot(sourceFile);let stage,target;
  try{
    ({stage,target}=destinationStage(destination,[sourceRoot]));writeJson(path.join(stage,'BACKUP_BUNDLE.json'),{format:'cohabit-backup',formatVersion:FORMAT});const snapshot=path.join(stage,'life.sqlite');
    await sqliteBackup(source,snapshot,{rate:64,progress:progress=>checkpoint('snapshot-progress',progress)});checkpoint('snapshot-created');
    // The offline bundle uses one SQLite file, with no required WAL companion.
    const portable=new DatabaseSync(snapshot);try{portable.exec('PRAGMA journal_mode=DELETE');checkIntegrity(portable);}finally{portable.close();}
    const snap=openSnapshot(snapshot);let rows,version;try{rows=dumpTables(snap);version=databaseVersion(snap);}finally{snap.close();}
    const attachments=[],files=[{path:'life.sqlite',size:fs.statSync(snapshot).size,sha256:fileHash(snapshot)}];
    const copied=new Map();let bytes=0;
    for(const row of rows.attachments){const found=classifyAttachment(sourceRoot,row);if(found.file){
      const canonical=fs.realpathSync(found.file);let entry=copied.get(canonical);
      if(!entry){const size=fs.statSync(canonical).size;bytes+=size;if(size>MAX_ASSET||bytes>MAX_ASSETS)fail('BACKUP_SIZE','本地附件超出本版备份限额。');
        const before=fileHash(canonical),extension=/^\.[a-z0-9]{1,8}$/i.test(path.extname(canonical))?path.extname(canonical).toLowerCase():'.bin';
        const relative='files/'+hash(path.relative(sourceRoot,canonical)).slice(0,32)+extension;
        fs.mkdirSync(path.join(stage,'files'),{recursive:true});const output=boundedFile(stage,relative);fs.copyFileSync(canonical,output,fs.constants.COPYFILE_EXCL);
        if(fileHash(canonical)!==before||fileHash(output)!==before)fail('ATTACHMENT_CHANGED','备份期间本地附件发生变化，请稍后重试。');
        entry={path:relative,size,sha256:before};files.push(entry);copied.set(canonical,entry);
      }
      attachments.push({...found.record,file:entry.path,restorePath:'assets/'+path.basename(entry.path)});
    }else attachments.push(found.record);}
    const manifest={format:'cohabit-backup',formatVersion:FORMAT,backupId:randomUUID(),complete:true,appVersion:APP_VERSION,schemaVersion:version,createdAt:new Date().toISOString(),
      files,attachments,tables:tableEvidence(rows),boundaries:{credentialStorage:'Stored encrypted settings are included; restoring clears credential values and requires re-entry.',
        remoteAttachments:'Only references are preserved. No remote downloads were attempted.',ephemeralImages:'Unsaved images held only in memory are not covered.',
        futureFeaturesNotCovered:[...(version<2?['role-specific model configuration']:[]),...(version<3?['scene ACLs and versioned memory provenance']:[]),'approved cross-scope sharing workflow','durable task queue','independent deletion ledger and physical erasure']}};
    checkpoint('before-manifest');writeJson(path.join(stage,'manifest.json'),manifest);
    verifyBackup(stage);checkpoint('before-publish');publish(stage,target);
    return{directory:target,manifest};
  }catch(e){if(stage)markFailure(stage,e);throw e;}finally{source.close();}
}
export function verifyBackup(directory){
  const root=fs.realpathSync(directory),manifestFile=boundedFile(root,'manifest.json');
  if(!fs.existsSync(manifestFile)||fs.statSync(manifestFile).size>4*1024*1024)fail('BACKUP_MANIFEST','未找到有效的备份清单。');
  const manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8'));
  if(manifest.format!=='cohabit-backup'||manifest.formatVersion!==FORMAT||manifest.complete!==true||!Array.isArray(manifest.files)||!Array.isArray(manifest.attachments))fail('BACKUP_FORMAT','备份格式不受本版支持或尚未完成。');
  if(manifest.files.length>10000)fail('BACKUP_SIZE','备份文件数超出本版限额。');const seen=new Set();
  for(const entry of manifest.files){if(seen.has(entry.path))fail('BACKUP_FORMAT','备份清单包含重复路径。');seen.add(entry.path);
    if(entry.path!=='life.sqlite'&&!/^files\/[a-f0-9]{32}\.[a-z0-9]{1,8}$/.test(entry.path))fail('BACKUP_PATH','备份文件名称无效。');
    const file=boundedFile(root,entry.path);if(!fs.existsSync(file))fail('BACKUP_FILE_MISSING','备份中的资料或附件文件缺失。');
    if(fs.statSync(file).size!==entry.size||fileHash(file)!==entry.sha256)fail('BACKUP_HASH_MISMATCH','备份中的文件与校验记录不一致，未恢复。');
  }
  if(!seen.has('life.sqlite'))fail('BACKUP_FORMAT','备份未包含资料库。');
  const db=openSnapshot(path.join(root,'life.sqlite'));let rows;try{if(databaseVersion(db)!==manifest.schemaVersion)fail('BACKUP_VERSION','备份版本标记不一致。');rows=dumpTables(db);}finally{db.close();}
  if(!isSameEvidence(tableEvidence(rows),manifest.tables))fail('BACKUP_RECORD_MISMATCH','备份记录数量或内容摘要不匹配。');
  const ids=new Set(rows.attachments.map(a=>a.id)),listed=new Set();
  for(const entry of manifest.attachments){if(!ids.has(entry.id)||listed.has(entry.id))fail('BACKUP_ATTACHMENT_INDEX','备份附件索引不一致。');listed.add(entry.id);
    if(entry.status==='local'&&(!seen.has(entry.file)||entry.restorePath!=='assets/'+path.basename(entry.file)))fail('BACKUP_ATTACHMENT_INDEX','附件恢复路径无效。');
    if(!['local','external-reference','missing-reference','outside-library-not-included'].includes(entry.status))fail('BACKUP_ATTACHMENT_INDEX','附件状态无效。');
  }
  if(listed.size!==ids.size)fail('BACKUP_ATTACHMENT_INDEX','备份附件索引不完整。');
  return{root,manifest,rows};
}

/** Restore only to a new directory; publish only after transformations and full record comparison. */
export async function restoreBackup(backupDirectory,destination,{checkpoint=()=>{}}={}){
  const verified=verifyBackup(backupDirectory),{manifest,rows}=verified;
  const{stage,target}=destinationStage(destination,[verified.root]);let db,published=false;
  try{
    writeJson(path.join(stage,'RESTORE_INCOMPLETE.json'),{backupId:manifest.backupId,createdAt:new Date().toISOString()});
    fs.copyFileSync(path.join(verified.root,'life.sqlite'),path.join(stage,'life.sqlite'),fs.constants.COPYFILE_EXCL);
    const expected=structuredClone(rows),changes={accountsDisabled:0,credentialsRemoved:0,unknownSendsRetained:0,pendingSendsCancelled:0,usageReservationsRetained:0,localAttachmentsCopied:0};
    for(const item of manifest.attachments.filter(a=>a.status==='local')){
      fs.mkdirSync(path.join(stage,'assets'),{recursive:true});const output=boundedFile(stage,item.restorePath);
      if(!fs.existsSync(output))fs.copyFileSync(boundedFile(verified.root,item.file),output,fs.constants.COPYFILE_EXCL);
      const entry=manifest.files.find(f=>f.path===item.file);if(fileHash(output)!==entry.sha256)fail('BACKUP_HASH_MISMATCH','附件恢复校验失败。');
      expected.attachments.find(a=>a.id===item.id).url=item.restorePath;changes.localAttachmentsCopied++;
    }
    checkpoint('after-copy');
    db=new DatabaseSync(path.join(stage,'life.sqlite'));const migration=initializeDatabase(db,{allowRecognizedLegacy:true,allowMigrations:true});db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    for(const effect of migration.effects){Object.assign(expected,effect.tables);expected.settings.push(...effect.settingsAdded);}
    const isolation={isolated:true,backupId:manifest.backupId,restoredAt:new Date().toISOString(),requiresCredentialReentry:true,revocationHistoryVerified:false,
      reason:'恢复副本仅用于本地核对；本版尚未实现独立删除/撤销账本，外部模型和QQ连接保持关闭。'};
    db.exec('BEGIN IMMEDIATE');
    try{
      for(const account of expected.accounts){if(account.reply_enabled)changes.accountsDisabled++;account.reply_enabled=0;}db.exec('UPDATE accounts SET reply_enabled=0');
      for(const out of expected.outgoing){if(out.state==='sending'){out.state='unknown';changes.unknownSendsRetained++;}else if(['pending','queued','generating','ready','waiting'].includes(out.state)){out.state='cancelled';changes.pendingSendsCancelled++;}}
      db.exec("UPDATE outgoing SET state='unknown' WHERE state='sending'; UPDATE outgoing SET state='cancelled' WHERE state IN ('pending','queued','generating','ready','waiting')");
      for(const u of expected.usage)if(u.status==='reserved'){u.status='interrupted';changes.usageReservationsRetained++;}db.exec("UPDATE usage SET status='interrupted' WHERE status='reserved'");
      if(expected.scoped_contexts){const pending=new Set(expected.model_requests.filter(r=>['preparing','submitted'].includes(r.status)).map(r=>r.id)),contexts=new Set(expected.request_contexts.filter(r=>pending.has(r.request_id)).map(r=>r.context_id));
        for(const context of expected.scoped_contexts)if(context.status==='valid'&&contexts.has(context.id)){context.status='interrupted';context.reason='RESTORED_ISOLATED';}
        db.exec("UPDATE scoped_contexts SET status='interrupted',reason='RESTORED_ISOLATED' WHERE status='valid' AND id IN (SELECT rc.context_id FROM request_contexts rc JOIN model_requests r ON r.id=rc.request_id WHERE r.status IN ('preparing','submitted'))");}
      if(expected.model_requests){for(const request of expected.model_requests)if(['preparing','submitted'].includes(request.status)){request.status='interrupted';request.error_code='RESTORED_ISOLATED';}
        db.exec("UPDATE model_requests SET status='interrupted',error_code='RESTORED_ISOLATED' WHERE status IN ('preparing','submitted')");}
      if(expected.runtime_tasks){const plan=planRuntimeRecovery(expected,{now:Date.parse(isolation.restoredAt),isolated:true});applyRuntimeRecovery(db,plan);for(const name of ['execution_controls','runtime_tasks','task_attempts','outbox_parts','budget_reservations','budget_allocations','usage','model_requests'])expected[name]=plan.tables[name];}
      changes.credentialsRemoved=expected.settings.filter(s=>s.key.startsWith('secret:')).length;
      expected.settings=expected.settings.filter(s=>!s.key.startsWith('secret:')&&s.key!=='p0.restoreIsolation');db.exec("DELETE FROM settings WHERE key LIKE 'secret:%'");
      const isolationJson=JSON.stringify(isolation);expected.settings.push({key:'p0.restoreIsolation',value:isolationJson});
      db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('p0.restoreIsolation',isolationJson);
      for(const item of manifest.attachments.filter(a=>a.status==='local'))db.prepare('UPDATE attachments SET url=? WHERE id=?').run(item.restorePath,item.id);
      checkpoint('before-restore-commit',db);checkIntegrity(db);db.exec('COMMIT');
    }catch(e){try{db.exec('ROLLBACK');}catch{}throw e;}
    const comparison=compareTables(expected,dumpTables(db));if(Object.values(comparison).some(x=>!x.equal))fail('RESTORE_COMPARE_FAILED','恢复后的记录与预期转换不一致，未发布。');
    db.exec('PRAGMA journal_mode=DELETE');db.close();db=null;
    const report={appVersion:APP_VERSION,schemaVersion:SCHEMA_VERSION,backupSchemaVersion:manifest.schemaVersion,backupId:manifest.backupId,
      restoredAt:isolation.restoredAt,sourceTables:manifest.tables,comparison,changes,isolation,
      attachmentWarnings:manifest.attachments.filter(a=>a.status!=='local'),uncovered:manifest.boundaries.futureFeaturesNotCovered};
    writeJson(path.join(stage,'restore-report.json'),report);checkpoint('before-restore-publish');
    // The guard moves with the directory. A crash on either side of rename
    // therefore leaves an unopenable copy until the final activation step.
    publish(stage,target);published=true;checkpoint('after-restore-publish');
    fs.unlinkSync(path.join(target,'RESTORE_INCOMPLETE.json'));
    return{directory:target,report};
  }catch(e){if(db)db.close();e.destinationPublished=published;markFailure(published?target:stage,e);throw e;}
}

export async function migrateWithBackup(directory,backupDestination,{checkpoint=()=>{},executionLock}={}){
  const source=fs.realpathSync(directory),file=path.join(source,'life.sqlite');
  const owned=!executionLock;executionLock=executionLock||acquireExecutionLock(source);assertExecutionLockAvailable(executionLock,source);
  try{const db=openSnapshot(file);let before;try{before=databaseVersion(db);}finally{db.close();}
  const backup=await createBackup(source,backupDestination);
  const opened=openDatabase(file,{allowRecognizedLegacy:true,allowMigrations:true,checkpoint,executionLock});
  try{const{effects,...summary}=opened.migration;return{backupDirectory:backup.directory,migration:summary,schemaVersion:databaseVersion(opened.db),from:before,newRoleConfigurations:effects.reduce((n,e)=>n+(e.tables.model_configs?.length||0),0),memoryRecordsNeedingReview:effects.reduce((n,e)=>n+(e.tables.memory_versions?.length||0),0),newConversations:effects.reduce((n,e)=>n+(e.tables.conversations?.length||0),0)};}finally{opened.db.close();}
  }finally{if(owned)executionLock.close();}
}
