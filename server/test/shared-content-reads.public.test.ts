// A content answer from the shared image store (docs/design/SHARED_OS_IMAGE.md): a batch of nodes
// in a few ranged reads of their packs, and nodes at rest as Chronolog stores them (frames).
import { env } from 'cloudflare:workers';
import { MemoryBytesStore, decodeCasBody, encodeCasBody, encodeCasNode, hashCasNode } from '@chronolog/peer-session/kernel';
import { LogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { decodeSharedFrames, encodeSharedFrames } from '../src/shared-content-http';
import {
  SHARED_CALL_PLAIN_BYTES, SHARED_RANGE_GAP_BYTES, SHARED_RANGE_MAX_BYTES, admitSharedRoot, advanceSharedRoot, clearSharedContentCaches, putSharedNodes,
  readSharedNode, readSharedNodes, sharedContentSource,
} from '../src/shared-content';
import { creatorOptions } from '../../contract/log-creator.mjs';

const T0 = Date.parse('2027-01-01T12:00:00Z');

interface Node { readonly hash: string; readonly plain: Uint8Array; readonly bytes: Uint8Array }
/** A node: its canonical bytes, and its body as stored and sent (`encodeCasBody`). */
const node = (bytes: Uint8Array, links: readonly Node[] = []): Node => {
  const plain = encodeCasNode(bytes, links.map(l => l.hash));
  return { hash: hashCasNode(plain), plain, bytes: encodeCasBody(plain) };
};
const random = (n: number) => { const out = new Uint8Array(n); for (let at = 0; at < n; at += 65536) crypto.getRandomValues(out.subarray(at, at + 65536)); return out; };
/** Text that compresses about fourfold, different for each `seed`. */
const text = (seed: number, n: number) => {
  const words = Array.from({ length: 64 }, (_, i) => `w${seed}x${i}${'abcdefgh'.slice(0, (seed + i) % 8)}`);
  const out: string[] = [];
  for (let i = 0, length = 0; length < n; i++) { const word = words[(i * 7 + seed) % 64]!; out.push(word); length += word.length + 1; }
  return new TextEncoder().encode(out.join(' ').slice(0, n));
};

/** `env` whose FILES counts the ranged reads of shared packs. */
function countingPacks(): { env: Env; packReads: () => number } {
  let packReads = 0;
  const files = new Proxy(env.FILES, { get(target, name) {
    const value = Reflect.get(target, name, target) as unknown;
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => {
      if (name === 'get' && String(args[0]).startsWith('shared/packs/')) packReads++;
      return (value as (...a: unknown[]) => unknown).apply(target, args);
    };
  } });
  return { env: { ...env, FILES: files } as Env, packReads: () => packReads };
}

/** `env` whose FILES waits `ms` on each read and records the most index reads in flight at once, and their count. */
function slowIndexes(ms: number): { env: Env; indexReads: () => number; mostAtOnce: () => number } {
  let reads = 0, out = 0, most = 0;
  const files = new Proxy(env.FILES, { get(target, name) {
    const value = Reflect.get(target, name, target) as unknown;
    if (typeof value !== 'function') return value;
    return async (...args: unknown[]) => {
      const index = name === 'get' && String(args[0]).startsWith('shared/index/');
      if (index) { reads++; out++; most = Math.max(most, out); }
      try {
        if (name === 'get') await new Promise(resolve => setTimeout(resolve, ms));
        return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      } finally { if (index) out--; }
    };
  } });
  return { env: { ...env, FILES: files } as Env, indexReads: () => reads, mostAtOnce: () => most };
}

/** Fill `root` as the fill does: what the host names missing, in that order, one call (one pack) at a time. */
async function fill(root: Node, nodes: readonly Node[], callNodes = 1024) {
  const byHash = new Map([root, ...nodes].map(n => [n.hash, n]));
  await admitSharedRoot(env, root.hash, T0);
  let answer = await advanceSharedRoot(env, root.hash, T0);
  while (answer.state !== 'complete') {
    for (let at = 0; at < answer.missing.length; at += callNodes) {
      const call = answer.missing.slice(at, at + callNodes).map(hash => byHash.get(hash)!);
      expect((await putSharedNodes(env, root.hash, call, T0, { frames: encodeSharedFrames(call) })).refused).toEqual([]);
    }
    answer = await advanceSharedRoot(env, root.hash, T0);
  }
}

beforeEach(async () => {
  clearSharedContentCaches();
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: 'shared/', cursor });
    if (page.objects.length > 0) await env.FILES.delete(page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
});

