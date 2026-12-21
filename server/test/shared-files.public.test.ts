// The host's one copy of each publication file (server/src/shared-files.ts): a second page of the
// same account that publishes a file the host holds sends none of it, serves it, and keeps its own
// reference; the copy outlives every page but the last that refers to it. A page of another
// account learns nothing of a private page's files: it is asked for the bytes as if the host held
// none, and its upload does the same work either way; only openly published files are shared unsent.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, QuickJsSandbox, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { createAuthorityFact } from '@chronolog/peer-session';
import { preparePublication } from '../../session/publication.mjs';
import { deleteUnreferencedContent, servedVersion, storeContent, storeContents } from '../src/files';
import { accountPrincipal, adoptableSharedFiles, releasePageFiles, sharedFileKey, storedFileImmutable, storedFileObject, sweepSharedFiles, takeHeldSharedFiles, takeSharedFiles } from '../src/shared-files';
import { api, create, createPage, inDO, req, type Handle } from './helpers';
import { creatorOptions } from '../../contract/log-creator.mjs';

type Prepared = Awaited<ReturnType<typeof preparePublication>>;

/** The page's log, opened by its owner; `open`: anyone may read the page. */
async function openPageLog(h: Handle, { open = false } = {}) {
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { ...creatorOptions(owner, h.account!) });
  if (open) expect(await host.submitAuthorityFact(genesis.logId, createAuthorityFact({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(),
    assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }] }))).toMatchObject({ ok: true });
  return LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
}

