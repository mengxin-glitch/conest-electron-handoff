export const PLAN_COLUMNS = {
  reading_plans: [
    'id',
    'role_id',
    'room',
    'conversation_id',
    'scene_id',
    'scene_version',
    'version',
    'enabled',
    'sources_json',
    'times_json',
    'daily_limit',
    'cursor',
    'observed_minute',
    'updated',
  ],
  reading_slots: [
    'id',
    'plan_id',
    'plan_version',
    'role_id',
    'day',
    'time',
    'source_id',
    'source_url',
    'baseline_id',
    'task_id',
    'root_id',
    'state',
    'charged',
    'read_id',
    'detail',
    'created',
    'ended',
  ],
};
export function interruptedReading(attempts) {
  const unknown = attempts.some(a => a.state === 'unknown' || a.state === 'submitted');
  const charged =
    unknown ||
    attempts.some(a => ['succeeded', 'rejected'].includes(a.state) || JSON.parse(a.evidence_json || '{}').dns > 0);
  return {state: unknown ? 'unknown' : charged ? 'failed' : 'skipped', charged: +charged};
}
export const PLAN_SQL = `
CREATE TABLE reading_plans(id TEXT PRIMARY KEY NOT NULL,role_id TEXT NOT NULL UNIQUE REFERENCES roles(id),room TEXT NOT NULL,conversation_id TEXT NOT NULL REFERENCES conversations(id),scene_id TEXT NOT NULL REFERENCES scenes(id),scene_version INTEGER NOT NULL,version INTEGER NOT NULL CHECK(version>=1),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),sources_json TEXT NOT NULL,times_json TEXT NOT NULL,daily_limit INTEGER NOT NULL CHECK(daily_limit BETWEEN 1 AND 6),cursor INTEGER NOT NULL CHECK(cursor>=0),observed_minute INTEGER NOT NULL,updated INTEGER NOT NULL);
CREATE TRIGGER reading_plan_no_replace BEFORE INSERT ON reading_plans WHEN EXISTS(SELECT 1 FROM reading_plans WHERE id=NEW.id OR role_id=NEW.role_id) BEGIN SELECT RAISE(ABORT,'reading plan exists'); END;
CREATE TRIGGER reading_plan_authority BEFORE UPDATE ON reading_plans WHEN NEW.version>OLD.version+1 OR ((NEW.enabled<>OLD.enabled OR NEW.scene_version<>OLD.scene_version OR NEW.sources_json<>OLD.sources_json OR NEW.times_json<>OLD.times_json OR NEW.daily_limit<>OLD.daily_limit) AND NEW.version<>OLD.version+1) BEGIN SELECT RAISE(ABORT,'reading plan authority must be versioned'); END;
CREATE TRIGGER reading_plan_no_delete BEFORE DELETE ON reading_plans BEGIN SELECT RAISE(ABORT,'reading plan cannot be removed'); END;
CREATE TRIGGER reading_plan_identity BEFORE UPDATE ON reading_plans WHEN NEW.id<>OLD.id OR NEW.role_id<>OLD.role_id OR NEW.room<>OLD.room OR NEW.conversation_id<>OLD.conversation_id OR NEW.scene_id<>OLD.scene_id OR NEW.observed_minute<OLD.observed_minute OR NEW.version<OLD.version BEGIN SELECT RAISE(ABORT,'invalid reading plan update'); END;
CREATE TABLE reading_slots(id TEXT PRIMARY KEY NOT NULL,plan_id TEXT NOT NULL REFERENCES reading_plans(id),plan_version INTEGER NOT NULL,role_id TEXT NOT NULL REFERENCES roles(id),day TEXT NOT NULL,time TEXT NOT NULL,source_id TEXT NOT NULL,source_url TEXT NOT NULL,baseline_id TEXT NOT NULL,task_id TEXT UNIQUE REFERENCES runtime_tasks(id),root_id TEXT REFERENCES task_roots(id),state TEXT NOT NULL CHECK(state IN ('claimed','new','unchanged','changed','skipped','failed','unknown')),charged INTEGER NOT NULL CHECK(charged IN (0,1)),read_id TEXT,detail TEXT,created INTEGER NOT NULL,ended INTEGER,UNIQUE(plan_id,day,time),CHECK((task_id IS NULL)=(root_id IS NULL)));
CREATE INDEX reading_slots_day ON reading_slots(role_id,day,charged);
CREATE TRIGGER reading_slot_insert BEFORE INSERT ON reading_slots WHEN EXISTS(SELECT 1 FROM reading_slots WHERE id=NEW.id OR (plan_id=NEW.plan_id AND day=NEW.day AND time=NEW.time)) OR NOT EXISTS(SELECT 1 FROM reading_plans p WHERE p.id=NEW.plan_id AND p.role_id=NEW.role_id AND p.version=NEW.plan_version) OR (NEW.task_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runtime_tasks t JOIN reading_plans p ON p.id=NEW.plan_id WHERE t.id=NEW.task_id AND t.role_id=p.role_id AND t.conversation_id=p.conversation_id AND t.root_id=NEW.root_id)) BEGIN SELECT RAISE(ABORT,'invalid reading slot'); END;
CREATE TRIGGER reading_slot_final BEFORE UPDATE ON reading_slots WHEN OLD.state<>'claimed' OR NEW.state='claimed' OR NEW.ended IS NULL OR OLD.id IS NOT NEW.id OR OLD.plan_id IS NOT NEW.plan_id OR OLD.plan_version IS NOT NEW.plan_version OR OLD.role_id IS NOT NEW.role_id OR OLD.day IS NOT NEW.day OR OLD.time IS NOT NEW.time OR OLD.source_id IS NOT NEW.source_id OR OLD.source_url IS NOT NEW.source_url OR OLD.baseline_id IS NOT NEW.baseline_id OR OLD.task_id IS NOT NEW.task_id OR OLD.root_id IS NOT NEW.root_id OR OLD.created IS NOT NEW.created BEGIN SELECT RAISE(ABORT,'reading slot is immutable'); END;
CREATE TRIGGER reading_slot_no_delete BEFORE DELETE ON reading_slots BEGIN SELECT RAISE(ABORT,'reading slot cannot be removed'); END;`;
