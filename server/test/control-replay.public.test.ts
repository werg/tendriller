import { testPeerId } from './helpers';
/**
 * The host's kept control replica (`control/replay.ts`): committed states are
 * adopted at once and persisted after the response, rejected and refused ops
 * never stay in the replica, and a push costs what its new ops cost. The last
 * test reports host time per admission push as the page's history grows, with
 * a control read sent right behind each change notification, as a browser does.
 */
import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  bytesToHex, createLogGenesis, createSigningIdentity, decodeRecord, encodeLogGenesis, encodeRecord, encodeSignedOperation,
  genesisLogId, hexToBytes, signOperationCore, signRecord, type SigningIdentity, type TopicUpdate,
} from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { syncRequest } from './sync-v3';
import { createTestPage } from './public-fixture';
import { inDO, testWrapKey } from './helpers';
import type { Tendril } from '../src/tendril';

const hostKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;
const rec = (value: unknown) => authorityRecord(encodeRecord(value));
interface Device { identity: SigningIdentity; wrapKey: string }
const device = async (): Promise<Device> => ({ identity: await createSigningIdentity(), wrapKey: testWrapKey() });
async function body(response: Response): Promise<any> {
  const value = await response.json();
  if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}

/** A page rooted at `root` with attested admission; `admitOp()` enrolls a new device and signs its admission. */
async function rootedPage() {
  const page = await createTestPage();
  const root = await device();
  const { admissionAccounts, selection } = await body(await page.ownerApi('GET', 'application'));
  const created = await createLogGenesis({
    creator: { publicKey: root.identity.publicKey, wrapKey: root.wrapKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true, hostPublicKey: hostKey,
  });
  const genesis = structuredClone(created.genesis);
  (genesis.initialTopics.$admission as any).admission = {
    mode: 'attested', hostKey, accounts: [...admissionAccounts], grant: { reader: true, writer: true, administrator: true }, invites: [],
  };
  const genesisBytes = encodeLogGenesis(genesis);
  const logIdBytes = genesisLogId(genesisBytes), logId = bytesToHex(logIdBytes);
  await body(await page.ownerApi('POST', 'peers/enrollment', {
    action: 'initialize', genesis: authorityRecord(genesisBytes),
    casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
  }));
  const signAs = async (signer: SigningIdentity, updates: readonly TopicUpdate[]) => encodeSignedOperation(await signOperationCore({
    version: 1, logId: logIdBytes, author: hexToBytes(signer.publicKey), operationId: crypto.randomUUID(),
    authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public', updates,
  }, signer.privateKey));
  const sign = (updates: readonly TopicUpdate[]) => signAs(root.identity, updates);
  const admitOp = async () => {
    const member = await device();
    const proof = await signRecord('chronolog/enrollment-request/v2', {
      applicationId: selection.id, publicKey: member.identity.publicKey, wrapKey: member.wrapKey,
      issuedAt: Date.now(), nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
    }, member.identity);
    const attestation = decodeRecord(authorityRecordBytes((await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'enroll', proof: rec(proof) }))).attestation));
    return sign([{ topic: '$admission', input: {
      action: 'setMember', attestation: attestation as any,
      member: { publicKey: member.identity.publicKey, wrapKey: member.wrapKey, reader: true, writer: true, administrator: false, publisher: false },
    } }]);
  };
  const id = (await body(await page.api('GET', ''))).id as string;
  return { page, id, admitOp, sign, signAs, logId };
}

/** The `stateRoot` of the persisted control cache, or null. */
const persistedRoot = (t: Tendril): string | null => {
  const text = t.db.get<string | null>('control_cache', null);
  return text ? JSON.parse(text).control.stateRoot : null;
};
const settle = async (t: Tendril, root: string) => {
  for (let i = 0; i < 200 && persistedRoot(t) !== root; i++) await new Promise(resolve => setTimeout(resolve, 5));
};

