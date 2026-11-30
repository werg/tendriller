#!/usr/bin/env node
// Membership cost without a host: one administrator session of the page's own genesis
// (createPageGenesis) admits synthetic members (Ed25519 + X25519 + X-Wing keys) up to each count
// of the ladder and removes one member (a key rotation) at each step. Reports, per step, the
// admitMember op size/time, the rotation op size/time, and the session's control state size.
// The host refuses public control ops over 256 KiB (server/src/authority.ts) and more than 2,048
// control ops per page.
//   node scripts/bench/scale/member-bench.mjs --app WORKSPACE_APP [--members 50,100,200,500,1000] [--pq] [--mode flat|tree]
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { parseCounts } from './plan.mjs';

const { values } = parseArgs({ options: { app: { type: 'string' }, members: { type: 'string', default: '50,100,200,500,1000' },
  pq: { type: 'boolean', default: true }, 'no-pq': { type: 'boolean' }, mode: { type: 'string' }, rotations: { type: 'string', default: '1' }, concurrency: { type: 'string', default: '1' } } });
const mod = path => import(pathToFileURL(join(values.app, 'node_modules', path)).href);
const ps = await mod('@chronolog/peer-session/index.mjs');
const { MemoryBytesStore } = await mod('@chronolog/peer-session/kernel.mjs');
const { createPageGenesis } = await mod('@tendriller/core/session/admission.mjs');
const { definition, imports, topics } = await import(pathToFileURL(join(values.app, 'pages/scale/domain.mjs')).href);
const pq = !values['no-pq'];
const device = await ps.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
const hostKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
const created = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey, pqWrapKey: device.pqWrapKey?.publicKey, hostKey, imports, topics });
const session = await ps.createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, definition, epochKeys: new Map([[0, created.epoch0Key]]) });
if (values.mode === 'tree') {
  console.log(JSON.stringify({ setKeysPolicy: (await (await session.setKeysPolicy({ distribution: 'tree' })).materialized()).outcome }));
  const rotated = await session.rotateTreeEpoch().catch(error => ({ error: String(error?.message ?? error) }));
  console.log(JSON.stringify({ rotateTreeEpoch: rotated.error ?? (await rotated.operation.materialized()).outcome }));
}

const newOps = async before => {
  const ids = [...session.factIds('public').ids('')].filter(id => !before.has(id));
  const sizes = (await session.exportFactsById('public', ids)).publicOps.map(op => op.byteLength);
  return { n: sizes.length, total: sizes.reduce((a, b) => a + b, 0), max: Math.max(0, ...sizes) };
};
const members = [];
for (const target of parseCounts(values.members)) {
  const admitted = [], t0 = performance.now();
  let lastOp = null;
  const concurrency = Number(values.concurrency);
  while (concurrency > 1 && members.length < target) {
    // Concurrent admissions (as the scale harness's admin issues them): `concurrency` in flight.
    const batch = [];
    for (let i = 0; i < Math.min(concurrency, target - members.length); i++) {
      const identity = await ps.createSigningIdentity(), wrap = await ps.createWrapKeyPair();
      batch.push({ publicKey: identity.publicKey, wrapKey: wrap.publicKey, ...(pq ? { pqWrapKey: ps.createPqWrapKeyPair().publicKey } : {}) });
    }
    const started = performance.now();
    const outcomes = await Promise.race([Promise.all(batch.map(key => session.admitMember({ ...key, reader: true, writer: true, label: 'bench' }).then(op => op.materialized()))),
      new Promise(resolve => setTimeout(() => resolve(null), 120_000))]);
    if (!outcomes) { console.log(JSON.stringify({ members: members.length, hang: 'concurrent admitMember did not materialize within 120 s', epoch: session.currentEpoch() })); process.exit(2); }
    for (const done of outcomes) if (done.outcome !== 'accepted') { console.log(JSON.stringify({ admitRejected: done.rejectionCode })); process.exit(1); }
    admitted.push((performance.now() - started) / batch.length);
    members.push(...batch.map(key => key.publicKey));
  }
  while (members.length < target) {
    const identity = await ps.createSigningIdentity(), wrap = await ps.createWrapKeyPair();
    const key = { publicKey: identity.publicKey, wrapKey: wrap.publicKey, ...(pq ? { pqWrapKey: ps.createPqWrapKeyPair().publicKey } : {}) };
    const before = new Set(session.factIds('public').ids(''));
    const started = performance.now();
    const done = await (await session.admitMember({ ...key, reader: true, writer: true, label: 'bench' })).materialized();
    if (done.outcome !== 'accepted') { console.log(JSON.stringify({ members: members.length, admitRejected: done.rejectionCode })); process.exit(1); }
    admitted.push(performance.now() - started);
    if (members.length === target - 1) lastOp = await newOps(before);
    members.push(key.publicKey);
  }
  const admitMs = admitted.length ? Math.round(admitted.reduce((a, b) => a + b, 0) / admitted.length) : null;
  const rotations = [];
  for (let r = 0; r < Number(values.rotations); r++) {
    const victim = members.shift();
    const before = new Set(session.factIds('public').ids(''));
    const started = performance.now();
    const done = await (await session.removeMember(victim, { rotateEpoch: true })).materialized();
    rotations.push({ ms: Math.round(performance.now() - started), outcome: done.outcome, ops: await newOps(before), epoch: session.currentEpoch() });
  }
  const control = await session.exportFacts();
  console.log(JSON.stringify({ members: target, pq, mode: values.mode ?? 'flat', admitMsMean: admitMs, lastAdmitOp: lastOp, rotations,
    controlOps: control.publicOps.length, controlBytes: control.publicOps.reduce((a, op) => a + op.byteLength, 0), stepMs: Math.round(performance.now() - t0) }));
}
process.exit(0);
