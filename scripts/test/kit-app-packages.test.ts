// What an app's program reads at /pkg/<name>, where a kit carries only its hash (`<name>.lib.json`, as
// Freedoom's 14 MB): the page names what its host holds, and a device fetches it when the app starts.
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { ContentAddressedStore, decodeTreeNode, MemoryBytesStore, parseCasRef, readBlobDag, readWasiProcV3Descriptor } from '@chronolog/peer-session/kernel';
import { contentInStore } from '@chronolog/peer-session/log-service';
import { appPackageHash, extractLibZip, putToolLib } from '../../docs/tutorial/shared/helpers/kit-content.ts';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import './helpers/core-from-source.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

const { prepareProcTree } = await import('../../docs/tutorial/shared/helpers/wasm-os-setup.ts');

for (const holds of [true, false]) {
  test(`a kit's app whose files the host ${holds ? 'holds is installed, and its files come from there when it starts' : 'does not have is not installed'}`, { timeout: 60_000 }, async t => {
    const kit = ownedTempDir('kit-app-packages-');
    for (const file of ['life.continuation.wasm', 'life.continuation.json']) copyFileSync(resolveWasmArtifact(file), join(kit, file));
    const zip = new Uint8Array(readFileSync(resolveWasmArtifact('life.lib.zip')));
    const hash = await appPackageHash(zip);
    assert.ok(hash);
    writeFileSync(join(kit, 'life.lib.json'), JSON.stringify({ hash }));

    const shared = new MemoryBytesStore();
    if (holds) assert.equal(await putToolLib(new ContentAddressedStore({ store: shared }), zip), hash);
    const host = new LogService({
      identity: createLogIdentity(), store: new MemoryBytesStore(),
      content: [contentInStore({ store: shared, whole: async hashes => hashes.map(h => holds && h === hash) })],
    });
    const creator = createLogIdentity();
    const genesis = await createLog(host, { creator, domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['vfs'] }] });
    const app = await LogApplicationSession.open({ genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0 });
    t.after(() => app.close());

    const { registeredApps } = await prepareProcTree(app, { apps: [{ name: 'life', kind: 'game' }], artifactsDir: kit });
    assert.deepEqual(registeredApps.map(a => a.name), holds ? ['life'] : []);
    const [life] = registeredApps;
    if (!life) return;
    const { packages } = await readWasiProcV3Descriptor(app.cas, life.descriptorRef, 'public');
    assert.deepEqual(packages, { life: `cas:sha256-${hash}` });
    assert.equal(await app.cas.getRaw(hash, 'public'), null, 'a setup stores none of it');
    await app.session.fetchContent([hash], undefined, { isPublic: true });
    const root = await app.cas.get(parseCasRef(`cas:sha256-${hash}`), 'public');
    const licence = root && decodeTreeNode(root.bytes).entries['LICENSE.txt'];
    assert.ok(licence);
    assert.deepEqual(await readBlobDag(app.cas, parseCasRef(licence)), extractLibZip(zip)['LICENSE.txt']);
  });
}
