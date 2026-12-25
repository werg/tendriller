import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeUpstreamSpec, inspectUpstream, applyFastForwardUpgrade, createUpstreamWatcher } from '../../session/upstream.mjs';
import { fake } from './helpers/fake.mjs';
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

test('HTTP claims and caller-created inspection objects cannot authorize publishing', async () => {
  let downloads = 0;
  await assert.rejects(() => applyFastForwardUpgrade(null, fake({ fastForwardEligible: true,
    upstream: normalizeUpstreamSpec({ url: 'https://source.example/', logId: 'a'.repeat(64) }),
    remote: fake({ kind: 'tendril', verified: true, files: [] }) }), { fetcher: async () => { downloads++; return json({}); } }), { code: 'UPSTREAM_VERIFICATION_REQUIRED' });
  assert.equal(downloads, 0);
  const unsigned = await inspectUpstream(null, { upstream: { kind: 'home-bundle', url: 'https://service.example/_tendril/home-bundle/manifest.json' },
    fetcher: async () => json({ format: 'tendriller-home-bundle/v1', files: [] }) });
  assert.equal(unsigned.fastForwardEligible, false);
  assert.equal(unsigned.blockedReason, 'artifact_pin_required');
});

test('template inspection uses the pinned release log before accepting a new Home manifest', async () => {
  const { LogApplicationSession, LogService, ContentAddressedStore, MemoryBytesStore, createLog, createLogIdentity, createLogServiceHandler } = await import('@chronolog/peer-session/log-service');
  const { casRef } = await import('@chronolog/peer-session');
  const { publicationFileHash, preparePublication } = await import('../../session/publication.mjs');
  const { prepareTendrillerSdkPackage } = await import('../../session/sandbox-build.mjs');
  const owner = createLogIdentity(), svcId = createLogIdentity();
  const service = new LogService({ identity: svcId, origins: () => true, store: new MemoryBytesStore() });
  const genesis = await createLog(service, {
    creator: owner,
    finality: { signers: { keys: [svcId.id] }, quorum: 1, intervalMs: 0 },
    domains: [{ domain: 'release', isDefaultDomain: true, topics: ['releases'] }],
    grants: [{ subject: '@anyone', role: 'reader', target: 'page' }],
  });
  const asset = new TextEncoder().encode('<p>Home</p>');
  const { treeRoot } = await preparePublication([{ path: 'index.html', bytes: asset, type: 'text/html' }]);
  const publisher = await LogApplicationSession.open({ genesis, host: service, identity: owner, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  const baseUrl = '/_tendril/runtime/test-release/sdk';
  const sdk = await prepareTendrillerSdkPackage(publisher.cas, {
    baseUrl, imports: { example: baseUrl + '/example.mjs' }, extraFiles: { 'example.mjs': 'export default 42;' },
  });
  const sdkHash = sdk.ref.slice('cas:sha256-'.length);
  await publisher.session.publishContent([sdkHash]);
  const modHash = await publisher.cas.put(new TextEncoder().encode(`export const releaseChannel = {
    reduce(s, tx) {
      const cur = s && typeof s === 'object' ? s : { streams: {} };
      const stream = tx.payload.stream || 'channel/production';
      const map = { ...(cur.streams[stream] || {}) };
      for (const e of JSON.parse(tx.payload.entriesJson)) map[e.key] = e;
      return { ok: true, state: { streams: { ...cur.streams, [stream]: map } } };
    },
    query(s, req) {
      const map = (s && s.streams && s.streams[req && req.stream]) || {};
      const restore = v => JSON.parse(JSON.stringify(v).replaceAll('__cas_ref__:', 'cas:sha256-'));
      return { stream: req && req.stream, entries: Object.keys(map).sort().map(k => [k, restore(map[k])]) };
    },
  };`), [], 'public');
  await publisher.session.publishContent([modHash]);
  const bound = await publisher.session.bindTopic({ domain: 'release', topic: 'releases', module: casRef(modHash), exportName: 'releaseChannel' });
  assert.equal(bound.ok, true);
  const manifest = JSON.stringify({ format: 'tendriller-home-bundle/v1', entry: 'index.html', files: [
    { path: 'index.html', sha256: await publicationFileHash(asset), type: 'text/html', size: asset.length },
  ] });
  const manifestHash = await publicationFileHash(new TextEncoder().encode(manifest));
  const now = Date.now();
  const entries = [
    { key: 'template/home', version: '2.0.0', seq: 2, manifestHash, treeRoot, publishedAtMs: now, security: 'normal', revoked: false },
    { key: 'pkg/tendriller-sdk', version: '2.0.0', seq: 2, pkgRef: sdk.ref, libRoot: sdk.libRoot, publishedAtMs: now, security: 'normal', revoked: false },
  ];
  const op = await publisher.submit({
    updates: [{ topic: 'releases', command: 'stage', input: { action: 'stage', stream: 'channel/production', entriesJson: JSON.stringify(entries).replaceAll('cas:sha256-', '__cas_ref__:') } }],
    content: [],
  });
  await op.materialized();
  await publisher.sync();
  await service.vote(genesis.logId);
  await publisher.close();
  const handle = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/log' });
  const url = 'https://service.example/_tendril/home-bundle/manifest.json';
  const upstream = { kind: 'home-bundle', url, releaseChannel: { logId: genesis.logId, logUrl: 'https://channel.example/log' } };
  let manifestReads = 0;
  let changed = false;
  let hostServes = null;
  const fetcher = async (input, init) => {
    if (String(input) === url) { manifestReads++; return new Response(hostServes ?? (changed ? manifest + ' ' : manifest)); }
    if (String(input) === new URL('./index.html', url).href) return new Response(asset);
    return await handle(new Request(input, init)) ?? new Response(null, { status: 404 });
  };
  const inspection = await inspectUpstream(null, { upstream, fetcher });
  assert.equal(inspection.status, 'fast-forward');
  assert.equal(inspection.remote.revision, 2);
  assert.equal(inspection.remote.version, '2.0.0');
  assert.equal(inspection.remote.treeRoot, treeRoot);
  const applied = await applyFastForwardUpgrade(fake({}), inspection, { fetcher, publishPublicRelease: async () => ({ revision: 3 }) });
  assert.equal(applied.treeRoot, treeRoot);
  const replicaCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const replicaSdk = await prepareTendrillerSdkPackage(replicaCas, { fetcher, releaseChannel: upstream.releaseChannel });
  assert.equal(replicaSdk.ref, sdk.ref);
  assert.deepEqual(replicaSdk.importmap.integrity, sdk.importmap.integrity);
  assert.equal(manifestReads, 1);
  changed = true;
  await assert.rejects(inspectUpstream(null, { upstream, fetcher }), { code: 'UPSTREAM_MANIFEST_HASH_MISMATCH' });
  await assert.rejects(inspectUpstream(null, {
    upstream: { ...upstream, releaseChannel: { ...upstream.releaseChannel, logId: 'f'.repeat(64) } }, fetcher,
  }), { code: 'RELEASE_CHANNEL_UNAVAILABLE' });
  assert.equal(manifestReads, 2, 'a substituted log identity never authorizes a manifest fetch');
  // A host manifest that fails the signed pin is no evidence: a host serving this page's own build
  // ahead of the channel leaves it current but never verified, with the signed entry beside it
  const localBundle = 'b'.repeat(64);
  hostServes = JSON.stringify({ format: 'tendriller-home-bundle/v1', bundleHash: localBundle, sourceCommit: 'c'.repeat(40), files: [] });
  const ahead = await inspectUpstream(null, { upstream: { ...upstream, bundleHash: localBundle, sourceCommit: 'c'.repeat(40) }, fetcher });
  assert.equal(ahead.status, 'up-to-date');
  assert.equal(ahead.verified, false);
  assert.equal(ahead.remote, null);
  assert.equal(ahead.awaitingSignedRelease, true);
  assert.equal(ahead.signedRelease.revision, 2);
  // ...but it never hides a newer signed release: one past the page's base revision stays an update
  const behind = await inspectUpstream(null, { upstream: { ...upstream, bundleHash: localBundle, baseReleaseRev: 1 }, fetcher });
  assert.equal(behind.status, 'blocked');
  assert.equal(behind.blockedReason, 'release_not_served');
  assert.equal(behind.remote.revision, 2);
  assert.equal(behind.fastForwardEligible, false);
  // A manifest that is neither the signed release nor this page's build stays an error
  await assert.rejects(inspectUpstream(null, { upstream: { ...upstream, bundleHash: 'd'.repeat(64) }, fetcher }),
    { code: 'UPSTREAM_MANIFEST_HASH_MISMATCH' });
  const onSigned = await inspectUpstream(null, { upstream: { ...upstream, baseTreeRoot: treeRoot }, fetcher });
  assert.equal(onSigned.status, 'up-to-date');
  assert.equal(onSigned.remote.treeRoot, treeRoot);
  assert.equal(onSigned.remote.revision, 2);

  // A Home that names no release log takes its service's with the first update its owner accepts
  changed = false; hostServes = null;
  const { releaseChannel, ...unnamed } = upstream;
  const home = { params: { upstream: /** @type {{ kind: string, url: string, releaseChannel?: typeof releaseChannel }} */ (unnamed) } };
  let asked = 0, answer = async () => json({ releaseChannel: null });
  const origin = async (input, init) => {
    if (String(input) !== 'https://service.example/api/release-channel') return fetcher(input, init);
    asked++; return answer();
  };
  const offered = async () => {
    let state = null;
    const watcher = createUpstreamWatcher(null, { configuration: home, paranoid: true, fetcher: origin, onState: next => { state = next; } });
    await watcher.checkNow(); watcher.stop();
    return state.phase;
  };
  for (const none of [answer, async () => { throw new TypeError('fetch failed'); }, async () => new Response('gone', { status: 404 }),
    async () => new Response('<p>Not JSON</p>'), async () => json(null), async () => json({ releaseChannel: { logId: 'short', logUrl: 'nowhere' } })]) {
    answer = none;
    assert.equal(await offered(), 'current', 'without a release log nothing is offered, and nothing fails');
  }
  answer = async () => json({ releaseChannel });
  assert.equal(await offered(), 'update-available', 'the next check asks again');
  const written = [];
  /** @type {import('../../session/upstream-types.d.mts').PublishPublicRelease} */
  const publishPublicRelease = async arg => {
    if (!('prepared' in arg)) throw new Error('expected prepared release');
    const { prepared } = arg;
    const { hash } = prepared.files.find(file => file.path === 'configuration.json');
    written.push(JSON.parse(atob(prepared.assets.find(asset => asset.hash === hash).bytes)));
    return { revision: 4 };
  };
  const first = await inspectUpstream(null, { configuration: home, fetcher: origin });
  assert.equal(first.status, 'fast-forward');
  assert.equal(first.adoptsReleaseChannel, true);
  assert.equal(first.upstream.releaseChannel.logId, genesis.logId);
  assert.deepEqual([written.length, home.params.upstream.releaseChannel], [0, undefined], 'a declined offer writes nothing');
  await assert.rejects(applyFastForwardUpgrade(fake({}), first, { fetcher: origin, configuration: home,
    publishPublicRelease: async () => { throw Object.assign(new Error('refused by the page log'), { code: 'publish_refused' }); } }), { code: 'publish_refused' });
  await applyFastForwardUpgrade(fake({}), first, { fetcher: origin, configuration: home, publishPublicRelease });
  assert.equal(written.length, 1, 'the update and the release log are one release');
  assert.equal(written[0].params.upstream.releaseChannel.logId, genesis.logId);
  // From then on it never asks again, whatever the service names
  answer = async () => json({ releaseChannel: { ...releaseChannel, logId: 'f'.repeat(64) } }); asked = 0;
  const later = await inspectUpstream(null, { configuration: written[0], fetcher: origin });
  assert.equal(later.upstream.releaseChannel.logId, genesis.logId);
  assert.deepEqual([asked, later.adoptsReleaseChannel], [0, undefined]);
});

test('the SDK package commits to its actual module bytes and rejects mismatched pins', async () => {
  const { ContentAddressedStore, MemoryBytesStore, parseCasRef, decodePackageNode, decodeTreeNode, readBlobDag } = await import('@chronolog/peer-session/kernel');
  const { prepareTendrillerSdkPackage } = await import('../../session/sandbox-build.mjs');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const baseUrl = '/_tendril/runtime/test-release/sdk';
  const moduleUrl = baseUrl + '/example.mjs';
  const imports = { example: moduleUrl };
  const extraFiles = { 'example.mjs': 'export default 42;' };
  const pinned = await prepareTendrillerSdkPackage(cas, { baseUrl, imports, extraFiles });
  const pkg = decodePackageNode((await cas.get(parseCasRef(pinned.ref), 'public')).bytes);
  const lib = decodeTreeNode((await cas.get(parseCasRef(pkg.tool.libRoot), 'public')).bytes);
  const map = JSON.parse(new TextDecoder().decode(await readBlobDag(cas, parseCasRef(lib.entries['importmap.json']), 'public')));
  assert.equal(map.sdkTreeRoot, pinned.sdkTreeRoot);
  assert.match(map.integrity[moduleUrl], /^sha256-[A-Za-z0-9+/]{43}=$/u);
  const files = await cas.collectSubgraph([parseCasRef(pinned.ref)], { allowedPartition: 'public' });
  assert.ok(files.some(node => node.hash === parseCasRef(pinned.manifestRef)), 'the installed package carries the manifest');
  await assert.rejects(prepareTendrillerSdkPackage(cas, {
    baseUrl, imports, extraFiles, integrity: { [moduleUrl]: 'sha256-incorrect' },
  }), { code: 'SDK_INTEGRITY_MISMATCH' });
  await assert.rejects(prepareTendrillerSdkPackage(cas, {
    baseUrl, imports, extraFiles, sdkTreeRoot: 'cas:sha256-' + '0'.repeat(64),
  }), { code: 'SDK_TREE_MISMATCH' });
});
