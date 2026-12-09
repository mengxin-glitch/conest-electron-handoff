import {randomUUID} from 'node:crypto';
import {transaction} from './role-models.mjs';
import {historyForTurn,assertTurnOrderHealthy} from './turn-order.mjs';
import {ensureConversation,ensurePersonaSource,insertSource,sourceBody,modelOperationEvidence} from './memory-schema.mjs';
import {canUseMemory,classifyMemory,contentHash,memoryLabel,principalList,operationObservation} from './memory-policy.mjs';

const text=(v,n=1600)=>String(v??'').trim().slice(0,n);
const json=(value)=>{try{return JSON.parse(value);}catch{throw new Error('来源或权限记录格式无效');}};
const digest=value=>contentHash(JSON.stringify(value));
const invalid=()=>Object.assign(new Error('来源或授权已变化，本轮内容已停止使用'),{code:'CONTEXT_INVALIDATED'});
const proofDigest=rows=>digest([...rows].sort((a,b)=>a.source_key.localeCompare(b.source_key)));
const MAX_PROOFS=256,MAX_CONTEXT_GRAPH=10000;
const contextStamp=c=>digest([c.id,c.role_id,c.conversation_id,c.scene_id,c.scene_version,c.audience_json,c.route_json,c.dependencies_hash,c.status]);

