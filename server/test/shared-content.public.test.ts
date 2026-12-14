// The OS image once per host (docs/design/SHARED_OS_IMAGE.md): admission, upload, cross-host
// serving with a per-requester limit, and retention.
import { env } from 'cloudflare:workers';
import { encodeCasNode, hashCasNode } from '@chronolog/peer-session/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import runtimeRelease from '../src/runtime-release.json';
import { encodeSharedFrames, handleSharedContent, sendSharedNodes, sharedRootStatus } from '../src/shared-content-http';
import {
  SHARED_GRACE_DAYS, admitSharedRoot, advanceSharedRoot, boundImageRoots, clearSharedContentCaches, holdsWhole, notePageImages,
  putSharedNodes, readSharedNode, referenceSharedRoot, releaseSharedRoot, sharedContentSource, sweepSharedRoots,
} from '../src/shared-content';
import { connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { agentReq, create, req } from './helpers';

const DAY = 86_400_000;
const T0 = Date.parse('2027-01-01T12:00:00Z');
const release = runtimeRelease as { osImages?: string[] };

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

async function sharedKeys(): Promise<Set<string>> {
  const keys = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: 'shared/cas/v1/', cursor });
    for (const o of page.objects) keys.add(o.key.slice('shared/cas/v1/'.length));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return keys;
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
afterEach(() => { delete release.osImages; });

describe('shared OS image store', () => {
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
    expect(await source.holdsWhole(img.root.hash)).toBe(false);
    expect(await source.store.get(`cas/pub/${img.a.hash}`)).toEqual(img.a.bytes);
    await putSharedNodes(env, img.root.hash, img.all.filter(n => n !== img.root && n !== img.a));
    expect((await advanceSharedRoot(env, img.root.hash, T0)).state).toBe('complete');
    expect(await source.holdsWhole(img.root.hash)).toBe(true);
    expect(await source.holdsWhole(img.a1.hash)).toBe(true);
    expect(await source.store.get(`cas/pub/${img.a1.hash}`)).toEqual(img.a1.bytes);
    expect(await source.store.get(`cas/priv/${img.a1.hash}`)).toBeNull();
    expect(await source.store.get(`cas/pub/${node(random(8)).hash}`)).toBeNull();
    await expect(source.store.put()).rejects.toThrow('SHARED_CONTENT_READ_ONLY');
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
    expect((await sweepSharedRoots(env, { current: new Set(), now: T0 + 400 * DAY })).collected).toEqual([img.root.hash]);
  });
});

describe('a page log reads through to the host\'s images', () => {
  it('serves a held image\'s nodes to every page, says it holds the root whole, and stores none of it per page', async () => {
    const img = image();
    await fill(img);
    clearSharedContentCaches();
    const h = await create();
    const host = connectLogService(new URL('/_tendril/log', h.page_url).href, { signals: false, fetch: req });
    const { logId } = await createLog(host, { creator: createLogIdentity({ accountId: h.account! }), domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os'] }] });
    const got = await host.getContent(logId, [img.root.hash, img.a1.hash]);
    expect(new Map(got.nodes.map(n => [n.hash, n.encoded]))).toEqual(new Map([[img.root.hash, img.root.bytes], [img.a1.hash, img.a1.bytes]]));
    expect(await host.holdsContent(logId, [img.root.hash, node(random(8)).hash])).toEqual({ held: [img.root.hash] });
    expect((await env.FILES.list({ prefix: `t/${h.id}/` })).objects.filter(o => o.key.includes(img.a1.hash))).toEqual([]);

    // The page's setup asks the same through its agent route
    const status = await agentReq(h.token, 'GET', `/api/agent/pages/${h.id}/shared-images`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ images: await Promise.all((release.osImages ?? []).map(root => sharedRootStatus(env, root))) });
    const refused = await agentReq(h.token, 'POST', `/api/agent/pages/${h.id}/shared-images/${img.root.hash}`, { nodes: [{ hash: img.root.hash, bytes: btoa(String.fromCharCode(...img.root.bytes)) }] });
    expect(refused.status).toBe(403);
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
  it('keeps the current release\'s image, a referenced one and a recently used one; collects a cold one after the grace period, keeping shared nodes', async () => {
    const retired = image();
    const current = image(retired.common);
    await fill(retired);
    await fill(current);
    const options = (days: number) => ({ current: new Set([current.root.hash]), now: T0 + days * DAY });

    expect(await sweepSharedRoots(env, options(10))).toMatchObject({ collected: [], kept: expect.arrayContaining([retired.root.hash, current.root.hash]) });
    // Referenced by a page: hot however old
    await referenceSharedRoot(env, retired.root.hash, 'page-one');
    expect((await sweepSharedRoots(env, options(400))).collected).toEqual([]);
    await releaseSharedRoot(env, retired.root.hash, 'page-one');
    // Served on day 80: its grace runs from then
    expect(await readSharedNode(env, retired.a1.hash, T0 + 80 * DAY)).not.toBeNull();
    expect((await sweepSharedRoots(env, options(80 + SHARED_GRACE_DAYS - 1))).collected).toEqual([]);
    clearSharedContentCaches();
    const swept = await sweepSharedRoots(env, options(80 + SHARED_GRACE_DAYS));
    expect(swept.collected).toEqual([retired.root.hash]);
    expect(swept.kept).toEqual([current.root.hash]);

    const keys = await sharedKeys();
    for (const n of [retired.root, retired.a, retired.b, retired.a1, retired.a2, retired.b1]) expect(keys.has(n.hash)).toBe(false);
    for (const n of current.all) expect(keys.has(n.hash)).toBe(true);
    expect(await holdsWhole(env, current.root.hash)).toBe(true);
    expect(await readSharedNode(env, current.common.hash)).not.toBeNull();
    expect(await readSharedNode(env, retired.a1.hash)).toBeNull();

    // The current image is never collected, however cold
    expect((await sweepSharedRoots(env, options(5000))).kept).toEqual([current.root.hash]);
  });

  it('a sweep stopped midway stops serving the image, and running it again ends in the same state', async () => {
    const img = image();
    await fill(img);
    const options = { current: new Set<string>(), now: T0 + (SHARED_GRACE_DAYS + 1) * DAY };
    const partial = await sweepSharedRoots(env, { ...options, budget: 2 });
    expect(partial).toMatchObject({ collected: [], collecting: [img.root.hash], deletedNodes: 2 });
    // Being collected: the host serves none of it, a reader asks a peer
    expect(await holdsWhole(env, img.root.hash)).toBe(false);
    for (const n of img.all) expect(await readSharedNode(env, n.hash)).toBeNull();
    expect(await sweepSharedRoots(env, options)).toMatchObject({ collected: [img.root.hash], deletedNodes: img.all.length - 2 });
    expect(await sweepSharedRoots(env, options)).toEqual({ kept: [], collected: [], collecting: [], deletedNodes: 0 });
    const keys = await sharedKeys();
    for (const n of img.all) expect(keys.has(n.hash)).toBe(false);
  });

  it('an image the release lists again while being collected is filled again, not collected', async () => {
    const img = image();
    await fill(img);
    await sweepSharedRoots(env, { current: new Set(), now: T0 + (SHARED_GRACE_DAYS + 1) * DAY, budget: 2 });
    const back = await sweepSharedRoots(env, { current: new Set([img.root.hash]), now: T0 + (SHARED_GRACE_DAYS + 2) * DAY });
    expect(back.kept).toEqual([img.root.hash]);
    expect(await putSharedNodes(env, img.root.hash, img.all)).toMatchObject({ refused: [] });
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
