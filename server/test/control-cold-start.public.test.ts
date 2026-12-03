/**
 * Cold page objects: the first control push after eviction reports its cold-start phases in
 * `Server-Timing`, and reports how long the kept control replica took to come back: rebuilt from
 * the stored inputs, or restored from its persisted state (`control_replica`), folding only newer ops.
 */
import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  bytesToHex, createLogGenesis, createSigningIdentity, encodeLogGenesis, encodeSignedOperation,
  genesisLogId, hexToBytes, signOperationCore, type SigningIdentity, type TopicUpdate,
} from '@chronolog/peer-session';
import { authorityRecord } from '../../contract/authority.mjs';
import { syncRequest } from './sync-v3';
import { createTestPage } from './public-fixture';
import { inDO, testWrapKey } from './helpers';
import type { Tendril } from '../src/tendril';
import { REPLICA_STATE_CHUNK_BYTES, REPLICA_STATE_CHUNK_PREFIX, REPLICA_STATE_MAX_BYTES } from '../src/control-replay';
import { sha256Hex } from '../src/ids';

const hostKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;
async function body(response: Response): Promise<any> {
  const value = await response.json();
  if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}

/** A private open-admission page whose creator can sign any number of control ops. */
async function rootedPage() {
  const page = await createTestPage();
  const root = await createSigningIdentity(), rootWrap = testWrapKey();
  const created = await createLogGenesis({
    creator: { publicKey: root.publicKey, wrapKey: rootWrap, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true, hostPublicKey: hostKey,
  });
  const genesisBytes = encodeLogGenesis(created.genesis);
  const logIdBytes = genesisLogId(genesisBytes);
  await body(await page.ownerApi('POST', 'peers/enrollment', {
    action: 'initialize', genesis: authorityRecord(genesisBytes),
    casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
  }));
  let tick = 0;
  const sign = async (signer: SigningIdentity, updates: readonly TopicUpdate[]) => encodeSignedOperation(await signOperationCore({
    version: 1, logId: logIdBytes, author: hexToBytes(signer.publicKey), operationId: crypto.randomUUID(),
    authorTimestampMs: BigInt(Date.now() + tick++), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public', updates,
  }, signer.privateKey));
  /** One root-signed `$admission` op adding a reader. */
  const memberOp = async () => {
    const member = await createSigningIdentity();
    return sign(root, [{ topic: '$admission', input: {
      action: 'setMember', member: { publicKey: member.publicKey, wrapKey: testWrapKey(), reader: true, writer: false, administrator: false, publisher: false },
    } }]);
  };
  const id = (await body(await page.api('GET', ''))).id as string;
  return { page, id, memberOp };
}

const timings = (header: string | null): Record<string, { dur: number; desc?: string }> => Object.fromEntries((header ?? '').split(',').map(entry => entry.trim()).filter(Boolean).map(entry => {
  const [name, ...params] = entry.split(';');
  const dur = Number(params.find(p => p.startsWith('dur='))?.slice(4) ?? 0);
  const desc = params.find(p => p.startsWith('desc='))?.slice(5).replace(/^"|"$/g, '');
  return [name, { dur, ...(desc ? { desc } : {}) }];
}));

/** The stored inputs replayed from scratch in one shot (no kept replica, no VM images). */
const reference = async (t: Tendril) => {
  const { replayStoredControl } = await import('../src/control-replay');
  const { readStoredGenesisBytes } = await import('../src/control-state');
  return (await replayStoredControl(t, readStoredGenesisBytes(t)!)).control;
};
const roots = (c: { stateRoot: string; historyDigest: string; executionState: Readonly<Record<string, string>> }) =>
  ({ stateRoot: c.stateRoot, historyDigest: c.historyDigest, executionState: c.executionState });

/** Flush the debounced replica-state save, then run `work` on the page object. */
const flushed = <T>(id: string, work: (t: Tendril, key: string) => T | Promise<T>) => inDO(id, async t => {
  const { persistControlReplica, REPLICA_STATE_KEY } = await import('../src/control-replay');
  await persistControlReplica(t);
  return work(t, REPLICA_STATE_KEY);
});

interface SavedState {
  format: string;
  kernel: string;
  logId: string;
  state: { hash: string; byteLength: number; chunks: number };
}
interface SavedSnapshot { header: SavedState; chunks: { k: string; value: string }[] }
const snapshot = (id: string): Promise<SavedSnapshot> => flushed(id, (t, key) => {
  const header = t.db.get<SavedState | null>(key, null);
  if (!header) throw new Error('Expected persisted control replica');
  return { header, chunks: t.db.all<{ k: string; v: string }>('SELECT k,v FROM meta WHERE k GLOB ? ORDER BY k', `${REPLICA_STATE_CHUNK_PREFIX}*`)
    .map(row => ({ k: row.k, value: JSON.parse(row.v) as string })) };
});
const restoreSnapshot = (id: string, saved: SavedSnapshot) => flushed(id, (t, key) => t.ctx.storage.transactionSync(() => {
  for (const { k } of t.db.all<{ k: string }>('SELECT k FROM meta WHERE k GLOB ?', `${REPLICA_STATE_CHUNK_PREFIX}*`)) t.db.del(k);
  for (const { k, value } of saved.chunks) t.db.set(k, value);
  t.db.set(key, saved.header);
}));
const stateBytes = (saved: SavedSnapshot): Uint8Array => {
  const bytes = new Uint8Array(saved.header.state.byteLength);
  for (let index = 0; index < saved.header.state.chunks; index++) {
    const text = saved.chunks.find(part => part.k === `${REPLICA_STATE_CHUNK_PREFIX}${saved.header.state.hash}:${index}`)!.value;
    bytes.set(Uint8Array.from(atob(text), c => c.charCodeAt(0)), index * REPLICA_STATE_CHUNK_BYTES);
  }
  return bytes;
};
const changedState = async (original: SavedSnapshot, bytes: Uint8Array): Promise<SavedSnapshot> => {
  const hash = await sha256Hex(bytes);
  const chunks: SavedSnapshot['chunks'] = [];
  for (let offset = 0; offset < bytes.length; offset += REPLICA_STATE_CHUNK_BYTES) {
    const part = bytes.subarray(offset, offset + REPLICA_STATE_CHUNK_BYTES);
    let binary = '';
    for (let i = 0; i < part.length; i += 0x8000) binary += String.fromCharCode(...part.subarray(i, i + 0x8000));
    chunks.push({ k: `${REPLICA_STATE_CHUNK_PREFIX}${hash}:${chunks.length}`, value: btoa(binary) });
  }
  return { header: { ...original.header, state: { hash, byteLength: bytes.length, chunks: chunks.length } }, chunks };
};

/** Push `ops` through the authority in batches of 50 (warm, no Server-Timing). */
async function pushAll(id: string, ops: readonly Uint8Array[]): Promise<void> {
  for (let i = 0; i < ops.length; i += 50) {
    const pushed = await inDO(id, async t => (await (await import('../src/authority')).syncControlState(t, null, { publicOps: ops.slice(i, i + 50) })).addedOps);
    expect(pushed).toBe(Math.min(50, ops.length - i));
  }
}

/** Evict the page, push one op cold, and return its Server-Timing phases and wall time. */
async function coldPush(page: Awaited<ReturnType<typeof rootedPage>>) {
  await page.page.restart();
  let header: string | null = null;
  const started = Date.now();
  expect((await syncRequest(async (scope, bytes) => {
    const response = await page.page.ownerSync(scope, bytes);
    header = response.headers.get('Server-Timing');
    return response;
  }, 'control', [await page.memberOp()])).reply!.accepted).toBe(1);
  return { wallMs: Date.now() - started, phases: timings(header) };
}

/** The current control state (the replica the pushes were judged on) equals a one-shot replay. */
const expectFullReplayRoots = (id: string) => inDO(id, async t => {
  const { readControlState } = await import('../src/control-replay');
  expect(roots((await readControlState(t))!.control)).toEqual(roots(await reference(t)));
});

it('reports cold-start phases of the first control push after eviction: a rebuild, and a restore folding only newer ops; both equal a full replay', async () => {
  const page = await rootedPage();
  const { id, memberOp } = page;
  const report: unknown[] = [];
  let held = 0;
  const NEWER = 5;
  for (const size of [80, 300]) {
    // The state persisted before the last few ops: a restore resumes from it.
    const older: Uint8Array[] = [];
    for (; held < size - NEWER; held++) older.push(await memberOp());
    await pushAll(id, older);
    const saved = await snapshot(id);
    expect(saved.header).not.toBeNull();
    expect(saved.chunks).toHaveLength(saved.header.state.chunks);
    expect(saved.chunks.every(part => part.value.length <= 4 * Math.ceil(REPLICA_STATE_CHUNK_BYTES / 3))).toBe(true);
    if (size === 300) {
      // Exercise a multi-megabyte cache while every stored shard remains independently bounded.
      expect(4 * Math.ceil(saved.header.state.byteLength / 3)).toBeGreaterThan(2 * 1024 * 1024);
    }
    const newer: Uint8Array[] = [];
    for (; held < size; held++) newer.push(await memberOp());
    await pushAll(id, newer);

    // Before: no persisted state, the cold push rebuilds the replica from every stored op.
    await flushed(id, (t, key) => t.db.del(key));
    const rebuild = await coldPush(page);
    held++;
    expect(rebuild.phases['do-construct']).toBeDefined();
    expect(rebuild.phases['do-first-request']).toBeDefined();
    expect(rebuild.phases['control-replica-open']).toBeDefined();
    expect(rebuild.phases['control-replica-fold']?.desc).toBe(`${size} ops`);
    expect(rebuild.phases['control-replica-restore']).toBeUndefined();
    expect(rebuild.phases.object).toBeDefined();
    await expectFullReplayRoots(id);

    // After: the state saved before the newer ops; the cold push folds only the ops it does not cover.
    await restoreSnapshot(id, saved);
    const restore = await coldPush(page);
    expect(restore.phases['control-replica-restore']?.desc).toBe(`resumed ${held - (size - NEWER)}/${held} ops`);
    expect(restore.phases['control-replica-fold']).toBeUndefined();
    held++;
    await expectFullReplayRoots(id);

    // A warm push reports no cold phases.
    let warmHeader: string | null = null;
    const warmStart = Date.now();
    expect((await syncRequest(async (scope, bytes) => {
      const response = await page.page.ownerSync(scope, bytes);
      warmHeader = response.headers.get('Server-Timing');
      return response;
    }, 'control', [await memberOp()])).reply!.accepted).toBe(1);
    const warmMs = Date.now() - warmStart;
    held++;
    const warm = timings(warmHeader);
    expect(warm['do-construct']).toBeUndefined();
    expect(warm['control-replica-fold']).toBeUndefined();
    expect(warm['control-replica-restore']).toBeUndefined();
    report.push({ ops: size, cacheBytes: saved.header.state.byteLength, cacheChunks: saved.header.state.chunks, rebuild, restore, warmMs });
  }
  console.info('Cold control push', JSON.stringify(report));
}, 600_000);

it('rebuilds from the stored inputs when the persisted replica state is corrupt or another log\'s', async () => {
  const page = await rootedPage(), other = await rootedPage();
  const ops: Uint8Array[] = [];
  for (let i = 0; i < 12; i++) ops.push(await page.memberOp());
  await pushAll(page.id, ops);
  const otherOps: Uint8Array[] = [];
  for (let i = 0; i < 3; i++) otherOps.push(await other.memberOp());
  await pushAll(other.id, otherOps);
  const own = await snapshot(page.id);
  const foreign = await snapshot(other.id);
  expect(own.header.logId).not.toBe(foreign.header.logId);
  let held = ops.length;
  const ownBytes = stateBytes(own);
  const cases: Array<[string, SavedSnapshot]> = [
    ['garbage', await changedState(own, crypto.getRandomValues(new Uint8Array(512)))],
    ['truncated', await changedState(own, ownBytes.subarray(0, Math.floor(ownBytes.length / 2)))],
    // Another log's state relabeled as this log's: Chronolog itself refuses it.
    ['foreign', { ...foreign, header: { ...foreign.header, logId: own.header.logId } }],
  ];
  for (const [name, saved] of cases) {
    await restoreSnapshot(page.id, saved);
    const { phases } = await coldPush(page);
    expect(phases['control-replica-restore']?.desc, name).toBe(`rebuilt ${held}/${held} ops`);
    held++;
    await expectFullReplayRoots(page.id);
  }
  const first = own.chunks[0]!;
  const wrongChunk = { ...first, value: (first.value[0] === 'A' ? 'B' : 'A') + first.value.slice(1) };
  const invalid: Array<[string, SavedSnapshot]> = [
    ['missing chunk', { ...own, chunks: own.chunks.slice(1) }],
    ['wrong checksum', { ...own, chunks: [wrongChunk, ...own.chunks.slice(1)] }],
    ['oversized state', { ...own, header: { ...own.header, state: { ...own.header.state, byteLength: REPLICA_STATE_MAX_BYTES + 1 } } }],
    ['wrong chunk count', { ...own, header: { ...own.header, state: { ...own.header.state, chunks: own.header.state.chunks + 1 } } }],
  ];
  for (const [name, saved] of invalid) {
    await restoreSnapshot(page.id, saved);
    const { phases } = await coldPush(page);
    expect(phases['control-replica-restore'], name).toBeUndefined();
    expect(phases['control-replica-fold']?.desc, name).toBe(`${held} ops`);
    held++;
    await expectFullReplayRoots(page.id);
  }
  // A foreign envelope (its own logId) is not even offered to Chronolog: a plain rebuild.
  await restoreSnapshot(page.id, foreign);
  const { phases } = await coldPush(page);
  expect(phases['control-replica-restore']).toBeUndefined();
  expect(phases['control-replica-fold']?.desc).toBe(`${held} ops`);
  await expectFullReplayRoots(page.id);
}, 300_000);

it('keeps the previous complete replica cache when replacing its manifest fails', async () => {
  const page = await rootedPage();
  await pushAll(page.id, [await page.memberOp()]);
  const before = await snapshot(page.id);
  const newer = await page.memberOp();
  await inDO(page.id, async t => {
    const { syncControlState } = await import('../src/authority');
    const { persistControlReplica, REPLICA_STATE_KEY } = await import('../src/control-replay');
    expect((await syncControlState(t, null, { publicOps: [newer] })).addedOps).toBe(1);
    const original = t.db.set.bind(t.db);
    let attempts = 0;
    t.db.set = (key, value) => {
      if (key === REPLICA_STATE_KEY) { attempts++; throw new Error('Injected replica manifest write failure'); }
      original(key, value);
    };
    try { await persistControlReplica(t); }
    finally { t.db.set = original; }
    expect(attempts).toBe(1);
    expect(t.db.get(REPLICA_STATE_KEY, null)).toEqual(before.header);
    expect(t.db.all<{ k: string; v: string }>('SELECT k,v FROM meta WHERE k GLOB ? ORDER BY k', `${REPLICA_STATE_CHUNK_PREFIX}*`)
      .map(row => ({ k: row.k, value: JSON.parse(row.v) as string }))).toEqual(before.chunks);
  });
  const { phases } = await coldPush(page);
  expect(phases['control-replica-restore']?.desc).toBe('resumed 1/2 ops');
  await expectFullReplayRoots(page.id);
  const replacement = await snapshot(page.id);
  expect(replacement.header.state.hash).not.toBe(before.header.state.hash);
  expect(replacement.chunks).toHaveLength(replacement.header.state.chunks);
  expect(replacement.chunks.every(part => part.k.startsWith(`${REPLICA_STATE_CHUNK_PREFIX}${replacement.header.state.hash}:`))).toBe(true);
});