describe('a content answer from the shared store', () => {
  it('takes at most three pack reads for an answer of about 160 nodes, each node as stored, in the order asked', async () => {
    // Nodes of 12 KiB that do not compress: about 160 to a 2 MiB answer
    const leaves = Array.from({ length: 200 }, () => node(random(12 * 1024)));
    const root = node(new TextEncoder().encode('image'), leaves);
    await fill(root, leaves);
    const counted = countingPacks();
    clearSharedContentCaches();
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), sharedContent: sharedContentSource(counted.env, () => T0) });
    const { logId } = await createLog(host, { ...creatorOptions(createLogIdentity(), 'alice'), domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os'] }] });
    // Asked as a reader walking the root asks: its links, in order
    const asked = [...leaves].sort((p, q) => p.hash < q.hash ? -1 : 1);
    const before = counted.packReads();
    const answer = await host.getContent(logId, asked.map(n => n.hash), { encodings: ['deflate-raw'] });
    expect(answer.nodes.length).toBeGreaterThan(150);
    expect(answer.nodes.length).toBeLessThanOrEqual(175);
    expect(answer.nodes.map(n => n.hash)).toEqual(asked.slice(0, answer.nodes.length).map(n => n.hash));
    for (const [i, n] of answer.nodes.entries()) expect(n.encoded).toEqual(asked[i]!.bytes);
    expect(counted.packReads() - before).toBeLessThanOrEqual(3);
  });

  it('reads the indexes of the roots a cold isolate serves from side by side, each once', async () => {
    const images = Array.from({ length: 3 }, (_, i) => {
      const leaves = [node(random(2048)), node(random(2048))];
      return { root: node(new TextEncoder().encode(`image ${i}`), leaves), leaves };
    });
    for (const { root, leaves } of images) await fill(root, leaves);
    clearSharedContentCaches();
    const slow = slowIndexes(20);
    const asked = images.map(({ leaves }) => leaves[0]!);
    expect(await readSharedNodes(slow.env, asked.map(n => n.hash), T0)).toEqual(asked.map(n => n.bytes));
    expect(slow.indexReads()).toBe(3);
    expect(slow.mostAtOnce()).toBe(3);

    // Subsequent cold isolates hydrate from the single compressed snapshot without reading per-root indexes,
    // and automatically detect when a new root completes (its root ETag changes the snapshot stamp).
    clearSharedContentCaches();
    const cached = slowIndexes(0);
    expect(await readSharedNodes(cached.env, asked.map(n => n.hash), T0)).toEqual(asked.map(n => n.bytes));
    expect(cached.indexReads()).toBe(0);

    const extraLeaf = node(random(2048));
    const extraRoot = node(new TextEncoder().encode('image extra'), [extraLeaf]);
    await fill(extraRoot, [extraLeaf]);
    clearSharedContentCaches();
    expect(await readSharedNodes(env, [asked[0]!.hash, extraLeaf.hash], T0)).toEqual([asked[0]!.bytes, extraLeaf.bytes]);
    clearSharedContentCaches();
    const afterUpdate = slowIndexes(0);
    expect(await readSharedNodes(afterUpdate.env, [asked[0]!.hash, extraLeaf.hash], T0)).toEqual([asked[0]!.bytes, extraLeaf.bytes]);
    expect(afterUpdate.indexReads()).toBe(0);
  });

  it('reads a pack in runs: across a gap of at most SHARED_RANGE_GAP_BYTES, at most SHARED_RANGE_MAX_BYTES a read; a node it lacks is null', async () => {
    // One pack, in this order: a, x (past the gap: not read), b, y (within it: read and dropped), c, then three of 900 KiB
    const a = node(random(1024)), x = node(random(SHARED_RANGE_GAP_BYTES + 1024)), b = node(random(1024)), y = node(random(SHARED_RANGE_GAP_BYTES / 2)), c = node(random(1024));
    const big = Array.from({ length: 3 }, () => node(random(900 * 1024)));
    const all = [a, x, b, y, c, ...big];
    const root = node(new TextEncoder().encode('image'), all);
    await admitSharedRoot(env, root.hash, T0);
    expect((await putSharedNodes(env, root.hash, [root, ...all], T0)).stored).toBe(all.length + 1);
    const counted = countingPacks();
    const missing = node(random(16)).hash;
    expect(await readSharedNodes(counted.env, [c.hash, a.hash, null, missing, b.hash, a.hash], T0)).toEqual([c.bytes, a.bytes, null, null, b.bytes, a.bytes]);
    // a alone, then b and c (y between them read and dropped)
    expect(counted.packReads()).toBe(2);
    // Three nodes of 900 KiB are more than SHARED_RANGE_MAX_BYTES together: two reads
    expect(SHARED_RANGE_MAX_BYTES).toBeLessThan(3 * 900 * 1024);
    expect(await readSharedNodes(counted.env, big.map(n => n.hash), T0)).toEqual(big.map(n => n.bytes));
    expect(counted.packReads()).toBe(4);
  });
});

