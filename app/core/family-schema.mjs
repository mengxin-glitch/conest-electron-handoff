export const FAMILY_COLUMNS = {family_home: ['id', 'mom', 'dragon', 'fish', 'preview_scene', 'model_scene']};
export const FAMILY_SQL = `
CREATE TABLE family_home(
 id INTEGER PRIMARY KEY CHECK(id=1),
 mom TEXT NOT NULL REFERENCES roles(id),dragon TEXT NOT NULL REFERENCES roles(id),fish TEXT NOT NULL REFERENCES roles(id),
 preview_scene TEXT NOT NULL REFERENCES group_spaces(scene_id),model_scene TEXT NOT NULL REFERENCES group_spaces(scene_id),
 CHECK(mom<>dragon AND mom<>fish AND dragon<>fish AND preview_scene<>model_scene));
CREATE TRIGGER family_home_insert BEFORE INSERT ON family_home WHEN EXISTS(SELECT 1 FROM family_home)
 OR EXISTS(SELECT 1 FROM simulation_groups WHERE scene_id IN (NEW.preview_scene,NEW.model_scene))
 OR (SELECT count(*) FROM group_participants WHERE scene_id IN (NEW.preview_scene,NEW.model_scene))<>6
 OR (SELECT count(*) FROM group_participants WHERE scene_id IN (NEW.preview_scene,NEW.model_scene) AND role_id IN (NEW.mom,NEW.dragon,NEW.fish))<>6
 BEGIN SELECT RAISE(ABORT,'family member or room binding mismatch');END;
CREATE TRIGGER family_home_update BEFORE UPDATE ON family_home BEGIN SELECT RAISE(ABORT,'family identity cannot change');END;
CREATE TRIGGER family_home_delete BEFORE DELETE ON family_home BEGIN SELECT RAISE(ABORT,'family identity cannot be deleted');END;`;

export function migrateFamilyRegistry(db) {
  // Preserve an early local development profile if it already has both rooms.
  const old = db.prepare("SELECT value FROM settings WHERE key='family.livingRoom.v1'").get();
  if (old) {
    const data = JSON.parse(old.value),
      id = k => data.members.find(m => m.key === k)?.id;
    db.prepare('INSERT INTO family_home VALUES(1,?,?,?,?,?)').run(
      id('mom'),
      id('dragon'),
      id('fish'),
      data.preview,
      data.model
    );
  }
  return {tables: {family_home: db.prepare('SELECT * FROM family_home').all()}, settingsAdded: []};
}
