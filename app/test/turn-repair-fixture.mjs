import {makeTestTempDir} from './test-temp.mjs';
import fs from 'node:fs';import path from 'node:path';
import {Studio} from '../core/service.mjs';import {migrateWithBackup} from '../core/backup.mjs';import {createCommandDispatcher} from '../desktop/commands.mjs';
import {badBeta2,reply,evt} from './p2a-integrity-fixture.mjs';import {fakeVault} from './fake-vault.mjs';
export const root=makeTestTempDir('conest-turn-repair-fixture-');
export const preservedTables=['messages','content_sources','runtime_order','task_messages','outbox_parts','operation_reviews','budget_reservations','budget_allocations','usage'];
export const preserve=db=>Object.fromEntries(preservedTables.map(t=>[t,db.prepare('SELECT * FROM '+t).all()]));
export async function repairFixture({directory=fs.mkdtempSync(path.join(root,'case-'))}={}){
  const old=await badBeta2(directory);await migrateWithBackup(directory,directory+'-schema8-before');let now=old.clock,connections=0,sends=0;const calls=[],vault=fakeVault(),s=new Studio({directory,vault,now:()=>now,model:async input=>{input.beforeSubmit();calls.push(structuredClone(input.messages));return reply('FRESH_REPAIRED_ANSWER');},connectorFactory:()=>{connections++;throw Error('unexpected connector');}});vault.bind(s.db);await new Promise(r=>setImmediate(r));
  const conn={generation:1,verifiedGeneration:1,status:'connected',login:{id:'55555',generation:1},stop(){},async call(_action,_args,_timeout,{beforeSend}={}){beforeSend?.();sends++;return{message_id:'sim-repair-receipt-'+sends};}},dispatch=createCommandDispatcher({studio:s,dialog:{async showOpenDialog(){return{canceled:false,filePaths:[directory+'-chosen-backups']};}},window:null});
  return{...old,s,vault,calls,dispatch,conn,before:preserve(s.db.db),tick:ms=>now+=ms,counts:()=>({model:calls.length,connections,sends}),preview:()=>s.turnRepairs.preview(),apply:p=>s.turnRepairs.apply({id:p.id,reviewHash:p.reviewHash,backupDestination:directory+'-repair-backup'}),send:async(text='AFTER_REPAIR_INPUT')=>{s.connections.set(old.account.id,conn);return s.incoming(old.account,conn,evt(3,text));},close(){s.shutdown();s.db.close();}};
}
// Fault injection only in an isolated synthetic library, restoring the exact schema definitions.
export function damage(db,action){const triggers=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all(),quote=name=>'"'+name.replaceAll('"','""')+'"';db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');try{for(const t of triggers)db.exec('DROP TRIGGER '+quote(t.name));action(db);for(const t of triggers)db.exec(t.sql);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}finally{db.exec('PRAGMA foreign_keys=ON');}}
