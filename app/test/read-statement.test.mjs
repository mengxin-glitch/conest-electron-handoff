import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {prepareRead} from '../core/read-statement.mjs';

const query = 'SELECT value FROM record WHERE id=?';

function fixture(value) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE record(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO record VALUES(?,?)');
  insert.run(1,value);
  insert.run(2,'another');
  return db;
}

test('compiled reads rebind and observe changes after the same statement is reused', () => {
  const db=fixture('active');
  try {
    const read=prepareRead(db,query);
    assert.equal(read.get(1).value,'active');
    assert.equal(read.get(2).value,'another');
    assert.equal(prepareRead(db,query),read);
    db.prepare('UPDATE record SET value=? WHERE id=?').run('withdrawn',1);
    assert.equal(prepareRead(db,query).get(1).value,'withdrawn');
    db.prepare('DELETE FROM record WHERE id=?').run(1);
    assert.equal(read.get(1),undefined);
    assert.throws(()=>prepareRead(db,'UPDATE record SET value=?'),TypeError);
  } finally {db.close();}
});

test('statement reuse is bounded per connection and never crosses to another library', () => {
  const left=fixture('old library');
  const right=fixture('other library');
  try {
    const readLeft=prepareRead(left,query);
    const readRight=prepareRead(right,query);
    assert.notEqual(readLeft,readRight);
    assert.equal(readLeft.get(1).value,'old library');
    assert.equal(readRight.get(1).value,'other library');
    for(let i=0;i<96;i++)prepareRead(left,`SELECT ${i}`);
    assert.notEqual(prepareRead(left,query),readLeft);
    assert.equal(prepareRead(right,query),readRight);
  } finally {left.close();right.close();}
});
