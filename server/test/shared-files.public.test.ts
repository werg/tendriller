// The host's one copy of each publication file (server/src/shared-files.ts): a second page that
// publishes a file the host holds for another page sends none of it, serves it, and keeps its own
// reference; the copy outlives every page but the last that refers to it.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, QuickJsSandbox, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { preparePublication } from '../../session/publication.mjs';
import { deleteUnreferencedContent, servedVersion, storeContent } from '../src/files';
import { releasePageFiles, sharedFileKey, sweepSharedFiles, takeSharedFile } from '../src/shared-files';
import { create, inDO, req, type Handle } from './helpers';

type Prepared = Awaited<ReturnType<typeof preparePublication>>;

async function openPageLog(h: Handle) {
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity({ accountId: h.account! });
  const genesis = await createLog(host, { creator: owner });
  return LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
}

const assets = async (h: Handle, body: unknown) => {
  const response = await req(`${h.page_url}_tendril/log/assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ missing?: string[]; stored?: number }>;
};
const typedAssets = (release: Prepared) => release.assets.map((asset: { hash: string; bytes: string }) =>
  ({ ...asset, type: release.files.find((file: { hash: string }) => file.hash === asset.hash)!.type }));
const releaseFiles = (release: Prepared) => Object.fromEntries(release.files.map((f: { path: string; hash: string; size: number; type: string }) =>
  [f.path, { hash: f.hash, size: f.size, type: f.type }]));
const refs = async (hash: string) => (await env.ACCOUNTS.prepare('SELECT page_id FROM shared_file_refs WHERE hash = ? ORDER BY page_id').bind(hash).all<{ page_id: string }>())
  .results.map(row => row.page_id);
const sharedState = async (hash: string) => (await env.ACCOUNTS.prepare('SELECT state FROM shared_files WHERE hash = ?').bind(hash).first<{ state: string }>())?.state ?? null;
const unique = (label: string) => new TextEncoder().encode(`${label} ${crypto.randomUUID()}\n`.repeat(2000));
const bytesOf = (bytes: Uint8Array) => bytes.slice().buffer as ArrayBuffer;

describe('shared publication files', () => {
  it('a second page publishing the same files sends none of them, serves them and holds its own reference', async () => {
    const [first, second] = [await create(), await create()];
    const media = unique('media');
    const release = await preparePublication([
      { path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><title>Shared</title><script src="media.js"></script>') },
      { path: 'media.js', bytes: media },
    ]);
    const hashes = release.assets.map((a: { hash: string }) => a.hash);
    const mediaHash = release.files.find((f: { path: string }) => f.path === 'media.js')!.hash;

    // The first page lacks every file and sends them; the host keeps one copy
    expect((await assets(first, { have: hashes })).missing!.sort()).toEqual([...hashes].sort());
    expect((await assets(first, { assets: typedAssets(release) })).stored).toBe(hashes.length);
    expect(await env.FILES.head(sharedFileKey(mediaHash))).not.toBeNull();
    expect(await env.FILES.head(`t/${first.id}/files/${mediaHash}`)).toBeNull();

    // The second page's probe takes them: nothing is missing, so nothing is sent
    expect((await assets(second, { have: hashes })).missing).toEqual([]);
    expect(await refs(mediaHash)).toEqual([first.id, second.id].sort());
    // Its own reference, counted against its own storage as an upload is
    const row = await inDO(second.id, t => t.db.one<{ size: number; status: string }>('SELECT size, status FROM stored_files WHERE hash = ?', mediaHash));
    expect(row).toEqual({ size: media.byteLength, status: 'ready' });

    const app = await openPageLog(second);
    try {
      await app.publishRelease({ entry: 'index.html', files: releaseFiles(release), treeRoot: release.treeRoot });
      const version = await inDO(second.id, t => servedVersion(t, 'main'));
      const served = await req(`${second.page_url}_publications/${version}/media.js`);
      expect(served.status).toBe(200);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(media);
    } finally { await app.close(); }
  }, 120_000);

  it('keeps the copy while any page refers to it and deletes it with the last reference', async () => {
    const [first, second, third] = [await create(), await create(), await create()];
    const bytes = unique('kept');
    const { hash } = await inDO(first.id, t => storeContent(t, bytesOf(bytes), 'text/plain'));
    expect((await assets(second, { have: [hash] })).missing).toEqual([]);
    expect((await assets(third, { have: [hash] })).missing).toEqual([]);
    expect(await refs(hash)).toEqual([first.id, second.id, third.id].sort());

    // The first page lets go (nothing of it is published): the others still read the copy
    expect(await inDO(first.id, t => deleteUnreferencedContent(t, hash))).toBe(bytes.byteLength);
    expect(await refs(hash)).toEqual([second.id, third.id].sort());
    expect(await env.FILES.head(sharedFileKey(hash))).not.toBeNull();
    // A deleted page lets go of all its files
    await releasePageFiles(env, third.id);
    expect(await refs(hash)).toEqual([second.id]);
    expect(await env.FILES.head(sharedFileKey(hash))).not.toBeNull();

    // The last page lets go: the copy and its row are deleted, and a later probe asks for the bytes again
    await inDO(second.id, t => deleteUnreferencedContent(t, hash));
    expect(await refs(hash)).toEqual([]);
    expect(await sharedState(hash)).toBeNull();
    expect(await env.FILES.head(sharedFileKey(hash))).toBeNull();
    expect((await assets(first, { have: [hash] })).missing).toEqual([hash]);
  });

  it('takes no reference to a copy being deleted, and the sweep finishes a deletion that stopped', async () => {
    const [first, second] = [await create(), await create()];
    const { hash } = await inDO(first.id, t => storeContent(t, bytesOf(unique('deleting')), 'text/plain'));
    // As a page that let go last and stopped between marking the copy and deleting its bytes
    await env.ACCOUNTS.prepare('DELETE FROM shared_file_refs WHERE hash = ?').bind(hash).run();
    await env.ACCOUNTS.prepare(`UPDATE shared_files SET state = 'deleting' WHERE hash = ?`).bind(hash).run();
    expect((await assets(second, { have: [hash] })).missing).toEqual([hash]);
    expect(await refs(hash)).toEqual([]);
    expect(await inDO(second.id, t => t.db.one('SELECT 1 AS x FROM stored_files WHERE hash = ?', hash))).toBeNull();
    // Taken between the probe's lookup and its reference, or by an upload: not taken, or asked again later
    const file = { hash, size: (await env.FILES.head(sharedFileKey(hash)))!.size, riskScore: 0 };
    expect(await takeSharedFile(env, second.id, file, { onlyHeld: true })).toBe('absent');
    expect(await takeSharedFile(env, second.id, file)).toBe('busy');
    expect(await refs(hash)).toEqual([]);

    // Within its grace the sweep leaves it; after, it deletes the bytes and the row
    expect((await sweepSharedFiles(env)).deleted).toBe(0);
    await sweepSharedFiles(env, { now: Date.now() + 2 * 60 * 60_000 });
    expect(await sharedState(hash)).toBeNull();
    expect(await env.FILES.head(sharedFileKey(hash))).toBeNull();
  });

  it('reads a file a page stored under its own key before files were shared', async () => {
    const h = await create();
    const bytes = unique('legacy');
    const { hash } = await inDO(h.id, t => storeContent(t, bytesOf(bytes), 'text/plain'));
    // Move the copy where a page kept it before
    await env.FILES.put(`t/${h.id}/files/${hash}`, bytes);
    await env.FILES.delete(sharedFileKey(hash));
    const { storedFileObject } = await import('../src/shared-files');
    expect(new Uint8Array(await (await storedFileObject(env, h.id, hash))!.arrayBuffer())).toEqual(bytes);
    // Letting go deletes the page's own copy too
    await inDO(h.id, t => deleteUnreferencedContent(t, hash));
    expect(await env.FILES.head(`t/${h.id}/files/${hash}`)).toBeNull();
  });
});
