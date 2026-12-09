import {makeTestTempDir} from './test-temp.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';import {spawnSync} from 'node:child_process';import {DatabaseSync} from 'node:sqlite';
import {Studio} from '../core/service.mjs';import {Store} from '../core/database.mjs';import {complete} from '../core/model.mjs';import {MODEL_SCHEMA_SQL} from '../core/role-models.mjs';
import {INITIAL_SCHEMA,SCHEMA_VERSION,inspectDatabase} from '../core/schema.mjs';import {createBackup,restoreBackup,migrateWithBackup,dumpTables,verifyBackup} from '../core/backup.mjs';
import {seedP0} from './p0-fixture.mjs';import {fakeVault} from './fake-vault.mjs';
const suite=makeTestTempDir('conest-p1a-');
let number=0;function fixture(model){const directory=path.join(suite,String(++number)),vault=fakeVault(),s=new Studio({directory,vault,model});vault.bind(s.db);return{s,vault,directory};}
const result=answer=>({answer,usage:{prompt_tokens:30,completion_tokens:10},reportedModel:'reported-mock'});
const configuration=(roleId,label,extras={})=>({roleId,provider:'provider-'+label,baseUrl:'https://'+label+'.example.invalid/v1',model:'model-'+label,key:'SYNTHETIC_KEY_'+label+'_8375',...extras});
function finish(s){s.shutdown();s.db.close();}
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};}

