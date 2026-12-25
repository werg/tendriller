import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { BASE, imports, openLogPage, pageHost, topics } from './helpers/log-page-host.mjs';

test('a page creator pins its release source via setSource and reopening preserves it', async t => {
  const host = pageHost();
  const store = new MemoryBytesStore();
  const options = { base: BASE, store, imports, topics, privateLog: false,
    fetch: host.fetchAs('acct:owner'), syncIntervalMs: 0 };
  const releaseLogId = 'a'.repeat(64);
  const first = await openLogPage(options);
  try {
    await first.background;
    await first.app.setSource('release', { logId: releaseLogId, domain: 'release', topics: ['releases'] });
    await first.app.sync();
    const pinned = first.app.session.authority.latest().registers.sources.get('release')?.record.rule.of;
    assert.deepEqual(pinned, [releaseLogId, 'release']);
  } finally { await first.app.close(); }
  const again = await openLogPage(options);
  t.after(() => again.app.close());
  await again.background;
  await again.app.sync();
  const after = again.app.session.authority.latest().registers.sources.get('release')?.record.rule.of;
  assert.deepEqual(after, [releaseLogId, 'release']);
});
