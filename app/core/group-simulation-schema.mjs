export const SIMULATION_TABLE_COLUMNS = {
  simulation_groups: [
    'scene_id',
    'group_id',
    'realm_id',
    'ingress_self_id',
    'ingress_epoch',
    'fence_stream_id',
    'fence_sequence',
    'routing_version',
    'roster_revision',
    'roster_json',
    'enabled',
    'state',
    'reason',
    'created',
  ],
  simulation_routes: ['scene_id', 'role_id', 'send_self_id'],
  simulation_inputs: ['event_id', 'scene_id', 'ingress_epoch', 'stream_id', 'platform_sequence', 'post_id', 'reason'],
  simulation_task_posts: ['task_id', 'post_id'],
  simulation_stream_watermarks: ['scene_id', 'stream_id', 'sequence'],
};
const immutable = (
  table,
  keys,
  except = [],
  unique = []
) => `CREATE TRIGGER ${table}_insert BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${[keys, ...unique].map(k => '(' + k.map(x => x + '=NEW.' + x).join(' AND ') + ')').join(' OR ')}) BEGIN SELECT RAISE(ABORT,'simulation identity already exists');END;
CREATE TRIGGER ${table}_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'simulation record cannot be deleted');END;
CREATE TRIGGER ${table}_update BEFORE UPDATE ON ${table} ${
  except.length
    ? 'WHEN ' +
      SIMULATION_TABLE_COLUMNS[table]
        .filter(k => !except.includes(k))
        .map(k => `NEW.${k} IS NOT OLD.${k}`)
        .join(' OR ')
    : ''
} BEGIN SELECT RAISE(ABORT,'simulation identity immutable');END;`;
export const SIMULATION_SCHEMA_SQL = `
CREATE TABLE simulation_groups(scene_id TEXT PRIMARY KEY NOT NULL REFERENCES group_spaces(scene_id),group_id TEXT UNIQUE NOT NULL,realm_id TEXT NOT NULL,ingress_self_id TEXT NOT NULL,ingress_epoch INTEGER NOT NULL CHECK(ingress_epoch>0),fence_stream_id TEXT NOT NULL,fence_sequence INTEGER NOT NULL CHECK(fence_sequence>=0),routing_version INTEGER NOT NULL CHECK(routing_version>0),roster_revision INTEGER NOT NULL CHECK(roster_revision>0),roster_json TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),state TEXT NOT NULL CHECK(state IN ('active','paused')),reason TEXT,created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TRIGGER simulation_group_empty BEFORE INSERT ON simulation_groups WHEN EXISTS(SELECT 1 FROM group_posts WHERE scene_id=NEW.scene_id) OR EXISTS(SELECT 1 FROM share_proposals WHERE target_scene_id=NEW.scene_id) OR EXISTS(SELECT 1 FROM group_participants WHERE scene_id=NEW.scene_id AND public_source_id IS NOT NULL) OR EXISTS(SELECT 1 FROM persona_permissions WHERE scene_id=NEW.scene_id) BEGIN SELECT RAISE(ABORT,'existing private group cannot become simulation');END;
CREATE TABLE simulation_routes(scene_id TEXT NOT NULL REFERENCES simulation_groups(scene_id),role_id TEXT NOT NULL REFERENCES roles(id),send_self_id TEXT NOT NULL,PRIMARY KEY(scene_id,role_id)) WITHOUT ROWID;
CREATE TABLE simulation_inputs(event_id TEXT PRIMARY KEY NOT NULL REFERENCES inbox_events(id),scene_id TEXT NOT NULL REFERENCES simulation_groups(scene_id),ingress_epoch INTEGER NOT NULL,stream_id TEXT,platform_sequence INTEGER,post_id TEXT UNIQUE REFERENCES group_posts(id),reason TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE simulation_task_posts(task_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_tasks(id),post_id TEXT NOT NULL REFERENCES group_posts(id)) WITHOUT ROWID;
CREATE TABLE simulation_stream_watermarks(scene_id TEXT NOT NULL REFERENCES simulation_groups(scene_id),stream_id TEXT NOT NULL,sequence INTEGER NOT NULL CHECK(sequence>=0),PRIMARY KEY(scene_id,stream_id)) WITHOUT ROWID;
${immutable('simulation_groups', ['scene_id'], ['ingress_self_id', 'ingress_epoch', 'fence_stream_id', 'fence_sequence', 'routing_version', 'roster_revision', 'roster_json', 'enabled', 'state', 'reason'], [['group_id']])}
CREATE TRIGGER simulation_epoch BEFORE UPDATE ON simulation_groups WHEN NEW.ingress_epoch<>OLD.ingress_epoch+1 OR NEW.routing_version<OLD.routing_version BEGIN SELECT RAISE(ABORT,'simulation epoch invalid');END;
${immutable('simulation_routes', ['scene_id', 'role_id'], ['send_self_id'])}
${immutable('simulation_inputs', ['event_id'], [], [['post_id']])}
${immutable('simulation_task_posts', ['task_id'])}
${immutable('simulation_stream_watermarks', ['scene_id', 'stream_id'], ['sequence'])}
CREATE TRIGGER simulation_watermark_monotonic BEFORE UPDATE ON simulation_stream_watermarks WHEN NEW.sequence<=OLD.sequence BEGIN SELECT RAISE(ABORT,'stream watermark must increase');END;`;
export function migrateSimulationRegistry(db) {
  return {
    tables: Object.fromEntries(
      Object.keys(SIMULATION_TABLE_COLUMNS).map(t => [t, db.prepare('SELECT * FROM ' + t).all()])
    ),
    settingsAdded: [],
  };
}
