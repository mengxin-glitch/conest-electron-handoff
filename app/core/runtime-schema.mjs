export const RUNTIME_TABLE_COLUMNS = {
  execution_controls: ['scope_type', 'scope_id', 'epoch', 'paused', 'reason', 'changed'],
  channel_bindings: ['id', 'platform', 'self_id', 'role_id', 'active_account_id', 'version', 'state', 'created'],
  inbox_events: [
    'id',
    'event_key',
    'self_id',
    'kind',
    'peer_id',
    'platform_event_id',
    'sender_id',
    'payload_hash',
    'state',
    'reason',
    'created',
  ],
  inbox_receipts: ['id', 'event_id', 'account_id', 'generation', 'received'],
  task_roots: ['id', 'event_id', 'origin', 'budget_json', 'created', 'deadline'],
  runtime_tasks: [
    'id',
    'root_id',
    'parent_id',
    'event_id',
    'role_id',
    'conversation_id',
    'scene_id',
    'room',
    'source',
    'config_id',
    'route_json',
    'gate_json',
    'transport_json',
    'input_json',
    'input_id',
    'context_id',
    'state',
    'model_state',
    'send_state',
    'reason',
    'created',
    'deadline',
  ],
  task_attempts: [
    'id',
    'task_id',
    'ordinal',
    'kind',
    'request_id',
    'context_id',
    'payload_hash',
    'executor_id',
    'transport_json',
    'state',
    'evidence_json',
    'created',
    'ended',
  ],
  outbox_parts: [
    'id',
    'task_id',
    'ordinal',
    'kind',
    'payload_json',
    'payload_hash',
    'context_id',
    'state',
    'attempt_id',
    'receipt',
    'created',
  ],
  retry_links: ['parent_part_id', 'child_task_id', 'created'],
  operation_reviews: ['id', 'task_id', 'number', 'part_id', 'outcome', 'note', 'actor', 'created'],
  budget_policies: ['id', 'version', 'config_json', 'created'],
  budget_head: ['singleton', 'policy_id'],
  budget_reservations: [
    'id',
    'attempt_id',
    'usage_id',
    'root_id',
    'role_id',
    'scene_id',
    'policy_id',
    'day',
    'currency',
    'pricing_json',
    'estimated_json',
    'actual_json',
    'state',
    'created',
    'settled',
  ],
  budget_allocations: [
    'reservation_id',
    'scope_type',
    'scope_id',
    'bucket',
    'requests',
    'tokens',
    'images',
    'tools',
    'cost_micros',
  ],
  runtime_circuits: ['circuit_key', 'failures', 'paused', 'reason', 'changed'],
};
const preserve = (table, keys, immutable, unique = []) => `
CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${[keys, ...unique].map(group => '(' + group.map(k => `${k}=NEW.${k}`).join(' AND ') + ')').join(' OR ')}) BEGIN SELECT RAISE(ABORT,'persistent identity already exists');END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'persistent record cannot be deleted');END;
${immutable.length ? `CREATE TRIGGER ${table}_immutable BEFORE UPDATE OF ${immutable.join(',')} ON ${table} BEGIN SELECT RAISE(ABORT,'persistent identity is immutable');END;` : ''}`;
export const RUNTIME_SCHEMA_SQL = `
CREATE TABLE execution_controls(scope_type TEXT NOT NULL CHECK(scope_type IN ('platform','role','scene')),scope_id TEXT NOT NULL,epoch INTEGER NOT NULL CHECK(epoch>=0),paused INTEGER NOT NULL CHECK(paused IN (0,1)),reason TEXT NOT NULL,changed INTEGER NOT NULL,PRIMARY KEY(scope_type,scope_id)) WITHOUT ROWID;
CREATE TRIGGER execution_controls_epoch BEFORE UPDATE ON execution_controls WHEN NEW.epoch<>OLD.epoch+1 BEGIN SELECT RAISE(ABORT,'invalid control revision');END;
CREATE TABLE channel_bindings(id TEXT PRIMARY KEY NOT NULL,platform TEXT NOT NULL CHECK(platform='onebot'),self_id TEXT NOT NULL UNIQUE,role_id TEXT NOT NULL REFERENCES roles(id),active_account_id TEXT NOT NULL REFERENCES accounts(id),version INTEGER NOT NULL CHECK(version>0),state TEXT NOT NULL CHECK(state IN ('active','conflict','paused')),created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TRIGGER channel_bindings_version BEFORE UPDATE ON channel_bindings WHEN NEW.version<>OLD.version+1 BEGIN SELECT RAISE(ABORT,'invalid binding revision');END;
CREATE TABLE inbox_events(id TEXT PRIMARY KEY NOT NULL,event_key TEXT UNIQUE,self_id TEXT NOT NULL,kind TEXT NOT NULL,peer_id TEXT NOT NULL,platform_event_id TEXT,sender_id TEXT NOT NULL,payload_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('received','queued','observed','blocked','conflict')),reason TEXT,created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE inbox_receipts(id TEXT PRIMARY KEY NOT NULL,event_id TEXT NOT NULL REFERENCES inbox_events(id),account_id TEXT NOT NULL REFERENCES accounts(id),generation INTEGER NOT NULL,received INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE task_roots(id TEXT PRIMARY KEY NOT NULL,event_id TEXT UNIQUE REFERENCES inbox_events(id),origin TEXT NOT NULL CHECK(origin IN ('desktop','qq','observe','operator')),budget_json TEXT NOT NULL,created INTEGER NOT NULL,deadline INTEGER NOT NULL CHECK(deadline>created)) WITHOUT ROWID;
CREATE TABLE runtime_tasks(id TEXT PRIMARY KEY NOT NULL,root_id TEXT NOT NULL REFERENCES task_roots(id),parent_id TEXT REFERENCES runtime_tasks(id),event_id TEXT UNIQUE REFERENCES inbox_events(id),role_id TEXT NOT NULL REFERENCES roles(id),conversation_id TEXT NOT NULL REFERENCES conversations(id),scene_id TEXT NOT NULL REFERENCES scenes(id),room TEXT NOT NULL,source TEXT NOT NULL CHECK(source IN ('desktop','qq','observe','retry_send')),config_id TEXT NOT NULL REFERENCES model_configs(id),route_json TEXT NOT NULL,gate_json TEXT NOT NULL,transport_json TEXT NOT NULL,input_json TEXT NOT NULL,input_id TEXT,context_id TEXT REFERENCES scoped_contexts(id),state TEXT NOT NULL CHECK(state IN ('queued','running','ready','sending','completed','failed','unknown','cancelled','expired')),model_state TEXT NOT NULL CHECK(model_state IN ('pending','preparing','submitted','completed','failed','unknown','cancelled','not_requested')),send_state TEXT NOT NULL CHECK(send_state IN ('not_requested','pending','ready','submitted','confirmed','unknown','cancelled')),reason TEXT,created INTEGER NOT NULL,deadline INTEGER NOT NULL CHECK(deadline>created)) WITHOUT ROWID;
CREATE INDEX runtime_task_queue ON runtime_tasks(state,created,id);
CREATE TRIGGER runtime_tasks_initial BEFORE INSERT ON runtime_tasks WHEN NEW.state<>'queued' BEGIN SELECT RAISE(ABORT,'invalid initial task state');END;
CREATE TRIGGER runtime_tasks_transition BEFORE UPDATE OF state ON runtime_tasks WHEN NOT(OLD.state=NEW.state OR OLD.state='queued' AND NEW.state IN ('running','cancelled','expired') OR OLD.state='running' AND NEW.state IN ('ready','completed','failed','unknown','cancelled','expired') OR OLD.state='ready' AND NEW.state IN ('sending','cancelled','expired') OR OLD.state='sending' AND NEW.state IN ('completed','unknown','cancelled')) BEGIN SELECT RAISE(ABORT,'invalid task transition');END;
CREATE TABLE task_attempts(id TEXT PRIMARY KEY NOT NULL,task_id TEXT NOT NULL REFERENCES runtime_tasks(id),ordinal INTEGER NOT NULL CHECK(ordinal>0),kind TEXT NOT NULL CHECK(kind IN ('model','qq_read','media','send')),request_id TEXT REFERENCES model_requests(id),context_id TEXT REFERENCES scoped_contexts(id),payload_hash TEXT NOT NULL,executor_id TEXT NOT NULL,transport_json TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('prepared','submitted','succeeded','rejected','unknown','not_submitted','cancelled')),evidence_json TEXT,created INTEGER NOT NULL,ended INTEGER,UNIQUE(task_id,ordinal)) WITHOUT ROWID;
CREATE TRIGGER task_attempts_initial BEFORE INSERT ON task_attempts WHEN NEW.state<>'prepared' BEGIN SELECT RAISE(ABORT,'invalid initial attempt state');END;
CREATE TRIGGER task_attempts_transition BEFORE UPDATE OF state ON task_attempts WHEN NOT(OLD.state=NEW.state OR OLD.state='prepared' AND NEW.state IN ('submitted','not_submitted','cancelled') OR OLD.state='submitted' AND NEW.state IN ('succeeded','rejected','unknown','not_submitted')) BEGIN SELECT RAISE(ABORT,'invalid attempt transition');END;
CREATE TRIGGER task_attempts_final BEFORE UPDATE ON task_attempts WHEN OLD.state IN ('succeeded','rejected','unknown','not_submitted','cancelled') BEGIN SELECT RAISE(ABORT,'attempt result is immutable');END;
CREATE TABLE outbox_parts(id TEXT PRIMARY KEY NOT NULL,task_id TEXT NOT NULL REFERENCES runtime_tasks(id),ordinal INTEGER NOT NULL CHECK(ordinal>=0),kind TEXT NOT NULL CHECK(kind IN ('text','image')),payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL,context_id TEXT NOT NULL REFERENCES scoped_contexts(id),state TEXT NOT NULL CHECK(state IN ('ready','submitted','confirmed','unknown','not_submitted','cancelled')),attempt_id TEXT REFERENCES task_attempts(id),receipt TEXT,created INTEGER NOT NULL,UNIQUE(task_id,ordinal),CHECK(state<>'confirmed' OR receipt IS NOT NULL)) WITHOUT ROWID;
CREATE TRIGGER outbox_parts_initial BEFORE INSERT ON outbox_parts WHEN NEW.state<>'ready' OR NEW.receipt IS NOT NULL OR NEW.attempt_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'invalid initial part state');END;
CREATE TRIGGER outbox_parts_transition BEFORE UPDATE OF state ON outbox_parts WHEN NOT(OLD.state=NEW.state OR OLD.state='ready' AND NEW.state IN ('submitted','cancelled') OR OLD.state='submitted' AND NEW.state IN ('confirmed','unknown','not_submitted')) BEGIN SELECT RAISE(ABORT,'invalid part transition');END;
CREATE TRIGGER outbox_parts_final BEFORE UPDATE ON outbox_parts WHEN OLD.state IN ('confirmed','unknown','not_submitted','cancelled') BEGIN SELECT RAISE(ABORT,'part result is immutable');END;
CREATE TABLE retry_links(parent_part_id TEXT PRIMARY KEY NOT NULL REFERENCES outbox_parts(id),child_task_id TEXT NOT NULL REFERENCES runtime_tasks(id),created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE operation_reviews(id TEXT PRIMARY KEY NOT NULL,task_id TEXT NOT NULL REFERENCES runtime_tasks(id),number INTEGER NOT NULL CHECK(number>0),part_id TEXT REFERENCES outbox_parts(id),outcome TEXT NOT NULL CHECK(outcome IN ('verified_sent','verified_not_sent','still_unknown','abandoned')),note TEXT NOT NULL,actor TEXT NOT NULL CHECK(actor='human:local-owner'),created INTEGER NOT NULL,UNIQUE(task_id,number)) WITHOUT ROWID;
CREATE TABLE budget_policies(id TEXT PRIMARY KEY NOT NULL,version INTEGER NOT NULL UNIQUE CHECK(version>0),config_json TEXT NOT NULL,created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE budget_head(singleton INTEGER PRIMARY KEY CHECK(singleton=1),policy_id TEXT NOT NULL REFERENCES budget_policies(id)) WITHOUT ROWID;
CREATE TABLE budget_reservations(id TEXT PRIMARY KEY NOT NULL,attempt_id TEXT NOT NULL UNIQUE REFERENCES task_attempts(id),usage_id TEXT UNIQUE REFERENCES usage(id),root_id TEXT NOT NULL REFERENCES task_roots(id),role_id TEXT NOT NULL REFERENCES roles(id),scene_id TEXT NOT NULL REFERENCES scenes(id),policy_id TEXT REFERENCES budget_policies(id),day TEXT NOT NULL,currency TEXT NOT NULL,pricing_json TEXT NOT NULL,estimated_json TEXT NOT NULL,actual_json TEXT,state TEXT NOT NULL CHECK(state IN ('reserved','settled','unknown','released')),created INTEGER NOT NULL,settled INTEGER) WITHOUT ROWID;
CREATE TRIGGER budget_reservations_initial BEFORE INSERT ON budget_reservations WHEN NEW.state<>'reserved' BEGIN SELECT RAISE(ABORT,'invalid initial reservation');END;
CREATE TRIGGER budget_reservations_transition BEFORE UPDATE OF state ON budget_reservations WHEN NOT(OLD.state='reserved' AND NEW.state IN ('settled','unknown','released') OR OLD.state='unknown' AND NEW.state='settled') BEGIN SELECT RAISE(ABORT,'invalid budget settlement');END;
CREATE TABLE budget_allocations(reservation_id TEXT NOT NULL REFERENCES budget_reservations(id),scope_type TEXT NOT NULL CHECK(scope_type IN ('request','root','role','scene','global')),scope_id TEXT NOT NULL,bucket TEXT NOT NULL,requests INTEGER NOT NULL CHECK(requests>=0),tokens INTEGER NOT NULL CHECK(tokens>=0),images INTEGER NOT NULL CHECK(images>=0),tools INTEGER NOT NULL CHECK(tools>=0),cost_micros INTEGER NOT NULL CHECK(cost_micros>=0),PRIMARY KEY(reservation_id,scope_type)) WITHOUT ROWID;
CREATE INDEX budget_scope_totals ON budget_allocations(scope_type,scope_id,bucket);
CREATE TABLE runtime_circuits(circuit_key TEXT PRIMARY KEY NOT NULL,failures INTEGER NOT NULL CHECK(failures>=0),paused INTEGER NOT NULL CHECK(paused IN (0,1)),reason TEXT,changed INTEGER NOT NULL) WITHOUT ROWID;
${preserve('execution_controls', ['scope_type', 'scope_id'], ['scope_type', 'scope_id'])}
${preserve('channel_bindings', ['id'], ['id', 'platform', 'self_id', 'created'], [['self_id']])}
${preserve('inbox_events', ['id'], ['id', 'event_key', 'self_id', 'kind', 'peer_id', 'platform_event_id', 'sender_id', 'payload_hash', 'created'], [['event_key']])}
${preserve('inbox_receipts', ['id'], RUNTIME_TABLE_COLUMNS.inbox_receipts)}
${preserve('task_roots', ['id'], RUNTIME_TABLE_COLUMNS.task_roots, [['event_id']])}
${preserve('runtime_tasks', ['id'], ['id', 'root_id', 'parent_id', 'event_id', 'role_id', 'conversation_id', 'scene_id', 'room', 'source', 'config_id', 'route_json', 'gate_json', 'transport_json', 'input_json', 'created', 'deadline'], [['event_id']])}
${preserve('task_attempts', ['id'], ['id', 'task_id', 'ordinal', 'kind', 'request_id', 'context_id', 'payload_hash', 'executor_id', 'transport_json', 'created'], [['task_id', 'ordinal']])}
${preserve('outbox_parts', ['id'], ['id', 'task_id', 'ordinal', 'kind', 'payload_json', 'payload_hash', 'context_id', 'created'], [['task_id', 'ordinal']])}
${preserve('retry_links', ['parent_part_id'], RUNTIME_TABLE_COLUMNS.retry_links)}
${preserve('operation_reviews', ['id'], RUNTIME_TABLE_COLUMNS.operation_reviews, [['task_id', 'number']])}
${preserve('budget_policies', ['id'], RUNTIME_TABLE_COLUMNS.budget_policies, [['version']])}
${preserve('budget_head', ['singleton'], ['singleton'])}
${preserve('budget_reservations', ['id'], ['id', 'attempt_id', 'usage_id', 'root_id', 'role_id', 'scene_id', 'policy_id', 'day', 'currency', 'pricing_json', 'estimated_json', 'created'], [['attempt_id'], ['usage_id']])}
${preserve('budget_allocations', ['reservation_id', 'scope_type'], ['reservation_id', 'scope_type', 'scope_id', 'bucket'])}
${preserve('runtime_circuits', ['circuit_key'], ['circuit_key'])}
`;
export function migrateRuntimeRegistry(db) {
  return {
    tables: Object.fromEntries(
      Object.keys(RUNTIME_TABLE_COLUMNS).map(name => [name, db.prepare('SELECT * FROM ' + name).all()])
    ),
    settingsAdded: [],
  };
}
