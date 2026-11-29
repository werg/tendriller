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
    const saved = await flushed(id, (t, key) => t.db.get<unknown>(key, null));
    expect(saved).not.toBeNull();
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
    await flushed(id, (t, key) => t.db.set(key, saved));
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
    report.push({ ops: size, rebuild, restore, warmMs });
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
  type Saved = { format: string; kernel: string; logId: string; state: string };
  const own = (await flushed(page.id, (t, key) => t.db.get<Saved | null>(key, null)))!;
  const foreign = (await flushed(other.id, (t, key) => t.db.get<Saved | null>(key, null)))!;
  expect(own.logId).not.toBe(foreign.logId);
  let held = ops.length;
  const bytes = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const base64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));
  const cases: Array<[string, Saved]> = [
    ['garbage', { ...own, state: base64(crypto.getRandomValues(new Uint8Array(512))) }],
    ['truncated', { ...own, state: base64(bytes(own.state).subarray(0, Math.floor(bytes(own.state).length / 2))) }],
    // Another log's state relabeled as this log's: Chronolog itself refuses it.
    ['foreign', { ...foreign, logId: own.logId }],
  ];
  for (const [name, saved] of cases) {
    await flushed(page.id, (t, key) => t.db.set(key, saved));
    const { phases } = await coldPush(page);
    expect(phases['control-replica-restore']?.desc, name).toBe(`rebuilt ${held}/${held} ops`);
    held++;
    await expectFullReplayRoots(page.id);
  }
  // A foreign envelope (its own logId) is not even offered to Chronolog: a plain rebuild.
  await flushed(page.id, (t, key) => t.db.set(key, foreign));
  const { phases } = await coldPush(page);
  expect(phases['control-replica-restore']).toBeUndefined();
  expect(phases['control-replica-fold']?.desc).toBe(`${held} ops`);
  await expectFullReplayRoots(page.id);
}, 300_000);
