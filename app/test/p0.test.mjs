import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';import {createHash} from 'node:crypto';import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';import {Store} from '../core/database.mjs';import {Studio} from '../core/service.mjs';
import {tmpdir} from 'node:os';
import {INITIAL_SCHEMA,SCHEMA_VERSION,initializeDatabase,inspectDatabase} from '../core/schema.mjs';
import {createBackup,verifyBackup,restoreBackup,migrateWithBackup,dumpTables,tableEvidence} from '../core/backup.mjs';import {seedP0} from './p0-fixture.mjs';
test('a valid deep Windows backup destination fits its staging snapshot and reopens after publication',async()=>{
  const home=fs.mkdtempSync(path.join(tmpdir(),'cohabit-path-'));
  const name='共栖顺序修正前-11111111-2222-4333-8444-555555555555';
  const extra=Math.max(1,232-Buffer.byteLength(path.join(home,'x',name,'life.sqlite'))+1);
  const target=path.join(home,'x'.repeat(extra),name);
  const f=seedP0(path.join(home,'source'));
  try{
    const saved=await createBackup(f.store.directory,target);
    const reopened=verifyBackup(target);
    assert.equal(reopened.manifest.backupId,saved.manifest.backupId);
    assert.equal(reopened.manifest.tables.roles.count,3);
  }finally{f.store.close();}
});
const root=makeTestTempDir('conest-p0-');
const scratch=fs.mkdtempSync(path.join(root,'suite-')),folder=name=>path.join(scratch,name),fileOf=dir=>path.join(dir,'life.sqlite');
const digest=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const worker=fileURLToPath(new URL('./p0-crash-worker.mjs',import.meta.url));
const raw=dir=>new DatabaseSync(fileOf(dir));
// Business migrations may add settings/tables, but every original row must survive unchanged.
function assertLegacyRowsPreserved(before,after){for(const[table,rows]of Object.entries(before)){const actual=new Set(after[table].map(x=>JSON.stringify(x)));for(const row of rows)assert.ok(actual.has(JSON.stringify(row)),table+' original row preserved');if(table!=='settings')assert.equal(after[table].length,rows.length);}}