it('adopts each committed control state at once and persists it after the response, never serving a stale copy', async () => {
  const { id, admitOp } = await rootedPage();
  const first = await admitOp(), second = await admitOp();
  await inDO(id, async t => {
    const { syncControlState } = await import('../src/control/engine');
    const { readControlState } = await import('../src/control/replay');
    const initial = (await readControlState(t))!;
    await settle(t, initial.control.stateRoot);
    expect(persistedRoot(t)).toBe(initial.control.stateRoot);

    const pushed = await syncControlState(t, null, { publicOps: [first] });
    expect(pushed.addedOps).toBe(1);
    // The response is ready before the persisted copy is written; readers use the adopted state.
    expect(persistedRoot(t)).toBe(initial.control.stateRoot);
    expect(await readControlState(t)).toBe(pushed.state);
    // A reader that lost the memo before the deferred write replays instead of trusting the stale copy.
    t.db.forget('control-state');
    const replayed = (await readControlState(t))!;
    expect(replayed).not.toBe(pushed.state);
    expect(replayed.control.stateRoot).toBe(pushed.state.control.stateRoot);
    expect(replayed.control.stateRoot).not.toBe(initial.control.stateRoot);

    // Back-to-back commits: only a state that is still current is persisted.
    const next = await syncControlState(t, null, { publicOps: [second] });
    expect(await readControlState(t)).toBe(next.state);
    await settle(t, next.state.control.stateRoot);
    expect(persistedRoot(t)).toBe(next.state.control.stateRoot);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(persistedRoot(t)).toBe(next.state.control.stateRoot);
    // A cold read (as after hibernation) serves the persisted copy.
    t.db.forget('control-state');
    const cold = (await readControlState(t))!;
    expect(cold).not.toBe(next.state);
    expect(cold.control.stateRoot).toBe(next.state.control.stateRoot);
    expect(cold.control.roster.members.length).toBe(3);
  });
});

/** Stored inputs replayed from scratch, the reference every kept-replica state must equal. */
const reference = async (t: Tendril) => {
  const { replayStoredControl } = await import('../src/control/replay');
  const { readStoredGenesisBytes } = await import('../src/control/state');
  return (await replayStoredControl(t, readStoredGenesisBytes(t)!)).control;
};
const sameControl = (a: { stateRoot: string; historyDigest: string; executionState: Readonly<Record<string, string>> }, b: typeof a) =>
  expect({ stateRoot: a.stateRoot, historyDigest: a.historyDigest, executionState: a.executionState })
    .toEqual({ stateRoot: b.stateRoot, historyDigest: b.historyDigest, executionState: b.executionState });

it('retracts a non-member\'s rejected op in the same pass and keeps the replica equal to the stored inputs', async () => {
  const { id, admitOp, signAs } = await rootedPage();
  const member = await admitOp();
  const outsider = await device();
  const rejected = await signAs(outsider.identity, [{ topic: '$admission', input: {
    action: 'setMember', member: { publicKey: outsider.identity.publicKey, wrapKey: outsider.wrapKey, reader: true, writer: true, administrator: true, publisher: true },
  } }]);
  await inDO(id, async t => {
    const { syncControlState } = await import('../src/control/engine');
    const pushed = await syncControlState(t, null, { publicOps: [member, rejected] });
    expect(pushed.addedOps).toBe(1);
    expect(t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n).toBe(1);
    expect(pushed.state.control.roster.administrators).not.toContain(outsider.identity.publicKey);
    sameControl(pushed.state.control, await reference(t));
  });
});

it('restores the replica when a judged push fails before it commits', async () => {
  const { id, admitOp } = await rootedPage();
  const refused = await admitOp(), next = await admitOp();
  await inDO(id, async t => {
    const { syncControlState } = await import('../src/control/engine');
    const { readControlState } = await import('../src/control/replay');
    const before = (await readControlState(t))!;
    // Independent invalid evidence is refused individually. Exercise rollback
    // with an actual storage failure after this candidate has been judged.
    t.db.run("CREATE TRIGGER fail_control_commit BEFORE INSERT ON control_ops BEGIN SELECT RAISE(ABORT,'fixture_control_write_failed'); END");
    try {
      await expect(syncControlState(t, null, { publicOps: [refused] })).rejects.toThrow('fixture_control_write_failed');
    } finally { t.db.run('DROP TRIGGER fail_control_commit'); }
    expect(t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n).toBe(0);
    expect((await readControlState(t))!.control.stateRoot).toBe(before.control.stateRoot);
    // The refused op must not linger in the kept replica: the next push sees only what was stored.
    const pushed = await syncControlState(t, null, { publicOps: [next] });
    expect(pushed.addedOps).toBe(1);
    expect(pushed.state.control.roster.members.length).toBe(2);
    sameControl(pushed.state.control, await reference(t));
  });
});

