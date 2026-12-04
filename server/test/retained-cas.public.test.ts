// Retained CAS (retained-cas.ts): a private release's ciphertext (group content: an enc-blob
// manifest and its chunks) is kept in R2 only while public `$publications.retained` names it, is
// served to the page's readers through the CAS mirror, and is dropped once no retained set
// reaches it. The host never holds a key or a path.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { bytesToHex, createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { encodeCasNode, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createCasMirrorClient } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { synchronizeHost } from '../../session/host-sync.mjs';
import { collectRetainedCas, putRetainedNode } from '../src/retained-cas';
import { readControlState } from '../src/control-replay';
import { create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;
const hostFetch = (h: Handle) => ((url: string, init: RequestInit) => req(String(url), {
  ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
})) as typeof fetch;

async function privatePage() {
  const h = await create();
  const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts?: string[] };
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: device.identity, wrapKey: device.wrapKey.publicKey,
    hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata.admissionAccounts ?? [], privateLog: true, topics: {},
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200);
  const session = await createApplicationSession({
    device, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
  });
  return { h, session };
}

async function contentNodes(session: any, id: string) {
  const out: { hash: string; bytes: Uint8Array }[] = [];
  const manifest = await session.cas.get(id, 'public');
  out.push({ hash: id, bytes: encodeCasNode(manifest.bytes, manifest.links) });
  for (const link of manifest.links) {
    const chunk = await session.cas.get(link, 'public');
    out.push({ hash: link, bytes: encodeCasNode(chunk.bytes, chunk.links) });
  }
  return out;
}

const retain = async (session: any, key: string, roots: string[] | null) => {
  const op = await session.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input: { action: 'retain', key, roots } }] });
  const done = await op.materialized();
  expect(`${done.outcome}:${done.rejectionCode ?? ''}`).toBe('accepted:');
};

const where = (h: Handle, hash: string) => inDO(h.id, async t => ({
  control: Boolean(t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)),
  retained: t.db.get(`rcas:${hash}`, null) !== null,
  r2: (await t.env.FILES!.head(`t/${t.tid}/rcas/${hash}`)) !== null,
}));

