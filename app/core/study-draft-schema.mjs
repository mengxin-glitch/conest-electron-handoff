export const DRAFT_COLUMNS = {
  study_grants: ['plan_id', 'version', 'plan_version', 'config_id', 'enabled', 'daily_limit'],
  study_drafts: [
    'task_id',
    'plan_id',
    'grant_version',
    'slot_id',
    'day',
    'read_id',
    'source_id',
    'url',
    'text_hash',
    'body',
    'decision',
    'memory_id',
  ],
};
export const DRAFT_SQL = `
CREATE TABLE study_grants(plan_id TEXT PRIMARY KEY NOT NULL REFERENCES reading_plans(id),version INTEGER NOT NULL CHECK(version>0),plan_version INTEGER NOT NULL,config_id TEXT NOT NULL REFERENCES model_configs(id),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),daily_limit INTEGER NOT NULL CHECK(daily_limit BETWEEN 1 AND 6));
CREATE TRIGGER study_grant_insert BEFORE INSERT ON study_grants WHEN NEW.version<>1 OR EXISTS(SELECT 1 FROM study_grants WHERE plan_id=NEW.plan_id) OR NOT EXISTS(SELECT 1 FROM reading_plans p JOIN model_configs m ON m.role_id=p.role_id WHERE p.id=NEW.plan_id AND p.version=NEW.plan_version AND m.id=NEW.config_id) BEGIN SELECT RAISE(ABORT,'invalid study grant'); END;
CREATE TRIGGER study_grant_update BEFORE UPDATE ON study_grants WHEN NEW.plan_id<>OLD.plan_id OR NEW.version<>OLD.version+1 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM reading_plans p JOIN model_configs m ON m.role_id=p.role_id WHERE p.id=NEW.plan_id AND p.enabled=1 AND p.version=NEW.plan_version AND m.id=NEW.config_id)) BEGIN SELECT RAISE(ABORT,'invalid study grant update'); END;
CREATE TRIGGER study_grant_delete BEFORE DELETE ON study_grants BEGIN SELECT RAISE(ABORT,'study grant cannot be removed'); END;
CREATE TABLE study_drafts(task_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_tasks(id),plan_id TEXT NOT NULL REFERENCES study_grants(plan_id),grant_version INTEGER NOT NULL,slot_id TEXT NOT NULL UNIQUE REFERENCES reading_slots(id),day TEXT NOT NULL,read_id TEXT NOT NULL REFERENCES runtime_tasks(id),source_id TEXT NOT NULL REFERENCES content_sources(id),url TEXT NOT NULL,text_hash TEXT NOT NULL,body TEXT,decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','approved','discarded')),memory_id TEXT UNIQUE REFERENCES memories(id),UNIQUE(plan_id,url,text_hash));
CREATE TRIGGER study_draft_insert BEFORE INSERT ON study_drafts WHEN NEW.body IS NOT NULL OR NEW.decision<>'pending' OR NEW.memory_id IS NOT NULL OR EXISTS(SELECT 1 FROM study_drafts WHERE task_id=NEW.task_id OR slot_id=NEW.slot_id OR (plan_id=NEW.plan_id AND url=NEW.url AND text_hash=NEW.text_hash)) OR NOT EXISTS(SELECT 1 FROM reading_slots s JOIN reading_plans p ON p.id=s.plan_id JOIN study_grants g ON g.plan_id=p.id JOIN runtime_tasks t ON t.id=NEW.task_id JOIN content_sources c ON c.id=NEW.source_id WHERE s.id=NEW.slot_id AND p.id=NEW.plan_id AND s.plan_version=p.version AND g.plan_version=p.version AND g.version=NEW.grant_version AND g.enabled=1 AND t.role_id=p.role_id AND t.conversation_id=p.conversation_id AND t.config_id=g.config_id AND t.parent_id=s.task_id AND t.root_id=s.root_id AND (SELECT json_extract(input_json,'$.readingPlan.grantVersion') FROM runtime_tasks WHERE id=s.task_id)=NEW.grant_version AND s.state IN ('new','changed') AND s.read_id=NEW.read_id AND c.ref_id=NEW.read_id AND c.conversation_id=p.conversation_id AND c.body_hash=NEW.text_hash AND s.source_url=NEW.url AND s.day=NEW.day) BEGIN SELECT RAISE(ABORT,'invalid study draft'); END;
CREATE TRIGGER study_draft_update BEFORE UPDATE ON study_drafts WHEN OLD.task_id<>NEW.task_id OR OLD.plan_id<>NEW.plan_id OR OLD.grant_version<>NEW.grant_version OR OLD.slot_id<>NEW.slot_id OR OLD.day<>NEW.day OR OLD.read_id<>NEW.read_id OR OLD.source_id<>NEW.source_id OR OLD.url<>NEW.url OR OLD.text_hash<>NEW.text_hash OR OLD.body IS NOT NULL AND OLD.body IS NOT NEW.body OR OLD.decision<>'pending' OR (NEW.decision='approved')<>(NEW.memory_id IS NOT NULL) BEGIN SELECT RAISE(ABORT,'invalid study draft update'); END;
CREATE TRIGGER study_draft_delete BEFORE DELETE ON study_drafts BEGIN SELECT RAISE(ABORT,'study draft identity cannot be removed'); END;`;
