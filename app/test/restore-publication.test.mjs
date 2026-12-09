import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {acquireExecutionLock} from '../core/executor-lock.mjs';
import {createBackup, restoreBackup, dumpTables, tableEvidence} from '../core/backup.mjs';
import {withdrawalFixture, root} from './withdrawal-fixture.mjs';

const marker = 'RESTORE_INCOMPLETE.json';
const database = directory => path.join(directory, 'life.sqlite');
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const results = [];
test.after(() => {
  if (results.length !== 7) return;
  const runtime = process.versions.electron ? 'electron' : 'node';
  fs.writeFileSync(path.join(root, 'publication-' + runtime + '-verification.json'),
    JSON.stringify({runtime, version:process.version, cases:results}, null, 2));
});

function readEvidence(directory) {
  const names = fs.readdirSync(directory).sort();
  const files = Object.fromEntries(names.map(name => [name, digest(path.join(directory, name))]));
  const db = new DatabaseSync(database(directory), {readOnly:true});
  try {
    return {files, tables:tableEvidence(dumpTables(db))};
  } finally {
    db.close();
  }
}

// Moves in the attack simulations are restricted to newly generated fixtures.
function moveFixture(from, to, home) {
  for (const entry of [fs.realpathSync(from), path.join(fs.realpathSync(path.dirname(to)), path.basename(to))]) {
    const relative = path.relative(fs.realpathSync(home), entry);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  }
  assert.ok(!fs.existsSync(to));
  fs.renameSync(from, to);
}

for (const attack of ['hard-link', 'regular-file', 'directory', 'marker', 'sidecar', 'busy']) {
  test('first restore rejects published target substitution: ' + attack, async () => {
    const f = await withdrawalFixture();
    let otherLock;
    try {
      assert.ok(!path.relative(root, f.home).startsWith('..'));
      const id = f.memory('Original synthetic entry');
      const backup = await createBackup(f.directory, path.join(f.home, 'backup'));
      const cap = f.manager.replayCapability();
      const previous = (await restoreBackup(backup.directory, path.join(f.home, 'previous'), {withdrawalAuthority:cap})).directory;
      const before = readEvidence(previous);
      f.retract(id);
      const target = path.join(f.home, 'publication');
      let reached = false;
      let other = previous;
      let replaced;
      await assert.rejects(restoreBackup(backup.directory, target, {
        withdrawalAuthority:cap,
        checkpoint(phase) {
          if (phase !== 'after-restore-publish') return;
          reached = true;
          if (attack === 'directory') {
            moveFixture(target, target + '-original', f.home);
            moveFixture(previous, target, f.home);
            other = target;
          } else if (attack === 'busy') {
            otherLock = acquireExecutionLock(target);
          } else if (attack === 'sidecar') {
            fs.linkSync(database(previous), database(target) + '-journal');
          } else if (attack === 'marker') {
            const guard = path.join(target, marker);
            moveFixture(guard, guard + '.original', f.home);
            fs.copyFileSync(guard + '.original', guard);
          } else {
            moveFixture(database(target), database(target) + '.original', f.home);
            if (attack === 'hard-link') fs.linkSync(database(previous), database(target));
            else fs.copyFileSync(database(previous), database(target));
            replaced = digest(database(target));
          }
        }
      }), error => ['RESTORE_TARGET_CHANGED','WITHDRAWAL_PATH','EXECUTOR_BUSY'].includes(error.code));
      assert.ok(reached);
      otherLock?.close();
      otherLock = null;
      assert.deepEqual(readEvidence(other), before);
      if (replaced) assert.equal(digest(database(target)), replaced);
      if (attack === 'directory') {
        assert.ok(fs.existsSync(path.join(target + '-original', marker)));
        assert.equal(fs.existsSync(path.join(target, 'INCOMPLETE.json')), false);
      } else {
        assert.ok(fs.existsSync(path.join(target, marker)));
        assert.equal(fs.existsSync(path.join(target, 'restore-report.json')), false);
      }
      results.push({attack, directory:f.home, before:before.files['life.sqlite'],
        after:digest(database(other)), allOtherFilesAndTablesEqual:true});
    } finally {
      otherLock?.close();
      f.close();
    }
  });
}

test('late full comparison failure rolls back replay and leaves the published database byte-identical', async () => {
  const f = await withdrawalFixture();
  try {
    const id = f.memory('Synthetic pending withdrawal');
    const backup = await createBackup(f.directory, path.join(f.home, 'backup'));
    const target = path.join(f.home, 'publication');
    let before, sequenceInTransaction;
    await assert.rejects(restoreBackup(backup.directory, target, {
      withdrawalAuthority:f.manager.replayCapability(),
      checkpoint(phase, db) {
        if (phase === 'after-restore-publish') {
          before = readEvidence(target);
          f.retract(id);
        }
        if (phase === 'before-final-restore-comparison') {
          sequenceInTransaction = db.prepare('SELECT applied_sequence FROM withdrawal_state').get().applied_sequence;
          db.prepare('UPDATE roles SET name=? WHERE id=?').run('synthetic comparison failure', f.roles[0].id);
        }
      }
    }), error => error.code === 'RESTORE_COMPARE_FAILED');
    const after = readEvidence(target);
    assert.equal(sequenceInTransaction, 2);
    assert.equal(after.files['life.sqlite'], before.files['life.sqlite']);
    assert.deepEqual(after.tables, before.tables);
    assert.ok(fs.existsSync(path.join(target, marker)));
    assert.equal(fs.existsSync(path.join(target, 'restore-report.json')), false);
    results.push({attack:'comparison-failure', directory:f.home, sequenceInTransaction,
      before:before.files['life.sqlite'], after:after.files['life.sqlite'], allTablesEqual:true});
  } finally {
    f.close();
  }
});