/** Trusted local service only. No instance or low-level methods are exposed to a model. */
export class MemoryStore{
  constructor(db){this.db=db;}
  conversation(roleId,room='desktop',options){return ensureConversation(this.db,roleId,room,options);}
  scope(roleId,room='desktop'){
    const c=this.conversation(roleId,room),scene=this.db.prepare('SELECT * FROM scenes WHERE id=?').get(c.scene_id),members=this.db.prepare("SELECT * FROM scene_members WHERE scene_id=? AND state='active'").all(c.scene_id);
    const route=json(c.route_json),audience=principalList(json(c.audience_json)),local=['desktop','management'].includes(c.channel)&&route.kind==='desktop'&&route.room===c.room&&route.owner==='human:local-owner',qq=c.channel==='qq-private'&&route.kind==='qq-private'&&route.room===c.room&&typeof route.accountId==='string'&&/^[1-9]\d{4,14}$/.test(route.selfId)&&/^[1-9]\d{4,14}$/.test(route.userId);
    const grouped=this.groups?.scopeAudience(c,scene,route);const expected=grouped||((local||qq)?principalList([local?'human:local-owner':'human:qq:'+route.userId,'role:'+roleId]):null);
    return{conversation:c,scene,roleId,sceneId:scene.id,sceneState:scene.state,verifiedAudience:c.audience_verified===1&&!!expected&&JSON.stringify(audience)===JSON.stringify(expected),audience,activeMembers:members.map(x=>x.principal),members,worldId:scene.world_id,now:Date.now(),route};
  }
  createLocal(roleId,{name,kind='private',worldId=null,includePersona=false,personaApproval}={}){return transaction(this.db,()=>{
    if(!['private','fiction'].includes(kind))throw new Error('本阶段只创建私人或剧情会话');
    const room='local:'+randomUUID(),conversation=this.conversation(roleId,room,{name:text(name,80)||'私人主题',kind,worldId:kind==='fiction'?(text(worldId,100)||randomUUID()):null,binding:{kind:'desktop',room}});if(includePersona)this.setPersonaPermission(roleId,conversation.scene_id,true,personaApproval);return conversation;
  });}
  bindQq(roleId,room,binding){return transaction(this.db,()=>{
    const existing=this.db.prepare('SELECT * FROM conversations WHERE role_id=? AND room=?').get(roleId,room);
    if(existing){const route=json(existing.route_json);if(JSON.stringify(route)!==JSON.stringify(binding))throw new Error('会话实际账号或目标已变化，需要新的会话范围');return existing;}
    return this.conversation(roleId,room,{name:'QQ私聊 '+binding.userId,binding});
  });}
  invalidateKey(key,reason='source_changed'){
    this.db.prepare("WITH RECURSIVE keys(k) AS (SELECT ? UNION SELECT 'G:'||d.proposal_id FROM share_dependencies d JOIN keys k ON d.source_key=k.k), affected(id) AS (SELECT context_id FROM context_sources WHERE source_key IN (SELECT k FROM keys) UNION SELECT d.context_id FROM context_sources d JOIN affected p ON d.source_key IN ('D:'||p.id,'X:'||p.id)) UPDATE scoped_contexts SET status='invalidated',reason=? WHERE status='valid' AND id IN (SELECT id FROM affected)").run(key,reason);
  }
  invalidateContext(id,reason){return transaction(this.db,()=>{this.db.prepare("UPDATE scoped_contexts SET status='invalidated',reason=? WHERE id=? AND status='valid'").run(reason,id);this.invalidateKey('D:'+id,reason);});}
  initializeRole(role){return ensurePersonaSource(this.db,role);}
  personaInfo(roleId){return this.db.prepare("SELECT s.id,s.version,r.persona AS body FROM content_sources s JOIN roles r ON r.id=s.role_id WHERE s.kind='persona' AND s.ref_id=? AND s.role_id=?").get(roleId,roleId)||null;}
  personaChanged(role){return transaction(this.db,()=>{
    const source=ensurePersonaSource(this.db,role),metadata=json(source.metadata_json);
    if(source.body_hash===contentHash(role.persona)&&metadata.roleName===role.name)return;
    this.db.prepare('UPDATE content_sources SET body_hash=?,version=version+1,metadata_json=? WHERE id=?').run(contentHash(role.persona),JSON.stringify({...metadata,roleName:role.name}),source.id);
    // Initial default permission is created once by ensurePersonaSource. An
    // existing grant, especially an explicit disable, is never re-enabled here.
    this.invalidateKey('S:'+source.id,'persona_changed');
  });}
  registerMessage(id,{contextId=null}={}){const m=this.db.prepare('SELECT * FROM messages WHERE id=?').get(id);if(!m)throw new Error('消息不存在');
    const conversation=this.conversation(m.role_id,m.room),scene=this.db.prepare('SELECT version FROM scenes WHERE id=?').get(conversation.scene_id);
    const sourceId=insertSource(this.db,{roleId:m.role_id,conversation,kind:'message',refId:id,status:m.speaker==='assistant'&&!contextId?'needs_review':'active',metadata:{speaker:m.speaker==='assistant'?'role:'+m.role_id:json(conversation.audience_json).find(x=>x.startsWith('human:'))||'未核对',messageSpeaker:m.speaker,transport:m.source,reviewState:m.speaker==='assistant'&&!contextId?'needs_review':'ready',sceneVersion:scene.version},created:m.created});
    if(contextId){this.assertContext(contextId,{roleId:m.role_id,room:m.room});this.db.prepare('INSERT INTO message_derivations VALUES(?,?,?)').run(id,contextId,m.role_id);}return sourceId;
  }
  replaceMessage(id,content){return transaction(this.db,()=>{const source=this.db.prepare("SELECT * FROM content_sources WHERE kind='message' AND ref_id=?").get(id);if(!source)throw new Error('消息缺少来源登记');
    if(source.body_hash===contentHash(text(content,24000)))return;
    this.db.prepare('UPDATE messages SET content=? WHERE id=?').run(text(content,24000),id);this.db.prepare('UPDATE content_sources SET body_hash=?,version=version+1 WHERE id=?').run(contentHash(text(content,24000)),source.id);this.invalidateKey('S:'+source.id);
  });}
  annotateMedia(roleId,room,messageId,media){return transaction(this.db,()=>{const source=this.db.prepare("SELECT s.* FROM content_sources s JOIN conversations c ON c.id=s.conversation_id WHERE s.kind='message' AND s.ref_id=? AND s.role_id=? AND c.room=?").get(messageId,roleId,room);if(!source)throw new Error('附图来源与当前会话不符');const metadata={...json(source.metadata_json),media};this.db.prepare('UPDATE content_sources SET metadata_json=?,version=version+1 WHERE id=?').run(JSON.stringify(metadata),source.id);this.invalidateKey('S:'+source.id,'media_changed');});}
  setPersonaPermission(roleId,sceneId,enabled,approval){return transaction(this.db,()=>{
    const conversation=this.db.prepare('SELECT * FROM conversations WHERE role_id=? AND scene_id=?').get(roleId,sceneId);if(!conversation||!this.scope(roleId,conversation.room).verifiedAudience)throw new Error('这个场景的实际受众尚未核对');
    if(enabled&&this.groups?.isGroupChannel(conversation.channel))throw new Error('共同空间请使用公开介绍的独立确认入口，不能经此接口带入私人设定');
    const scene=this.db.prepare('SELECT * FROM scenes WHERE id=?').get(sceneId),source=this.db.prepare("SELECT * FROM content_sources WHERE role_id=? AND kind='persona' AND ref_id=?").get(roleId,roleId);if(!source)throw new Error('角色设定来源缺失');
    if(approval&&(approval.sourceId!==source.id||approval.sourceVersion!==source.version||approval.sceneVersion!==undefined&&approval.sceneVersion!==scene.version||typeof approval.body!=='string'||contentHash(approval.body)!==source.body_hash))throw new Error('设定或受众已经变化，请重新打开确认内容');
    this.db.prepare('INSERT INTO persona_permissions VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(role_id,scene_id) DO UPDATE SET source_id=excluded.source_id,source_version=excluded.source_version,scene_version=excluded.scene_version,audience_json=excluded.audience_json,version=persona_permissions.version+1,enabled=excluded.enabled').run(roleId,sceneId,source.id,source.version,scene.version,conversation.audience_json,1,enabled?1:0,Date.now());
    this.db.prepare("UPDATE scoped_contexts SET status='invalidated',reason='persona_permission_changed' WHERE role_id=? AND scene_id=? AND status='valid'").run(roleId,sceneId);
  });}
  updateScene(roleId,sceneId,{state,members}={}){return transaction(this.db,()=>{
    const conversation=this.db.prepare('SELECT * FROM conversations WHERE role_id=? AND scene_id=?').get(roleId,sceneId);if(!conversation)throw new Error('场景不属于当前角色');const scene=this.db.prepare('SELECT * FROM scenes WHERE id=?').get(sceneId),version=scene.version+1;if(this.db.prepare('SELECT scene_id FROM group_spaces WHERE scene_id=?').get(sceneId))throw new Error('请在共同空间中管理成员与状态');
    if(state&&!['active','closed'].includes(state))throw new Error('场景状态无效');
    if(members){const wanted=principalList(members);this.db.prepare("UPDATE scene_members SET state='removed' WHERE scene_id=? AND principal NOT IN (SELECT value FROM json_each(?))").run(sceneId,JSON.stringify(wanted));
      for(const principal of wanted)this.db.prepare("INSERT INTO scene_members VALUES(?,?,?,'active') ON CONFLICT(scene_id,principal) DO UPDATE SET joined_version=CASE WHEN state='removed' THEN excluded.joined_version ELSE joined_version END,state='active'").run(sceneId,principal,version);}
    this.db.prepare('UPDATE scenes SET version=?,state=? WHERE id=?').run(version,state||scene.state,sceneId);
    this.db.prepare("UPDATE scoped_contexts SET status='invalidated',reason='scene_changed' WHERE scene_id=? AND status='valid'").run(sceneId);
  });}
  _addProof(proofs,key,version,fingerprint){const value={source_key:key,version:String(version),fingerprint},previous=proofs.get(key);if(previous&&JSON.stringify(previous)!==JSON.stringify(value))throw invalid();proofs.set(key,value);if(proofs.size>MAX_PROOFS)throw invalid();}
  _grant(source,scope){const grant=this.db.prepare('SELECT * FROM persona_permissions WHERE role_id=? AND scene_id=?').get(scope.roleId,scope.sceneId);
    if(this.groups?.isGroupChannel(scope.conversation.channel))return null;
    if(!grant?.enabled||grant.source_id!==source.id||grant.source_version!==source.version||grant.scene_version!==scope.scene.version||grant.audience_json!==scope.conversation.audience_json)return null;return grant;
  }
  withdrawalRead(fn){return this.withdrawals?this.withdrawals.read(fn):fn();}
  withdrawalMutation(fn){return this.withdrawals?this.withdrawals.mutation(()=>transaction(this.db,fn)):transaction(this.db,fn);}
  _source(...args){return this.withdrawalRead(()=>this._checkedSource(...args));}
  _checkedSource(sourceId,scope,proofs,trail=new Set()){
    this.withdrawals?.assertUsable('source',sourceId);
    const source=this.db.prepare("SELECT * FROM content_sources WHERE id=? AND role_id=? AND (conversation_id=? OR kind='persona')").get(sourceId,scope.roleId,scope.conversation.id);if(!source||source.status!=='active')throw invalid();
    const ownConversation=this.db.prepare('SELECT * FROM conversations WHERE id=?').get(source.conversation_id),meta=json(source.metadata_json);if(meta.reviewState!=='ready')throw invalid();
    if(meta.publicGroupIntro===true&&!this.groups?.validIntroSource(source,meta))throw invalid();
    if(source.kind==='model_operation'&&meta.operationFormatVersion!==2&&this.db.prepare('SELECT status FROM model_requests WHERE id=?').get(source.ref_id)?.status==='failed')throw invalid();
    let grant=null,epoch=meta.sceneVersion;
    if(source.kind==='persona'){grant=this._grant(source,scope);if(!grant)throw invalid();epoch=grant.scene_version;}
    else if(source.conversation_id!==scope.conversation.id)throw invalid();
    if(!canUseMemory({status:'active',reviewState:'ready',sceneId:scope.sceneId,readableRoles:[source.role_id],audience:grant?json(grant.audience_json):principalList(json(source.audience_json)),kind:'observation'},scope))throw invalid();
    if(!Number.isSafeInteger(epoch)||scope.members.some(m=>scope.audience.includes(m.principal)&&m.joined_version>epoch))throw invalid();
    const body=sourceBody(this.db,source,ownConversation);if(contentHash(body)!==source.body_hash)throw invalid();
    const derivation=source.kind==='message'?this.db.prepare('SELECT context_id FROM message_derivations WHERE message_id=? AND role_id=?').get(source.ref_id,scope.roleId):null;
    const attachments=source.kind==='message'?this.db.prepare('SELECT id,role_id,kind,url,speaker FROM attachments WHERE message_id=? ORDER BY id').all(source.ref_id):[];if(attachments.some(a=>a.role_id!==scope.roleId))throw invalid();
    const fingerprint=digest([source.id,source.role_id,source.conversation_id,source.kind,source.ref_id,source.body_hash,source.status,source.audience_json,source.metadata_json,grant,derivation?.context_id||null,attachments]);
    this._addProof(proofs,'S:'+source.id,source.version,fingerprint);
    if(source.kind==='message'){
      const message=this.db.prepare('SELECT speaker FROM messages WHERE id=?').get(source.ref_id);
      if(message.speaker==='assistant'){
        if(!derivation)throw invalid();
        const parent=trail.checkOnly?this.db.prepare('SELECT * FROM scoped_contexts WHERE id=?').get(derivation.context_id):this._validatedContext(derivation.context_id,trail.validationCache||(trail.validationCache=new Map())).context;
        if(!parent||parent.status!=='valid'||parent.role_id!==scope.roleId||parent.conversation_id!==scope.conversation.id)throw invalid();
        this._addProof(proofs,'D:'+parent.id,parent.dependencies_hash,contextStamp(parent));
      }
    }
    if(source.kind==='message'&&this.groups){const message=this.db.prepare('SELECT * FROM messages WHERE id=?').get(source.ref_id),group=this.groups.sourceEvidence(message,source,scope);if(group)this._groupProof(group.post.id,scope,proofs,trail);}
    return{source,body,metadata:meta};
  }
  _groupProof(id,scope,proofs,trail){const {post,fingerprint}=this.groups.postEvidence(id,scope);this._addProof(proofs,'E:'+id,post.version,fingerprint);if(post.context_id){const parent=trail.checkOnly?this.db.prepare('SELECT * FROM scoped_contexts WHERE id=?').get(post.context_id):this._validatedContext(post.context_id,trail.validationCache||(trail.validationCache=new Map())).context,task=this.db.prepare('SELECT role_id,context_id FROM runtime_tasks WHERE id=?').get(post.task_id);if(!parent||parent.status!=='valid'||parent.scene_id!==scope.sceneId||parent.audience_json!==scope.conversation.audience_json||post.actor!=='role:'+parent.role_id||task?.role_id!==parent.role_id||task.context_id!==parent.id)throw invalid();this._addProof(proofs,'X:'+parent.id,parent.dependencies_hash,contextStamp(parent));}}
  _memory(...args){return this.withdrawalRead(()=>this._checkedMemory(...args));}
  _checkedMemory(id,scope,proofs,trail=new Set()){
    const row=this.db.prepare('SELECT m.role_id,m.room,m.status AS record_status,v.* FROM memories m JOIN memory_heads h ON h.memory_id=m.id JOIN memory_versions v ON v.id=h.version_id AND v.memory_id=m.id WHERE m.id=? AND m.role_id=? AND m.room=?').get(id,scope.roleId,scope.conversation.room);if(!row||row.record_status!=='active')throw invalid();this.withdrawals?.assertUsable('memory_version',row.id);
    const claim=json(row.claim_json);if(!canUseMemory({status:row.status,reviewState:claim.reviewState,sceneId:row.scene_id,readableRoles:[row.role_id],audience:principalList(json(row.audience_json)),kind:claim.kind,worldId:claim.worldId,expiresAt:claim.expiresAt},scope))throw invalid();
    if(!Number.isSafeInteger(claim.scopeVersion)||scope.members.some(m=>scope.audience.includes(m.principal)&&m.joined_version>claim.scopeVersion))throw invalid();
    const refs=json(row.source_ids_json);if(!Array.isArray(refs)||!refs.length||refs.length>128)throw invalid();const resolved=[];for(const ref of refs){if(!ref||typeof ref.id!=='string'||!Number.isSafeInteger(ref.version)||typeof ref.hash!=='string')throw invalid();const current=this.db.prepare('SELECT version,body_hash FROM content_sources WHERE id=?').get(ref.id);if(!current||current.version!==ref.version||current.body_hash!==ref.hash)throw invalid();resolved.push(this._source(ref.id,scope,proofs,trail));}
    if(claim.kind==='observation'){
      if(claim.verification==='system_evidence'){if(resolved.length!==1||resolved[0].source.kind!=='model_operation'||row.content!==resolved[0].body)throw invalid();}
      else if(claim.verification!=='observed_statement'||!resolved.some(s=>['message','owner_note'].includes(s.source.kind)&&s.body.includes(row.content)))throw invalid();
    }else if(claim.verification!==(claim.kind==='fiction'?'fiction':'unverified'))throw invalid();
    this._addProof(proofs,'M:'+id,row.id,digest([row.id,row.content,row.claim_json,row.source_ids_json,row.audience_json,row.status]));return{...row,claim,webDerived:!!claim.reading||resolved.some(r=>!!r.metadata.webRead)};
  }
  listMemories(roleId,room){const rows=this.db.prepare('SELECT m.*,v.id AS version_id,v.number AS version,v.claim_json,v.source_ids_json FROM memories m LEFT JOIN memory_heads h ON h.memory_id=m.id LEFT JOIN memory_versions v ON v.id=h.version_id WHERE m.role_id=? AND (? IS NULL OR m.room=?) ORDER BY m.created DESC').all(roleId,room??null,room??null);
    return rows.filter(m=>room===undefined||m.room===room&&m.status==='active').map(m=>{const claim=m.claim_json?json(m.claim_json):{reviewState:'needs_review'};return{...m,claim,label:memoryLabel(claim),sourceIds:m.source_ids_json?json(m.source_ids_json).map(ref=>typeof ref==='string'?ref:ref.id):[]};});
  }
  saveMemory(data,reading=null){return transaction(this.db,()=>{
    const room=data.room||'desktop',scope=this.scope(data.roleId,room),id=randomUUID(),content=text(data.content);if(!content)throw new Error('记忆内容不能为空');let resolved,refs=[];
    if(data.sourceId){const row=this.db.prepare("SELECT * FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?").get(data.sourceId,data.roleId,scope.conversation.id);if(!row||row.status==='retracted')throw new Error('记忆来源不属于这个角色和会话，或已撤回');
      this.withdrawals?.assertUsable('source',row.id);if(scope.verifiedAudience&&row.status==='active')resolved=this._source(row.id,scope,new Map());else{const body=sourceBody(this.db,row,scope.conversation);if(contentHash(body)!==row.body_hash)throw invalid();resolved={source:row,body,metadata:json(row.metadata_json)};}refs.push(row.id);}
    else{const kind=data.kind==='external'?'external':'owner_note',sourceId=insertSource(this.db,{roleId:data.roleId,conversation:scope.conversation,kind,refId:randomUUID(),body:content,metadata:{speaker:'human:local-owner',origin:text(data.origin,1500)||null,reviewState:'ready'}});resolved={source:{kind},body:content,metadata:{speaker:'human:local-owner',origin:text(data.origin,1500)||null}};refs.push(sourceId);}
    const claim=classifyMemory({...data,content},{source:{kind:resolved.source.kind,body:resolved.body,...resolved.metadata}});claim.scopeVersion=scope.scene.version;claim.timeReferenceAt=resolved.source.created||Date.now();claim.createdBy='human:local-owner';claim.creationMethod='manual';if(!scope.verifiedAudience||resolved.source.status==='needs_review')claim.reviewState='needs_review';
    if(reading){
      this._source(reading.sourceId,scope,new Map());
      // The assistant message already depends on this source through its
      // verified model context. Withdrawing a note should retire that summary,
      // while the independently captured original remains available.
      claim.createdBy='role:'+data.roleId;
      claim.creationMethod='web_learning_owner_saved';
      claim.origin=reading.origin;
      claim.reading={readId:reading.readId,requestId:reading.requestId,paragraphIds:reading.paragraphIds,readAt:reading.readAt};
    }
    this.db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)').run(id,data.roleId,room,content,data.sourceId||null,'active',Date.now());this._revision(id,content,claim,refs,scope,'active');return id;
  });}
  saveOperationMemory({roleId,room='desktop',requestId}){return transaction(this.db,()=>{
    const scope=this.scope(roleId,room),evidence=modelOperationEvidence(this.db,roleId,room,requestId),content=operationObservation(evidence),id=randomUUID();
    let source=this.db.prepare("SELECT * FROM content_sources WHERE kind='model_operation' AND ref_id=?").get(requestId);
    if(source&&source.status!=='active')throw new Error('这项操作的来源已停用，未自动重新授权');if(source)this.withdrawals?.assertUsable('source',source.id);
    if(source&&(json(source.metadata_json).operationFormatVersion!==2||source.body_hash!==contentHash(content))){this.db.prepare('UPDATE content_sources SET metadata_json=?,body_hash=?,version=version+1 WHERE id=?').run(JSON.stringify({...json(source.metadata_json),operationFormatVersion:2}),contentHash(content),source.id);this.invalidateKey('S:'+source.id,'operation_evidence_clarified');}
    if(!source)source={id:insertSource(this.db,{roleId,conversation:scope.conversation,kind:'model_operation',refId:requestId,metadata:{speaker:evidence.actor,reviewState:'ready',operationFormatVersion:2}})};
    const claim=classifyMemory({content,kind:'observation'},{operationEvidence:evidence});claim.scopeVersion=scope.scene.version;claim.createdBy='human:local-owner';claim.creationMethod='system_observation';
    this.db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?)').run(id,roleId,room,content,null,'active',Date.now());this._revision(id,content,claim,[source.id],scope,'active');return id;
  });}
  _revision(id,content,claim,refs,scope,status,assignedVersionId=null){const versionId=assignedVersionId||randomUUID(),number=this.db.prepare('SELECT COALESCE(MAX(number),0)+1 n FROM memory_versions WHERE memory_id=?').get(id).n;
    if(refs.length>128)throw new Error('该记忆来源链已达到本版上限，未丢弃来源或保存不完整版本');
    const bindings=refs.map(ref=>{if(typeof ref==='object')return ref;const source=this.db.prepare('SELECT id,version,body_hash FROM content_sources WHERE id=?').get(ref);if(!source)throw new Error('记忆来源缺失');return{id:source.id,version:source.version,hash:source.body_hash};});
    this.db.prepare('INSERT INTO memory_versions VALUES(?,?,?,?,?,?,?,?,?,?)').run(versionId,id,number,content,JSON.stringify(claim),JSON.stringify(bindings),scope.conversation.audience_json,scope.sceneId,status,Date.now());
    this.db.prepare('INSERT INTO memory_heads VALUES(?,?) ON CONFLICT(memory_id) DO UPDATE SET version_id=excluded.version_id').run(id,versionId);return versionId;
  }
  reviseMemory(data){return this.withdrawalMutation(()=>{
    const old=this.db.prepare('SELECT m.*,v.id AS version_id,v.claim_json,v.source_ids_json FROM memories m JOIN memory_heads h ON h.memory_id=m.id JOIN memory_versions v ON v.id=h.version_id WHERE m.id=? AND m.role_id=?').get(data.id,data.roleId);if(!old)throw new Error('没有这条记忆');if(data.expectedVersionId&&data.expectedVersionId!==old.version_id)throw new Error('记忆已有新版本，请重新打开');
    const scope=this.scope(old.role_id,old.room),retracted=data.status==='retracted',content=retracted?old.content:text(data.content),oldClaim=json(old.claim_json);if(!content)throw new Error('记忆内容不能为空');let claim=oldClaim,refs=json(old.source_ids_json);
    if(!retracted){const sourceId=insertSource(this.db,{roleId:old.role_id,conversation:scope.conversation,kind:data.kind==='external'?'external':'owner_note',refId:randomUUID(),body:content,metadata:{speaker:'human:local-owner',reviewState:'ready',origin:text(data.origin,1500)||null}});
      claim=classifyMemory({...data,content,kind:data.kind||oldClaim.kind,worldId:data.worldId??oldClaim.worldId},{source:{kind:'owner_note',body:content,speaker:'human:local-owner',origin:text(data.origin,1500)||null}});claim.scopeVersion=scope.scene.version;claim.timeReferenceAt=claim.eventTimeText===oldClaim.eventTimeText?(oldClaim.timeReferenceAt||old.created):Date.now();if(oldClaim.reading)claim.reading=oldClaim.reading;claim.correctsVersion=old.version_id;claim.createdBy='human:local-owner';claim.creationMethod='correction';refs=[...refs,sourceId];}
    const assignedVersionId=this.withdrawals?.prepareMemoryRevision({memoryId:old.id,previousVersionId:old.version_id,content,claim,retracted,refs,roleId:old.role_id,expectedVersionId:data.expectedVersionId,priorBindings:old.source_ids_json});this._revision(old.id,content,claim,refs,scope,retracted?'retracted':'active',assignedVersionId);this.db.prepare('UPDATE memories SET content=?,status=? WHERE id=?').run(content,retracted?'retracted':'active',old.id);this.invalidateKey('M:'+old.id,retracted?'memory_retracted':'memory_corrected');
    if(retracted){for(const ref of refs){const sourceId=typeof ref==='string'?ref:ref.id,source=this.db.prepare('SELECT * FROM content_sources WHERE id=? AND role_id=?').get(sourceId,old.role_id);if(source&&source.kind!=='persona'){this.db.prepare("UPDATE content_sources SET status='retracted',version=version+1 WHERE id=?").run(sourceId);this.invalidateKey('S:'+sourceId,'source_retracted');}}}return true;
  });}
  retractSource(roleId,room,id){return this.withdrawalMutation(()=>{const source=this.db.prepare('SELECT s.* FROM content_sources s JOIN conversations c ON c.id=s.conversation_id WHERE s.id=? AND s.role_id=? AND c.room=?').get(id,roleId,room);if(!source||source.kind==='persona')throw new Error('来源不属于本会话，或应通过角色设定授权管理');this.withdrawals?.retire('source',id,'source_withdrawal');this.db.prepare("UPDATE content_sources SET status='retracted',version=version+1 WHERE id=?").run(id);this.invalidateKey('S:'+id,'source_retracted');return true;});}
  _accountProof(route){if(route.kind!=='qq-private')return null;const binding=this.db.prepare('SELECT * FROM channel_bindings WHERE id=?').get(route.accountId);if(binding&&(binding.state!=='active'||binding.self_id!==route.selfId))throw invalid();const row=this.db.prepare('SELECT * FROM accounts WHERE id=?').get(binding?.active_account_id||route.accountId);if(!row||binding&&row.role_id!==binding.role_id||!row.reply_enabled||row.self_id&&row.self_id!==route.selfId||!json(row.owners).includes(route.userId))throw invalid();return binding?{id:binding.id,role_id:binding.role_id,binding,account:row}:row;}
  buildContext(...args){return this.withdrawalRead(()=>this._buildContext(...args));}
  _buildContext(roleId,room,{inputId,requestId,taskId=null,route=null,maxHistoryChars=10000,webSourceId=null}={}){return transaction(this.db,()=>{
    this.assertRunAllowed?.();const isolation=this.db.prepare("SELECT value FROM settings WHERE key='p0.restoreIsolation'").get();if(isolation&&json(isolation.value).isolated)throw new Error('恢复副本仍处于隔离核对状态');
    assertTurnOrderHealthy(this.db);const scope=this.scope(roleId,room);if(!scope.verifiedAudience||scope.sceneState!=='active'||scope.audience.some(p=>!scope.activeMembers.includes(p)))throw new Error('会话受众或成员尚未核对，暂不调用模型');
    if(route&&JSON.stringify(route)!==scope.conversation.route_json)throw invalid();
    const proofs=new Map(),memories=[],history=[],resolution=new Set(),role=this.db.prepare('SELECT * FROM roles WHERE id=?').get(roleId);let persona='',suppressed=0;
    const attempt=fn=>{const candidate=new Map(proofs);try{const result=fn(candidate);if(candidate.size>MAX_PROOFS-2)throw invalid();for(const[key,value]of candidate)proofs.set(key,value);return result;}catch{suppressed++;return null;}};
    if(webSourceId){this._source(webSourceId,scope,proofs);}else{
    const p=this.db.prepare("SELECT id FROM content_sources WHERE kind='persona' AND ref_id=?").get(roleId);if(p){const allowed=attempt(map=>this._source(p.id,scope,map,resolution));if(allowed)persona=allowed.body;}
    for(const m of this.listMemories(roleId,room).slice(0,24)){const allowed=attempt(map=>this._memory(m.id,scope,map,resolution));if(allowed&&memories.length<12)memories.push({id:m.id,content:allowed.content,claim:allowed.claim,webDerived:allowed.webDerived,recordedAt:allowed.created,label:memoryLabel(allowed.claim)});}
    if(this.groups?.isGroupChannel(scope.conversation.channel)){const member=this.db.prepare('SELECT public_source_id FROM group_participants WHERE scene_id=? AND role_id=?').get(scope.sceneId,roleId);if(member?.public_source_id){const allowed=attempt(map=>this._source(member.public_source_id,scope,map,resolution));if(allowed)persona=allowed.body;}for(const id of this.groups.shared(scope)){const allowed=attempt(map=>{const g=this.groups.shareEvidence(id,scope);this._addProof(map,'G:'+id,g.version,g.fingerprint);return g.view;});if(allowed&&memories.length<12)memories.push({id,content:allowed.summary,claim:allowed.claim,recordedAt:Date.now(),label:'获准共享摘要 · '+memoryLabel(allowed.claim)});}}
    let remaining=maxHistoryChars;const rows=this.groups?.isGroupChannel(scope.conversation.channel)?this.groups.history(roleId,room,inputId,taskId):historyForTurn(this.db,{roleId,room,inputId,taskId});
    for(const m of rows){if(remaining<=0||history.length>=18)break;const source=this.db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(m.id);if(!source){suppressed++;continue;}const allowed=attempt(map=>this._source(source.id,scope,map,resolution));if(allowed){const content=allowed.body.slice(-Math.min(remaining,1800));history.unshift({role:m.speaker==='assistant'?'assistant':'user',content});remaining-=content.length;}}
    }
    const input=this.db.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=?").get(inputId,roleId);if(!input)throw invalid();this._source(input.id,scope,proofs);
    const account=this._accountProof(scope.route);if(account){if(account.role_id!==roleId)throw invalid();this._addProof(proofs,'A:'+account.id,1,digest(account));}
    const id=randomUUID(),dependencies=[...proofs.values()];this.db.prepare('INSERT INTO scoped_contexts VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,roleId,scope.conversation.id,scope.sceneId,scope.scene.version,scope.conversation.audience_json,scope.conversation.route_json,proofDigest(dependencies),'valid',null,Date.now());
    for(const proof of dependencies)this.db.prepare('INSERT INTO context_sources VALUES(?,?,?,?)').run(id,proof.source_key,proof.version,proof.fingerprint);
    if(requestId)this.db.prepare('INSERT INTO request_contexts VALUES(?,?,?)').run(requestId,id,roleId);
    return{id,roleName:role.name,persona,history,memories,suppressed,route:scope.route,scene:{name:scope.scene.name,kind:scope.scene.kind,worldId:scope.worldId}};
  });}
  _validatedContext(...args){return this.withdrawalRead(()=>this._checkedContext(...args));}
  _checkedContext(id,cache=new Map()){
    const token=this.withdrawals?.activeReadToken;if(token){this.withdrawalCacheTokens??=new WeakMap();if(this.withdrawalCacheTokens.get(cache)!==token){cache.clear();this.withdrawalCacheTokens.set(cache,token);}}
    if(cache.has(id))return cache.get(id);const pending=[id],seen=new Set(),verified=new Map();let root;
    while(pending.length){const currentId=pending.pop();if(seen.has(currentId)||cache.has(currentId))continue;if(seen.size>=MAX_CONTEXT_GRAPH)throw invalid();seen.add(currentId);
      const context=this.db.prepare('SELECT rowid AS sequence,* FROM scoped_contexts WHERE id=?').get(currentId);if(!context||context.status!=='valid')throw invalid();
      const conversation=this.db.prepare('SELECT * FROM conversations WHERE id=? AND role_id=?').get(context.conversation_id,context.role_id);if(!conversation)throw invalid();const scope=this.scope(context.role_id,conversation.room);
      if(!scope.verifiedAudience||scope.sceneState!=='active'||scope.scene.version!==context.scene_version||scope.conversation.audience_json!==context.audience_json||scope.conversation.route_json!==context.route_json||scope.audience.some(p=>!scope.activeMembers.includes(p)))throw invalid();
      const proofs=this.db.prepare('SELECT source_key,version,fingerprint FROM context_sources WHERE context_id=? ORDER BY source_key').all(currentId);if(!proofs.length||proofs.length>MAX_PROOFS||proofDigest(proofs)!==context.dependencies_hash)throw invalid();
      const checked=new Map(),mode={checkOnly:true};
      for(const proof of proofs){const key=proof.source_key;if(typeof key!=='string'||key.length>180||!/^[SMADGEX]:[A-Za-z0-9_-]+$/.test(key))throw invalid();
        if(key.startsWith('S:'))this._source(key.slice(2),scope,checked,mode);
        else if(key.startsWith('M:'))this._memory(key.slice(2),scope,checked,mode);
        else if(key.startsWith('A:')){const account=this._accountProof(scope.route);if(!account||account.id!==key.slice(2)||account.role_id!==scope.roleId)throw invalid();this._addProof(checked,key,1,digest(account));}
        else if(key.startsWith('E:'))this._groupProof(key.slice(2),scope,checked,mode);
        else if(key.startsWith('G:')){const g=this.groups.shareEvidence(key.slice(2),scope);this._addProof(checked,key,g.version,g.fingerprint);}
        else{const parent=this.db.prepare('SELECT rowid AS sequence,* FROM scoped_contexts WHERE id=?').get(key.slice(2));
          if(!parent||parent.status!=='valid'||parent.sequence>=context.sequence||(key.startsWith('X:')?(parent.scene_id!==context.scene_id||parent.audience_json!==context.audience_json||!this.groups?.isGroupChannel(scope.conversation.channel)):(parent.role_id!==context.role_id||parent.conversation_id!==context.conversation_id)))throw invalid();
          this._addProof(checked,key,parent.dependencies_hash,contextStamp(parent));pending.push(parent.id);
        }
        if(JSON.stringify(checked.get(key))!==JSON.stringify(proof))throw invalid();
      }
      for(const[key,proof]of checked){const existing=proofs.find(x=>x.source_key===key);if(!existing||JSON.stringify(existing)!==JSON.stringify(proof))throw invalid();}
      const result={context,proofs};verified.set(currentId,result);if(currentId===id)root=result;
    }
    if(!root)throw invalid();for(const[key,value]of verified)cache.set(key,value);return root;
  }
  assertContext(id,{roleId,room,route}={}){try{const result=this._validatedContext(id),c=result.context,conversation=this.db.prepare('SELECT room FROM conversations WHERE id=?').get(c.conversation_id);if(roleId&&roleId!==c.role_id||room&&room!==conversation.room||route&&JSON.stringify(route)!==c.route_json)throw invalid();return c;}catch{throw invalid();}}
  bindOutgoing(outgoingId,contextId,roleId){return transaction(this.db,()=>{const c=this.assertContext(contextId,{roleId}),route=json(c.route_json),out=this.db.prepare('SELECT * FROM outgoing WHERE id=?').get(outgoingId);if(!out||!['qq-private','onebot-simulation'].includes(route.kind)||out.account_id!==route.accountId||out.room!==route.room)throw invalid();if(route.kind==='onebot-simulation'){const task=this.groups?.runtime.task(outgoingId);if(!task||task.role_id!==roleId)throw invalid();this.groups.simulator?.assertTask(task);if(!this.groups.simulator)throw invalid();}else{const account=this._accountProof(route);if(account.role_id!==roleId)throw invalid();}this.db.prepare('INSERT INTO outgoing_contexts VALUES(?,?,?)').run(outgoingId,contextId,roleId);});}
  readSourceForContext(roleId,room,id){const result=this._source(id,this.scope(roleId,room),new Map());return{body:result.body,kind:result.source.kind,speaker:result.metadata.speaker};}
  memoryAvailable(roleId,room,id){try{this._memory(id,this.scope(roleId,room),new Map());return true;}catch{return false;}}
  inspectSourceForOwner(roleId,room,id){const source=this.db.prepare('SELECT * FROM content_sources WHERE id=? AND role_id=?').get(id,roleId),conversation=this.db.prepare('SELECT * FROM conversations WHERE role_id=? AND room=?').get(roleId,room);if(!source||!conversation||source.conversation_id!==conversation.id)throw new Error('来源不属于所选角色和会话');const body=sourceBody(this.db,source,conversation);if(contentHash(body)!==source.body_hash)throw new Error('来源指纹不符，暂不展示');return{id,body,kind:source.kind,status:source.status,version:source.version,metadata:json(source.metadata_json)};}
  exportMemories(...args){return this.withdrawalRead(()=>this._exportMemories(...args));}
  _exportMemories(roleId,room){const scope=this.scope(roleId,room),records=[];let excluded=0;for(const row of this.listMemories(roleId).filter(m=>m.room===room)){try{const m=this._memory(row.id,scope,new Map());records.push({id:row.id,versionId:m.id,version:m.number,content:m.content,claim:m.claim,sourceReferences:row.sourceIds});}catch{excluded++;}}return{format:'cohabit-memory-export-v1',createdAt:new Date().toISOString(),roleId,sceneId:scope.sceneId,sceneName:scope.scene.name,sceneKind:scope.scene.kind,worldId:scope.worldId,room,audience:scope.audience,records,excluded,scope:'Only currently usable records in this role and conversation; not an approval to disclose elsewhere'};}
  requestShare(roleId,memoryId,targetSceneId){return transaction(this.db,()=>{const memory=this.db.prepare('SELECT m.room,h.version_id FROM memories m JOIN memory_heads h ON h.memory_id=m.id WHERE m.id=? AND m.role_id=?').get(memoryId,roleId);if(!memory||!this.db.prepare('SELECT id FROM scenes WHERE id=?').get(targetSceneId))throw new Error('来源或目标场景不存在');this._memory(memoryId,this.scope(roleId,memory.room),new Map());const id=randomUUID();this.db.prepare('INSERT INTO memory_share_grants VALUES(?,?,?,?,?,?,?,?)').run(id,memory.version_id,targetSceneId,'[]','', 'pending',1,Date.now());return id;});}
  rejectShare(roleId,id,state='rejected'){if(!['rejected','revoked'].includes(state))throw new Error('本阶段尚未开放跨范围分享批准');const grant=this.db.prepare('SELECT g.id FROM memory_share_grants g JOIN memory_versions v ON v.id=g.memory_version_id JOIN memories m ON m.id=v.memory_id WHERE g.id=? AND m.role_id=?').get(id,roleId);if(!grant)throw new Error('没有属于当前角色的分享申请');this.db.prepare('UPDATE memory_share_grants SET state=?,version=version+1 WHERE id=?').run(state,id);return true;}
}