test('P0 new empty database initializes once; current data keeps identity and schema version',()=>{
  const dir=folder('empty');let s=new Store(dir);assert.equal(s.migration.changed,true);const role=s.saveRole({name:'保留身份'});s.close();
  s=new Store(dir);assert.equal(s.migration.changed,false);assert.equal(s.role(role.id).name,'保留身份');assert.equal(inspectDatabase(fileOf(dir)).schemaVersion,SCHEMA_VERSION);s.close();
});
test('R01 future-version database is refused before mutations or recovery updates',()=>{
  const dir=folder('future'),f=seedP0(dir);f.store.db.exec('PRAGMA user_version=99');f.store.close();const hash=digest(fileOf(dir));
  assert.throws(()=>new Store(dir),e=>e.code==='DATABASE_TOO_NEW');assert.equal(digest(fileOf(dir)),hash);
  const db=raw(dir);assert.equal(db.prepare('PRAGMA user_version').get().user_version,99);assert.equal(db.prepare("SELECT state FROM outgoing WHERE id='synthetic-sending'").get().state,'sending');assert.equal(db.prepare('SELECT status FROM usage WHERE id=?').get(f.pendingUsage).status,'reserved');db.close();
});
test('P0 unknown or damaged schemas fail without automatic repair',()=>{
  const dir=folder('foreign');fs.mkdirSync(dir);const d=raw(dir);d.exec('CREATE TABLE unrelated(x);PRAGMA user_version=1');d.close();const hash=digest(fileOf(dir));assert.throws(()=>new Store(dir),e=>e.code==='DATABASE_SCHEMA_UNKNOWN');assert.equal(digest(fileOf(dir)),hash);
  const corrupt=folder('corrupt');fs.mkdirSync(corrupt);fs.writeFileSync(fileOf(corrupt),'not a sqlite database');assert.throws(()=>new Store(corrupt));assert.equal(fs.readFileSync(fileOf(corrupt),'utf8'),'not a sqlite database');
});
test('P0 recognized unversioned data requires explicit backup-assisted migration',async()=>{
  const dir=folder('legacy'),f=seedP0(dir,{legacy:true});const before=dumpTables(f.store.db);f.store.close();
  assert.throws(()=>new Store(dir),e=>e.code==='DATABASE_MIGRATION_REQUIRED');const result=await migrateWithBackup(dir,folder('legacy-backup'));
  assert.equal(result.from,0);assert.equal(result.schemaVersion,SCHEMA_VERSION);assert.equal(verifyBackup(result.backupDirectory).manifest.schemaVersion,0);
  const db=raw(dir);assertLegacyRowsPreserved(before,dumpTables(db));db.close();
});
test('P0 migration exception rolls back schema and version, then safely retries',()=>{
  const dir=folder('rollback');fs.mkdirSync(dir);const db=raw(dir);
  assert.throws(()=>initializeDatabase(db,{checkpoint:stage=>{if(stage==='after-schema')throw new Error('injected migration failure');}}),/injected/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,0);assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='table'").get().n,0);
  assert.equal(initializeDatabase(db).to,SCHEMA_VERSION);db.close();const s=new Store(dir);assert.equal(s.migration.changed,false);s.close();
});
test('P0 actual SQLite write failure leaves migration uncommitted and repeatable',()=>{
  const dir=folder('disk-full');fs.mkdirSync(dir);const db=raw(dir);db.exec('PRAGMA page_size=512; PRAGMA max_page_count=2');
  assert.throws(()=>initializeDatabase(db),/full/i);assert.equal(db.prepare('PRAGMA user_version').get().user_version,0);
  db.exec('PRAGMA max_page_count=10000');assert.equal(initializeDatabase(db).to,SCHEMA_VERSION);db.close();
});
test('P0 read-only write failure does not advance an unversioned database',()=>{
  const dir=folder('readonly');fs.mkdirSync(dir);const db=raw(dir);db.exec(INITIAL_SCHEMA);db.close();const hash=digest(fileOf(dir));
  const ro=new DatabaseSync(fileOf(dir),{readOnly:true});assert.throws(()=>initializeDatabase(ro,{allowRecognizedLegacy:true,allowMigrations:true}),/readonly|read.only/i);ro.close();assert.equal(digest(fileOf(dir)),hash);
});
test('P0 process interruption before migration commit recovers on the next launch',()=>{
  const dir=folder('crash-migration');const r=spawnSync(process.execPath,[worker,'migration',fileOf(dir)],{windowsHide:true,encoding:'utf8',timeout:10000});assert.equal(r.status,73,r.stderr);assert.match(r.stdout,/INTERRUPTED/);
  const db=raw(dir);assert.equal(db.prepare('PRAGMA user_version').get().user_version,0);assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='table'").get().n,0);db.close();
  const s=new Store(dir);assert.equal(s.migration.to,SCHEMA_VERSION);s.close();
});
test('P0 online snapshot includes committed WAL records while source stays open',async()=>{
  const dir=folder('wal'),f=seedP0(dir);f.store.db.exec('PRAGMA wal_autocheckpoint=0');f.store.addMessage(f.roles[0].id,'wal-room','user','committed inside WAL','synthetic','wal-only');
  assert.ok(fs.statSync(fileOf(dir)+'-wal').size>32);const before=tableEvidence(dumpTables(f.store.db));const result=await createBackup(dir,folder('wal-backup'));
  const verified=verifyBackup(result.directory);assert.deepEqual(verified.manifest.tables,before);assert.deepEqual(tableEvidence(dumpTables(f.store.db)),before);assert.ok(verified.rows.messages.some(m=>m.external_id==='wal-only'));
  assert.throws(()=>new Store(result.directory),e=>e.code==='BACKUP_NOT_LIVE_DATABASE');f.store.close();
});
test('P0 restored copy preserves records and ownership with explicit safe state transformations',async()=>{
  const dir=folder('records'),f=seedP0(dir),before=tableEvidence(dumpTables(f.store.db));const saved=await createBackup(dir,folder('records-backup'));
  const restored=await restoreBackup(saved.directory,folder('records-restored'));assert.ok(Object.values(restored.report.comparison).every(x=>x.equal));
  assert.deepEqual(tableEvidence(dumpTables(f.store.db)),before);assert.equal(restored.report.changes.accountsDisabled,1);assert.equal(restored.report.changes.credentialsRemoved,2);
  let s=new Store(restored.directory);assert.deepEqual(s.roles().map(r=>r.id).sort(),f.roles.map(r=>r.id).sort());assert.equal(s.accounts()[0].reply_enabled,false);
  assert.equal(s.setting('secret:model'),null);assert.equal(s.memories(f.roles[1].id)[0].status,'retracted');assert.equal(s.memories(f.roles[0].id)[0].source_id,f.messages[0]);
  assert.equal(s.db.prepare("SELECT state FROM outgoing WHERE id='synthetic-sending'").get().state,'unknown');assert.equal(s.db.prepare("SELECT state FROM outgoing WHERE id='synthetic-confirmed'").get().state,'confirmed');
  assert.equal(s.db.prepare("SELECT state FROM outgoing WHERE id='synthetic-queued'").get().state,'cancelled');assert.equal(s.db.prepare('SELECT reserved FROM usage WHERE id=?').get(f.pendingUsage).reserved,800);
  const local=s.attachments(f.roles[0].id,f.messages[0]).find(a=>a.url.startsWith('assets/'));assert.equal(fs.readFileSync(path.join(restored.directory,local.url),'utf8'),'synthetic attachment bytes');s.close();
  s=new Store(restored.directory);assert.equal(s.recoveryStatus().isolated,true);assert.equal(s.accounts()[0].reply_enabled,false);s.close();f.store.close();
});
test('P0 isolation blocks models, connections and sends even if an account flag is manually restored',async()=>{
  const f=seedP0(folder('isolation'));const saved=await createBackup(f.store.directory,folder('isolation-backup'));const restored=await restoreBackup(saved.directory,folder('isolation-restored'));f.store.close();
  let models=0,sends=0;const studio=new Studio({directory:restored.directory,vault:{get:async()=>'',set:async()=>{}},model:async()=>{models++;}});
  await assert.rejects(studio.chat({roleId:f.roles[0].id,content:'不得调用模型'}),/隔离/);await assert.rejects(studio.connect(f.account),/隔离/);
  assert.throws(()=>studio.db.saveAccount({id:f.account,roleId:f.roles[0].id,wsUrl:'ws://127.0.0.1:1',replyEnabled:true,owners:'12345'}),/隔离/);
  studio.db.db.exec('UPDATE accounts SET reply_enabled=1');const account=studio.db.accounts()[0],conn={login:{id:'55555',generation:1},status:'connected',generation:1,verifiedGeneration:1,call:async()=>{sends++;}};studio.connections.set(account.id,conn);
  await studio.incoming(account,conn,{self_id:55555,user_id:12345,message_type:'private',message_id:'synthetic-late',message:[{type:'text',data:{text:'late event'}}]});
  assert.equal(models,0);assert.equal(sends,0);studio.connections.clear();studio.shutdown();studio.db.close();
});
test('P0 restore refuses existing destinations and preserves their files',async()=>{
  const f=seedP0(folder('overwrite'));const saved=await createBackup(f.store.directory,folder('overwrite-backup'));const target=folder('already-there');fs.mkdirSync(target);fs.writeFileSync(path.join(target,'keep.txt'),'must remain');
  await assert.rejects(restoreBackup(saved.directory,target),e=>e.code==='DESTINATION_EXISTS');assert.equal(fs.readFileSync(path.join(target,'keep.txt'),'utf8'),'must remain');f.store.close();
});
test('P0 missing or altered bundle assets are rejected before destination creation',async()=>{
  const f=seedP0(folder('tamper'));const saved=await createBackup(f.store.directory,folder('tamper-backup'));const asset=saved.manifest.files.find(x=>x.path.startsWith('files/'));const file=path.join(saved.directory,asset.path),original=fs.readFileSync(file);fs.appendFileSync(file,'changed');
  await assert.rejects(restoreBackup(saved.directory,folder('tamper-target')),e=>e.code==='BACKUP_HASH_MISMATCH');assert.equal(fs.existsSync(folder('tamper-target')),false);
  fs.writeFileSync(file,original);fs.unlinkSync(file);await assert.rejects(restoreBackup(saved.directory,folder('missing-target')),e=>e.code==='BACKUP_FILE_MISSING');f.store.close();
});
test('P0 missing source attachment prevents publishing a misleading complete backup',async()=>{
  const f=seedP0(folder('missing-source'));fs.unlinkSync(path.join(f.store.directory,'assets/one.txt'));
  let failure;try{await createBackup(f.store.directory,folder('missing-source-backup'));}catch(e){failure=e;}
  assert.equal(failure.code,'ATTACHMENT_MISSING');assert.equal(fs.existsSync(folder('missing-source-backup')),false);assert.ok(fs.existsSync(path.join(failure.partialDirectory,'INCOMPLETE.json')));f.store.close();
});
test('P0 restore exception cannot publish a partial library, and retry into the original destination succeeds',async()=>{
  const f=seedP0(folder('restore-failure'));const saved=await createBackup(f.store.directory,folder('restore-failure-backup'));let partial;
  await assert.rejects(restoreBackup(saved.directory,folder('restore-failure-target'),{checkpoint:stage=>{if(stage==='before-restore-commit')throw new Error('injected restore failure');}}),e=>{partial=e.partialDirectory;return /injected/.test(e.message);});
  assert.equal(fs.existsSync(folder('restore-failure-target')),false);assert.throws(()=>new Store(partial),e=>e.code==='RESTORE_INCOMPLETE');
  const retried=await restoreBackup(saved.directory,folder('restore-failure-target'));assert.equal(retried.report.isolation.isolated,true);f.store.close();
});
test('P0 abrupt restore process interruption leaves an unopenable partial directory and a reusable original backup',async()=>{
  const f=seedP0(folder('restore-crash'));const saved=await createBackup(f.store.directory,folder('restore-crash-backup')),target=folder('restore-crash-target');
  const r=spawnSync(process.execPath,[worker,'restore',saved.directory,target],{windowsHide:true,encoding:'utf8',timeout:10000});assert.equal(r.status,74,r.stderr);assert.equal(fs.existsSync(target),false);
  const partial=fs.readdirSync(scratch).find(n=>n.startsWith('.restore-crash-target.partial-'));assert.ok(partial);assert.throws(()=>new Store(path.join(scratch,partial)),e=>e.code==='RESTORE_INCOMPLETE');
  assert.equal(verifyBackup(saved.directory).manifest.complete,true);assert.equal((await restoreBackup(saved.directory,target)).report.isolation.isolated,true);f.store.close();
});
test('P0 explicit legacy migration failure preserves pre-migration backup and can be retried',async()=>{
  const f=seedP0(folder('legacy-failure'),{legacy:true});const evidence=tableEvidence(dumpTables(f.store.db));f.store.close();
  await assert.rejects(migrateWithBackup(folder('legacy-failure'),folder('legacy-failure-backup'),{checkpoint:stage=>{if(stage==='before-commit')throw new Error('migration stopped');}}),/stopped/);
  const db=raw(folder('legacy-failure'));assert.equal(db.prepare('PRAGMA user_version').get().user_version,0);assert.deepEqual(tableEvidence(dumpTables(db)),evidence);db.close();
  assert.equal(verifyBackup(folder('legacy-failure-backup')).manifest.schemaVersion,0);assert.equal((await migrateWithBackup(folder('legacy-failure'),folder('legacy-retry-backup'))).schemaVersion,SCHEMA_VERSION);
});
test('P0 backup path tampering is rejected rather than writing outside the restore directory',async()=>{
  const f=seedP0(folder('path-tamper'));const saved=await createBackup(f.store.directory,folder('path-tamper-backup'));const m=structuredClone(saved.manifest);m.files[0].path='../escape.sqlite';fs.writeFileSync(path.join(saved.directory,'manifest.json'),JSON.stringify(m));
  await assert.rejects(restoreBackup(saved.directory,folder('path-target')),e=>e.code==='BACKUP_PATH');assert.equal(fs.existsSync(folder('escape.sqlite')),false);f.store.close();
});
test('P0 snapshot remains transaction-consistent when another connection commits during incremental backup',async()=>{
  const f=seedP0(folder('concurrent-snapshot'));f.store.db.exec('BEGIN');const insert=f.store.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)');
  for(let i=0;i<900;i++)insert.run('padding-'+i,f.roles[0].id,'padding','user','x'.repeat(5000),'synthetic',null,i);f.store.db.exec('COMMIT');
  let committed=false,progressCalls=0;
  const saved=await createBackup(f.store.directory,folder('concurrent-backup'),{checkpoint:stage=>{if(stage==='snapshot-progress'){progressCalls++;if(!committed){f.store.db.exec("BEGIN; UPDATE roles SET persona='committed as one transaction'; COMMIT");committed=true;}}}});
  const snapshot=verifyBackup(saved.directory);assert.ok(progressCalls>0);assert.equal(committed,true);assert.equal(new Set(snapshot.rows.roles.map(r=>r.persona)).size,1);assert.equal(snapshot.rows.messages.length,903);f.store.close();
});
test('P0 failed backup keeps source data intact and can be retried without overwriting any published backup',async()=>{
  const f=seedP0(folder('backup-failure')),before=tableEvidence(dumpTables(f.store.db));let partial;
  await assert.rejects(createBackup(f.store.directory,folder('backup-failure-target'),{checkpoint:stage=>{if(stage==='before-publish')throw new Error('backup interrupted');}}),e=>{partial=e.partialDirectory;return /interrupted/.test(e.message);});
  assert.equal(fs.existsSync(folder('backup-failure-target')),false);assert.deepEqual(tableEvidence(dumpTables(f.store.db)),before);assert.throws(()=>new Store(partial),e=>e.code==='BACKUP_NOT_LIVE_DATABASE');
  assert.equal((await createBackup(f.store.directory,folder('backup-failure-target'))).manifest.complete,true);f.store.close();
});
test('P0 rejecting an overlapping destination does not first create directories inside the source',async()=>{
  const f=seedP0(folder('overlap'));
  await assert.rejects(createBackup(f.store.directory,path.join(f.store.directory,'unexpected/nested/backup')),e=>e.code==='DESTINATION_OVERLAP');
  assert.equal(fs.existsSync(path.join(f.store.directory,'unexpected')),false);f.store.close();
});