test('P1a three roles use independent endpoints, models, credentials and usage attribution',async()=>{
  const calls=[],{s}=fixture(async input=>{calls.push(input);return result('角色回复');}),roles=['妈妈','龙娘','DS娘'].map(name=>s.db.saveRole({name}));
  for(let i=0;i<roles.length;i++){await s.saveModel(configuration(roles[i].id,'role'+i));await s.chat({roleId:roles[i].id,content:'只回答这次问题'});}
  for(let i=0;i<roles.length;i++){assert.equal(calls[i].config.model,'model-role'+i);assert.equal(calls[i].config.baseUrl,'https://role'+i+'.example.invalid/v1');assert.equal(calls[i].key,'SYNTHETIC_KEY_role'+i+'_8375');assert.equal(calls[i].requestContext.roleId,roles[i].id);assert.equal(s.db.modelRequests(roles[i].id)[0].requested_model,'model-role'+i);assert.equal(s.db.usage(roles[i].id).charged,40);}
  const json=JSON.stringify(s.snapshot());for(const call of calls){assert.equal(json.includes(call.key),false);assert.equal(JSON.stringify(call.messages).includes(call.key),false);}finish(s);
});
test('P1a changing one role preserves other roles and immutable historical revisions',async()=>{
  const{s}=fixture(async()=>result('ok')),a=s.db.saveRole({name:'A'}),b=s.db.saveRole({name:'B'});await s.saveModel(configuration(a.id,'a'));await s.saveModel(configuration(b.id,'b'));
  const oldA=s.db.modelConfig(a.id),oldB=s.db.modelConfig(b.id);await s.saveModel(configuration(a.id,'a2',{expectedConfigId:oldA.id}));
  assert.deepEqual(s.db.modelConfig(b.id),oldB);assert.equal(s.db.modelConfig(a.id).version,oldA.version+1);assert.equal(JSON.parse(s.db.db.prepare('SELECT settings_json FROM model_configs WHERE id=?').get(oldA.id).settings_json).model,'model-a');
  assert.throws(()=>s.db.db.prepare('UPDATE model_configs SET settings_json=? WHERE id=?').run('{}',oldA.id),/immutable/);finish(s);
});
test('P1a configuration changes during credential preparation cannot mix an old endpoint with a new key',async()=>{
  const entered=deferred(),release=deferred(),calls=[],{s,vault}=fixture(async input=>{calls.push(input);return result('ok');}),r=s.db.saveRole({name:'准备阶段'});await s.saveModel(configuration(r.id,'old'));
  const old=s.db.modelConfig(r.id),get=vault.get;let hold=true;vault.get=async ref=>{if(hold){hold=false;entered.resolve();await release.promise;}return get(ref);};
  const first=s.chat({roleId:r.id,content:'第一轮'});await entered.promise;await s.saveModel(configuration(r.id,'new',{expectedConfigId:old.id}));release.resolve();await first;await s.chat({roleId:r.id,content:'第二轮'});
  assert.equal(calls[0].config.model,'model-old');assert.equal(calls[0].key,'SYNTHETIC_KEY_old_8375');assert.equal(calls[0].requestContext.configId,old.id);assert.equal(calls[1].config.model,'model-new');assert.equal(calls[1].key,'SYNTHETIC_KEY_new_8375');finish(s);
});
test('P1a in-flight generation records its fixed version even after a later configuration is saved',async()=>{
  const entered=deferred(),release=deferred(),{s}=fixture(async()=>{entered.resolve();await release.promise;return result('old round completed');}),r=s.db.saveRole({name:'进行中'});await s.saveModel(configuration(r.id,'old'));const old=s.db.modelConfig(r.id);
  const pending=s.chat({roleId:r.id,content:'question'});await entered.promise;await s.saveModel(configuration(r.id,'new'));release.resolve();await pending;
  const record=s.db.modelRequests(r.id)[0];assert.equal(record.config_id,old.id);assert.equal(record.config_version,old.version);assert.equal(record.requested_model,'model-old');assert.equal(record.reported_model,'reported-mock');assert.equal(s.db.modelConfig(r.id).settings.model,'model-new');finish(s);
});
test('P1a provider failure never invokes another role and redacts its active credential from errors',async()=>{
  const calls=[],{s}=fixture(async input=>{calls.push(input);throw new Error('synthetic failure '+input.key);}),a=s.db.saveRole({name:'A'}),b=s.db.saveRole({name:'B'});await s.saveModel(configuration(a.id,'bad'));await s.saveModel(configuration(b.id,'good'));
  await assert.rejects(s.chat({roleId:a.id,content:'fail'}),e=>!e.message.includes('SYNTHETIC_KEY_bad_8375')&&e.message.includes('凭证已隐藏'));assert.equal(calls.length,1);assert.equal(calls[0].config.model,'model-bad');assert.equal(s.db.usage(b.id).calls,0);assert.equal(JSON.stringify(s.db.events()).includes('SYNTHETIC_KEY_bad_8375'),false);assert.equal(s.db.modelRequests(a.id)[0].status,'failed');finish(s);
});
test('P1a missing credential fails before model call without borrowing a global or other-role credential',async()=>{
  let count=0;const{s}=fixture(async()=>{count++;return result('ok');}),a=s.db.saveRole({name:'A'});await s.saveModel(configuration(a.id,'a'));const binding=s.db.modelConfig(a.id);s.db.db.prepare('DELETE FROM settings WHERE key=?').run('secret:'+binding.credentialRef);
  s.db.setSetting('secret:model','not-a-fallback');await assert.rejects(s.chat({roleId:a.id,content:'test'}),/凭证缺失/);assert.equal(count,0);assert.equal(s.db.usage(a.id).calls,0);assert.equal(s.db.publicModelConfig(a.id).status,'needs_credentials');finish(s);
});
test('P1a unconfigured role does not read a template added after the role was created',async()=>{
  let count=0;const{s}=fixture(async()=>{count++;return result('ok');}),r=s.db.saveRole({name:'未配置'});s.db.setSetting('model',{baseUrl:'https://global.example.invalid/v1',model:'global'});
  await assert.rejects(s.chat({roleId:r.id,content:'test'}),/当前角色/);assert.equal(count,0);assert.equal(s.db.modelConfig(r.id).status,'unconfigured');await assert.rejects(s.saveModel({baseUrl:'https://global.example.invalid',model:'global'}),/指定/);finish(s);
});
test('P1a template creation makes independent credential references and later edits do not propagate',async()=>{
  const{s,vault}=fixture(async()=>result('ok')),a=s.db.saveRole({name:'模板来源'});await s.saveModel(configuration(a.id,'template'));const initial=s.db.modelConfig(a.id);s.db.useModelAsTemplate(a.id);
  const b=s.db.saveRole({name:'从模板创建'}),binding=s.db.modelConfig(b.id);assert.notEqual(binding.credentialRef,initial.credentialRef);assert.equal(await vault.get(binding.credentialRef),await vault.get(initial.credentialRef));
  await s.saveModel(configuration(a.id,'changed'));s.db.useModelAsTemplate(a.id);assert.equal(s.db.modelConfig(b.id).settings.model,'model-template');assert.equal(await vault.get(binding.credentialRef),'SYNTHETIC_KEY_template_8375');finish(s);
});
test('P1a DS name and alias resolve to one identity; a fourth role remains independent',()=>{
  const{s}=fixture(async()=>result('ok'));const mom=s.db.saveRole({name:'GPT妈妈'}),dragon=s.db.saveRole({name:'GPT龙娘'}),ds=s.db.saveRole({name:'DS娘',aliases:['大肥鱼']}),fourth=s.db.saveRole({name:'新伙伴'});
  assert.equal(s.db.resolveRole('DS娘').id,ds.id);assert.equal(s.db.resolveRole(' 大肥鱼 ').id,ds.id);assert.equal(s.db.roles().length,4);assert.notEqual(fourth.id,ds.id);
  assert.throws(()=>s.db.saveRole({id:dragon.id,name:dragon.name,aliases:['大肥鱼']}),/另一位/);assert.equal(s.db.role(mom.id).name,'GPT妈妈');finish(s);
});
test('P1a rename and model switch do not change existing message or memory ownership',async()=>{
  const{s}=fixture(async()=>result('ok')),r=s.db.saveRole({name:'原名'}),message=s.db.addMessage(r.id,'desktop','user','旧消息'),memory=s.db.saveMemory({roleId:r.id,sourceId:message,content:'旧记忆'});
  await s.saveModel(configuration(r.id,'first'));s.db.saveRole({id:r.id,name:'新名',aliases:['原名']});await s.saveModel(configuration(r.id,'second'));
  assert.equal(s.db.resolveRole('原名').id,r.id);assert.equal(s.db.history(r.id)[0].id,message);assert.equal(s.db.memories(r.id)[0].id,memory);assert.equal(s.db.memories(r.id)[0].source_id,message);finish(s);
});
test('P1a failed encryption leaves head, revision count and credential storage unchanged',async()=>{
  const{s,vault}=fixture(async()=>result('ok')),r=s.db.saveRole({name:'加密失败'});await s.saveModel(configuration(r.id,'old'));const before=s.db.modelConfig(r.id),rows=s.db.db.prepare('SELECT COUNT(*) n FROM model_configs').get().n,keys=s.db.db.prepare('SELECT COUNT(*) n FROM settings').get().n;
  vault.encrypt=async value=>{throw new Error('must not expose '+value);};await assert.rejects(s.saveModel(configuration(r.id,'new')),e=>/保护失败/.test(e.message)&&!e.message.includes('SYNTHETIC_KEY'));
  assert.deepEqual(s.db.modelConfig(r.id),before);assert.equal(s.db.db.prepare('SELECT COUNT(*) n FROM model_configs').get().n,rows);assert.equal(s.db.db.prepare('SELECT COUNT(*) n FROM settings').get().n,keys);finish(s);
});
test('P1a concurrent saves use compare-and-swap and cannot publish stale secrets or settings',async()=>{
  const{s,vault}=fixture(async()=>result('ok')),r=s.db.saveRole({name:'并发设置'});await s.saveModel(configuration(r.id,'initial'));const before=s.db.modelConfig(r.id),encrypt=vault.encrypt,entered=deferred(),release=deferred();let hold=true;
  vault.encrypt=async value=>{if(hold){hold=false;entered.resolve();await release.promise;}return encrypt(value);};
  const slow=s.saveModel(configuration(r.id,'slow',{expectedConfigId:before.id}));await entered.promise;const fast=await s.saveModel(configuration(r.id,'fast',{expectedConfigId:before.id}));release.resolve();await assert.rejects(slow,/已被更新/);
  assert.equal(s.db.modelConfig(r.id).id,fast.id);assert.equal(s.db.modelConfig(r.id).version,before.version+1);assert.equal(s.db.db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'secret:model-credential:%'").get().n,2);finish(s);
});
test('P1a database rejects cross-role effective pointers and cross-role usage attribution',async()=>{
  const{s}=fixture(async()=>result('ok')),a=s.db.saveRole({name:'A'}),b=s.db.saveRole({name:'B'});await s.saveModel(configuration(a.id,'a'));await s.saveModel(configuration(b.id,'b'));
  const ca=s.db.modelConfig(a.id),cb=s.db.modelConfig(b.id);assert.throws(()=>s.db.db.prepare('UPDATE role_model_heads SET config_id=? WHERE role_id=?').run(cb.id,a.id),/FOREIGN KEY/);
  const request=s.db.startModelRequest(a.id,ca,'desktop','synthetic',false),usage=s.db.reserve(b.id,200);assert.throws(()=>s.db.submitModelRequest(request,usage),/FOREIGN KEY/);finish(s);
});

function legacy(name){const directory=path.join(suite,name),f=seedP0(directory,{legacy:true});f.store.db.exec('PRAGMA user_version=1');f.store.setSetting('model',{provider:'explicit-legacy-provider',baseUrl:'https://legacy.example.invalid/v1',model:'legacy-model'});f.store.setSetting('secret:model','synthetic-sealed:'+Buffer.from('SYNTHETIC_LEGACY_KEY_192').toString('base64'));return{directory,...f};}
test('P1a explicit v1 migration preserves identities and gives every role its own effective config and credential reference',async()=>{
  const f=legacy('migration');const before=dumpTables(f.store.db);f.store.close();assert.throws(()=>new Store(f.directory),e=>e.code==='DATABASE_MIGRATION_REQUIRED');
  const migrated=await migrateWithBackup(f.directory,path.join(suite,'migration-backup'));assert.equal(migrated.schemaVersion,SCHEMA_VERSION);assert.equal(migrated.newRoleConfigurations,3);assert.equal(verifyBackup(migrated.backupDirectory).manifest.schemaVersion,1);
  const raw=new DatabaseSync(path.join(f.directory,'life.sqlite'));const after=dumpTables(raw);for(const[table,rows]of Object.entries(before))for(const row of rows)assert.ok(after[table].some(x=>JSON.stringify(x)===JSON.stringify(row)),table+' original row');raw.close();
  const s=new Store(f.directory),configs=f.roles.map(r=>s.modelConfig(r.id));assert.equal(new Set(configs.map(c=>c.credentialRef)).size,3);assert.ok(configs.every(c=>c.version===1&&c.settings.provider==='explicit-legacy-provider'&&c.settings.model==='legacy-model'));assert.equal(s.db.prepare('SELECT COUNT(*) n FROM model_requests').get().n,0);s.close();
});
test('P1a migration failure after model binding rolls back new tables, keys and schema version',async()=>{
  const f=legacy('migration-failure'),before=dumpTables(f.store.db);f.store.close();
  await assert.rejects(migrateWithBackup(f.directory,path.join(suite,'migration-failure-backup'),{checkpoint:stage=>{if(stage==='after-step:1-2')throw new Error('injected model migration failure');}}),/injected/);
  const db=new DatabaseSync(path.join(f.directory,'life.sqlite'));assert.equal(db.prepare('PRAGMA user_version').get().user_version,1);assert.deepEqual(dumpTables(db),before);assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='model_configs'").get().n,0);db.close();
  assert.equal((await migrateWithBackup(f.directory,path.join(suite,'migration-failure-retry'))).schemaVersion,SCHEMA_VERSION);
});
test('P1a process exit during v1-to-v2 migration leaves the original version and permits explicit retry',async()=>{
  const f=legacy('migration-crash');f.store.close();const child=spawnSync(process.execPath,[fileURLToPath(new URL('./p1a-crash-worker.mjs',import.meta.url)),f.directory,path.join(suite,'migration-crash-backup')],{windowsHide:true,encoding:'utf8',timeout:10000});assert.equal(child.status,77,child.stderr);
  assert.equal(inspectDatabase(path.join(f.directory,'life.sqlite')).schemaVersion,1);assert.throws(()=>new Store(f.directory),e=>e.code==='DATABASE_MIGRATION_REQUIRED');assert.equal((await migrateWithBackup(f.directory,path.join(suite,'migration-crash-retry'))).schemaVersion,SCHEMA_VERSION);
});
test('P1a restoring a v1 backup upgrades only the isolated copy and removes migrated credentials',async()=>{
  const f=legacy('restore-v1'),saved=await createBackup(f.directory,path.join(suite,'restore-v1-backup'));f.store.close();const restored=await restoreBackup(saved.directory,path.join(suite,'restore-v1-target'));
  assert.equal(restored.report.schemaVersion,SCHEMA_VERSION);assert.equal(restored.report.backupSchemaVersion,1);assert.ok(Object.values(restored.report.comparison).every(v=>v.equal));
  const s=new Store(restored.directory);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM model_configs').get().n,3);assert.equal(s.db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'secret:%'").get().n,0);assert.equal(s.recoveryStatus().isolated,true);s.close();assert.equal(inspectDatabase(path.join(f.directory,'life.sqlite')).schemaVersion,1);
});
test('P1a v2 backup preserves revisions and request attribution while restore stays isolated',async()=>{
  const{s,directory}=fixture(async()=>result('saved reply')),r=s.db.saveRole({name:'备份配置'});await s.saveModel(configuration(r.id,'backup'));await s.chat({roleId:r.id,content:'hello'});const config=s.db.modelConfig(r.id),request=s.db.modelRequests(r.id)[0];
  const saved=await createBackup(directory,path.join(suite,'v2-backup')),restored=await restoreBackup(saved.directory,path.join(suite,'v2-restored'));const reopened=new Store(restored.directory);
  assert.equal(reopened.modelConfig(r.id).id,config.id);assert.equal(reopened.modelRequests(r.id)[0].id,request.id);assert.equal(reopened.modelRequests(r.id)[0].config_id,config.id);assert.equal(reopened.publicModelConfig(r.id).hasCredential,false);assert.equal(reopened.recoveryStatus().isolated,true);reopened.close();finish(s);
});
test('P1a registered v2 schema cannot silently lose the immutable configuration constraint',()=>{
  const directory=path.join(suite,'v2-tampered');fs.mkdirSync(directory);const file=path.join(directory,'life.sqlite'),db=new DatabaseSync(file);db.exec(INITIAL_SCHEMA+MODEL_SCHEMA_SQL+"PRAGMA user_version=2; DROP TRIGGER model_configs_immutable;");db.close();assert.equal(inspectDatabase(file).canOpen,false);assert.throws(()=>new Store(directory),e=>e.code==='DATABASE_SCHEMA_UNKNOWN');
});
test('P1a client uses the selected generation parameters and does not leak malformed response bodies',async()=>{
  let sent;const config={baseUrl:'https://example.invalid/v1',model:'selected',maxOutputTokens:321,temperature:.2,timeoutMs:5000};const out=await complete({config,key:'SYNTHETIC_HEADER_SECRET',messages:[{role:'user',content:'hello'}],fetchImpl:async(_u,args)=>{sent=JSON.parse(args.body);return new Response(JSON.stringify({model:'reported',choices:[{message:{content:'ok'}}],usage:{prompt_tokens:1,completion_tokens:1}}));}});
  assert.equal(sent.max_tokens,321);assert.equal(sent.temperature,.2);assert.equal(out.reportedModel,'reported');
  await assert.rejects(complete({config,key:'SYNTHETIC_HEADER_SECRET',messages:[],fetchImpl:async()=>new Response('SYNTHETIC_HEADER_SECRET broken')}),e=>!e.message.includes('SYNTHETIC_HEADER_SECRET')&&/格式/.test(e.message));
});
test('P1a credential echoes in provider content are blocked and metadata is redacted',async()=>{
  const{s}=fixture(async input=>({answer:'safe text',usage:{prompt_tokens:3,completion_tokens:2},reportedModel:input.key})),r=s.db.saveRole({name:'凭证回显'});await s.saveModel(configuration(r.id,'echo'));await s.chat({roleId:r.id,content:'hello'});
  assert.equal(JSON.stringify(s.db.modelRequests(r.id)).includes('SYNTHETIC_KEY_echo_8375'),false);s.model=async input=>result('do not send '+input.key);await assert.rejects(s.chat({roleId:r.id,content:'blocked'}),/包含凭证/);assert.equal(JSON.stringify(s.db.history(r.id)).includes('SYNTHETIC_KEY_echo_8375'),false);finish(s);
});
test('P1a upgrading an already-isolated v1 restore does not silently turn removed credentials into anonymous authentication',async()=>{
  const f=legacy('restored-legacy');f.store.db.prepare("DELETE FROM settings WHERE key='secret:model'").run();f.store.setSetting('p0.restoreIsolation',{isolated:true,requiresCredentialReentry:true});f.store.close();
  await migrateWithBackup(f.directory,path.join(suite,'restored-legacy-backup'));const s=new Store(f.directory);assert.ok(f.roles.every(r=>s.publicModelConfig(r.id).status==='needs_credentials'));assert.equal(s.recoveryStatus().isolated,true);s.close();
});
test('P1a local credential check returns only status and never calls a model or reads another role credential',async()=>{
  let modelCalls=0;const{s,vault}=fixture(async()=>{modelCalls++;return result('unused');}),a=s.db.saveRole({name:'A'}),b=s.db.saveRole({name:'B'});await s.saveModel(configuration(a.id,'check-a'));await s.saveModel(configuration(b.id,'check-b'));
  const read=[],get=vault.get;vault.get=async key=>{read.push(key);return get(key);};const outcome=await s.checkCredential(a.id);assert.equal(outcome.readable,true);assert.equal(JSON.stringify(outcome).includes('SYNTHETIC_KEY'),false);assert.deepEqual(read,[s.db.modelConfig(a.id).credentialRef]);assert.equal(modelCalls,0);finish(s);
});
