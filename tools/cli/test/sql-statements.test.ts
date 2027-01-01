import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sqlStatements } from '../lib/sql-statements.ts';

test('a migration file splits at the ends of its statements only', () => {
  assert.deepEqual(sqlStatements('CREATE TABLE a (x);\nCREATE TABLE b (y); DROP TABLE c\n'), ['CREATE TABLE a (x)', 'CREATE TABLE b (y)', 'DROP TABLE c']);
  assert.deepEqual(sqlStatements("INSERT INTO a VALUES ('one;\ntwo', 'it''s;');\n-- no; statement\n/* nor; this */"), ["INSERT INTO a VALUES ('one;\ntwo', 'it''s;')"]);
  assert.deepEqual(sqlStatements(' ;;\n-- only a comment\n'), []);
  const trigger = `CREATE TRIGGER t AFTER INSERT ON a BEGIN
  UPDATE a SET x = CASE WHEN x > 1 THEN 1 ELSE 0 END;
  DELETE FROM b;
END`;
  assert.deepEqual(sqlStatements(`${trigger};\nCREATE INDEX i ON a (x);`), [trigger, 'CREATE INDEX i ON a (x)']);
  assert.equal(sqlStatements(`-- first\nCREATE TEMP TRIGGER u AFTER INSERT ON a BEGIN DELETE FROM b; END;`).length, 1);
});
