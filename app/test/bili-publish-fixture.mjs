import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../core/database.mjs';
import {BiliPublisher} from '../core/bili-publish.mjs';

export const context={roleId:'role-A',windowId:'window-A',epoch:7,evidenceId:'clip-A',bvid:'BV1ab411c7de',part:2,fromMs:2100,toMs:4200,accountId:'101',aid:'70',cid:'702',sessionBinding:'a'.repeat(64)};
export const comment={roleId:context.roleId,windowId:context.windowId,epoch:7,evidenceId:context.evidenceId,kind:'comment',text:'测试：第六格变成黄色。'};
export const dm={...comment,kind:'danmaku',text:'测试弹幕',atMs:3500};
export const confirmation=o=>({roleId:o.roleId,windowId:o.windowId,epoch:o.epoch,id:o.id,previewHash:o.previewHash,ownerConfirmed:true});
export function testStore(directory=fs.mkdtempSync(path.join(os.tmpdir(),'cohabit-publish-'))){
  let now=Date.UTC(2026,10,4,8);
  const store=new Store(directory,{now:()=>now,autoEnrollNewWithdrawals:true});
  const a=store.roles().find(r=>r.name==='测试甲')||store.saveRole({name:'测试甲'}),b=store.roles().find(r=>r.name==='测试乙')||store.saveRole({name:'测试乙'});
  return {directory,context:{...context,roleId:a.id},comment:{...comment,roleId:a.id},dm:{...dm,roleId:a.id},otherRole:b.id,
    studio:{db:store,closed:false},advance(ms){now+=ms;},pause(v){store.runtime.setPaused({type:'platform',id:'all'},v);},
    isolate(v){store.setSetting('p0.restoreIsolation',{isolated:v});},close:()=>store.close()};
}
export function fixture(){
  const f=testStore();let binding={...f.context},response={state:'confirmed',receiptId:'6677'},posts=0,wait=null;
  const adapter={inspect:async()=>binding,async publish(_intent,arm){if(wait)await wait;if(!arm(binding))return null;posts++;if(response instanceof Error)throw response;return response;}};
  return {...f,publisher:new BiliPublisher(f.studio,adapter),binding(change){binding={...binding,...change};},respond(r){response=r;},posts:()=>posts,waitFor(p){wait=p;}};
}
