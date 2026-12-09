import {openDatabase} from './schema.mjs';
import {aliasKey,existingNameKey,seedRoleModel,saveRoleAliases,resolveRoleName,transaction,effectiveRoleModel,publicRoleModel,publishRoleModel} from './role-models.mjs';
import {modelEndpoint} from './model.mjs';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
export const uid=()=>randomUUID();
export const day=()=>new Date(Date.now()+28800000).toISOString().slice(0,10);
export const text=(v,n=8000)=>String(v??'').trim().slice(0,n);
export class Store {
  constructor(directory,options={}){
    fs.mkdirSync(directory,{recursive:true});this.directory=directory;
    const opened=openDatabase(path.join(directory,'life.sqlite'),options);this.db=opened.db;this.migration=opened.migration;
    // Unknown usage remains charged at its reservation after an interrupted process.
    try{this.db.exec('BEGIN IMMEDIATE');
      this.db.prepare("UPDATE usage SET status='interrupted' WHERE status='reserved'").run();
      this.db.prepare("UPDATE outgoing SET state='unknown' WHERE state='sending'").run();
      this.db.exec("UPDATE model_requests SET status='interrupted',error_code='PROCESS_RESTART' WHERE status IN ('preparing','submitted')");this.db.exec('COMMIT');
    }catch(e){try{this.db.exec('ROLLBACK');}catch{}this.db.close();throw e;}
  }
  close(){this.db.close();}
  roles(){return this.db.prepare('SELECT * FROM roles ORDER BY created').all();}
  role(id){const r=this.db.prepare('SELECT * FROM roles WHERE id=?').get(id);if(!r)throw new Error('这个角色不存在');return {...r,aliases:this.aliases(id)};}
  aliases(id){return this.db.prepare('SELECT display FROM role_aliases WHERE role_id=? ORDER BY created,alias_key').all(id).map(a=>a.display);}
  resolveRole(name){const id=resolveRoleName(this.db,name);return id?this.role(id):null;}
  saveRole(data){const name=text(data.name,60);if(!name)throw new Error('给这个角色取一个名字吧');
    const id=data.id||uid(),previous=data.id?this.role(id):null,key=aliasKey(name);const persona=text(data.persona,12000),color=/^#[a-f\d]{6}$/i.test(data.color||'')?data.color:'#367d79';
    const limit=Math.max(2000,Math.min(2000000,Math.round(Number(data.dailyLimit)||30000)));
    return transaction(this.db,()=>{
      if((!previous||existingNameKey(previous.name)!==key)&&this.roles().some(r=>r.id!==id&&existingNameKey(r.name)===key))throw new Error('另一位角色已使用这个名称');
      if(this.db.prepare('SELECT role_id FROM role_aliases WHERE alias_key=? AND role_id<>?').get(key,id))throw new Error('这个名称已是另一位角色的别名');
      this.db.prepare('INSERT INTO roles VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,persona=excluded.persona,color=excluded.color,daily_limit=excluded.daily_limit').run(id,name,persona,color,limit,Date.now());
      if(data.aliases!==undefined||!previous)saveRoleAliases(this.db,id,data.aliases||[]);
      if(!previous)seedRoleModel(this.db,id,{fromTemplate:data.useTemplate!==false});return this.role(id);
    });
  }
  addMessage(roleId,room,speaker,content,source='desktop',externalId=null){this.role(roleId);const id=uid();
    const r=this.db.prepare('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?,?)').run(id,roleId,text(room,160),speaker,text(content,24000),source,externalId===null?null:String(externalId),Date.now());return r.changes?id:null;}
  history(roleId,room='desktop',limit=60){this.role(roleId);return this.db.prepare('SELECT * FROM (SELECT rowid AS sequence,* FROM messages WHERE role_id=? AND room=? ORDER BY created DESC,rowid DESC LIMIT ?) ORDER BY created,sequence').all(roleId,room,Math.min(100,Math.max(1,Number(limit)||60)));}
  rooms(roleId){this.role(roleId);return this.db.prepare('SELECT room,MAX(created) AS updated,COUNT(*) AS count FROM messages WHERE role_id=? GROUP BY room ORDER BY updated DESC').all(roleId);}
  attach(roleId,messageId,media){const m=this.db.prepare('SELECT role_id FROM messages WHERE id=?').get(messageId);if(m?.role_id!==roleId)throw new Error('附件不属于当前角色');for(const item of media.slice(0,40))this.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?)').run(uid(),messageId,roleId,'image',text(item.url,4000),text(item.speaker,80));}
  attachments(roleId,messageId){return this.db.prepare('SELECT * FROM attachments WHERE role_id=? AND message_id=?').all(roleId,messageId);}
  memories(roleId,room){this.role(roleId);return room===undefined?this.db.prepare('SELECT * FROM memories WHERE role_id=? ORDER BY created DESC').all(roleId):this.db.prepare("SELECT * FROM memories WHERE role_id=? AND room=? AND status='active' ORDER BY created DESC LIMIT 24").all(roleId,room);}
  saveMemory(data){this.role(data.roleId);const content=text(data.content,1600);if(!content)throw new Error('记忆内容不能为空');
    const room=text(data.room||'desktop',160);if(data.sourceId){const source=this.db.prepare('SELECT role_id,room FROM messages WHERE id=?').get(data.sourceId);if(source?.role_id!==data.roleId||source?.room!==room)throw new Error('记忆来源不属于这个角色和会话');}
    const id=uid();this.db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)').run(id,data.roleId,room,content,data.sourceId||null,'active',Date.now());return id;}
  reviseMemory(data){const m=this.db.prepare('SELECT * FROM memories WHERE id=? AND role_id=?').get(data.id,data.roleId);if(!m)throw new Error('没有这条记忆');
    if(data.status==='retracted')this.db.prepare("UPDATE memories SET status='retracted' WHERE id=?").run(m.id);
    else{const value=text(data.content,1600);if(!value)throw new Error('记忆内容不能为空');this.db.prepare('UPDATE memories SET content=? WHERE id=?').run(value,m.id);}return true;}
  reserve(roleId,tokens){const role=this.role(roleId),today=day(),id=uid();this.db.exec('BEGIN IMMEDIATE');try{
    const used=this.usage(roleId).charged;if(used+tokens>role.daily_limit)throw new Error('这个角色今天的额度已用完，可以在角色设置中调整');
    this.db.prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)').run(id,roleId,today,tokens,null,null,'reserved',Date.now());this.db.exec('COMMIT');return id;
  }catch(e){this.db.exec('ROLLBACK');throw e;}}
  settle(id,usage,status='complete'){const input=Number(usage?.prompt_tokens),output=Number(usage?.completion_tokens);
    const known=Number.isFinite(input)&&input>=0&&Number.isFinite(output)&&output>=0;
    this.db.prepare('UPDATE usage SET input=?,output=?,status=? WHERE id=?').run(known?input:null,known?output:null,known?status:'usage_unknown',id);}
  failUsage(id){this.db.prepare("UPDATE usage SET status='failed_unknown' WHERE id=?").run(id);}
  usage(roleId){return this.db.prepare('SELECT COUNT(*) calls,COALESCE(SUM(input),0) input,COALESCE(SUM(output),0) output,COALESCE(SUM(CASE WHEN input IS NOT NULL AND output IS NOT NULL THEN input+output ELSE reserved END),0) charged,COALESCE(SUM(CASE WHEN input IS NULL THEN 1 ELSE 0 END),0) unknown FROM usage WHERE role_id=? AND day=?').get(roleId,day());}
  setting(key,fallback=null){const r=this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);return r?JSON.parse(r.value):fallback;}
  setSetting(key,value){this.db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value));}
  modelConfig(roleId){this.role(roleId);return effectiveRoleModel(this.db,roleId);}
  publicModelConfig(roleId){this.role(roleId);return publicRoleModel(this.db,roleId);}
  publishModel(input){this.role(input.roleId);return publishRoleModel(this.db,input);}
  useModelAsTemplate(roleId){return transaction(this.db,()=>{const model=this.modelConfig(roleId);if(!model||!model.settings.baseUrl||!model.settings.model)throw new Error('先保存这个角色的模型设置');
    this.setSetting('model',{...model.settings});const cipher=model.credentialRef?this.setting('secret:'+model.credentialRef):null;
    if(cipher)this.setSetting('secret:model',cipher);else this.db.prepare("DELETE FROM settings WHERE key='secret:model'").run();
    this.setSetting('modelTemplateSource',{roleId,configId:model.id,at:Date.now()});return true;});}
  startModelRequest(roleId,config,room,source,hasImages){if(config.roleId!==roleId)throw new Error('模型配置不属于这个角色');const id=uid(),requested=hasImages&&config.settings.visionModel?config.settings.visionModel:config.settings.model;
    this.db.prepare('INSERT INTO model_requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,roleId,config.id,config.version,requested,null,modelEndpoint(config.settings.baseUrl),config.credentialRef,room,source,null,'preparing',null,Date.now(),null);return id;}
  submitModelRequest(id,usageId){this.db.prepare("UPDATE model_requests SET usage_id=?,status='submitted' WHERE id=? AND status='preparing'").run(usageId,id);}
  finishModelRequest(id,{status,reportedModel=null,errorCode=null}){this.db.prepare('UPDATE model_requests SET status=?,reported_model=?,error_code=?,ended=? WHERE id=?').run(status,text(reportedModel,120)||null,text(errorCode,80)||null,Date.now(),id);}
  modelRequests(roleId){this.role(roleId);return this.db.prepare('SELECT id,role_id,config_id,config_version,requested_model,reported_model,room,source,usage_id,status,error_code,created,ended FROM model_requests WHERE role_id=? ORDER BY created DESC LIMIT 30').all(roleId);}
  recoveryStatus(){return this.setting('p0.restoreIsolation',null);}
  assertExternalAllowed(){if(this.recoveryStatus()?.isolated)throw new Error('恢复资料处于隔离核对状态，模型和QQ连接尚未开放。');}
  log(roleId,kind,detail){this.db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(uid(),roleId||null,kind,text(detail,500),Date.now());}
  events(){return this.db.prepare('SELECT * FROM events ORDER BY created DESC LIMIT 80').all();}
  accounts(){return this.db.prepare('SELECT * FROM accounts').all().map(a=>({...a,owners:JSON.parse(a.owners),reply_enabled:!!a.reply_enabled}));}
  saveAccount(data){this.role(data.roleId);const u=new URL(data.wsUrl);if(!['ws:','wss:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw new Error('请填写不带密码或参数的 WebSocket 地址');
    if(data.replyEnabled)this.assertExternalAllowed();
    if(u.protocol==='ws:'&&!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw new Error('远程连接请使用 wss，本机连接可使用 ws');
    const owners=String(data.owners||'').split(/[,，\s]+/).filter(x=>/^[1-9]\d{4,14}$/.test(x));
    const id=data.id||uid();if(data.id&&!this.accounts().some(a=>a.id===data.id))throw new Error('未找到接入配置');
    const selfId=text(data.selfId,16);if(selfId&&!/^[1-9]\d{4,14}$/.test(selfId))throw new Error('QQ账号应为数字');
    this.db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET role_id=excluded.role_id,name=excluded.name,ws_url=excluded.ws_url,self_id=excluded.self_id,owners=excluded.owners,reply_enabled=excluded.reply_enabled').run(id,data.roleId,text(data.name||'Snow 接入',50),u.href,selfId,JSON.stringify(owners),data.replyEnabled&&owners.length?1:0);return id;
  }
}
