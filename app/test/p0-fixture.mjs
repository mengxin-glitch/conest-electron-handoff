import {FAMILY_COLUMNS} from '../core/family-schema.mjs';
import {DRAFT_COLUMNS} from '../core/study-draft-schema.mjs';
import {PLAN_COLUMNS} from '../core/reading-plan-schema.mjs';
import {WITHDRAWAL_TABLE_COLUMNS} from '../core/withdrawal-schema.mjs';
import {REPAIR_TABLE_COLUMNS} from '../core/turn-repair-state.mjs';
import {SIMULATION_TABLE_COLUMNS} from '../core/group-simulation-schema.mjs';
import {GROUP_TABLE_COLUMNS} from '../core/group-schema.mjs';
import fs from 'node:fs';import path from 'node:path';
import {Store} from '../core/database.mjs';
import {MEMORY_TABLE_COLUMNS} from '../core/memory-schema.mjs';
import {TURN_TABLE_COLUMNS} from '../core/turn-order.mjs';
import {RUNTIME_TABLE_COLUMNS} from '../core/runtime-schema.mjs';
export function seedP0(directory,{legacy=false}={}){
  const store=new Store(directory),roles=['合成妈妈','合成龙娘','合成DS娘'].map(name=>store.saveRole({name,persona:'仅用于本地恢复验证',dailyLimit:30000}));
  const messages=roles.map((r,i)=>store.addMessage(r.id,'synthetic-room-'+i,'user','合成记录-'+i,'synthetic','event-'+i));
  const memories=roles.map((r,i)=>store.saveMemory({roleId:r.id,room:'synthetic-room-'+i,sourceId:messages[i],content:'合成记忆-'+i}));
  store.reviseMemory({roleId:roles[1].id,id:memories[1],status:'retracted'});
  const account=store.saveAccount({roleId:roles[0].id,name:'只用于模拟的接入',wsUrl:'ws://127.0.0.1:1',selfId:'55555',owners:'12345',replyEnabled:true});
  store.setSetting('model',{baseUrl:'https://example.invalid/v1',model:'synthetic-only'});
  store.setSetting('secret:model','SYNTHETIC_CIPHERTEXT_NOT_A_REAL_KEY');store.setSetting('secret:account:'+account,'SYNTHETIC_CIPHERTEXT_NOT_A_REAL_TOKEN');
  const pendingUsage=store.reserve(roles[0].id,800),settled=store.reserve(roles[1].id,300);store.settle(settled,{prompt_tokens:40,completion_tokens:20});
  for(const state of['sending','confirmed','unknown','queued'])store.db.prepare('INSERT INTO outgoing VALUES(?,?,?,?,?,?,?)').run('synthetic-'+state,account,'synthetic-room-0','合成待核对正文',state,state==='confirmed'?'synthetic-receipt':null,Date.now());
  fs.mkdirSync(path.join(directory,'assets'),{recursive:true});fs.writeFileSync(path.join(directory,'assets/one.txt'),'synthetic attachment bytes');
  store.attach(roles[0].id,messages[0],[{url:'assets/one.txt',speaker:'合成发言者'},{url:'https://example.invalid/reference.png',speaker:'合成转发'}]);
  store.log(roles[0].id,'synthetic','仅用于P0恢复核对');
  // Synthesize the registered v1 layout for explicit legacy-migration cases.
  // Do not relabel a v2 structure as v0: its added tables must not pass v1 checks.
  if(legacy){for(const table of [...Object.keys(FAMILY_COLUMNS).reverse(),...Object.keys(DRAFT_COLUMNS).reverse(),...Object.keys(PLAN_COLUMNS).reverse(),...Object.keys(WITHDRAWAL_TABLE_COLUMNS).reverse(),...Object.keys(REPAIR_TABLE_COLUMNS).reverse(),...Object.keys(SIMULATION_TABLE_COLUMNS).reverse(),...Object.keys(GROUP_TABLE_COLUMNS).reverse(),...Object.keys(TURN_TABLE_COLUMNS).reverse(),...Object.keys(RUNTIME_TABLE_COLUMNS).reverse(),...Object.keys(MEMORY_TABLE_COLUMNS).reverse()])store.db.exec('DROP TABLE '+table);store.db.exec("DROP INDEX request_role_identity; DROP INDEX message_role_identity; DELETE FROM settings WHERE key='p1b.libraryIdentity'; DROP TABLE model_requests; DROP TABLE role_model_heads; DROP TABLE model_configs; DROP TABLE role_aliases; DROP INDEX usage_role_identity; PRAGMA user_version=0;");}
  return{store,roles,messages,memories,account,pendingUsage};
}