describe('retained CAS', () => {
  it('counts parallel writes once and keeps the remaining bytes when upgrading the counter during collection', async () => {
    const { h, session } = await privatePage();
    const peers = { syncEndpoint: { baseUrl: `${h.page_url}_tendril`, fetch: hostFetch(h) } };
    const firstKey = '1'.repeat(64), secondKey = '2'.repeat(64);
    try {
      const first = await session.content.put(new Uint8Array(100).fill(1), { visibility: 'private' });
      const second = await session.content.put(new Uint8Array(200).fill(2), { visibility: 'private' });
      const [nodeA] = await contentNodes(session, first.id);
      const [nodeB] = await contentNodes(session, second.id);
      await retain(session, firstKey, [first.id]);
      await retain(session, secondKey, [second.id]);
      await synchronizeHost(session, peers);
      await inDO(h.id, async t => {
        const state = await readControlState(t);
        const results = await Promise.all([nodeA!, nodeB!, nodeA!].map(node => putRetainedNode(t, state, node.hash, node.bytes)));
        expect(results).toEqual([true, true, true]);
        expect(t.db.get('rcas_total_bytes_v2', null)).toBe(nodeA!.bytes.byteLength + nodeB!.bytes.byteLength);
        t.db.del('rcas_total_bytes_v2');
        t.db.set('rcas_total_bytes', 0);
      });
      await retain(session, firstKey, null);
      await synchronizeHost(session, peers);
      await inDO(h.id, async t => {
        await collectRetainedCas(t, (await readControlState(t))!);
        expect(t.db.get('rcas_total_bytes_v2', null)).toBe(nodeB!.bytes.byteLength);
      });
    } finally { await session.close(); }
  }, 180_000);

  it('acknowledges a complete attachment and collects shared chunks after the last signed reference is released', async () => {
    const { h, session } = await privatePage();
    const base = h.page_url + '_tendril', fetcher = hostFetch(h);
    const peers = { syncEndpoint: { baseUrl: base, fetch: fetcher } };
    const id = '1'.repeat(64), other = '2'.repeat(64);
    const head = (lease: string) => fetcher(base + '/cas/attachments?attachment=' + lease, { method: 'HEAD' });
    const mirror = createCasMirrorClient(base, { fetch: (url, init) => fetcher(String(url) + '?attachment=' + id, init) });
    try {
      const ref = await session.content.put(new Uint8Array(180000), { visibility: 'private', deduplicate: true });
      const nodes = await contentNodes(session, ref.id);
      async function change(action: string, lease: string, root = ref.id) {
        const op = await session.submit({ visibility: 'public', updates: [{ topic: '$retention', input: { action, id: lease, root } }] });
        expect((await op.materialized()).outcome).toBe('accepted');
        await synchronizeHost(session, peers);
      }
      await change('retain', id);
      await change('retain', other);
      expect((await head(id)).status).toBe(404);
      expect(await mirror.pushSubgraph(ref.id, nodes.slice(0, 1))).toBe(true);
      expect((await head(id)).status).toBe(404);
      expect(await mirror.pushSubgraph(ref.id, nodes)).toBe(true);
      expect((await head(id)).status).toBe(200);
      // An already mirrored chunk cannot serve as an attachment manifest or keep itself alive.
      const invalid = '3'.repeat(64), chunk = nodes[1]!.hash;
      await change('retain', invalid, chunk);
      expect((await head(invalid)).status).toBe(404);
      await change('release', id);
      expect((await head(id)).status).toBe(403);
      expect((await head(other)).status).toBe(200);
      await change('release', other);
      await inDO(h.id, async t => { await collectRetainedCas(t, (await readControlState(t))!); });
      expect((await where(h, ref.id)).retained).toBe(false);
      expect((await where(h, chunk)).retained).toBe(false);
    } finally { await session.close(); }
  }, 180_000);

  it('keeps retained ciphertext in R2, serves it to readers only, and drops it when no set names it', async () => {
    const { h, session } = await privatePage();
    const peers = { syncEndpoint: { baseUrl: `${h.page_url}_tendril`, fetch: hostFetch(h) } };
    const mirror = createCasMirrorClient(`${h.page_url}_tendril`, { fetch: hostFetch(h) });
    try {
      const secret = new TextEncoder().encode(`app.mjs: export const title = "Top Secret Clinic";`.repeat(3000));
      const ref = await session.content.put(secret, { visibility: 'private', deduplicate: true });
      const nodes = await contentNodes(session, ref.id);
      expect(nodes.length).toBeGreaterThan(2);
      const key = 'a'.repeat(64);
      await retain(session, key, [ref.id]);
      await synchronizeHost(session, peers);

      expect(await mirror.pushSubgraph(ref.id, nodes)).toBe(true);
      for (const node of nodes) expect(await where(h, node.hash)).toEqual({ control: false, retained: true, r2: true });
      // The host holds ciphertext only.
      const stored = await inDO(h.id, async t => new Uint8Array(await (await t.env.FILES!.get(`t/${t.tid}/rcas/${nodes[1]!.hash}`))!.arrayBuffer()));
      expect(new TextDecoder().decode(stored).includes('Top Secret')).toBe(false);

      // A reader (the owner here) gets the node; an anonymous visitor does not.
      const got = await mirror.fetchNode(nodes[1]!.hash);
      expect(got?.hash).toBe(nodes[1]!.hash);
      const anon = await req(`${h.page_url}_tendril/cas/sha256-${nodes[1]!.hash}`, { anonymous: true, redirect: 'manual' });
      expect(anon.status).not.toBe(200);

      // Dropping the key releases every node it reached.
      await retain(session, key, null);
      await synchronizeHost(session, peers);
      await inDO(h.id, async t => {
        const { readControlState } = await import('../src/control-replay');
        const { collectRetainedCas } = await import('../src/retained-cas');
        await collectRetainedCas(t, (await readControlState(t))!);
      });
      for (const node of nodes) expect(await where(h, node.hash)).toEqual({ control: false, retained: false, r2: false });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('promotes ciphertext uploaded before its retain reached the host', async () => {
    const { h, session } = await privatePage();
    const peers = { syncEndpoint: { baseUrl: `${h.page_url}_tendril`, fetch: hostFetch(h) } };
    const mirror = createCasMirrorClient(`${h.page_url}_tendril`, { fetch: hostFetch(h) });
    try {
      await synchronizeHost(session, peers);
      const ref = await session.content.put(new Uint8Array(150_000).fill(7), { visibility: 'private', deduplicate: true });
      const nodes = await contentNodes(session, ref.id);
      expect(await mirror.pushSubgraph(ref.id, nodes)).toBe(true);
      expect((await where(h, ref.id)).retained).toBe(false);
      await retain(session, 'b'.repeat(64), [ref.id]);
      await synchronizeHost(session, peers);
      await inDO(h.id, async t => {
        const { readControlState } = await import('../src/control-replay');
        const { collectRetainedCas } = await import('../src/retained-cas');
        await collectRetainedCas(t, (await readControlState(t))!);
      });
      for (const node of nodes) expect(await where(h, node.hash)).toMatchObject({ retained: true, r2: true });
    } finally {
      await session.close();
    }
  }, 180_000);
});
