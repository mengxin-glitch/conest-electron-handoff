import {prepareRead} from '../read-statement.mjs';
import {transaction} from '../role-models.mjs';
import {ensurePersonaSource} from '../memory-schema.mjs';
import {contentHash, principalList} from '../memory-policy.mjs';
import {json, digest} from './shared.mjs';

const personaArchivePrefix = roleId => 'persona.history.v1:' + roleId + ':';
const isVersion = version => Number.isSafeInteger(version) && version > 0;
const personaEditConflict = () =>
  Object.assign(new Error('原私聊的设定、受众或授权已经变化，请刷新后重新确认。'), {code: 'PERSONA_APPROVAL_STALE'});
const personaArchiveInvalid = () =>
  Object.assign(new Error('设定历史与当前来源不一致，请保留资料并核对。'), {code: 'PERSONA_HISTORY_INVALID'});
const personaTime = (source, metadata) =>
  Number.isSafeInteger(metadata.personaUpdatedAt)
    ? metadata.personaUpdatedAt
    : source.version === 1
      ? source.created
      : null;
const personaRevisionHash = r => digest([r.roleId, r.sourceId, r.version, r.name, r.body, r.at]);

function matchesDesktopGrantScope(source, scopeRow, expected) {
  if (
    !scopeRow ||
    !isVersion(scopeRow.permissionVersion) ||
    !isVersion(scopeRow.grantedVersion) ||
    scopeRow.grantedVersion > source.version ||
    scopeRow.grantedSceneVersion !== scopeRow.sceneVersion ||
    scopeRow.grantedAudience !== scopeRow.audience_json ||
    source.audience_json !== scopeRow.audience_json
  )
    return false;
  const route = json(scopeRow.route_json);
  return (
    route.kind === 'desktop' &&
    route.room === 'desktop' &&
    route.owner === 'human:local-owner' &&
    scopeRow.audience_json === JSON.stringify(expected)
  );
}

function assertPersonaApproval(store, source, role, matchesPrevious, approval) {
  const grant = matchesPrevious ? store._desktopPersonaGrant(source) : null;
  const expected = grant ? store._desktopPersonaTicket(source, grant) : null;
  const isPlain = !!approval && typeof approval === 'object' && !Array.isArray(approval);
  const matchesBody =
    isPlain &&
    Object.hasOwn(approval, 'name') &&
    Object.hasOwn(approval, 'body') &&
    approval.name === role.name &&
    approval.body === role.persona;
  const matchesTicket =
    !!expected &&
    matchesBody &&
    Object.keys(expected).every(key => Object.hasOwn(approval, key) && approval[key] === expected[key]);
  if (!matchesTicket) throw personaEditConflict();
  return grant;
}

function archiveAndAdvancePersona(db, source, role, previous, metadata, bodyHash) {
  const version = source.version;
  const archive = {
    format: 1,
    roleId: role.id,
    sourceId: source.id,
    version,
    name: previous.name,
    body: previous.persona,
    at: personaTime(source, metadata),
  };
  archive.hash = personaRevisionHash(archive);
  // This per-role archive is only for owner review. It is preserved by schema12's settings backup.
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(
    personaArchivePrefix(role.id) + version,
    JSON.stringify(archive)
  );
  const nextVersion = version + 1;
  db.prepare('UPDATE content_sources SET body_hash=?,version=?,metadata_json=? WHERE id=?').run(
    bodyHash,
    nextVersion,
    JSON.stringify({...metadata, roleName: role.name, personaUpdatedAt: Date.now()}),
    source.id
  );
  return nextVersion;
}

function advancePersonaGrant(db, roleId, sourceId, grant, version) {
  const result = db
    .prepare(
      `UPDATE persona_permissions SET source_version=?,version=version+1
      WHERE role_id=? AND scene_id=? AND source_id=? AND source_version=? AND scene_version=? AND audience_json=? AND version=? AND enabled=1`
    )
    .run(
      version,
      roleId,
      grant.sceneId,
      sourceId,
      grant.grantedVersion,
      grant.sceneVersion,
      grant.audience_json,
      grant.permissionVersion
    );
  if (result.changes !== 1) throw personaEditConflict();
}

