import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMultipleSessions } from '../../docs/tutorial/shared/helpers/multi-page.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

test('a federated SQL query finds each page log\'s one SQL topic and isolates a page without one', async t => {
  const open = async topics => {
    const host = pageLogHost();
    t.after(() => host.close());
    return pageClient(await host.open({ topics, privateLog: false }));
  };
  const withSql = await open({ db: { module: 'chronolog/sql' }, ledger: { module: 'chronolog/ledger', export: 'doubleEntryLedger' } });
  await (await withSql.write('db', 'migrate', { command: 'migrate', arguments: { statements: ['CREATE TABLE item (id TEXT PRIMARY KEY)'] } })).materialized();
  await (await withSql.write('db', 'exec', { command: 'exec', arguments: { sql: "INSERT INTO item(id) VALUES ('one')" } })).materialized();
  const withoutSql = await open({ ledger: { module: 'chronolog/ledger', export: 'doubleEntryLedger' } });

  const { results, succeeded, failed } = await queryMultipleSessions([{ page: 'stock', session: withSql }, { page: 'books', session: withoutSql }],
    { sql: 'SELECT id FROM item' });
  assert.equal(results[0].ok, true, results[0].error?.message);
  assert.equal(results[0].topic, 'db');
  assert.deepEqual(results[0].value.rows, [{ id: 'one' }]);
  assert.equal(typeof results[0].revision.digest, 'string');
  assert.equal(results[1].ok, false);
  assert.equal(results[1].error.code, 'SQL_TOPIC_NOT_FOUND');
  assert.deepEqual([succeeded, failed], [1, 1]);
});
