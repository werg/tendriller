import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { BASE, imports, openLogPage, pageHost, topics } from './helpers/log-page-host.mjs';

test('a page creator pins its release source at genesis and reopening cannot redirect the track', async t => {
  const host = pageHost();
  const options = { base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false,
    fetch: host.fetchAs('acct:owner'), syncIntervalMs: 0 };
  const track = { sourceLogId: 'a'.repeat(64), keys: ['std/notes'] };
  const first = await openLogPage({ ...options, track });
  try {
    await first.background;
    const rule = first.app.session.authority.latest().registers.tracks?.get('main')?.rule;
    assert.equal(rule?.sourceLogId, track.sourceLogId);
    assert.deepEqual(rule.keys, track.keys);
    assert.equal(rule.authPolicy, 'quorum');
    await first.app.sync();
  } finally { await first.app.close(); }
  const again = await openLogPage({ ...options, track: { ...track, sourceLogId: 'b'.repeat(64) } });
  t.after(() => again.app.close());
  await again.background;
  assert.equal(again.app.session.authority.latest().registers.tracks.get('main').rule.sourceLogId, track.sourceLogId);
});