const assets = async (h: Handle, body: unknown) => {
  const response = await req(`${h.page_url}_tendril/log/assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ missing?: string[]; stored?: number }>;
};
/** `log/assets` through the page's agent API (an agent its account claimed). */
const agentAssets = async (h: Handle, body: unknown) => {
  const response = await api(h, 'POST', 'log/assets', body);
  expect(response.status).toBe(200);
  return response.json() as Promise<{ missing?: string[]; stored?: number }>;
};
/** A second page of `h`'s account, created by its claimed agent. */
const sibling = (h: Handle) => createPage({ token: h.token, agent: h.agent });
const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
const sha = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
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
  it('a second page of the same account publishing the same files sends none of them, serves them and holds its own reference', async () => {
    const second = await create();
    const first = await sibling(second);
    const media = unique('media');
    const release = await preparePublication([
      { path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><title>Shared</title><script src="media.js"></script>') },
      { path: 'media.js', bytes: media },
    ]);
    const hashes = release.assets.map((a: { hash: string }) => a.hash);
    const mediaHash = release.files.find((f: { path: string }) => f.path === 'media.js')!.hash;

    // The first page (through the account's agent) lacks every file and sends them; the host keeps one copy
    expect((await agentAssets(first, { have: hashes })).missing!.sort()).toEqual([...hashes].sort());
    expect((await agentAssets(first, { assets: typedAssets(release) })).stored).toBe(hashes.length);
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
    await inDO(second.id, t => storeContent(t, bytesOf(bytes), 'text/plain'));
    await inDO(third.id, t => storeContent(t, bytesOf(bytes), 'text/plain'));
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
    // (public, so that only its deletion keeps another page from taking it unsent)
    await env.ACCOUNTS.prepare(`UPDATE shared_files SET state = 'deleting', public = 1 WHERE hash = ?`).bind(hash).run();
    expect((await assets(second, { have: [hash] })).missing).toEqual([hash]);
    expect(await refs(hash)).toEqual([]);
    expect(await inDO(second.id, t => t.db.one('SELECT 1 AS x FROM stored_files WHERE hash = ?', hash))).toBeNull();
    // Taken between the probe's lookup and its reference, or by an upload: not taken, or asked again later
    const file = { hash, size: (await env.FILES.head(sharedFileKey(hash)))!.size, riskScore: 0 };
    expect((await takeHeldSharedFiles(env, second.id, [file], null)).states.get(hash)).toBe('absent');
    expect((await takeSharedFiles(env, second.id, [file])).states.get(hash)).toBe('busy');
    expect(await refs(hash)).toEqual([]);

    // Within its grace the sweep leaves it; after, it deletes the bytes and the row
    expect((await sweepSharedFiles(env)).deleted).toBe(0);
    await sweepSharedFiles(env, { now: Date.now() + 2 * 60 * 60_000 });
    expect(await sharedState(hash)).toBeNull();
    expect(await env.FILES.head(sharedFileKey(hash))).toBeNull();
  });

  it('a probe takes every held file together: each referenced and ready, its bytes reserved once; one being deleted is sent', async () => {
    const [first, second, third] = [await create(), await create(), await create()];
    const stored = await Promise.all(['a', 'b', 'c', 'gone'].map(label => inDO(first.id, t => storeContent(t, bytesOf(unique(`held ${label}`)), 'text/plain'))));
    const hashes = stored.map(file => file.hash);
    await env.ACCOUNTS.prepare(`UPDATE shared_files SET public = 1 WHERE hash IN (?, ?, ?, ?)`).bind(...hashes).run();
    // Public while a publicly readable page holds them
    await env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers = 1 WHERE id = ?').bind(first.id).run();
    // The last is being deleted: between the probe's lookup and its reference, or before both
    await env.ACCOUNTS.prepare('DELETE FROM shared_file_refs WHERE hash = ?').bind(hashes[3]).run();
    await env.ACCOUNTS.prepare(`UPDATE shared_files SET state = 'deleting' WHERE hash = ?`).bind(hashes[3]).run();
    const reserved = async (id: string) => (await env.ACCOUNTS.prepare('SELECT reserved FROM tendrils WHERE id = ?').bind(id).first<{ reserved: number }>())!.reserved;
    const before = await reserved(second.id);

    expect((await assets(second, { have: hashes })).missing).toEqual([hashes[3]]);
    for (const hash of hashes.slice(0, 3)) expect(await refs(hash)).toEqual([first.id, second.id].sort());
    expect(await refs(hashes[3]!)).toEqual([]);
    const rows = await inDO(second.id, t => t.db.all<{ hash: string; size: number; status: string }>('SELECT hash, size, status FROM stored_files ORDER BY hash'));
    expect(rows).toEqual(stored.slice(0, 3).map(file => ({ hash: file.hash, size: file.size, status: 'ready' })).sort((a, b) => a.hash.localeCompare(b.hash)));
    expect(await reserved(second.id) - before).toBe(stored.slice(0, 3).reduce((sum, file) => sum + file.size, 0));
    // Asked again: held, so nothing is taken twice or reserved again
    expect((await assets(second, { have: hashes.slice(0, 3) })).missing).toEqual([]);
    expect(await reserved(second.id) - before).toBe(stored.slice(0, 3).reduce((sum, file) => sum + file.size, 0));

    // In one batch: a copy of another size is let go of, one being deleted is absent
    const taken = await takeHeldSharedFiles(env, third.id, [
      { hash: hashes[0]!, size: stored[0]!.size, riskScore: 0 },
      { hash: hashes[1]!, size: stored[1]!.size + 1, riskScore: 0 },
      { hash: hashes[3]!, size: stored[3]!.size, riskScore: 0 },
    ], null);
    expect(taken).toEqual({ states: new Map([[hashes[0], 'ready'], [hashes[3], 'absent']]), mismatched: [hashes[1]] });
    expect(await refs(hashes[0]!)).toEqual([first.id, second.id, third.id].sort());
    expect(await refs(hashes[1]!)).toEqual([first.id, second.id].sort());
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

  it('a page of another account learns nothing of a private page\'s file: it is asked for the bytes either way, and its upload does the same work', async () => {
    const owner = await create(), other = await create();
    const ownerSibling = await sibling(owner);
    const secret = unique('private'), absent = unique('never stored');
    const [secretHash, absentHash] = [await sha(secret), await sha(absent)];
    await inDO(owner.id, t => storeContent(t, bytesOf(secret), 'text/plain', { principal: `acct:${owner.account}` }));

    // Held for another account's private page, or not held at all: the same answer, and no reference
    expect((await assets(other, { have: [secretHash, absentHash] })).missing!.sort()).toEqual([secretHash, absentHash].sort());
    expect(await refs(secretHash)).toEqual([owner.id]);
    expect(await inDO(other.id, t => t.db.one('SELECT 1 AS x FROM stored_files WHERE hash = ?', secretHash))).toBeNull();
    // The owner's own account takes it unsent
    expect((await agentAssets(ownerSibling, { have: [secretHash] })).missing).toEqual([]);

    // The other page sends the bytes; the host writes them as it would a file it lacked, and keeps one copy
    const before = (await env.FILES.head(sharedFileKey(secretHash)))!.uploaded.getTime();
    await new Promise(resolve => setTimeout(resolve, 5));
    expect((await assets(other, { assets: [{ hash: secretHash, bytes: base64(secret), type: 'text/plain' }] })).stored).toBe(1);
    expect((await env.FILES.head(sharedFileKey(secretHash)))!.uploaded.getTime()).toBeGreaterThan(before);
    expect(await env.FILES.head(`t/${other.id}/files/${secretHash}`)).toBeNull();
    expect(await refs(secretHash)).toEqual([owner.id, ownerSibling.id, other.id].sort());
    expect(new Uint8Array(await (await storedFileObject(env, other.id, secretHash))!.arrayBuffer())).toEqual(secret);

    // A reference that is gone is no way to ask: once the owner's pages let go, the copy the other
    // page keeps is not the owner's to take unsent
    await inDO(owner.id, t => deleteUnreferencedContent(t, secretHash));
    await inDO(ownerSibling.id, t => deleteUnreferencedContent(t, secretHash));
    expect(await refs(secretHash)).toEqual([other.id]);
    expect((await assets(owner, { have: [secretHash] })).missing).toEqual([secretHash]);
    expect((await takeHeldSharedFiles(env, owner.id, [{ hash: secretHash, size: secret.byteLength, riskScore: 0 }], `acct:${owner.account}`)).states.get(secretHash)).toBe('absent');
    expect(await refs(secretHash)).toEqual([other.id]);
  });

  it('a file an open page released is taken unsent by any page; one it only uploaded is not', async () => {
    const open = await create(), other = await create();
    const released = unique('released'), unreleased = unique('uploaded ahead');
    const release = await preparePublication([
      { path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><title>Open</title>') },
      { path: 'media.js', bytes: released },
    ]);
    const mediaHash = release.files.find((f: { path: string }) => f.path === 'media.js')!.hash;
    const unreleasedHash = await sha(unreleased);
    expect((await assets(open, { assets: [...typedAssets(release), { hash: unreleasedHash, bytes: base64(unreleased), type: 'text/plain' }] })).stored).toBe(3);
    // Uploaded, not yet released: private still
    expect((await assets(other, { have: [mediaHash, unreleasedHash] })).missing!.sort()).toEqual([mediaHash, unreleasedHash].sort());

    const app = await openPageLog(open, { open: true });
    try {
      await app.publishRelease({ entry: 'index.html', files: releaseFiles(release), treeRoot: release.treeRoot });
      const version = await inDO(open.id, t => servedVersion(t, 'main'));
      expect((await req(`${open.page_url}_publications/${version}/media.js`)).status).toBe(200);
    } finally { await app.close(); }
    // Released openly: public; the file it only uploaded is not
    expect((await assets(other, { have: [mediaHash, unreleasedHash] })).missing).toEqual([unreleasedHash]);
    expect(await refs(mediaHash)).toEqual([open.id, other.id].sort());
  }, 120_000);

  it('a public file stops lending its bytes once no public page holds it, its page is taken down, or screening flags it', async () => {
    const [source, taker] = [await create(), await create()];
    const stored = await Promise.all(['private', 'held', 'flagged', 'kept'].map(label => inDO(source.id, t => storeContent(t, bytesOf(unique(`public ${label}`)), 'text/plain', { principal: accountPrincipal(source.account!) }))));
    const [madePrivate, takenDown, flagged, kept] = stored.map(file => file.hash) as [string, string, string, string];
    await env.ACCOUNTS.prepare(`UPDATE shared_files SET public = 1 WHERE hash IN (?, ?, ?, ?)`).bind(madePrivate, takenDown, flagged, kept).run();
    await env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers = 1 WHERE id = ?').bind(source.id).run();
    // While the page is public, every one is taken unsent
    expect((await adoptableSharedFiles(env, [madePrivate, takenDown, flagged, kept], null)).size).toBe(4);
    // Screening flags one: only its own holders take it
    await env.ACCOUNTS.prepare('UPDATE shared_files SET risk_score = 7 WHERE hash = ?').bind(flagged).run();
    expect([...(await adoptableSharedFiles(env, [flagged, kept], null)).keys()]).toEqual([kept]);
    // The page is taken down (held), then made private: nothing it holds is lent any more
    await env.ACCOUNTS.prepare('UPDATE tendrils SET held = 1 WHERE id = ?').bind(source.id).run();
    expect((await adoptableSharedFiles(env, [takenDown, kept], null)).size).toBe(0);
    await env.ACCOUNTS.prepare('UPDATE tendrils SET held = 0, open_readers = 0 WHERE id = ?').bind(source.id).run();
    expect((await assets(taker, { have: [madePrivate, kept] })).missing!.sort()).toEqual([madePrivate, kept].sort());
    // The account's own references still take it (its other pages)
    const own = await adoptableSharedFiles(env, [kept], accountPrincipal(source.account!));
    expect([...own.keys()]).toEqual([kept]);
  });

  it('a page\'s read of a shared file is cached for that page alone', async () => {
    const first = await create(), second = await create();
    const bytes = unique('cached');
    const { hash } = await inDO(first.id, t => storeContent(t, bytesOf(bytes), 'text/plain'));
    await inDO(second.id, t => storeContent(t, bytesOf(bytes), 'text/plain'));
    const read = async (tid: string) => {
      const response = await storedFileImmutable(env, tid, hash, { sha256: hash, expectedBytes: bytes.byteLength });
      return response === null ? null : new Uint8Array(await response.arrayBuffer());
    };
    expect(await read(first.id)).toEqual(bytes);
    // Without the stored bytes, only a read the cache answers succeeds: the first page's, not the second's
    const stored = await env.FILES.get(sharedFileKey(hash));
    const copy = new Uint8Array(await stored!.arrayBuffer());
    await env.FILES.delete(sharedFileKey(hash));
    try {
      expect(await read(first.id)).toEqual(bytes);
      expect(await read(second.id)).toBeNull();
    } finally { await env.FILES.put(sharedFileKey(hash), copy); }
  });
});

it('releases publication files in one bounded batch and preserves other pages on retry', async () => {
  const page = await create(), other = await sibling(page);
  const hashes = await Promise.all(Array.from({ length: 88 }, async (_, i) => sha(unique('release ' + i))));
  await env.ACCOUNTS.batch(hashes.flatMap(hash => [
    env.ACCOUNTS.prepare("INSERT INTO shared_files(hash, size, state, created_at) VALUES (?, 1, 'ready', ?)").bind(hash, Date.now()),
    env.ACCOUNTS.prepare('INSERT INTO shared_file_refs(hash, page_id) VALUES (?, ?)').bind(hash, page.id),
  ]));
  const held = hashes[0]!;
  await env.ACCOUNTS.prepare('INSERT INTO shared_file_refs(hash, page_id) VALUES (?, ?)').bind(held, other.id).run();
  const deletes: (string | string[])[] = [];
  let queries = 0;
  const measured = { ...env,
    ACCOUNTS: { prepare(sql: string) { queries++; return env.ACCOUNTS.prepare(sql); } },
    FILES: { async delete(keys: string | string[]) { deletes.push(keys); } },
  } as unknown as typeof env;
  await releasePageFiles(measured, page.id);
  expect(queries).toBeLessThanOrEqual(4);
  expect(deletes).toEqual([expect.arrayContaining(hashes.slice(1).map(sharedFileKey))]);
  expect(deletes[0]).toHaveLength(87);
  expect(await refs(held)).toEqual([other.id]);
  expect(await sharedState(held)).toBe('ready');
  await releasePageFiles(measured, page.id);
  expect(deletes).toHaveLength(1);
  for (const hash of hashes.slice(1)) expect(await sharedState(hash)).toBeNull();
});

it('a failed batch of removed page files stays marked for the sweep', async () => {
  const page = await create();
  const file = await inDO(page.id, t => storeContent(t, bytesOf(unique('interruption')), 'text/plain'));
  const interrupted = { ACCOUNTS: env.ACCOUNTS, FILES: { async delete() { throw Error('interrupted'); } } } as unknown as typeof env;
  await expect(releasePageFiles(interrupted, page.id)).rejects.toThrow('interrupted');
  expect(await refs(file.hash)).toEqual([]);
  expect(await sharedState(file.hash)).toBe('deleting');
  expect((await takeSharedFiles(env, page.id, [{ hash: file.hash, size: file.size, riskScore: 0 }])).states.get(file.hash)).toBe('busy');
  await sweepSharedFiles(env, { now: Date.now() + 86_400_000 });
  expect(await sharedState(file.hash)).toBeNull();
  expect(await env.FILES.head(sharedFileKey(file.hash))).toBeNull();
});

it('a page stores many files together: a few D1 round trips for all of them, not three for each', async () => {
  const page = await create(), other = await sibling(page);
  const files = Array.from({ length: 20 }, (_, i) => unique('together ' + i));
  // One the host holds already (another page sent it): written again all the same, and referenced
  await inDO(other.id, t => storeContent(t, bytesOf(files[0]!), 'text/plain'));
  let prepared = 0, batches = 0, batched = 0;
  const stored = await inDO(page.id, async t => {
    const real = t.env;
    t.env = { ...real, ACCOUNTS: {
      prepare(sql: string) { prepared++; return real.ACCOUNTS.prepare(sql); },
      batch(statements: D1PreparedStatement[]) { batches++; batched += statements.length; return real.ACCOUNTS.batch(statements); },
    } as unknown as D1Database };
    // (the page limit given, as `log/assets` gives it: no entitlement reads)
    try { return await storeContents(t, files.map(bytes => ({ body: bytesOf(bytes), type: 'text/plain' })), { pageLimit: null }); }
    finally { t.env = real; }
  });
  // Statements run alone, plus batches: one reservation, one batch of references, one ready mark
  const roundTrips = prepared - batched + batches;
  expect(roundTrips, `${roundTrips} D1 round trips for 20 files`).toBeLessThanOrEqual(3);
  expect(stored.map(file => file.size)).toEqual(files.map(bytes => bytes.byteLength));
  for (const [i, file] of stored.entries()) {
    expect(file.hash).toBe(await sha(files[i]!));
    expect(await refs(file.hash)).toEqual(i === 0 ? [page.id, other.id].sort() : [page.id]);
    expect(await sharedState(file.hash)).toBe('ready');
    expect(new Uint8Array(await (await storedFileObject(env, page.id, file.hash))!.arrayBuffer())).toEqual(files[i]);
  }
  expect(await inDO(page.id, t => t.db.all<{ status: string }>("SELECT status FROM stored_files WHERE status != 'ready'"))).toEqual([]);
});
