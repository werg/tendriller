/**
 * Cold page objects: the first control push after eviction reports its cold-start phases in
 * `Server-Timing`, and reports how long the kept control replica took to come back.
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
const roots = (c: { stateRoot: string; historyDigest: string; seenOpsRoot: string }) => ({ stateRoot: c.stateRoot, historyDigest: c.historyDigest, seenOpsRoot: c.seenOpsRoot });

it('reports cold-start phases of the first control push after eviction; the rebuilt replica equals a full replay', async () => {
  const { page, id, memberOp } = await rootedPage();
  const report: unknown[] = [];
  let held = 0;
  for (const size of [80, 300]) {
    const ops: Uint8Array[] = [];
    for (; held < size; held++) ops.push(await memberOp());
    for (let i = 0; i < ops.length; i += 50) {
      const pushed = await inDO(id, async t => (await (await import('../src/authority')).syncControlState(t, null, { publicOps: ops.slice(i, i + 50) })).addedOps);
      expect(pushed).toBe(Math.min(50, ops.length - i));
    }
    await page.restart();
    let header: string | null = null;
    const send = async (scope: 'control' | 'mailbox', bytes: Uint8Array) => {
      const response = await page.ownerSync(scope, bytes);
      header = response.headers.get('Server-Timing');
      return response;
    };
    const started = Date.now();
    expect((await syncRequest(send, 'control', [await memberOp()])).reply!.accepted).toBe(1);
    const wallMs = Date.now() - started;
    held++;
    const phases = timings(header);
    expect(phases['do-construct']).toBeDefined();
    expect(phases['do-first-request']).toBeDefined();
    expect(phases['control-replica-open']).toBeDefined();
    expect(phases['control-replica-fold']?.desc).toBe(`${size} ops`);
    expect(phases.object).toBeDefined();
    // The replica the cold push was judged on (and every later push) equals a one-shot replay.
    await inDO(id, async t => {
      const { readControlState } = await import('../src/control-replay');
      expect(roots((await readControlState(t))!.control)).toEqual(roots(await reference(t)));
    });
    // A warm push reports no cold phases.
    let warmHeader: string | null = null;
    const warmStart = Date.now();
    expect((await syncRequest(async (scope, bytes) => {
      const response = await page.ownerSync(scope, bytes);
      warmHeader = response.headers.get('Server-Timing');
      return response;
    }, 'control', [await memberOp()])).reply!.accepted).toBe(1);
    const warmMs = Date.now() - warmStart;
    held++;
    const warm = timings(warmHeader);
    expect(warm['do-construct']).toBeUndefined();
    expect(warm['control-replica-fold']).toBeUndefined();
    report.push({ ops: size, wallMs, warmMs, phases });
  }
  console.info('Cold control push', JSON.stringify(report));
}, 600_000);
