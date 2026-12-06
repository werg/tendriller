import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, encodeSignedOperation, genesisLogId, hexToBytes, openApplicationDevice, operationIdDigest, signOperationCore, type ApplicationSession,
} from '@chronolog/peer-session';
import { MemoryBytesStore, readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { decodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { readControlState, replayStoredControl } from '../src/control/replay';
import { create, inDO, req, type Handle } from './helpers';

/**
 * Stored control ops are the page's complete control history: nothing deletes them, so a page
 * past the old 2,048-op compaction threshold keeps a complete cold boot, a matching snapshot
 * coverage, settled sync id sets and author-time order (a late earlier op is folded, not refused).
 */
const origin = (h: Handle) => new URL(h.page_url).origin;
const OLD_COMPACTION_THRESHOLD = 2048;

/** One synchronization; returns the number of control ops the replica pushed. */
async function syncWithHost(h: Handle, session: ApplicationSession): Promise<number> {
  let pushed = 0;
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: ((url: string, init: RequestInit) => {
      if (String(url).endsWith('/sync/control') && init.body instanceof Uint8Array) pushed += decodeHttpSyncPayload(init.body).push.length ?? 0;
      return req(String(url), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) } });
    }) as typeof fetch,
  });
  try { await link.synchronize(); } finally { link.close(); }
  return pushed;
}

async function bootstrap(h: Handle) {
  const response = await req(`${h.page_url}_tendril/application?bootstrap=1`, { headers: { Origin: origin(h) } });
  expect(response.status).toBe(200);
  return (await response.json() as any).control as { publicOps: unknown[] };
}

async function privatePage() {
  const h = await create();
  const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] };
  const created = await createPageGenesis({
    identity: aliceDev.identity, wrapKey: aliceDev.wrapKey.publicKey,
    hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata.admissionAccounts,
    privateLog: true, topics: { db: { module: 'chronolog/sql' } },
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200);
  const alice = await createApplicationSession({
    device: aliceDev, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
  });
  return { h, alice, logId: bytesToHex(genesisLogId(created.genesisBytes)), genesisBytes: created.genesisBytes };
}

const controlUpdate = (i: number) => ({topic:'$admission',input:{action:'setAgentGrant',grant:{writer:(i & 1) === 0}}});

/** One cheap administrator control op. */
const controlOp = (alice: ApplicationSession, i: number, authorTimestampMs?: bigint) => alice.submit({
  visibility: 'public',
  updates: [controlUpdate(i)],
  ...(authorTimestampMs === undefined ? {} : { authorTimestampMs }),
} as any);

/** Batch original signed fixture operations; each receiver still replays the complete history. */
async function populateControlHistory(alice: ApplicationSession, count: number): Promise<string> {
  let batch: Uint8Array[] = [], last = '';
  for (let i = 0; i < count; i++) {
    const signed = await signOperationCore({
      version: 1, logId: hexToBytes(alice.logId), author: hexToBytes(alice.identity.publicKey),
      authorTimestampMs: BigInt(10_000 + i * 10), operationId: `control-history-${i}`,
      nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public',
      updates: [controlUpdate(i)],
    }, alice.device.identity.privateKey);
    batch.push(encodeSignedOperation(signed));
    last = bytesToHex(operationIdDigest(signed.coreBytes));
    if (batch.length === 128 || i === count - 1) {
      await alice.mergeFacts({publicOps:batch,encryptedEnvelopes:[],casNodes:[],retentions:[],evidence:[]});
      batch = [];
    }
  }
  return last;
}

describe('control history is never compacted away', () => {
  it('keeps every control op past the old compaction threshold: settled sync, complete cold boot, snapshot coverage, late earlier op', async () => {
    const { h, alice, logId, genesisBytes } = await privatePage();
    try {
      const total = OLD_COMPACTION_THRESHOLD + 40;
      const last = await alice.operations.get(await populateControlHistory(alice,total));
      expect(await last!.materialized({timeoutMs:300_000})).toMatchObject({outcome:'accepted',rejectionCode:null});
      expect(await syncWithHost(h, alice)).toBeGreaterThan(OLD_COMPACTION_THRESHOLD);

      // Settled: a second synchronization offers nothing (no re-offer of ids the host forgot).
      expect(await syncWithHost(h, alice)).toBe(0);
      const held = await inDO(h.id, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n);
      expect(held).toBeGreaterThan(OLD_COMPACTION_THRESHOLD);

      // Cold boot (after a restart) ships every stored op.
      await inDO(h.id, t => { t.ctx.abort('cold restart'); }).catch(() => {});
      expect((await bootstrap(h)).publicOps).toHaveLength(held);

      // A control snapshot over the whole log still matches the host's coverage.
      const bundle = (await alice.exportControlSnapshot({ includeReachableCas: false }))!;
      const header = (await readSnapshotBundleHeader(bundle, logId))!;
      expect(header.ops.count).toBe(held);
      const upload = await req(`${h.page_url}_tendril/peers/control-snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bundle,
      });
      expect(upload.status, await upload.clone().text()).toBe(201);

      // A late op stamped before everything else is folded by the host in author-time order.
      const early = await controlOp(alice, -1, 1_000n);
      expect((await early.materialized({timeoutMs:300_000})).outcome).toBe('accepted');
      expect(await syncWithHost(h, alice)).toBe(1);
      const after = await inDO(h.id, async t => {
        const kept = (await readControlState(t))!;
        const replayed = await replayStoredControl(t, genesisBytes);
        return { count: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n, kept: kept.control.stateRoot, replayed: replayed.control.stateRoot };
      });
      expect(after.count).toBe(held + 1);
      expect(after.kept).toBe(after.replayed);
      expect(alice.partitionRoots().public).toBeDefined();
    } finally { await alice.close(); }
  }, 600_000);
});
