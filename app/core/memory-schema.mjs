import {prepareRead} from './read-statement.mjs';
import {randomUUID} from 'node:crypto';
import {classifyMemory, contentHash, principalList, operationObservation} from './memory-policy.mjs';
import {transaction} from './role-models.mjs';
import {modelRequestOutcome} from './model-outcome.mjs';

export const MEMORY_TABLE_COLUMNS = {
  scenes: ['id', 'name', 'kind', 'world_id', 'state', 'version', 'created'],
  scene_members: ['scene_id', 'principal', 'joined_version', 'state'],
  conversations: [
    'id',
    'role_id',
    'room',
    'scene_id',
    'channel',
    'audience_json',
    'audience_verified',
    'route_json',
    'created',
  ],
  content_sources: [
    'id',
    'role_id',
    'conversation_id',
    'kind',
    'ref_id',
    'body',
    'body_hash',
    'version',
    'status',
    'audience_json',
    'metadata_json',
    'created',
  ],
  persona_permissions: [
    'role_id',
    'scene_id',
    'source_id',
    'source_version',
    'scene_version',
    'audience_json',
    'version',
    'enabled',
    'created',
  ],
  memory_versions: [
    'id',
    'memory_id',
    'number',
    'content',
    'claim_json',
    'source_ids_json',
    'audience_json',
    'scene_id',
    'status',
    'created',
  ],
  memory_heads: ['memory_id', 'version_id'],
  memory_share_grants: [
    'id',
    'memory_version_id',
    'target_scene_id',
    'audience_json',
    'summary_hash',
    'state',
    'version',
    'created',
  ],
  scoped_contexts: [
    'id',
    'role_id',
    'conversation_id',
    'scene_id',
    'scene_version',
    'audience_json',
    'route_json',
    'dependencies_hash',
    'status',
    'reason',
    'created',
  ],
  context_sources: ['context_id', 'source_key', 'version', 'fingerprint'],
  request_contexts: ['request_id', 'context_id', 'role_id'],
  message_derivations: ['message_id', 'context_id', 'role_id'],
  outgoing_contexts: ['outgoing_id', 'context_id', 'role_id'],
};
export const MEMORY_SCHEMA_SQL = `
CREATE TABLE scenes(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,world_id TEXT,state TEXT NOT NULL CHECK(state IN ('active','pending','closed')),version INTEGER NOT NULL CHECK(version>0),created INTEGER NOT NULL);
CREATE TABLE scene_members(scene_id TEXT NOT NULL REFERENCES scenes(id),principal TEXT NOT NULL,joined_version INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','removed')),PRIMARY KEY(scene_id,principal));
CREATE TABLE conversations(id TEXT PRIMARY KEY NOT NULL,role_id TEXT NOT NULL REFERENCES roles(id),room TEXT NOT NULL,scene_id TEXT NOT NULL REFERENCES scenes(id),channel TEXT NOT NULL,audience_json TEXT NOT NULL,audience_verified INTEGER NOT NULL CHECK(audience_verified IN (0,1)),route_json TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(role_id,room),UNIQUE(role_id,id));
CREATE TABLE content_sources(id TEXT PRIMARY KEY NOT NULL,role_id TEXT NOT NULL REFERENCES roles(id),conversation_id TEXT NOT NULL,kind TEXT NOT NULL,ref_id TEXT NOT NULL,body TEXT,body_hash TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>0),status TEXT NOT NULL CHECK(status IN ('active','retracted','needs_review')),audience_json TEXT NOT NULL,metadata_json TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(kind,ref_id),FOREIGN KEY(role_id,conversation_id) REFERENCES conversations(role_id,id));
CREATE TABLE persona_permissions(role_id TEXT NOT NULL REFERENCES roles(id),scene_id TEXT NOT NULL REFERENCES scenes(id),source_id TEXT NOT NULL REFERENCES content_sources(id),source_version INTEGER NOT NULL,scene_version INTEGER NOT NULL,audience_json TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>0),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),created INTEGER NOT NULL,PRIMARY KEY(role_id,scene_id));
CREATE TABLE memory_versions(id TEXT PRIMARY KEY NOT NULL,memory_id TEXT NOT NULL REFERENCES memories(id),number INTEGER NOT NULL CHECK(number>0),content TEXT NOT NULL,claim_json TEXT NOT NULL,source_ids_json TEXT NOT NULL,audience_json TEXT NOT NULL,scene_id TEXT NOT NULL REFERENCES scenes(id),status TEXT NOT NULL CHECK(status IN ('active','retracted')),created INTEGER NOT NULL,UNIQUE(memory_id,number),UNIQUE(memory_id,id));
CREATE TABLE memory_heads(memory_id TEXT PRIMARY KEY NOT NULL REFERENCES memories(id),version_id TEXT NOT NULL,FOREIGN KEY(memory_id,version_id) REFERENCES memory_versions(memory_id,id));
CREATE TRIGGER memory_versions_immutable BEFORE UPDATE ON memory_versions BEGIN SELECT RAISE(ABORT,'memory versions are immutable'); END;
CREATE TABLE memory_share_grants(id TEXT PRIMARY KEY NOT NULL,memory_version_id TEXT NOT NULL REFERENCES memory_versions(id),target_scene_id TEXT NOT NULL REFERENCES scenes(id),audience_json TEXT NOT NULL,summary_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','rejected','revoked')),version INTEGER NOT NULL CHECK(version>0),created INTEGER NOT NULL);
CREATE TABLE scoped_contexts(id TEXT PRIMARY KEY NOT NULL,role_id TEXT NOT NULL REFERENCES roles(id),conversation_id TEXT NOT NULL,scene_id TEXT NOT NULL REFERENCES scenes(id),scene_version INTEGER NOT NULL,audience_json TEXT NOT NULL,route_json TEXT NOT NULL,dependencies_hash TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('valid','invalidated','interrupted')),reason TEXT,created INTEGER NOT NULL,UNIQUE(role_id,id),FOREIGN KEY(role_id,conversation_id) REFERENCES conversations(role_id,id));
CREATE TABLE context_sources(context_id TEXT NOT NULL REFERENCES scoped_contexts(id),source_key TEXT NOT NULL,version TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(context_id,source_key));
CREATE UNIQUE INDEX request_role_identity ON model_requests(role_id,id);
CREATE UNIQUE INDEX message_role_identity ON messages(role_id,id);
CREATE TABLE request_contexts(request_id TEXT PRIMARY KEY NOT NULL,context_id TEXT NOT NULL,role_id TEXT NOT NULL,FOREIGN KEY(role_id,request_id) REFERENCES model_requests(role_id,id),FOREIGN KEY(role_id,context_id) REFERENCES scoped_contexts(role_id,id));
CREATE TABLE message_derivations(message_id TEXT PRIMARY KEY NOT NULL,context_id TEXT NOT NULL,role_id TEXT NOT NULL,FOREIGN KEY(role_id,message_id) REFERENCES messages(role_id,id),FOREIGN KEY(role_id,context_id) REFERENCES scoped_contexts(role_id,id));
CREATE TABLE outgoing_contexts(outgoing_id TEXT PRIMARY KEY NOT NULL REFERENCES outgoing(id),context_id TEXT NOT NULL,role_id TEXT NOT NULL,FOREIGN KEY(role_id,context_id) REFERENCES scoped_contexts(role_id,id));`;