it('rolls back signed control facts and their mirror revision when the delivery journal write fails', async () => {
  const {id,sign} = await rootedPage();
  const operation = await sign([{topic:'$admission',input:{action:'setMode',mode:'paranoid'}}]);
  await inDO(id, async t => {
    const {syncControlState} = await import('../src/control/engine');
    const {readControlState} = await import('../src/control/replay');
    const {syncControlMirror} = await import('../src/control/mirror');
    await syncControlMirror(t);
    const before = (await readControlState(t))!;
    const revision = t.db.get('control_mirror_revision',0);
    t.db.run("CREATE TRIGGER fail_mirror_journal BEFORE INSERT ON meta WHEN NEW.k='control_mirror_wanted' BEGIN SELECT RAISE(ABORT,'mirror_journal_failed'); END");
    try {await expect(syncControlState(t,null,{publicOps:[operation]})).rejects.toThrow('mirror_journal_failed');}
    finally {t.db.run('DROP TRIGGER fail_mirror_journal');}
    expect(t.db.one<{n:number}>('SELECT COUNT(*) AS n FROM control_ops')!.n).toBe(0);
    expect(t.db.get('control_mirror_revision',0)).toBe(revision);
    expect(t.db.get('control_mirror_wanted',null)).toBeNull();
    expect((await readControlState(t))!.control.stateRoot).toBe(before.control.stateRoot);
    sameControl((await readControlState(t))!.control,await reference(t));
    const retried = await syncControlState(t,null,{publicOps:[operation]});
    expect(retried.addedOps).toBe(1);
    expect(t.db.get('control_mirror_revision',0)).toBe(revision+1);
    await syncControlMirror(t);
    expect(await env.ACCOUNTS.prepare('SELECT paranoid FROM tendrils WHERE id=?').bind(id).first('paranoid')).toBe(1);
    sameControl(retried.state.control,await reference(t));
  });
});

it('rebuilds the replica once from the stored inputs on a cold Durable Object', async () => {
  const { page, id, admitOp } = await rootedPage();
  expect((await syncRequest(page.ownerSync, 'control', [await admitOp()])).reply!.accepted).toBe(1);
  const next = await admitOp();
  await page.restart();
  expect((await syncRequest(page.ownerSync, 'control', [next])).reply!.accepted).toBe(1);
  await inDO(id, async t => {
    const { readControlState } = await import('../src/control/replay');
    const state = (await readControlState(t))!;
    expect(state.control.roster.members.length).toBe(3);
    sameControl(state.control, await reference(t));
  });
});

it('admits members sequentially; reports host time per control push and for a control read sent behind it', async () => {
  const { page, admitOp } = await rootedPage();
  // The browser reads control state as soon as the host signals a control change.
  const watch = page.ownerDiscoverySocket(testPeerId('observer'));
  await new Promise<void>((resolve, reject) => { watch.addEventListener('message', () => resolve(), { once: true }); watch.addEventListener('error', reject, { once: true }); });
  let onChanged: ((controlRevision: number) => void) | null = null;
  watch.addEventListener('message', event => {
    const frame = JSON.parse(String((event as MessageEvent).data));
    if (frame.type === 'changed') onChanged?.(Number(frame.rev.split('.')[1]));
  });
  // Median over the five pushes starting at each reported member count.
  const points = [1, 10, 30, 50], window = 5, runs = new Map<number, Array<{ pushMs: number; readMs: number; idleReadMs: number }>>();
  const total = points.at(-1)! + window - 1;
  for (let n = 1; n <= total; n++) {
    const raw = await admitOp();
    const idleStart = Date.now();
    const before = Number((await body(await page.ownerApi('GET', 'application?bootstrap=1'))).control.revision.split('.')[1]);
    const idleReadMs = Date.now() - idleStart;
    const start = Date.now();
    const read = new Promise<{ response: any; sentAt: number; at: number }>((resolve, reject) => {
      onChanged = revision => {
        if (revision <= before) return;
        onChanged = null;
        const sentAt = Date.now();
        page.ownerApi('GET', 'application?bootstrap=1').then(async response => resolve({ response: await body(response), sentAt, at: Date.now() }), reject);
      };
    });
    const push = syncRequest(page.ownerSync, 'control', [raw]).then(exchange => ({ exchange, at: Date.now() }));
    const [pushed, readBack] = await Promise.all([push, read]);
    expect(pushed.exchange.status).toBe(200);
    expect(pushed.exchange.reply!.accepted).toBe(1);
    expect(readBack.response.control.publicOps.length).toBeGreaterThanOrEqual(n - 1);
    const point = points.findLast(p => p <= n && n < p + window);
    if (point !== undefined) runs.set(point, [...runs.get(point) ?? [], { pushMs: pushed.at - start, readMs: readBack.at - readBack.sentAt, idleReadMs }]);
  }
  const final = await body(await page.ownerApi('GET', 'application?bootstrap=1'));
  expect(final.control.publicOps.length).toBe(total);
  const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1];
  const samples = points.map(members => {
    const sampled = runs.get(members)!;
    return { members, pushMs: median(sampled.map(s => s.pushMs)), readMs: median(sampled.map(s => s.readMs)), idleReadMs: median(sampled.map(s => s.idleReadMs)) };
  });
  watch.close();
  console.info('Control push cost', JSON.stringify(samples));
}, 600_000);
