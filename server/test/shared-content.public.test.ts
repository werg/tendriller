// The OS image once per host (docs/design/SHARED_OS_IMAGE.md): admission, upload, cross-host
// serving with a per-requester limit, and retention.
import { env } from 'cloudflare:workers';
import { encodeCasBody, encodeCasNode, hashCasNode } from '@chronolog/peer-session/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import runtimeRelease from '../src/runtime-release.json';
import { hostedPageEnvKit } from '../src/page-env-kit';
import { decodeSharedFrames, encodeSharedFrames, handleSharedContent, sendSharedNodes, sharedRootStatus } from '../src/shared-content-http';
import {
  SHARED_COLLECT_DELAY_MS, SHARED_GRACE_DAYS, admitSharedRoot, advanceSharedRoot, boundImageRoots, clearSharedContentCaches, holdsWhole, notePageImages,
  putSharedNodes, readSharedNode, referenceSharedRoot, releasePageSharedRoots, releaseSharedRoot, sharedContentSource, sweepSharedRoots,
} from '../src/shared-content';
import { connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { publicNames } from '@chronolog/peer-session';
import { agentReq, create, req } from './helpers';

const DAY = 86_400_000;
const T0 = Date.parse('2027-01-01T12:00:00Z');
const release = runtimeRelease as { osImages?: string[]; kitContent?: string[]; nixCatalogue?: string[]; osImageBuilds?: string[] };

interface Node { readonly hash: string; readonly bytes: Uint8Array }
const node = (bytes: Uint8Array, links: readonly Node[] = []): Node => {
  const encoded = encodeCasNode(bytes, links.map(l => l.hash));
  return { hash: hashCasNode(encoded), bytes: encoded };
};
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** An image of two packages sharing one chunk (`common`), listed parent before child. */
function image(common = node(random(512))) {
  const a1 = node(random(4096)), a2 = node(random(4096)), b1 = node(random(4096));
  const a = node(new TextEncoder().encode('package a'), [a1, a2, common]);
  const b = node(new TextEncoder().encode('package b'), [b1, common]);
  const root = node(new TextEncoder().encode('image'), [a, b]);
  return { root, a, b, a1, a2, b1, common, all: [root, a, b, a1, a2, b1, common] };
}

async function fill(img: ReturnType<typeof image>, now = T0) {
  await admitSharedRoot(env, img.root.hash, now);
  const put = await putSharedNodes(env, img.root.hash, img.all);
  return { put, advance: await advanceSharedRoot(env, img.root.hash, now) };
}

/** Fill `img` in calls of the given node groups (each call one pack), then walk it. */
async function fillIn(img: ReturnType<typeof image>, groups: readonly (readonly Node[])[], now = T0) {
  await admitSharedRoot(env, img.root.hash, now);
  for (const group of groups) expect((await putSharedNodes(env, img.root.hash, group, now)).refused).toEqual([]);
  return advanceSharedRoot(env, img.root.hash, now);
}

/** The hashes of every node stored, in every pack, served or not. */
async function sharedKeys(): Promise<Set<string>> {
  const keys = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: 'shared/packs/v3/', cursor });
    for (const o of page.objects) {
      const pack = new Uint8Array(await (await env.FILES.get(o.key))!.arrayBuffer());
      for (const n of decodeSharedFrames(pack)) keys.add(n.hash);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return keys;
}

/** `env` whose FILES counts its storage operations: writes (put and delete) and all of them. */
function countingWrites(): { env: Env; writes: () => number; ops: () => number } {
  let writes = 0, ops = 0;
  const files = new Proxy(env.FILES, { get(target, name) {
    const value = Reflect.get(target, name, target) as unknown;
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => {
      ops++;
      if (name === 'put' || name === 'delete') writes++;
      return (value as (...a: unknown[]) => unknown).apply(target, args);
    };
  } });
  return { env: { ...env, FILES: files } as Env, writes: () => writes, ops: () => ops };
}

const post = (root: string, nodes: readonly Node[], ip = '198.51.100.7') =>
  req(`/_tendril/shared/roots/${root}`, { method: 'POST', anonymous: true, headers: { 'CF-Connecting-IP': ip }, body: encodeSharedFrames(nodes) });

// Storage lasts the file: each case starts from a host with no shared content
beforeEach(async () => {
  clearSharedContentCaches();
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: 'shared/', cursor });
    if (page.objects.length > 0) await env.FILES.delete(page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
});
afterEach(() => { delete release.osImages; delete release.kitContent; delete release.nixCatalogue; });