export const personaMethods = {
  initializeRole(role) {
    return ensurePersonaSource(this.db, role);
  },
  _personaHead(roleId) {
    return (
      prepareRead(
        this.db,
        "SELECT s.*,r.name AS role_name,r.persona AS role_body FROM content_sources s JOIN roles r ON r.id=s.role_id WHERE s.kind='persona' AND s.ref_id=? AND s.role_id=?"
      ).get(roleId, roleId) || null
    );
  },
  _desktopPersonaGrant(source) {
    if (source.status !== 'active' || !isVersion(source.version) || json(source.metadata_json).reviewState !== 'ready')
      return null;
    const recovery = prepareRead(this.db, "SELECT value FROM settings WHERE key='p0.restoreIsolation'").get();
    if (recovery && json(recovery.value)?.isolated) return null;
    const scopeRow = prepareRead(
      this.db,
      `SELECT c.id AS conversationId,c.scene_id AS sceneId,c.audience_json,c.route_json,
      s.version AS sceneVersion,p.version AS permissionVersion,p.source_version AS grantedVersion,
      p.scene_version AS grantedSceneVersion,p.audience_json AS grantedAudience
      FROM conversations c JOIN scenes s ON s.id=c.scene_id
      JOIN persona_permissions p ON p.role_id=c.role_id AND p.scene_id=c.scene_id
      WHERE c.role_id=? AND c.id=? AND c.room='desktop' AND c.channel='desktop' AND c.audience_verified=1
        AND s.kind='private' AND s.world_id IS NULL AND s.state='active' AND p.enabled=1 AND p.source_id=?`
    ).get(source.role_id, source.conversation_id, source.id);
    const expected = principalList(['human:local-owner', 'role:' + source.role_id]);
    if (!matchesDesktopGrantScope(source, scopeRow, expected)) return null;
    const members = prepareRead(
      this.db,
      "SELECT principal,joined_version FROM scene_members WHERE scene_id=? AND state='active' ORDER BY principal"
    ).all(scopeRow.sceneId);
    if (
      members.length !== expected.length ||
      !expected.every(principal =>
        members.some(
          m => m.principal === principal && isVersion(m.joined_version) && m.joined_version <= scopeRow.sceneVersion
        )
      )
    )
      return null;
    return scopeRow;
  },
  _desktopPersonaTicket(source, grant) {
    return {
      conversationId: grant.conversationId,
      sceneVersion: grant.sceneVersion,
      permissionVersion: grant.permissionVersion,
      sourceId: source.id,
      sourceVersion: source.version,
    };
  },
  personaInfo(roleId, {continuity = true} = {}) {
    const source = this._personaHead(roleId);
    if (!source) return null;
    const info = {id: source.id, version: source.version, body: source.role_body};
    if (!continuity) return info;
    const metadata = json(source.metadata_json),
      prefix = personaArchivePrefix(roleId);
    const revisions = prepareRead(
      this.db,
      `SELECT key,json_extract(value,'$.roleId') AS roleId,json_extract(value,'$.sourceId') AS sourceId,
      json_extract(value,'$.version') AS version,json_extract(value,'$.name') AS name,json_extract(value,'$.at') AS at
      FROM settings WHERE key>=? AND key<? AND json_valid(value) ORDER BY version DESC`
    )
      .all(prefix, prefix.slice(0, -1) + ';')
      .filter(
        row =>
          row.roleId === roleId &&
          row.sourceId === source.id &&
          isVersion(row.version) &&
          row.version < source.version &&
          row.key === prefix + row.version &&
          typeof row.name === 'string' &&
          (row.at === null || Number.isSafeInteger(row.at))
      )
      .map(({version, name, at}) => ({version, name, at}));
    const consistent = source.body_hash === contentHash(source.role_body) && metadata.roleName === source.role_name;
    const grant = consistent ? this._desktopPersonaGrant(source) : null;
    return {
      ...info,
      desktopApproval: grant ? this._desktopPersonaTicket(source, grant) : null,
      revisions: [{version: source.version, name: source.role_name, at: personaTime(source, metadata)}, ...revisions],
    };
  },
  personaRevision(roleId, version) {
    if (!isVersion(version)) throw new Error('请指定有效的设定版本。');
    const source = this._personaHead(roleId);
    if (!source || version > source.version) return null;
    if (version === source.version) {
      if (source.body_hash !== contentHash(source.role_body)) throw personaArchiveInvalid();
      return {
        version,
        name: source.role_name,
        body: source.role_body,
        at: personaTime(source, json(source.metadata_json)),
      };
    }
    const row = prepareRead(this.db, 'SELECT value FROM settings WHERE key=?').get(
      personaArchivePrefix(roleId) + version
    );
    if (!row) return null; // Versions replaced before history support cannot be inferred.
    const r = json(row.value);
    if (
      r?.format !== 1 ||
      r.roleId !== roleId ||
      r.sourceId !== source.id ||
      r.version !== version ||
      typeof r.name !== 'string' ||
      typeof r.body !== 'string' ||
      (r.at !== null && !Number.isSafeInteger(r.at)) ||
      r.hash !== personaRevisionHash(r)
    )
      throw personaArchiveInvalid();
    const {name, body, at} = r;
    return {version, name, body, at};
  },
  personaChanged(role, {previous, approval} = {}) {
    return transaction(this.db, () => {
      if (approval !== undefined && (!previous || previous.id !== role.id)) throw personaEditConflict();
      const source = ensurePersonaSource(this.db, role),
        metadata = json(source.metadata_json);
      const bodyHash = contentHash(role.persona),
        changed = source.body_hash !== bodyHash || metadata.roleName !== role.name;
      const matchesPrevious =
        previous?.id === role.id &&
        metadata.roleName === previous.name &&
        source.body_hash === contentHash(previous.persona);
      const grant =
        approval !== undefined ? assertPersonaApproval(this, source, role, matchesPrevious, approval) : null;
      let version = source.version;
      if (changed) {
        if (!matchesPrevious || !isVersion(version + 1)) throw personaArchiveInvalid();
        version = archiveAndAdvancePersona(this.db, source, role, previous, metadata, bodyHash);
        // Old generated replies remain in the user's history. Their proof graph still retires.
        this.invalidateKey('S:' + source.id, 'persona_changed');
      }
      if (grant && grant.grantedVersion !== version) {
        advancePersonaGrant(this.db, role.id, source.id, grant, version);
      }
    });
  },
  setPersonaPermission(roleId, sceneId, enabled, approval) {
    return transaction(this.db, () => {
      const conversation = this.db
        .prepare('SELECT * FROM conversations WHERE role_id=? AND scene_id=?')
        .get(roleId, sceneId);
      if (!conversation || !this.scope(roleId, conversation.room).verifiedAudience)
        throw new Error('这个场景的实际受众尚未核对');
      if (enabled && this.groups?.isGroupChannel(conversation.channel))
        throw new Error('共同空间请使用公开介绍的独立确认入口，不能经此接口带入私人设定');
      const scene = this.db.prepare('SELECT * FROM scenes WHERE id=?').get(sceneId),
        source = this.db
          .prepare("SELECT * FROM content_sources WHERE role_id=? AND kind='persona' AND ref_id=?")
          .get(roleId, roleId);
      if (!source) throw new Error('角色设定来源缺失');
      if (
        approval &&
        (approval.sourceId !== source.id ||
          approval.sourceVersion !== source.version ||
          (approval.sceneVersion !== undefined && approval.sceneVersion !== scene.version) ||
          typeof approval.body !== 'string' ||
          contentHash(approval.body) !== source.body_hash)
      )
        throw new Error('设定或受众已经变化，请重新打开确认内容');
      this.db
        .prepare(
          'INSERT INTO persona_permissions VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(role_id,scene_id) DO UPDATE SET source_id=excluded.source_id,source_version=excluded.source_version,scene_version=excluded.scene_version,audience_json=excluded.audience_json,version=persona_permissions.version+1,enabled=excluded.enabled'
        )
        .run(
          roleId,
          sceneId,
          source.id,
          source.version,
          scene.version,
          conversation.audience_json,
          1,
          enabled ? 1 : 0,
          Date.now()
        );
      this.db
        .prepare(
          "UPDATE scoped_contexts SET status='invalidated',reason='persona_permission_changed' WHERE role_id=? AND scene_id=? AND status='valid'"
        )
        .run(roleId, sceneId);
    });
  },
};
