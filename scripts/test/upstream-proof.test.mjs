import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchUpstreamDescriptor, normalizeUpstreamSpec, inspectUpstream, applyFastForwardUpgrade } from '../../session/upstream.mjs';
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

test('a Tendril page upstream fails clearly without fetching: its page log is not readable anonymously yet', async () => {
  let fetched = 0;
  const spec = normalizeUpstreamSpec({ url: 'https://source.example/', logId: 'a'.repeat(64), branch: 'main' });
  await assert.rejects(() => fetchUpstreamDescriptor(spec, { fetcher: async () => { fetched++; return json({}); } }), { code: 'UPSTREAM_TENDRIL_UNPORTED' });
  await assert.rejects(() => inspectUpstream(null, { upstream: spec, fetcher: async () => { fetched++; return json({}); } }), { code: 'UPSTREAM_TENDRIL_UNPORTED' });
  assert.equal(fetched, 0);
});

test('HTTP claims and caller-created inspection objects cannot authorize publishing', async () => {
  let downloads = 0;
  await assert.rejects(() => applyFastForwardUpgrade(null, { fastForwardEligible: true,
    upstream: normalizeUpstreamSpec({ url: 'https://source.example/', logId: 'a'.repeat(64) }),
    remote: { kind: 'tendril', verified: true, files: [] } }, { fetcher: async () => { downloads++; return json({}); } }), { code: 'UPSTREAM_VERIFICATION_REQUIRED' });
  assert.equal(downloads, 0);
  const unsigned = await inspectUpstream(null, { upstream: { kind: 'home-bundle', url: 'https://service.example/_tendril/home-bundle/manifest.json' },
    fetcher: async () => json({ format: 'tendriller-home-bundle/v1', files: [] }) });
  assert.equal(unsigned.fastForwardEligible, false);
  assert.equal(unsigned.blockedReason, 'artifact_pin_required');
});