describe('shared OS image store', () => {
  it('deleting one page releases only its references in one batch without reading every image', async () => {
    const roots = Array.from({ length: 12 }, () => image().root.hash);
    release.kitContent = [roots[0]!];
    for (const root of roots) await admitSharedRoot(env, root, T0);
    for (const id of ['gone', 'kept']) await referenceSharedRoot(env, roots[0]!, id);
    clearSharedContentCaches();
    const counted = countingWrites();
    await releasePageSharedRoots(counted.env, 'gone');
    const keys = async () => (await env.FILES.list({ prefix: 'shared/refs/v1/' })).objects.map(o => o.key);
    expect(await keys()).toEqual(['shared/refs/v1/' + roots[0] + '/kept']);
    expect(counted.ops()).toBeLessThanOrEqual(2);
    await releasePageSharedRoots(counted.env, 'gone');
    expect(await keys()).toEqual(['shared/refs/v1/' + roots[0] + '/kept']);
  });

  it('a warm fill checks only donors of matching content, independent of unrelated complete images', async () => {
    const images = Array.from({ length: 12 }, () => image());
    for (const img of images) await fill(img);
    const donor = images[3]!;
    const next = node(random(100), [donor.common]);
    await admitSharedRoot(env, next.hash, T0);
    await putSharedNodes(env, next.hash, [next], T0);
    const counted = countingWrites();
    expect(await advanceSharedRoot(counted.env, next.hash, T0)).toEqual({ state: 'complete', missing: [] });
    // Read the target and list its batches, list indexes and check one donor, then write batch, index and root.
    expect(counted.ops()).toBeLessThanOrEqual(7);
  });

  it('a cached index cannot lend content after its root enters collection', async () => {
    const donor = image();
    await fill(donor);
    const later = T0 + (SHARED_GRACE_DAYS + 1) * DAY;
    const next = node(random(100), [donor.common]);
    await admitSharedRoot(env, next.hash, later);
    await putSharedNodes(env, next.hash, [next], later);
    expect((await sweepSharedRoots(env, { current: new Set([next.hash]), now: later })).collecting).toContain(donor.root.hash);
    expect(await advanceSharedRoot(env, next.hash, later)).toEqual({ state: 'filling', missing: [donor.common.hash] });
  });

  it('borrows across multiple donors in parallel, falls back past a collecting donor, and skips unrelated roots', async () => {
    const shared = node(random(80));
    const pair = [image(shared), image(shared)].sort((a, b) => a.root.hash.localeCompare(b.root.hash));
    const [firstDonor, secondDonor] = pair as [ReturnType<typeof image>, ReturnType<typeof image>];
    const extraDonor = image();
    const unrelated = Array.from({ length: 6 }, () => image());
    for (const img of [firstDonor, secondDonor, extraDonor, ...unrelated]) await fill(img);

    // Put the lexicographically first donor into collection while keeping secondDonor & extraDonor live.
    const later = T0 + (SHARED_GRACE_DAYS + 1) * DAY;
    const next = node(random(100), [shared, extraDonor.a1]);
    await admitSharedRoot(env, next.hash, later);
    await putSharedNodes(env, next.hash, [next], later);
    expect((await sweepSharedRoots(env, {
      current: new Set([next.hash, secondDonor.root.hash, extraDonor.root.hash, ...unrelated.map(u => u.root.hash)]),
      now: later,
    })).collecting).toEqual([firstDonor.root.hash]);

    const readRoots: string[] = [];
    const files = new Proxy(env.FILES, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        if (prop !== 'get') return (value as (...a: unknown[]) => unknown).bind(target);
        return (...args: unknown[]) => {
          const key = String(args[0]);
          if (key.startsWith('shared/roots/v3/')) readRoots.push(key.slice('shared/roots/v3/'.length));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const watched = { ...env, FILES: files } as Env;
    expect(await advanceSharedRoot(watched, next.hash, later)).toEqual({ state: 'complete', missing: [] });
    // Target + firstDonor (rejected) + secondDonor (fallback) + extraDonor; zero unrelated roots read.
    expect(new Set(readRoots)).toEqual(new Set([next.hash, firstDonor.root.hash, secondDonor.root.hash, extraDonor.root.hash]));
    for (const u of unrelated) expect(readRoots).not.toContain(u.root.hash);
    clearSharedContentCaches();
    expect(await readSharedNode(env, shared.hash, later)).toEqual(shared.bytes);
    expect(await readSharedNode(env, extraDonor.a1.hash, later)).toEqual(extraDonor.a1.bytes);
  });

  it('accepts a deep reverse-ordered chain in one upload call in linear time', async () => {
    let cur = node(random(32));
    const chain = [cur];
    for (let i = 0; i < 127; i++) {
      cur = node(random(32), [cur]);
      chain.push(cur);
    }
    const root = chain.at(-1)!;
    await admitSharedRoot(env, root.hash, T0);
    // Leaves first, root last: all 128 nodes must be accepted cleanly in one call.
    expect(await putSharedNodes(env, root.hash, chain, T0)).toEqual({ stored: chain.length, refused: [] });
    expect(await advanceSharedRoot(env, root.hash, T0)).toEqual({ state: 'complete', missing: [] });
  });

  it('fills an admitted image once, parent before child, and then holds it whole: another upload stores nothing', async () => {
    const img = image();
    release.osImages = [img.root.hash];
    const ask = await post(img.root.hash, []);
    expect(await ask.json()).toMatchObject({ state: 'filling', stored: 0, missing: [img.root.hash] });
    expect(await (await req(`/_tendril/shared/roots/${img.root.hash}`, { anonymous: true })).json())
      .toEqual({ root: img.root.hash, admitted: true, state: 'filling' });

    const sent = await post(img.root.hash, img.all);
    expect(await sent.json()).toMatchObject({ state: 'complete', stored: img.all.length, refused: [], missing: [] });
    expect(await (await req(`/_tendril/shared/roots/${img.root.hash}`, { anonymous: true })).json())
      .toEqual({ root: img.root.hash, admitted: true, state: 'complete' });
    for (const n of img.all) expect((await sharedKeys()).has(n.hash)).toBe(true);
    // The whole-graph answer a page's service gives from the admission index
    expect(await holdsWhole(env, img.root.hash)).toBe(true);
    expect(await holdsWhole(env, img.a.hash)).toBe(true);

    const before = (await sharedKeys()).size;
    const again = await post(img.root.hash, img.all);
    expect(await again.json()).toMatchObject({ state: 'complete', stored: 0 });
    expect((await sharedKeys()).size).toBe(before);
  });

  it('confirms nodes another image already holds without taking them again', async () => {
    const first = image();
    expect((await fill(first)).advance.state).toBe('complete');
    const second = image(first.common);
    await admitSharedRoot(env, second.root.hash, T0);
    // Send everything but the shared chunk: the store has it, so the root completes without it
    const put = await putSharedNodes(env, second.root.hash, second.all.filter(n => n !== second.common));
    expect(put).toEqual({ stored: second.all.length - 1, refused: [] });
    expect(await advanceSharedRoot(env, second.root.hash, T0)).toEqual({ state: 'complete', missing: [] });
  });

  it('the same node sent compressed for one filling image and canonical for another lands in two packs, never one overwritten', async () => {
    const common = node(new Uint8Array(4096));
    const first = image(common), second = image(common);
    const compressed = encodeCasBody(common.bytes);
    expect(compressed.length).toBeLessThan(common.bytes.length);
    for (const img of [first, second]) {
      await admitSharedRoot(env, img.root.hash, T0);
      expect((await putSharedNodes(env, img.root.hash, img.all.filter(n => n !== common), T0)).refused).toEqual([]);
    }
    // Neither image is complete yet, so neither lends the shared chunk: each call stores it
    expect(await putSharedNodes(env, first.root.hash, [common], T0)).toEqual({ stored: 1, refused: [] });
    expect(await putSharedNodes(env, second.root.hash, [{ hash: common.hash, bytes: compressed }], T0)).toEqual({ stored: 1, refused: [] });
    for (const img of [first, second]) expect(await advanceSharedRoot(env, img.root.hash, T0)).toEqual({ state: 'complete', missing: [] });
    const stored: number[] = [];
    for (const o of (await env.FILES.list({ prefix: 'shared/packs/v3/' })).objects) {
      for (const n of decodeSharedFrames(new Uint8Array(await (await env.FILES.get(o.key))!.arrayBuffer()))) {
        if (n.hash === common.hash) stored.push(n.bytes.length);
      }
    }
    expect(stored.sort((a, b) => a - b)).toEqual([compressed.length, common.bytes.length].sort((a, b) => a - b));
    clearSharedContentCaches();
    const read = await readSharedNode(env, common.hash, T0);
    expect([compressed.length, common.bytes.length]).toContain(read?.length);
  });

  it('admits a large Python package node up to 2 MiB and refuses a compressed node one byte over', async () => {
    const limit = 2 * 1024 * 1024;
    const overhead = node(new Uint8Array(limit)).bytes.length - limit;
    const at = node(new Uint8Array(limit - overhead));
    const over = node(new Uint8Array(limit - overhead + 1));
    expect(at.bytes.length).toBe(limit);
    expect(over.bytes.length).toBe(limit + 1);
    for (const n of [at, over]) {
      await admitSharedRoot(env, n.hash, T0);
      const bytes = encodeCasBody(n.bytes);
      expect(bytes.length).toBeLessThan(limit);
      const put = await putSharedNodes(env, n.hash, [{ hash: n.hash, bytes }], T0);
      expect(put).toEqual(n === at ? { stored: 1, refused: [] } : { stored: 0, refused: [n.hash] });
      expect((await advanceSharedRoot(env, n.hash, T0)).state).toBe(n === at ? 'complete' : 'filling');
      clearSharedContentCaches();
      const stored = await readSharedNode(env, n.hash, T0);
      expect(stored === null ? null : stored.length).toBe(n === at ? bytes.length : null);
    }
  });

  it('refuses a root the release does not list, a node no admitted root waits for, and a node that does not hash to its name', async () => {
    const img = image();
    const refused = await post(img.root.hash, img.all);
    expect(refused.status).toBe(403);
    expect((await refused.json() as { error: { code: string } }).error.code).toBe('shared_root_not_admitted');
    expect((await sharedKeys()).has(img.root.hash)).toBe(false);

    release.osImages = [img.root.hash];
    // A leaf before its parent is confirmed: nothing waits for it yet
    const early = await (await post(img.root.hash, [img.a1])).json();
    expect(early).toMatchObject({ stored: 0, refused: [img.a1.hash], state: 'filling' });
    // Tampered bytes under the root's name
    const forged = await (await post(img.root.hash, [{ hash: img.root.hash, bytes: img.a.bytes }])).json();
    expect(forged).toMatchObject({ stored: 0, refused: [img.root.hash], missing: [img.root.hash] });
    // A node of another graph, even one that hashes right
    const stranger = node(random(64));
    expect(await (await post(img.root.hash, [stranger])).json()).toMatchObject({ stored: 0, refused: [stranger.hash] });
    const keys = await sharedKeys();
    for (const n of [img.a1, img.root, img.a, stranger]) expect(keys.has(n.hash)).toBe(false);
  });

  it('serves a node to any host, which checks it by hash, and limits each requester', async () => {
    const img = image();
    await fill(img);
    const got = await req(`/_tendril/shared/cas/${img.a1.hash}`, { anonymous: true, headers: { 'CF-Connecting-IP': '203.0.113.1' } });
    expect(got.status).toBe(200);
    expect(got.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(got.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    const bytes = new Uint8Array(await got.arrayBuffer());
    expect(hashCasNode(bytes)).toBe(img.a1.hash);
    const absent = await req(`/_tendril/shared/cas/${node(random(8)).hash}`, { anonymous: true, headers: { 'CF-Connecting-IP': '203.0.113.1' } });
    expect(absent.status).toBe(404);

    // Per requester: a limiter allowing 40 a minute, as the host's SHARED_RATE allows 3,000
    const counts = new Map<string, number>();
    const limiter = { limit: ({ key }: { key: string }) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return Promise.resolve({ success: counts.get(key)! <= 40 });
    } };
    const limited = { ...env, SHARED_RATE: limiter } as unknown as Env;
    const fetchAs = (ip: string) => handleSharedContent(
      new Request(`https://tendriller.dev/_tendril/shared/cas/${img.a2.hash}`, { headers: { 'CF-Connecting-IP': ip } }),
      limited, `cas/${img.a2.hash}`);
    const statuses: number[] = [];
    for (let i = 0; i < 45; i++) {
      const r = (await fetchAs('203.0.113.2'))!;
      statuses.push(r.status);
      await r.arrayBuffer();
    }
    expect(statuses.slice(0, 40).every(s => s === 200)).toBe(true);
    expect(statuses.slice(40)).toEqual([429, 429, 429, 429, 429]);
    // Another requester is not affected
    expect((await fetchAs('203.0.113.3'))!.status).toBe(200);
  });
});

describe('the store as a page log service reads it', () => {
  it('serves public CAS keys of a held root and answers whole only for a complete root; it takes no write', async () => {
    const img = image();
    const source = sharedContentSource(env);
    await admitSharedRoot(env, img.root.hash, T0);
    await putSharedNodes(env, img.root.hash, [img.root, img.a]);
    expect((await source.whole([img.root.hash]))[0]).toBe(false);
    expect((await source.read([img.a.hash], 'none'))[0]).toMatchObject({ ok: true, value: { body: img.a.bytes } });
    await putSharedNodes(env, img.root.hash, img.all.filter(n => n !== img.root && n !== img.a));
    expect((await advanceSharedRoot(env, img.root.hash, T0)).state).toBe('complete');
    expect(await source.whole([img.root.hash, img.a1.hash])).toEqual([true, true]);
    expect((await source.read([img.a1.hash], 'none'))[0]).toMatchObject({ ok: true, value: { body: img.a1.bytes } });
    expect((await source.read([node(random(8)).hash], 'none'))[0]).toMatchObject({ ok: true, value: null });
  });

  it('a page naming a held root in its OS binding keeps it hot, and releases it when it stops', async () => {
    const img = image();
    await fill(img);
    const unknown = node(random(8)).hash;
    const bindings = [{ config: { osImage: `cas:sha256-${img.root.hash}` } }, { config: { osImage: `cas:sha256-${unknown}` } }, { config: null }, {}];
    expect(boundImageRoots(bindings)).toEqual([img.root.hash, unknown].sort());
    await notePageImages(env, 'page-one', [], boundImageRoots(bindings));
    const refs = async (root: string) => (await env.FILES.list({ prefix: `shared/refs/v1/${root}/` })).objects.map(o => o.key.split('/').at(-1));
    expect(await refs(img.root.hash)).toEqual(['page-one']);
    expect(await refs(unknown)).toEqual([]);
    expect((await sweepSharedRoots(env, { current: new Set(), now: T0 + 400 * DAY })).kept).toEqual([img.root.hash]);
    await notePageImages(env, 'page-one', boundImageRoots(bindings), []);
    expect(await refs(img.root.hash)).toEqual([]);
    expect((await sweepSharedRoots(env, { current: new Set(), now: T0 + 400 * DAY })).collecting).toEqual([img.root.hash]);
    expect((await sweepSharedRoots(env, { current: new Set(), now: T0 + 400 * DAY + SHARED_COLLECT_DELAY_MS })).collected).toEqual([img.root.hash]);
  });
});

describe('the kit\'s content', () => {
  it('a page whose log takes content under a kit root refers to it while it lives; one under an image root does not', async () => {
    const kit = image(), img = image();
    release.kitContent = [kit.root.hash];
    release.osImages = [img.root.hash];
    await fill(kit);
    await fill(img);
    clearSharedContentCaches();
    const h = await create();
    const host = connectLogService(new URL('/_tendril/log', h.page_url).href, { signals: false, fetch: req });
    const { logId } = await createLog(host, { creator: createLogIdentity(), creatorAccountId: h.account!, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os'] }] });
    // A setup asks whether the host holds a tool's module: it does, and the page now refers to the kit root
    expect(await host.holdsContent(logId, publicNames([kit.a.hash, img.b.hash]))).toEqual({ held: [kit.a.hash, img.b.hash] });
    const refs = async (root: string) => (await env.FILES.list({ prefix: `shared/refs/v1/${root}/` })).objects.map(o => o.key.split('/').at(-1));
    expect(await refs(kit.root.hash)).toEqual([h.id]);
    expect(await refs(img.root.hash)).toEqual([]);
    // Listed by the release for fills, beside the images
    expect(await (await req('/_tendril/shared/roots')).json()).toEqual({ images: [img.root.hash, kit.root.hash, ...(release.osImageBuilds ?? [])] });

    // Out of the release and unused for a long time, it stays while the page refers to it
    const later = T0 + 400 * DAY;
    const swept = await sweepSharedRoots(env, { current: new Set(), now: later });
    expect(swept.kept).toContain(kit.root.hash);
    expect(swept.collecting).toContain(img.root.hash);
    // A deleted page lets go: it is collected
    await releasePageSharedRoots(env, h.id);
    expect(await refs(kit.root.hash)).toEqual([]);
    expect((await sweepSharedRoots(env, { current: new Set(), now: later })).collecting).toContain(kit.root.hash);
  });
});

describe('the nixpkgs catalogue', () => {
  it('outlives its release, and a page taking a package of it writes no reference; an image goes as before', async () => {
    const catalogue = image(), img = image();
    release.nixCatalogue = [catalogue.root.hash];
    release.osImages = [img.root.hash];
    await fill(catalogue);
    await fill(img);
    clearSharedContentCaches();
    const counted = countingWrites();
    const source = sharedContentSource(counted.env, () => T0, 'page-one');
    expect(await source.whole([catalogue.a.hash, catalogue.b.hash])).toEqual([true, true]);
    const snapshotOnly = counted.writes();
    expect(await source.whole([catalogue.a.hash])).toEqual([true]);
    expect(counted.writes()).toBe(snapshotOnly);
    expect((await env.FILES.list({ prefix: 'shared/refs/v1/' })).objects).toEqual([]);
    const swept = await sweepSharedRoots(env, { current: new Set(), now: T0 + 4000 * DAY });
    expect(swept.kept).toEqual([catalogue.root.hash]);
    expect(swept.collecting).toEqual([img.root.hash]);
  });

  it('hosted page_env names a package by its ref after one read of the list, and says where the rest is done', async () => {
    const tool = node(random(4096)), installed = { packages: {}, envRevision: 0 };
    const root = node(new TextEncoder().encode(JSON.stringify({ format: 'chronolog-nix-catalogue/v1', packages: [
      { attr: 'figlet', pname: 'figlet', version: '2.2.5', description: 'Letters', license: [], target: 'wasi', primary: 'figlet', nixpkgsRev: 'r', overlaySha256: 'o', narHash: 'h', data: null,
        commands: [{ name: 'figlet', ref: `cas:sha256-${tool.hash}`, sha256: tool.hash, bytes: 4096 }] },
      { attr: 'later', pname: 'later', version: '1', description: 'Forks', license: [], target: 'wasi', primary: 'later', nixpkgsRev: 'r', overlaySha256: 'o', narHash: 'h', data: null,
        imports: ['wasi_ext.from_the_future'], commands: [{ name: 'later', ref: `cas:sha256-${tool.hash}`, sha256: tool.hash, bytes: 4096 }] },
    ] })), [tool]);
    release.nixCatalogue = [root.hash];
    await expect(hostedPageEnvKit(env).lockSpecs(['nixpkgs:figlet'], installed)).rejects.toMatchObject({ status: 503, code: 'catalogue_unavailable' });
    await admitSharedRoot(env, root.hash, T0);
    await putSharedNodes(env, root.hash, [root, tool]);
    await advanceSharedRoot(env, root.hash, T0);
    clearSharedContentCaches();

    const counted = countingWrites();
    const kit = hostedPageEnvKit(counted.env);
    expect((await kit.lockSpecs(['nixpkgs:figlet'], installed)).packages.figlet).toMatchObject({ ref: `cas:sha256-${tool.hash}` });
    const once = counted.ops();
    expect((await kit.search('')).map(found => [found.spec, found.unavailable])).toEqual([['nixpkgs:figlet', undefined], ['nixpkgs:later', 'needs a newer page version']]);
    await expect(kit.lockSpecs(['later'], installed)).rejects.toMatchObject({ status: 422, code: 'needs_newer_page' });
    expect((await kit.lockSpecs(['figlet'], installed)).packages.figlet).toBeDefined();
    expect(counted.ops()).toBe(once);
    await expect(kit.lockSpecs(['pypi:rich'], installed)).rejects.toMatchObject({ status: 422, message: expect.stringContaining('tendril os env add pypi:rich') });
    await expect(kit.lockSpecs(['nixpkgs:nothing'], installed)).rejects.toMatchObject({ status: 404, code: 'package_unknown' });
    expect(counted.ops()).toBe(once);
  });
});

describe('a page log reads through to the host\'s images', () => {
  it('serves a held image\'s nodes to every page, says it holds the root whole, and stores none of it per page', async () => {
    const img = image();
    await fill(img);
    clearSharedContentCaches();
    const h = await create();
    const host = connectLogService(new URL('/_tendril/log', h.page_url).href, { signals: false, fetch: req });
    const { logId } = await createLog(host, { creator: createLogIdentity(), creatorAccountId: h.account!, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os'] }] });
    const got = await host.getContent(logId, publicNames([img.root.hash, img.a1.hash]));
    expect(new Map(got.nodes.map(n => [n.hash, n.encoded]))).toEqual(new Map([[img.root.hash, img.root.bytes], [img.a1.hash, img.a1.bytes]]));
    expect(await host.holdsContent(logId, publicNames([img.root.hash, node(random(8)).hash]))).toEqual({ held: [img.root.hash] });
    expect((await env.FILES.list({ prefix: `t/${h.id}/` })).objects.filter(o => o.key.includes(img.a1.hash))).toEqual([]);

    // The page's setup asks the same through its agent route
    const status = await agentReq(h.token, 'GET', `/api/agent/pages/${h.id}/shared-images`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ images: await Promise.all((release.osImages ?? []).map(root => sharedRootStatus(env, root))) });
    const refused = await agentReq(h.token, 'POST', `/api/agent/pages/${h.id}/shared-images/${img.root.hash}`, { nodes: [{ hash: img.root.hash, bytes: btoa(String.fromCharCode(...img.root.bytes)) }] });
    expect(refused.status).toBe(403);
  });
});

describe('upload calls', () => {
  it('a call takes a child sent before its parent and refuses one no held node links; each call writes one pack and one batch record whatever its node count', async () => {
    // A root over 200 packages, each over its own chunk: 401 nodes
    const chunks = Array.from({ length: 200 }, () => node(random(64)));
    const packages = chunks.map(c => node(random(32), [c]));
    const root = node(new TextEncoder().encode('wide image'), packages);
    await admitSharedRoot(env, root.hash, T0);
    const counted = countingWrites();
    // Children before parents in one call: each is taken once a node taken links it
    expect(await putSharedNodes(counted.env, root.hash, [...chunks, ...packages.slice(0, 100), root], T0))
      .toEqual({ stored: 201, refused: chunks.slice(100).map(c => c.hash).sort() });
    expect(counted.writes()).toBe(2);
    expect(await advanceSharedRoot(counted.env, root.hash, T0)).toEqual({ state: 'filling', missing: expect.arrayContaining(packages.slice(100).map(p => p.hash)) });
    expect(counted.writes()).toBe(2);
    expect(await putSharedNodes(counted.env, root.hash, [...chunks.slice(100), ...packages.slice(100)], T0)).toEqual({ stored: 200, refused: [] });
    expect(counted.writes()).toBe(4);
    // The walk is in memory: it writes the index and the record
    expect(await advanceSharedRoot(counted.env, root.hash, T0)).toEqual({ state: 'complete', missing: [] });
    expect(counted.writes()).toBe(6);
    clearSharedContentCaches();
    expect(await holdsWhole(env, root.hash, T0)).toBe(true);
    expect(await readSharedNode(env, chunks[150]!.hash, T0)).toEqual(chunks[150]!.bytes);
  });

  it('a call that takes all it sent, in order, stores its body as the pack, the same bytes with no second copy; one that refuses a node stores only what it took', async () => {
    const img = image();
    await admitSharedRoot(env, img.root.hash, T0);
    const packs: unknown[] = [];
    const files = new Proxy(env.FILES, { get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (name === 'put' && String(args[0]).startsWith('shared/packs/')) packs.push(args[1]);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    } });
    const watched = { ...env, FILES: files } as Env;
    // Out of order: the leaf is refused, and the pack holds the root's frame alone
    const mixed = encodeSharedFrames([img.a1, img.root]);
    expect(await putSharedNodes(watched, img.root.hash, decodeSharedFrames(mixed), T0, { frames: mixed })).toEqual({ stored: 1, refused: [img.a1.hash] });
    expect(packs[0]).not.toBe(mixed);
    expect(packs[0]).toEqual(encodeSharedFrames([img.root]));
    // Parents before children, all taken: the body is the pack, the very buffer
    const rest = img.all.filter(n => n !== img.root);
    const body = encodeSharedFrames(rest);
    expect(await putSharedNodes(watched, img.root.hash, decodeSharedFrames(body), T0, { frames: body })).toEqual({ stored: rest.length, refused: [] });
    expect(packs[1]).toBe(body);
    expect(await advanceSharedRoot(env, img.root.hash, T0)).toEqual({ state: 'complete', missing: [] });
    clearSharedContentCaches();
    for (const n of img.all) expect(await readSharedNode(env, n.hash, T0)).toEqual(n.bytes);
  });

  it('refuses a node no held parent links', async () => {
    const img = image();
    await admitSharedRoot(env, img.root.hash, T0);
    expect(await putSharedNodes(env, img.root.hash, [img.a1, img.root])).toEqual({ stored: 1, refused: [img.a1.hash] });
  });

  it('a node another complete image holds is neither sent nor stored again: the walk and a call point into that image\'s pack', async () => {
    const first = image();
    expect(await fillIn(first, [first.all])).toEqual({ state: 'complete', missing: [] });
    const second = image(first.common);
    const before = await sharedKeys();
    // Sent anyway in a call: recorded, not stored
    await admitSharedRoot(env, second.root.hash, T0);
    expect(await putSharedNodes(env, second.root.hash, second.all)).toEqual({ stored: second.all.length - 1, refused: [] });
    expect(await advanceSharedRoot(env, second.root.hash, T0)).toEqual({ state: 'complete', missing: [] });
    expect((await sharedKeys()).size).toBe(before.size + second.all.length - 1);
    clearSharedContentCaches();
    expect(await readSharedNode(env, first.common.hash, T0)).toEqual(first.common.bytes);
  });
});

describe('the setup route', () => {
  it('says what the host holds of a root, and takes no node of a root its release does not admit', async () => {
    const img = image();
    expect(await sharedRootStatus(env, img.root.hash)).toEqual({ root: img.root.hash, admitted: false, state: null });
    await expect(sendSharedNodes(env, img.root.hash, [img.root])).rejects.toMatchObject({ status: 403, code: 'shared_root_not_admitted' });
    expect(await readSharedNode(env, img.root.hash)).toBeNull();
    await fill(img);
    expect((await sharedRootStatus(env, img.root.hash)).state).toBe('complete');
  });
});

describe('shared image retention', () => {
  it('keeps the current release\'s image, a referenced one and a recently used one; collects a cold one after the grace period, keeping the pack another image points into', async () => {
    const retired = image();
    // Two packs: the root and its packages, then the chunks (the common one with them)
    expect(await fillIn(retired, [[retired.root, retired.a, retired.b], [retired.a1, retired.a2, retired.b1, retired.common]])).toMatchObject({ state: 'complete' });
    const current = image(retired.common);
    await fill(current);
    const options = (days: number, ms = 0) => ({ current: new Set([current.root.hash]), now: T0 + days * DAY + ms });

    expect(await sweepSharedRoots(env, options(10))).toMatchObject({ collected: [], kept: expect.arrayContaining([retired.root.hash, current.root.hash]) });
    // Referenced by a page: hot however old
    await referenceSharedRoot(env, retired.root.hash, 'page-one');
    expect((await sweepSharedRoots(env, options(400))).collected).toEqual([]);
    await releaseSharedRoot(env, retired.root.hash, 'page-one');
    // Served on day 80: its grace runs from then
    expect(await readSharedNode(env, retired.a1.hash, T0 + 80 * DAY)).not.toBeNull();
    expect((await sweepSharedRoots(env, options(80 + SHARED_GRACE_DAYS - 1))).collected).toEqual([]);
    clearSharedContentCaches();
    // Marked first: no longer served, nothing deleted until the delay has passed
    const marked = await sweepSharedRoots(env, options(80 + SHARED_GRACE_DAYS));
    expect(marked).toMatchObject({ collected: [], collecting: [retired.root.hash], kept: [current.root.hash], deletedPacks: 0 });
    expect(await readSharedNode(env, retired.a1.hash, T0 + (80 + SHARED_GRACE_DAYS) * DAY)).toBeNull();
    const swept = await sweepSharedRoots(env, options(80 + SHARED_GRACE_DAYS, SHARED_COLLECT_DELAY_MS));
    expect(swept).toMatchObject({ collected: [retired.root.hash], kept: [current.root.hash], deletedPacks: 1 });

    // The first pack is gone; the second stays, since the current image's common chunk is in it
    const keys = await sharedKeys();
    for (const n of [retired.root, retired.a, retired.b]) expect(keys.has(n.hash)).toBe(false);
    for (const n of current.all) expect(keys.has(n.hash)).toBe(true);
    expect(await holdsWhole(env, current.root.hash)).toBe(true);
    expect(await readSharedNode(env, current.common.hash)).toEqual(current.common.bytes);
    expect(await readSharedNode(env, retired.a1.hash)).toBeNull();

    // The current image is never collected, however cold
    expect((await sweepSharedRoots(env, options(5000))).kept).toEqual([current.root.hash]);
  });

  it('a sweep stopped midway stops serving the image, and running it again ends in the same state', async () => {
    const img = image();
    await fillIn(img, [[img.root, img.a, img.b], [img.a1, img.a2], [img.b1, img.common]]);
    const at = T0 + (SHARED_GRACE_DAYS + 1) * DAY, later = at + SHARED_COLLECT_DELAY_MS;
    expect(await sweepSharedRoots(env, { current: new Set(), now: at })).toMatchObject({ collecting: [img.root.hash], deletedPacks: 0 });
    // Being collected: the host serves none of it, a reader asks a peer
    expect(await holdsWhole(env, img.root.hash, at)).toBe(false);
    for (const n of img.all) expect(await readSharedNode(env, n.hash, at)).toBeNull();
    expect(await sweepSharedRoots(env, { current: new Set(), now: later, budget: 2 })).toMatchObject({ collected: [], collecting: [img.root.hash], deletedPacks: 2 });
    expect(await sweepSharedRoots(env, { current: new Set(), now: later })).toMatchObject({ collected: [img.root.hash], deletedPacks: 1 });
    expect(await sweepSharedRoots(env, { current: new Set(), now: later })).toEqual({ kept: [], collected: [], collecting: [], deletedPacks: 0 });
    expect((await sharedKeys()).size).toBe(0);
    expect((await env.FILES.list({ prefix: 'shared/' })).objects).toEqual([]);
  });

  it('an image the release lists again while marked is held again at once; one whose packs were being deleted is filled again', async () => {
    const img = image();
    await fillIn(img, [[img.root, img.a, img.b], [img.a1, img.a2], [img.b1, img.common]]);
    const at = T0 + (SHARED_GRACE_DAYS + 1) * DAY;
    await sweepSharedRoots(env, { current: new Set(), now: at });
    const back = await sweepSharedRoots(env, { current: new Set([img.root.hash]), now: at + 1000 });
    expect(back.kept).toEqual([img.root.hash]);
    expect(await holdsWhole(env, img.root.hash, at + 1000)).toBe(true);

    // Marked again, and a pack deleted before the release lists it again
    await sweepSharedRoots(env, { current: new Set(), now: at + 2 * DAY });
    expect(await sweepSharedRoots(env, { current: new Set(), now: at + 2 * DAY + SHARED_COLLECT_DELAY_MS, budget: 1 })).toMatchObject({ deletedPacks: 1, collecting: [img.root.hash] });
    const refilled = await sweepSharedRoots(env, { current: new Set([img.root.hash]), now: at + 3 * DAY });
    expect(refilled.kept).toEqual([img.root.hash]);
    expect((await sharedRootStatus(env, img.root.hash)).state).toBe('filling');
    expect(await putSharedNodes(env, img.root.hash, img.all)).toMatchObject({ stored: img.all.length, refused: [] });
    expect((await advanceSharedRoot(env, img.root.hash)).state).toBe('complete');
    expect(await holdsWhole(env, img.root.hash)).toBe(true);
  });

  it('many node reads in one day write the last-served day once', async () => {
    const img = image();
    await fill(img);
    let writes = 0;
    const files = new Proxy(env.FILES, { get(target, name) {
      if (name === 'put') return (...args: Parameters<R2Bucket['put']>) => { if (String(args[0]).startsWith('shared/roots/')) writes++; return target.put(...args); };
      const value = Reflect.get(target, name, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    } });
    const counted = { ...env, FILES: files } as Env;
    for (let i = 0; i < 30; i++) for (const n of img.all) expect(await readSharedNode(counted, n.hash, T0 + 3 * DAY + i * 60_000)).not.toBeNull();
    expect(writes).toBe(1);
    for (const n of img.all) await readSharedNode(counted, n.hash, T0 + 4 * DAY);
    expect(writes).toBe(2);
  });
});