export function ensureConversation(
  db,
  roleId,
  room,
  {legacy = false, binding = null, name = null, kind = 'private', worldId = null} = {}
) {
  return transaction(db, () => {
    const old = prepareRead(db, 'SELECT * FROM conversations WHERE role_id=? AND room=?').get(roleId, room);
    if (old) return old;
    if (!prepareRead(db, 'SELECT id FROM roles WHERE id=?').get(roleId)) throw new Error('角色不存在');
    if (typeof room !== 'string' || !room || room.length > 160 || /[\u0000-\u001f]/.test(room))
      throw new Error('会话标识无效');
    const now = Date.now(),
      id = randomUUID(),
      sceneId = randomUUID();
    const local =
      room === 'desktop' ||
      (!legacy && room.startsWith('local:') && binding?.kind === 'desktop' && binding.room === room);
    const qq =
      !legacy &&
      binding?.kind === 'qq-private' &&
      binding.room === room &&
      /^[1-9]\d{4,14}$/.test(binding.selfId) &&
      /^[1-9]\d{4,14}$/.test(binding.userId) &&
      typeof binding.accountId === 'string';
    const verified = local || qq,
      channel = local ? 'desktop' : qq ? 'qq-private' : 'pending',
      route = local
        ? {kind: 'desktop', room, owner: 'human:local-owner'}
        : qq
          ? {kind: 'qq-private', room, accountId: binding.accountId, selfId: binding.selfId, userId: binding.userId}
          : {kind: 'unknown', room};
    const principals = principalList([
      local ? 'human:local-owner' : qq ? 'human:qq:' + binding.userId : 'role:' + roleId,
      'role:' + roleId,
    ]);
    const label = String(name || (room === 'desktop' ? '私人桌面对话' : legacy ? '待整理的旧会话' : '私人主题')).slice(
      0,
      80
    );
    db.prepare('INSERT INTO scenes VALUES(?,?,?,?,?,?,?)').run(
      sceneId,
      label,
      kind,
      worldId,
      verified ? 'active' : 'pending',
      1,
      now
    );
    for (const principal of principals)
      db.prepare('INSERT INTO scene_members VALUES(?,?,?,?)').run(sceneId, principal, 1, 'active');
    db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?,?,?,?)').run(
      id,
      roleId,
      room,
      sceneId,
      channel,
      JSON.stringify(principals),
      verified ? 1 : 0,
      JSON.stringify(route),
      now
    );
    return prepareRead(db, 'SELECT * FROM conversations WHERE id=?').get(id);
  });
}
export function sourceBody(db, source, conversation) {
  if (conversation?.id !== source.conversation_id || conversation.role_id !== source.role_id)
    throw new Error('来源与会话归属不符');
  if (source.kind === 'message') {
    const row = prepareRead(db, 'SELECT role_id,room,speaker,content FROM messages WHERE id=?').get(source.ref_id);
    if (!row || row.role_id !== source.role_id || row.room !== conversation.room) throw new Error('消息来源归属不符');
    if (source.metadata_json) {
      let meta;
      try {
        meta = JSON.parse(source.metadata_json);
      } catch {
        throw new Error('消息来源元数据无效');
      }
      if (meta.messageSpeaker !== row.speaker) throw new Error('消息发言身份与来源记录不符');
    }
    return row.content;
  }
  if (source.kind === 'persona') {
    const row = prepareRead(db, 'SELECT persona FROM roles WHERE id=?').get(source.ref_id);
    if (!row || source.ref_id !== source.role_id || conversation.room !== 'desktop')
      throw new Error('设定来源归属不符');
    return row.persona;
  }
  if (source.kind === 'model_operation') {
    const evidence = modelOperationEvidence(db, source.role_id, conversation.room, source.ref_id),
      meta = source.metadata_json ? JSON.parse(source.metadata_json) : {};
    if (meta.operationFormatVersion === 2) return operationObservation(evidence);
    const row = prepareRead(db, 'SELECT status FROM model_requests WHERE id=?').get(source.ref_id);
    return operationObservation({
      trusted: true,
      id: evidence.id,
      action: evidence.action,
      actor: evidence.actor,
      target: evidence.target,
      state: row.status === 'completed' ? 'succeeded' : row.status === 'failed' ? 'failed' : 'unknown',
    });
  }
  if (
    ['owner_note', 'external', 'role_choice_proposal', 'home_event'].includes(source.kind) &&
    typeof source.body === 'string'
  )
    return source.body;
  throw new Error('来源类型未知或原文缺失');
}
export function modelOperationEvidence(db, roleId, room, id) {
  const row = prepareRead(db, 'SELECT * FROM model_requests WHERE id=? AND role_id=? AND room=?').get(id, roleId, room);
  if (!row || !['completed', 'failed', 'cancelled', 'interrupted'].includes(row.status))
    throw new Error('没有属于本会话的已结束操作记录');
  return {
    trusted: true,
    id: row.id,
    action: '处理模型回复请求',
    actor: 'role:' + roleId,
    target: room,
    ...modelRequestOutcome(row),
  };
}
export function insertSource(
  db,
  {
    roleId,
    conversation,
    kind,
    refId,
    body = null,
    actualBody,
    status = 'active',
    metadata = {},
    audience = null,
    created = Date.now(),
    id = randomUUID(),
  }
) {
  const known = db.prepare('SELECT * FROM conversations WHERE id=?').get(conversation.id),
    candidate = {
      role_id: roleId,
      conversation_id: conversation.id,
      kind,
      ref_id: refId,
      body,
      metadata_json: JSON.stringify(metadata),
    };
  const actual = sourceBody(db, candidate, known);
  if (actualBody !== undefined && actualBody !== actual) throw new Error('来源原文与实际记录不一致');
  const scene = db.prepare('SELECT version FROM scenes WHERE id=?').get(known.scene_id);
  db.prepare('INSERT INTO content_sources VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
    id,
    roleId,
    known.id,
    kind,
    refId,
    body,
    contentHash(actual),
    1,
    status,
    JSON.stringify(principalList(audience || JSON.parse(known.audience_json))),
    JSON.stringify({...metadata, sceneVersion: scene.version}),
    created
  );
  return id;
}
export function ensurePersonaSource(db, role) {
  return transaction(db, () => {
    const previous = db.prepare("SELECT * FROM content_sources WHERE kind='persona' AND ref_id=?").get(role.id);
    if (previous) return previous;
    const conversation = ensureConversation(db, role.id, 'desktop');
    const id = insertSource(db, {
      roleId: role.id,
      conversation,
      kind: 'persona',
      refId: role.id,
      actualBody: role.persona,
      metadata: {speaker: 'human:local-owner', roleName: role.name, reviewState: 'ready'},
    });
    const scene = db.prepare('SELECT version FROM scenes WHERE id=?').get(conversation.scene_id);
    db.prepare('INSERT INTO persona_permissions VALUES(?,?,?,?,?,?,?,?,?)').run(
      role.id,
      conversation.scene_id,
      id,
      1,
      scene.version,
      conversation.audience_json,
      1,
      1,
      Date.now()
    );
    return db.prepare('SELECT * FROM content_sources WHERE id=?').get(id);
  });
}
/** Preserve every old business row; new provenance is explicitly provisional. */
export function migrateMemoryRegistry(db) {
  const keys = new Set(
    db
      .prepare('SELECT key FROM settings')
      .all()
      .map(x => x.key)
  );
  if (!keys.has('p1b.libraryIdentity'))
    db.prepare('INSERT INTO settings VALUES(?,?)').run('p1b.libraryIdentity', JSON.stringify(randomUUID()));
  for (const role of db.prepare('SELECT * FROM roles ORDER BY id').all()) ensurePersonaSource(db, role);
  for (const message of db.prepare('SELECT * FROM messages ORDER BY created,id').all()) {
    const conversation = ensureConversation(db, message.role_id, message.room, {legacy: true});
    insertSource(db, {
      roleId: message.role_id,
      conversation,
      kind: 'message',
      refId: message.id,
      actualBody: message.content,
      status: 'needs_review',
      created: message.created,
      metadata: {
        speaker: message.speaker === 'assistant' ? 'role:' + message.role_id : '未核对的旧发言者',
        messageSpeaker: message.speaker,
        transport: message.source,
        reviewState: 'needs_review',
        reason: '旧消息缺少完整来源与派生依赖，待明确核对',
      },
    });
  }
  for (const memory of db.prepare('SELECT * FROM memories ORDER BY created,id').all()) {
    const conversation = ensureConversation(db, memory.role_id, memory.room, {legacy: true}),
      refs = [];
    if (memory.source_id) {
      const source = db
        .prepare("SELECT * FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?")
        .get(memory.source_id, memory.role_id, conversation.id);
      if (source) refs.push(source.id);
    }
    const versionId = randomUUID(),
      claim = classifyMemory({content: memory.content}, {legacy: true});
    claim.unresolvedLegacySource = !!memory.source_id && !refs.length;
    claim.createdBy = 'legacy-unknown';
    claim.creationMethod = 'migration';
    db.prepare('INSERT INTO memory_versions VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      versionId,
      memory.id,
      1,
      memory.content,
      JSON.stringify(claim),
      JSON.stringify(refs),
      conversation.audience_json,
      conversation.scene_id,
      memory.status === 'active' ? 'active' : 'retracted',
      memory.created
    );
    db.prepare('INSERT INTO memory_heads VALUES(?,?)').run(memory.id, versionId);
  }
  return {
    tables: Object.fromEntries(Object.keys(MEMORY_TABLE_COLUMNS).map(t => [t, db.prepare('SELECT * FROM ' + t).all()])),
    settingsAdded: db
      .prepare('SELECT * FROM settings')
      .all()
      .filter(x => !keys.has(x.key)),
  };
}