describe('nodes at rest as Chronolog stores them', () => {
  it('keeps the frames a fill sends, and answers with them; each is named by the hash of the bytes it inflates to', async () => {
    const leaves = Array.from({ length: 40 }, (_, i) => node(text(i, 16 * 1024)));
    const root = node(new TextEncoder().encode('image'), leaves);
    for (const leaf of leaves) expect(leaf.bytes.byteLength).toBeLessThan(leaf.plain.byteLength / 2);
    await fill(root, leaves);
    // The pack holds the bodies as sent
    const packs = await env.FILES.list({ prefix: 'shared/packs/v3/' });
    const stored = new Map<string, Uint8Array>();
    for (const o of packs.objects) for (const n of decodeSharedFrames(new Uint8Array(await (await env.FILES.get(o.key))!.arrayBuffer()))) stored.set(n.hash, n.bytes);
    for (const leaf of leaves) expect(stored.get(leaf.hash)).toEqual(leaf.bytes);
    expect(await readSharedNode(env, leaves[0]!.hash, T0)).toEqual(leaves[0]!.bytes);
    // A page's log service answers with the frames, which inflate to the nodes they are named by
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), sharedContent: sharedContentSource(env, () => T0) });
    const { logId } = await createLog(host, { ...creatorOptions(createLogIdentity(), 'alice'), domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os'] }] });
    const answer = await host.getContent(logId, [root.hash], { encodings: ['deflate-raw'], closure: true });
    expect(answer.nodes.length).toBe(41);
    for (const n of answer.nodes.slice(1)) {
      expect(n.encoded).toEqual(leaves.find(l => l.hash === n.hash)!.bytes);
      expect(hashCasNode(decodeCasBody(n.encoded, 1024 * 1024))).toBe(n.hash);
    }
  });

  it('skips by hash a node the root holds, however it is sent, and refuses a frame that is not what it is named or is too large', async () => {
    const leaves = Array.from({ length: 4 }, (_, i) => node(text(i, 8 * 1024)));
    const root = node(new TextEncoder().encode('image'), leaves);
    await admitSharedRoot(env, root.hash, T0);
    expect((await putSharedNodes(env, root.hash, [root], T0)).stored).toBe(1);
    // The root waits for its leaves: one frame inflating to another node's bytes, one whose
    // stream does not inflate, one declaring more than 1 MiB: each refused, nothing stored
    const [l0, l1, l2, l3] = leaves as [Node, Node, Node, Node];
    const corrupt = l1.bytes.slice(); corrupt[corrupt.length - 3]! ^= 0xff;
    const huge = l2.bytes.slice(); new DataView(huge.buffer).setUint32(4, 2 * 1024 * 1024);
    const sent = await putSharedNodes(env, root.hash, [{ hash: l0.hash, bytes: l3.bytes }, { hash: l1.hash, bytes: corrupt }, { hash: l2.hash, bytes: huge }], T0);
    expect(sent).toEqual({ stored: 0, refused: [l0.hash, l1.hash, l2.hash].sort() });
    // Each taken as a frame; again as canonical bytes, or as bytes that are no body at all: skipped by hash, nothing stored or refused
    expect((await putSharedNodes(env, root.hash, leaves, T0)).stored).toBe(4);
    expect(await putSharedNodes(env, root.hash, leaves.map(l => ({ hash: l.hash, bytes: l.plain })), T0)).toEqual({ stored: 0, refused: [] });
    expect(await putSharedNodes(env, root.hash, leaves.map(l => ({ hash: l.hash, bytes: random(64) })), T0)).toEqual({ stored: 0, refused: [] });
    expect((await advanceSharedRoot(env, root.hash, T0)).state).toBe('complete');
  });

  it('refuses a call whose frames inflate to more than SHARED_CALL_PLAIN_BYTES, before inflating any', async () => {
    const leaf = node(text(1, 8 * 1024));
    const root = node(new TextEncoder().encode('image'), [leaf]);
    await admitSharedRoot(env, root.hash, T0);
    // Frames declaring 1 MiB each (not inflated: they would not inflate to that)
    const declared = (hash: string) => { const bytes = leaf.bytes.slice(); new DataView(bytes.buffer).setUint32(4, 1024 * 1024); return { hash, bytes }; };
    const over = Array.from({ length: SHARED_CALL_PLAIN_BYTES / (1024 * 1024) + 1 }, () => declared(node(random(16)).hash));
    await expect(putSharedNodes(env, root.hash, [root, ...over], T0)).rejects.toThrow('SHARED_BATCH_TOO_LARGE');
    expect((await env.FILES.list({ prefix: 'shared/packs/v3/' })).objects).toEqual([]);
    // Within the bound the same call is taken (the root), the rest refused one by one
    expect((await putSharedNodes(env, root.hash, [root, ...over.slice(2)], T0)).stored).toBe(1);
  });
});