const structuralMutations={
  predicate:sql=>sql.replace('WHERE external_id IS NOT NULL','WHERE external_id IS NULL'),
  foreignKey:sql=>sql.replace(/ REFERENCES [a-z_]+\([a-z_]+\)/g,''),
  primaryKey:sql=>sql.replace('roles(id TEXT PRIMARY KEY,','roles(id TEXT,'),
  nullability:sql=>sql.replace('name TEXT NOT NULL','name TEXT'),
  type:sql=>sql.replace('daily_limit INTEGER NOT NULL','daily_limit TEXT NOT NULL'),
  default:sql=>sql.replace('reply_enabled INTEGER NOT NULL DEFAULT 0','reply_enabled INTEGER NOT NULL DEFAULT 1')
};
for(const version of[0,1])for(const[name,mutate]of Object.entries(structuralMutations)){
  test(`P0-R1 rejects ${name} mismatch in version ${version} before changing any record`,()=>{
    const dir=folder('constraints-'+version+'-'+name);fs.mkdirSync(dir);const db=raw(dir);db.exec('PRAGMA foreign_keys=OFF');db.exec(mutate(INITIAL_SCHEMA));
    db.prepare('INSERT INTO roles VALUES(?,?,?,?,?,?)').run('role','synthetic','test','#336699',30000,1);
    db.prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)').run('usage','role','2026-11-02',900,null,null,'reserved',1);db.exec('PRAGMA user_version='+version);db.close();
    const before=digest(fileOf(dir));assert.equal(inspectDatabase(fileOf(dir)).canOpen,false);assert.throws(()=>new Store(dir),e=>e.code==='DATABASE_SCHEMA_UNKNOWN');assert.equal(digest(fileOf(dir)),before);
    const after=new DatabaseSync(fileOf(dir),{readOnly:true});assert.equal(after.prepare('PRAGMA user_version').get().user_version,version);assert.equal(after.prepare('SELECT status FROM usage').get().status,'reserved');after.close();
  });
}
test('P0-R1 missing foreign keys with an orphan record cannot be stamped as recognized legacy',async()=>{
  const dir=folder('orphan-legacy');fs.mkdirSync(dir);const db=raw(dir);db.exec(structuralMutations.foreignKey(INITIAL_SCHEMA));db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run('orphan','missing-role','room','user','synthetic','synthetic',null,1);db.close();const before=digest(fileOf(dir));
  await assert.rejects(migrateWithBackup(dir,folder('orphan-legacy-backup')),e=>e.code==='DATABASE_SCHEMA_UNKNOWN');assert.equal(digest(fileOf(dir)),before);assert.equal(fs.existsSync(folder('orphan-legacy-backup')),false);
});
test('P0-R1 accepts the exact original 0.1.0 schema and keeps normal deduplication',async()=>{
  const dir=folder('original-schema');fs.mkdirSync(dir);const db=raw(dir);db.exec(fs.readFileSync(fileURLToPath(new URL('./fixtures/schema-0.1.0.sql',import.meta.url)),'utf8'));db.close();
  assert.equal(inspectDatabase(fileOf(dir)).canOpen,true);assert.throws(()=>new Store(dir),e=>e.code==='DATABASE_MIGRATION_REQUIRED');await migrateWithBackup(dir,folder('original-schema-backup'));
  const s=new Store(dir);const r=s.saveRole({name:'原结构兼容'});assert.ok(s.addMessage(r.id,'room','user','same','synthetic','same-id'));assert.equal(s.addMessage(r.id,'room','user','same','synthetic','same-id'),null);assert.equal(s.history(r.id,'room').length,1);s.close();
});
test('P0-R1 original 0.1.0 layout without a version can be explicitly migrated after backup',async()=>{
  const dir=folder('original-unversioned');fs.mkdirSync(dir);const db=raw(dir);db.exec(fs.readFileSync(fileURLToPath(new URL('./fixtures/schema-0.1.0.sql',import.meta.url)),'utf8'));db.exec('PRAGMA user_version=0');db.close();
  assert.equal(inspectDatabase(fileOf(dir)).layout,'recognized-unversioned');assert.equal((await migrateWithBackup(dir,folder('original-unversioned-backup'))).schemaVersion,SCHEMA_VERSION);
});
test('P0-R2 final rename failure retains refusal guards and backup remains usable',async()=>{
  const f=seedP0(folder('final-rename-fail'));const saved=await createBackup(f.store.directory,folder('final-rename-fail-backup'));const target=folder('final-rename-fail-target'),rename=fs.renameSync;let failure;
  fs.renameSync=(from,to)=>{if(to===target)throw Object.assign(new Error('synthetic rename denied'),{code:'EACCES'});return rename(from,to);};
  try{await restoreBackup(saved.directory,target);}catch(e){failure=e;}finally{fs.renameSync=rename;}
  assert.equal(failure.code,'EACCES');assert.equal(failure.destinationPublished,false);assert.equal(fs.existsSync(target),false);
  assert.ok(fs.existsSync(path.join(failure.partialDirectory,'RESTORE_INCOMPLETE.json')));assert.throws(()=>new Store(failure.partialDirectory),e=>e.code==='RESTORE_INCOMPLETE');
  fs.unlinkSync(path.join(failure.partialDirectory,'RESTORE_INCOMPLETE.json'));assert.throws(()=>new Store(failure.partialDirectory),e=>e.code==='RESTORE_INCOMPLETE');
  assert.equal(verifyBackup(saved.directory).manifest.complete,true);assert.equal((await restoreBackup(saved.directory,target)).report.isolation.isolated,true);f.store.close();
});
for(const mode of['before-rename','after-rename'])test('P0-R2 process exit '+mode+' cannot activate the unfinished restore',async()=>{
  const f=seedP0(folder('publish-'+mode));const saved=await createBackup(f.store.directory,folder('publish-'+mode+'-backup'));const target=folder('publish-'+mode+'-target');
  const child=spawnSync(process.execPath,[fileURLToPath(new URL('./p0-publish-crash-worker.mjs',import.meta.url)),mode,saved.directory,target],{windowsHide:true,encoding:'utf8',timeout:10000});assert.equal(child.status,mode==='before-rename'?91:92,child.stderr);
  const interrupted=mode==='after-rename'?target:path.join(scratch,fs.readdirSync(scratch).find(x=>x.startsWith('.publish-'+mode+'-target.partial-')));
  assert.ok(fs.existsSync(path.join(interrupted,'RESTORE_INCOMPLETE.json')));assert.throws(()=>new Store(interrupted),e=>e.code==='RESTORE_INCOMPLETE');
  const check=new DatabaseSync(fileOf(interrupted),{readOnly:true});assert.equal(JSON.parse(check.prepare("SELECT value FROM settings WHERE key='p0.restoreIsolation'").get().value).isolated,true);check.close();
  assert.equal(verifyBackup(saved.directory).manifest.complete,true);assert.equal((await restoreBackup(saved.directory,target+'-retry')).report.isolation.isolated,true);f.store.close();
});
test('P0-R2 failure after publish reports the published guarded directory and never overwrites it',async()=>{
  const f=seedP0(folder('published-error'));const saved=await createBackup(f.store.directory,folder('published-error-backup')),target=folder('published-error-target');let failure;
  try{await restoreBackup(saved.directory,target,{checkpoint:stage=>{if(stage==='after-restore-publish')throw new Error('injected after publication');}});}catch(e){failure=e;}
  assert.equal(failure.destinationPublished,true);assert.equal(failure.partialDirectory,target);assert.throws(()=>new Store(target),e=>e.code==='RESTORE_INCOMPLETE');
  await assert.rejects(restoreBackup(saved.directory,target),e=>e.code==='DESTINATION_EXISTS');assert.equal((await restoreBackup(saved.directory,target+'-new')).report.isolation.isolated,true);f.store.close();
});
test('P0-R2 marker is removed only in the published directory; removal failure stays blocked',async()=>{
  const f=seedP0(folder('clear-failure'));const saved=await createBackup(f.store.directory,folder('clear-failure-backup')),target=folder('clear-failure-target'),unlink=fs.unlinkSync;let failure,sawPublished=false;
  fs.unlinkSync=file=>{if(path.basename(file)==='RESTORE_INCOMPLETE.json'){sawPublished=fs.existsSync(target)&&path.dirname(file)===target;throw Object.assign(new Error('synthetic clear denied'),{code:'EACCES'});}return unlink(file);};
  try{await restoreBackup(saved.directory,target);}catch(e){failure=e;}finally{fs.unlinkSync=unlink;}
  assert.equal(sawPublished,true);assert.equal(failure.destinationPublished,true);assert.throws(()=>new Store(target),e=>e.code==='RESTORE_INCOMPLETE');assert.equal(verifyBackup(saved.directory).manifest.complete,true);f.store.close();
});
