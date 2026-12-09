export const GROUP_TABLE_COLUMNS = {
  group_spaces: ['scene_id', 'channel', 'rules_version', 'cooldown_ms', 'unaddressed', 'created'],
  group_participants: [
    'scene_id',
    'role_id',
    'public_source_id',
    'participating',
    'topics_json',
    'last_selected_sequence',
    'last_selected_at',
  ],
  group_posts: [
    'number',
    'id',
    'scene_id',
    'kind',
    'actor',
    'actor_label',
    'body',
    'scene_version',
    'audience_json',
    'parent_id',
    'context_id',
    'task_id',
    'status',
    'version',
    'created',
  ],
  group_message_links: ['message_id', 'post_id'],
  group_turns: ['post_id', 'task_id', 'decision'],
  share_proposals: [
    'id',
    'owner_role_id',
    'memory_id',
    'memory_version_id',
    'target_scene_id',
    'payload_json',
    'created',
  ],
  share_decisions: ['proposal_id', 'state', 'version', 'record_json', 'changed'],
  share_dependencies: ['proposal_id', 'source_key', 'version', 'fingerprint'],
};
const immutable = (
  name,
  keys,
  except = []
) => `CREATE TRIGGER ${name}_insert BEFORE INSERT ON ${name} WHEN EXISTS(SELECT 1 FROM ${name} WHERE ${keys.map(k => k + '=NEW.' + k).join(' AND ')}) BEGIN SELECT RAISE(ABORT,'identity already exists');END;
CREATE TRIGGER ${name}_delete BEFORE DELETE ON ${name} BEGIN SELECT RAISE(ABORT,'record cannot be deleted');END;
CREATE TRIGGER ${name}_update BEFORE UPDATE ON ${name} ${
  except.length
    ? 'WHEN ' +
      GROUP_TABLE_COLUMNS[name]
        .filter(k => !except.includes(k))
        .map(k => `NEW.${k} IS NOT OLD.${k}`)
        .join(' OR ')
    : ''
} BEGIN SELECT RAISE(ABORT,'record is immutable');END;`;
export const GROUP_SCHEMA_SQL = `
CREATE TABLE group_spaces(scene_id TEXT PRIMARY KEY NOT NULL REFERENCES scenes(id),channel TEXT NOT NULL CHECK(channel='desktop-group'),rules_version INTEGER NOT NULL CHECK(rules_version>0),cooldown_ms INTEGER NOT NULL CHECK(cooldown_ms BETWEEN 0 AND 3600000),unaddressed INTEGER NOT NULL CHECK(unaddressed IN (0,1)),created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE group_participants(scene_id TEXT NOT NULL REFERENCES group_spaces(scene_id),role_id TEXT NOT NULL REFERENCES roles(id),public_source_id TEXT REFERENCES content_sources(id),participating INTEGER NOT NULL CHECK(participating IN (0,1)),topics_json TEXT NOT NULL,last_selected_sequence INTEGER NOT NULL CHECK(last_selected_sequence>=0),last_selected_at INTEGER NOT NULL CHECK(last_selected_at>=0),PRIMARY KEY(scene_id,role_id)) WITHOUT ROWID;
CREATE TABLE group_posts(number INTEGER PRIMARY KEY AUTOINCREMENT CHECK(number>0 AND number<=9007199254740991),id TEXT NOT NULL UNIQUE,scene_id TEXT NOT NULL REFERENCES group_spaces(scene_id),kind TEXT NOT NULL CHECK(kind IN ('human','role')),actor TEXT NOT NULL,actor_label TEXT NOT NULL,body TEXT NOT NULL,scene_version INTEGER NOT NULL CHECK(scene_version>0),audience_json TEXT NOT NULL,parent_id TEXT REFERENCES group_posts(id),context_id TEXT REFERENCES scoped_contexts(id),task_id TEXT UNIQUE REFERENCES runtime_tasks(id),status TEXT NOT NULL CHECK(status IN ('active','retracted')),version INTEGER NOT NULL CHECK(version>0),created INTEGER NOT NULL,CHECK((kind='human' AND parent_id IS NULL AND context_id IS NULL AND task_id IS NULL) OR (kind='role' AND parent_id IS NOT NULL AND context_id IS NOT NULL AND task_id IS NOT NULL)));
CREATE TABLE group_message_links(message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id),post_id TEXT NOT NULL REFERENCES group_posts(id)) WITHOUT ROWID;
CREATE TABLE group_turns(post_id TEXT PRIMARY KEY NOT NULL REFERENCES group_posts(id),task_id TEXT UNIQUE REFERENCES runtime_tasks(id),decision TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE share_proposals(id TEXT PRIMARY KEY NOT NULL,owner_role_id TEXT NOT NULL REFERENCES roles(id),memory_id TEXT NOT NULL REFERENCES memories(id),memory_version_id TEXT NOT NULL REFERENCES memory_versions(id),target_scene_id TEXT NOT NULL REFERENCES group_spaces(scene_id),payload_json TEXT NOT NULL,created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE share_decisions(proposal_id TEXT PRIMARY KEY NOT NULL REFERENCES share_proposals(id),state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','revoked')),version INTEGER NOT NULL CHECK(version>0),record_json TEXT,changed INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE share_dependencies(proposal_id TEXT NOT NULL REFERENCES share_proposals(id),source_key TEXT NOT NULL,version TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(proposal_id,source_key)) WITHOUT ROWID;
CREATE INDEX group_posts_history ON group_posts(scene_id,number);
CREATE INDEX share_dependency_key ON share_dependencies(source_key);
${immutable('group_spaces', ['scene_id'], ['rules_version', 'cooldown_ms', 'unaddressed'])}
${immutable('group_participants', ['scene_id', 'role_id'], ['public_source_id', 'participating', 'topics_json', 'last_selected_sequence', 'last_selected_at'])}
${immutable('group_posts', ['id'], ['status', 'version'])}
CREATE TRIGGER group_post_sequence BEFORE INSERT ON group_posts WHEN EXISTS(SELECT 1 FROM group_posts WHERE number=NEW.number) BEGIN SELECT RAISE(ABORT,'post order already exists');END;
CREATE TRIGGER group_post_task BEFORE INSERT ON group_posts WHEN EXISTS(SELECT 1 FROM group_posts WHERE task_id=NEW.task_id) BEGIN SELECT RAISE(ABORT,'task output already exists');END;
CREATE TRIGGER group_post_monotonic AFTER INSERT ON group_posts WHEN NEW.number<>(SELECT MAX(number) FROM group_posts) BEGIN SELECT RAISE(ABORT,'post order must increase');END;
${immutable('group_message_links', ['message_id'])}
${immutable('group_turns', ['post_id'])}
CREATE TRIGGER group_turn_task BEFORE INSERT ON group_turns WHEN EXISTS(SELECT 1 FROM group_turns WHERE task_id=NEW.task_id) BEGIN SELECT RAISE(ABORT,'task turn already exists');END;
${immutable('share_proposals', ['id'])}
${immutable('share_decisions', ['proposal_id'], ['state', 'version', 'record_json', 'changed'])}
CREATE TRIGGER share_decision_transition BEFORE UPDATE ON share_decisions WHEN NOT ((OLD.state='pending' AND NEW.state IN ('approved','rejected') AND NEW.version=OLD.version+1) OR (OLD.state='approved' AND NEW.state='revoked' AND NEW.version=OLD.version+1 AND NEW.record_json IS OLD.record_json)) BEGIN SELECT RAISE(ABORT,'share transition invalid');END;
${immutable('share_dependencies', ['proposal_id', 'source_key'])}`;
export function migrateGroupRegistry(db) {
  return {
    tables: Object.fromEntries(Object.keys(GROUP_TABLE_COLUMNS).map(t => [t, db.prepare('SELECT * FROM ' + t).all()])),
    settingsAdded: [],
  };
}
