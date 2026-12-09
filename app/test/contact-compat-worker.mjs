import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {fakeVault} from './fake-vault.mjs';
import {MANUAL_RESOURCE_POLICY} from '../core/budget.mjs';
import {ContactNotifications} from '../desktop/contact-notifications.mjs';
import {EventEmitter} from 'node:events';

const directory=path.resolve(process.env.CONTACT_PROFILE),phase=process.env.CONTACT_PHASE,version=process.env.CONTACT_RUNTIME||'current';
const allowed=path.resolve('reports/contact-20261107');assert(directory.startsWith(allowed+path.sep));
const modulePath=version==='legacy'?'reports/pets-20261107/candidate-beta1/source/core/service.mjs':'core/service.mjs';
const {Studio}=await import(pathToFileURL(path.resolve(modulePath)));
let now=Date.parse('2026-11-07T02:00:00Z'),calls=0,notices=0,studio;
const vault=fakeVault();
const save=()=>fs.writeFileSync(path.join(directory,version+'-'+phase+'.json'),JSON.stringify({calls,notices,phase,version,userMessages:studio.db.db.prepare("SELECT COUNT(*) n FROM messages WHERE speaker='user'").get().n,policies:studio.db.db.prepare("SELECT value FROM settings WHERE key LIKE 'contact.policy.v1:%'").all().map(r=>JSON.parse(r.value)),events:studio.db.db.prepare("SELECT value FROM settings WHERE key LIKE 'contact.event.v1:%'").all().map(r=>JSON.parse(r.value)),tasks:studio.db.db.prepare('SELECT id,state,reason,root_id FROM runtime_tasks').all(),requests:studio.db.runtime.budget.snapshot().global.requests}));
const crash=()=>{save();process.exit(0);};
studio=new Studio({directory,vault,now:()=>now,autoEnrollNewWithdrawals:true,model:async()=>{
  calls++;if(version==='legacy'||phase==='reopen')throw Error('Unexpected replay');
  if(phase==='submitted')crash();if(phase==='unknown')throw Error('Synthetic unknown result');
  return {answer:'{"decision":"offer","text":"合成联系提议"}',usage:{prompt_tokens:10,completion_tokens:10}};
}});vault.bind(studio.db);
let notifications;
try{
  if(version==='legacy'||phase==='reopen'){
    now+=31*60000;await new Promise(resolve=>setImmediate(resolve));
    if(studio.contacts){studio.contacts.start();await studio.contacts.tick();}
    save();
  }else{
    const role=studio.saveRole({name:'兼容验证角色',dailyLimit:100000});
    await studio.saveModel({roleId:role.id,baseUrl:'http://127.0.0.1:9/v1',model:'synthetic',authMode:'none'});
    studio.saveBudget(structuredClone(MANUAL_RESOURCE_POLICY));
    studio.contacts.configure({roleId:role.id,expectedVersion:0,expectedConfigId:studio.db.publicModelConfig(role.id).id,expectedBudgetId:studio.db.runtime.budget.current().id,enabled:true,rules:{timeZone:'Asia/Shanghai',start:'10:00',end:'21:00',minIntervalMinutes:30,dailyLimit:2}});
    studio.contacts.start();now+=31*60000;
    if(phase==='queued')studio.runner.schedule=()=>crash();
    if(phase==='prepared'){const original=studio.db.runtime.submitAttempt.bind(studio.db.runtime);studio.db.runtime.submitAttempt=(id,...args)=>{if(studio.db.runtime.attempt(id).kind==='model')crash();return original(id,...args);};}
    if(phase==='requested'){
      class Notice extends EventEmitter{static isSupported(){return true;}show(){notices++;}close(){this.emit('close');}}
      notifications=new ContactNotifications(studio,{isDestroyed:()=>false,webContents:{send(){}}},Notice);
    }
    await studio.contacts.tick();save();
  }
}finally{notifications?.dispose();studio.shutdown();const lock=studio.db.executionLock;studio.db.close();lock.close();}
