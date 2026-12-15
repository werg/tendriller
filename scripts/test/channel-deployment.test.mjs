import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseChannelFixture } from '../../tools/cli/test/fixtures/release-channel.mjs';
import { releaseEntries, verifyDeployment } from '../release-channel.mjs';

const commit = 'a'.repeat(40);
const manifest = Buffer.from(JSON.stringify({
  format: 'tendriller-core-release', home: { treeRoot: 'cas:sha256-' + 'e'.repeat(64), manifestHash: 'f'.repeat(64) }, source_commit: commit, version: '1.0.0',
  artifacts: ['first-app', 'session', 'sea-linux-x64'].map((role, i) => ({
    role, file: role + '.tgz', sha256: String(i).repeat(64),
    url: `https://github.com/werg/tendriller/releases/download/source-${commit}/${role}.tgz`,
  })),
}));

test('the signed channel binds the exact deployment manifest, kit, pinned Chronolog and CLI together', async () => {
  const log = await releaseChannelFixture();
  const entries = releaseEntries(manifest);
  assert.deepEqual(entries.map(e => e.key).sort(), [
    'shell/chronolog-peer-session/universal', 'shell/tendril-cli/linux-x64',
    'shell/tendriller-host/manifest', 'shell/tendriller-kit/universal', 'template/home',
  ]);
  const publish = (rows, overrides = {}) => log.publish(Object.fromEntries(rows.map(e => [e.key, {
    ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1, ...overrides,
  }])));
  const verify = (bytes = manifest, stream = 'production', pin = log.source) =>
    verifyDeployment(bytes, stream, pin, { fetcher: log.fetch });
  await assert.rejects(verify(manifest, 'production', null), /pin/i);
  await assert.rejects(verify(manifest, 'production', { ...log.source, authPolicy: 'observation' }), /quorum/i);
  await publish(entries.slice(1));
  await assert.rejects(verify(), /missing/i);
  await publish(entries, { revoked: true });
  await assert.rejects(verify(), /revoked/i);
  await publish(entries);
  assert.equal((await verify()).logId, log.source.logId);
  await assert.rejects(verify(Buffer.concat([manifest, Buffer.from('\n')])), /mismatch/i);
  await assert.rejects(verify(manifest, 'staging'));
  log.tamper();
  await assert.rejects(verify());
});

test('reject an ambiguous or incomplete artifact list before signing', () => {
  const raw = JSON.parse(manifest);
  const plan = artifacts => releaseEntries(Buffer.from(JSON.stringify({ ...raw, artifacts })));
  assert.throws(() => plan(raw.artifacts.slice(1)), /missing/i);
  assert.throws(() => plan([...raw.artifacts, raw.artifacts[0]]), /duplicate/i);
  assert.throws(() => plan([{ ...raw.artifacts[0], url: 'https://other.invalid/example' }, ...raw.artifacts.slice(1)]), /url/i);
});
