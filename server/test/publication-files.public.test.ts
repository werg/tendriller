// A release prepared exactly as every publisher prepares it (`@tendriller/core/publication`,
// used by the kit's publishPage) is stored and served by the host once the page log releases it:
// one definition of a publication file's hash on both sides. A regression here broke every
// first-app deploy.
import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { bytesToHex } from '@chronolog/peer-session';
import { computeBlobDagHash } from '@chronolog/peer-session/kernel';
import {
  LogApplicationSession, MemoryBytesStore, QuickJsSandbox, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { preparePublication } from '../../session/publication.mjs';
import { servedVersion } from '../src/files';
import { create, inDO, req, type Handle } from './helpers';
import { creatorOptions } from '../../contract/log-creator.mjs';

type Prepared = Awaited<ReturnType<typeof preparePublication>>;

async function openPageLog(h: Handle) {
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { ...creatorOptions(owner, h.account!) });
  return LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
}

const uploadAssets = (h: Handle, assets: readonly { hash: string; bytes: string; type: string }[]) => req(`${h.page_url}_tendril/log/assets`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assets }),
});

/** Each asset of `release` with its file's media type, as `log/assets` takes it. */
const typedAssets = (release: Prepared) => release.assets.map((asset: { hash: string; bytes: string }) =>
  ({ ...asset, type: release.files.find((file: { hash: string }) => file.hash === asset.hash)!.type }));

const releaseFiles = (release: Prepared) => Object.fromEntries(release.files.map((f: { path: string; hash: string; size: number; type: string }) =>
  [f.path, { hash: f.hash, size: f.size, type: f.type }]));

describe('code publication files', () => {
  it('serves a release prepared by the shared publication module, chunked files included', async () => {
    const h = await create();
    const app = await openPageLog(h);
    try {
      const encoder = new TextEncoder();
      // app.js is larger than one 64 KiB CAS chunk, where a blob-DAG hash and a plain SHA-256 differ most.
      const script = encoder.encode('console.log("release");\n'.repeat(4000));
      const release = await preparePublication([
        { path: 'index.html', bytes: encoder.encode('<!doctype html><title>Shared definition</title>') },
        { path: 'app.js', bytes: script },
      ]);
      const hash = release.files.find((file: { path: string }) => file.path === 'app.js')!.hash;
      expect(hash).toBe(bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', script))));
      expect(hash).not.toBe(computeBlobDagHash(script));

      expect((await uploadAssets(h, typedAssets(release))).status).toBe(200);
      await app.publishRelease({ entry: 'index.html', files: releaseFiles(release), treeRoot: release.treeRoot });
      const version = await inDO(h.id, t => servedVersion(t, 'main'));
      const served = await req(`${h.page_url}_publications/${version}/app.js`);
      expect(served.status).toBe(200);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(script);

      // A blob-DAG hash is not a publication file hash: the host refuses the bytes under it.
      const bytes = encoder.encode('<!doctype html>x');
      const refused = await uploadAssets(h, [{ hash: computeBlobDagHash(bytes), bytes: btoa(String.fromCharCode(...bytes)), type: 'text/html' }]);
      expect(refused.status).toBe(400);
    } finally { await app.close(); }
  });

  it('stores a release larger than one request in several asset uploads', async () => {
    const h = await create();
    const app = await openPageLog(h);
    try {
      // Five incompressible 3 MiB assets: 15 MiB, more than one 8 MiB request carries.
      const random = (n: number) => { const out = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536))); return out; };
      const assets = Array.from({ length: 5 }, (_, i) => ({ path: `media/${i}.bin`, bytes: random(3 * 1024 * 1024) }));
      const release = await preparePublication([{ path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><title>Large</title>') }, ...assets]);
      const typed = typedAssets(release);
      expect((await uploadAssets(h, typed)).status).toBe(413);
      for (const asset of typed) expect((await uploadAssets(h, [asset])).status).toBe(200);
      await app.publishRelease({ entry: 'index.html', files: releaseFiles(release), treeRoot: release.treeRoot });
      const version = await inDO(h.id, t => servedVersion(t, 'main'));
      const served = await req(`${h.page_url}_publications/${version}/media/4.bin`);
      expect(served.status).toBe(200);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(assets[4]!.bytes);
    } finally { await app.close(); }
  }, 120_000);
});
