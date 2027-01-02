import assert from 'node:assert/strict';
import test from 'node:test';
import { PLATFORM_RELEASE_KEY } from '../../contract/platform-manifest.ts';
import { releaseChannelFixture } from '../../tools/cli/test/fixtures/release-channel.ts';
import { loadSignedPlatformManifest } from '../src/platform-release.ts';
import { FRESH_MS, Release } from '../src/release.ts';
import { BODIES, platform } from './fixture.ts';

function memory() {
  const items: Record<string, unknown> = {};
  return {
    items,
    get: async (key: string) => (Object.hasOwn(items, key) ? { [key]: items[key] } : {}),
    set: async (more: Record<string, unknown>) => { Object.assign(items, more); },
    remove: async (key: string) => { delete items[key]; },
  };
}
const source = { logId: 'c'.repeat(64), logUrl: 'https://log.example/_tendril/log', viewName: 'channel/production' };
const cut = (cutTimeMs: number) => ({ logId: source.logId, domain: '/', viewName: source.viewName, cutTimeMs, viewRoot: '', auth: { kind: 'quorum' as const } });

test('a release is current only while the log confirms it, also after a restart', async () => {
  let now = 1_000_000, answer: () => ReturnType<typeof platform> = () => platform();
  const area = memory();
  const open = async () => {
    const release = new Release({ source, area, now: () => now, load: async () => ({ ...answer(), cut: cut(now) }) });
    await release.open();
    return release;
  };
  const release = await open();
  assert.equal(release.status.state, 'reading');
  await release.read();
  assert.equal(release.status.state, 'current');
  assert.equal((await open()).status.state, 'current');
  now += FRESH_MS + 1;
  assert.equal(release.status.state, 'reading');
  assert.equal((await open()).status.state, 'reading');
  answer = () => { throw new Error('revoked'); };
  await release.read();
  assert.deepEqual([release.status.state, release.status.reason], ['unreachable', 'revoked']);
  assert.equal(new Release({ source: null, area, load: async () => { throw new Error(); } }).status.state, 'unpinned');
});

test('what does not match is compared once more with what the log says now', async () => {
  let now = 1_000_000, version = '1.0.0', reads = 0;
  const release = new Release({ source, area: memory(), now: () => now, load: async () => { reads++; return { ...platform(BODIES, version), cut: cut(now) }; } });
  const compare = () => release.compare(({ manifest }) => manifest.version, found => found === '2.0.0');
  assert.equal((await compare())?.result, '1.0.0');
  assert.equal(reads, 1);
  version = '2.0.0';
  now += 60_000;
  assert.equal((await compare())?.result, '2.0.0');
  assert.equal(reads, 2);
});

test('the manifest comes from the pinned log, signed and final, or not at all', async () => {
  const channel = await releaseChannelFixture();
  const { bytes, sha256, manifest } = platform();
  const entry = { version: manifest.version, commitSha: manifest.sourceCommit, sha256, treeRoot: await channel.publishContent(bytes), urls: [], seq: 1, publishedAtMs: Date.now(), security: 'normal', revoked: false };
  await channel.publish({ [PLATFORM_RELEASE_KEY]: entry });
  const fetcher: typeof fetch = (input, init) => channel.fetch(input, init);
  const loaded = await loadSignedPlatformManifest(channel.source, { fetcher });
  assert.equal(loaded.sha256, sha256);
  assert.equal(loaded.manifestSource, 'release-log-cas');
  await assert.rejects(loadSignedPlatformManifest({ ...channel.source, logId: 'd'.repeat(64) }, { fetcher }), { code: 'verify_channel_unavailable' });
  await channel.publish({ [PLATFORM_RELEASE_KEY]: { ...entry, seq: 2, revoked: true } });
  await assert.rejects(loadSignedPlatformManifest(channel.source, { fetcher }), { code: 'verify_platform_revoked' });
});
