#!/usr/bin/env node
// Kernel-only authoring/merge benchmark (no host): one private-log session with the starter's
// notes reducer authors N ops in batches; a second session merges them. Isolates Chronolog
// session cost per op from host and network cost.
//   node scripts/bench/scale/kernel-bench.mjs --app WORKSPACE_APP [--ops 2000] [--batch 32] [--await each|batch] [--native DIR]
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { authorStream } from './plan.mjs';
const { values } = parseArgs({ options: { app: { type: 'string' }, ops: { type: 'string', default: '2000' }, batch: { type: 'string', default: '32' },
  await: { type: 'string', default: 'batch' }, native: { type: 'string' }, report: { type: 'string', default: '500' }, merge: { type: 'boolean' }, raw: { type: 'boolean' }, interleave: { type: 'boolean' }, snapshots: { type: 'boolean' }, kinds: { type: 'boolean' }, fanin: { type: 'string' }, chunk: { type: 'string', default: '256' }, 'round-robin': { type: 'boolean' }, 'digest-order': { type: 'boolean' }, settle: { type: 'boolean' } } });
const mod = path => import(pathToFileURL(join(values.app, 'node_modules', path)).href);
const ps = await mod('@chronolog/peer-session/index.mjs');
const kernelMod = await mod('@chronolog/peer-session/kernel.mjs');
const testingMod = await mod('@chronolog/peer-session/testing.mjs');
const { MemoryBytesStore } = kernelMod;
const nativeMod = await mod('@chronolog/peer-session/native.mjs');
const { definition, imports, topics } = await import(pathToFileURL(join(values.app, 'pages/scale/domain.mjs')).href);
const openDevice = async name => values.native ? nativeMod.openNativeDevice({ path: join(values.native, `${name}-${Date.now()}.sqlite`), create: true })
  : ps.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
const a = await openDevice('a'), b = await openDevice('b');
const seed = device => ({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true });
// The page's own genesis (createPageGenesis: attested admission, trusted fuel tier), as the first browser creates it.
const { createPageGenesis } = await mod('@tendriller/core/session/admission.mjs');
const hostKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
const created = values.raw ? await ps.createLogGenesis({ creator: { ...seed(a), administrator: true, publisher: true }, members: [seed(b)], privateLog: true, imports, topics })
  : await createPageGenesis({ identity: a.identity, wrapKey: a.wrapKey.publicKey, pqWrapKey: a.pqWrapKey?.publicKey, hostKey, imports, topics });
const open = device => ps.createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, definition, epochKeys: new Map([[0, created.epoch0Key]]) });
const s = await open(a);
if (values.fanin) {
  // A full replica (the admin) merges the envelopes of N concurrent writers as host sync delivers
  // them: per wave every writer authors `batch` ops at the same time, then the replica merges the
  // wave in chunks of `--chunk` envelopes, writer by writer (one host reply is at most 256).
  const writers = Number(values.fanin), chunk = Number(values.chunk);
  const devices = [];
  for (let i = 0; i < writers; i++) { const d = await openDevice(`w${i}`); devices.push(d);
    await (await s.admitMember({ publicKey: d.identity.publicKey, wrapKey: d.wrapKey.publicKey, ...(d.pqWrapKey ? { pqWrapKey: d.pqWrapKey.publicKey } : {}), reader: true, writer: true })).materialized(); }
  const control = await s.exportFacts();
  const sessions = await Promise.all(devices.map(async d => { const w = await open(d); await w.mergeFacts({ ...control, retentions: [], evidence: [] }); return w; }));
  const streams = sessions.map((_, i) => authorStream({ seed: 1 }, i));
  const total = Number(values.ops), wave = Number(values.batch);
  const sent = sessions.map(() => new Set());
  for (let done = 0; done < total; done += wave * writers) {
    // Writers author concurrently (interleaved author timestamps).
    await Promise.all(sessions.map(async (w, i) => { const ops = [];
      for (const input of streams[i].next(wave)) ops.push(await w.submit({ operationId: `f${i}-${done}-${ops.length}`, updates: [{ topic: 'notes', input }] }));
      await Promise.all(ops.map(op => op.materialized())); }));
    const t = performance.now(), before = { ...ps.perfCounters() };
    // Each writer's new envelopes in authoring order (oldest first), cut into chunks.
    const queues = [];
    for (const [i, w] of sessions.entries()) {
      const ids = [...w.factIds('private').ids('')].filter(id => !sent[i].has(id)); ids.forEach(id => sent[i].add(id));
      const facts = (await w.exportFactsById('private', ids)).encryptedEnvelopes;
      const chunks = []; for (let k = 0; k < facts.length; k += chunk) chunks.push(facts.slice(k, k + chunk));
      queues.push(chunks);
    }
    // Writer by writer, or (--round-robin) one chunk of each writer in turn, as concurrent pushes reach the host.
    const order = [];
    if (values['digest-order']) {
      // As a host mailbox reconcile delivers them: every new envelope of the wave sorted by envelope
      // digest (FactIdSet order, unrelated to author time), in replies of `--chunk`.
      const all = queues.flat(2).map(bytes => ({ id: ps.bytesToHex(kernelMod.encryptedEnvelopeDigest(bytes)), bytes })).sort((x, y) => x.id < y.id ? -1 : 1);
      for (let k = 0; k < all.length; k += chunk) order.push(all.slice(k, k + chunk).map(item => item.bytes));
    } else if (values['round-robin']) { for (let k = 0; queues.some(q => k < q.length); k++) for (const q of queues) if (k < q.length) order.push(q[k]); }
    else for (const q of queues) order.push(...q);
    // --settle: the replica finishes materializing each reply before the next one arrives (a host
    // round trip is longer than a small materialization pass), as a live session does.
    for (const envelopes of order) { await s.mergeFacts({ publicOps: [], encryptedEnvelopes: envelopes, casNodes: [], retentions: [], evidence: [] }); if (values.settle) await (await s.readView()).release(); }
    await (await s.readView()).release();
    const after = ps.perfCounters();
    const d = key => Math.round(((after[key] ?? 0) - (before[key] ?? 0)) * 10) / 10;
    console.log(JSON.stringify({ history: done + wave * writers, mergedWave: wave * writers, mergeMsPerOp: +((performance.now() - t) / (wave * writers)).toFixed(1),
      reduces: d('reducer.unmetered.41c94151:default.calls'), rematerialize: d('session.rematerialize'), materializeMs: d('kernel.materialize.ms') }));
  }
  process.exit(0);
}
if (values.interleave) {
  // Two writers author concurrently and exchange their new envelopes after every batch (as two
  // authors syncing through the host do): measures undo/redo of interleaved author timestamps.
  await (await s.admitMember({ publicKey: b.identity.publicKey, wrapKey: b.wrapKey.publicKey, ...(b.pqWrapKey ? { pqWrapKey: b.pqWrapKey.publicKey } : {}), reader: true, writer: true })).materialized();
  const r = await open(b);
  const control = await s.exportFacts(); await r.mergeFacts({ ...control, retentions: [], evidence: [] });
  const streams = [authorStream({ seed: 1 }, 0), authorStream({ seed: 1 }, 1)], sessions = [s, r];
  const total = Number(values.ops), batch = Number(values.batch);
  let mark = performance.now(), last = 0;
  const sent = [new Set(), new Set()];
  for (let done = 0; done < total; done += 2 * batch) {
    await Promise.all(sessions.map(async (session, i) => {
      const ops = [];
      for (const input of streams[i].next(batch)) ops.push(await session.submit({ operationId: `i${i}-${done}-${ops.length}`, updates: [{ topic: 'notes', input }] }));
      await Promise.all(ops.map(op => op.materialized()));
    }));
    for (const [i, session] of sessions.entries()) {
      const ids = [...session.factIds('private').ids('')].filter(id => !sent[i].has(id));
      ids.forEach(id => sent[i].add(id));
      const facts = await session.exportFactsById('private', ids);
      const other = sessions[1 - i];
      await other.mergeFacts({ publicOps: [], encryptedEnvelopes: facts.encryptedEnvelopes, casNodes: [], retentions: [], evidence: [] });
      ids.forEach(id => sent[1 - i].add(id));
    }
    await Promise.all(sessions.map(async session => (await session.readView()).release()));
    if (done + 2 * batch - last >= Number(values.report)) { const now = performance.now(); console.log(JSON.stringify({ ops: done + 2 * batch, msPerAuthoredOpWindow: +((now - mark) / (done + 2 * batch - last)).toFixed(2) })); mark = now; last = done + 2 * batch; }
  }
  console.log(JSON.stringify({ counters: ps.perfCounters?.() }));
  process.exit(0);
}
const stream = authorStream({ seed: 1 }, 0);
const total = Number(values.ops), batch = Number(values.batch), report = Number(values.report);
let t0 = performance.now(), mark = t0, submitMs = 0, waitMs = 0;
for (let done = 0; done < total; done += batch) {
  const inputs = stream.next(Math.min(batch, total - done));
  const pending = [];
  for (const input of inputs) {
    const t = performance.now();
    const op = await s.submit({ operationId: `k-${done}-${pending.length}`, updates: [{ topic: 'notes', input }] });
    submitMs += performance.now() - t;
    if (values.await === 'each') { const w = performance.now(); await op.materialized(); waitMs += performance.now() - w; } else pending.push(op);
  }
  const w = performance.now(); await Promise.all(pending.map(op => op.materialized())); waitMs += performance.now() - w;
  if (values.snapshots && (done + batch) % report < batch) {
    // Checkpoint size and what it consists of (the sealed body opened with the epoch-0 key).
    const e0 = performance.now(); const bundle = await s.exportMaterializedSnapshot(); const exportMs = performance.now() - e0;
    const opened = await testingMod.openSnapshotBundle(bundle, s.logId, true, epoch => epoch === 0 ? created.epoch0Key : undefined, { ownStore: true });
    const cas = opened?.casNodes ?? [];
    const size = value => { try { return JSON.stringify(value, (_k, v) => typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? 'x'.repeat(v.byteLength) : v)?.length ?? 0; } catch { return null; } };
    const cacheParts = opened ? Object.fromEntries(Object.entries(opened.cache).map(([key, value]) => [key, size(value)]).filter(([, n]) => n > 2000)) : null;
    const kinds = {};
    for (const node of cas) { let kind; try { const decoded = kernelMod.decodeCasNode(node.bytes); const head = new TextDecoder().decode(decoded.bytes.slice(0, 24)).replace(/[^ -~]/g, '.');
      kind = `links${Math.min(decoded.links.length, 3)}:${/^SQLite/.test(head) ? 'sqlite-header' : head.slice(0, 12)}:${decoded.bytes.byteLength >= 4000 ? '4k' : decoded.bytes.byteLength >= 1000 ? '1k+' : 'small'}`; } catch { kind = 'undecodable'; }
      const row = kinds[kind] ??= { n: 0, bytes: 0 }; row.n++; row.bytes += node.bytes.byteLength; }
    if (values.kinds) console.log(JSON.stringify(Object.entries(kinds).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 12)));
    console.log(JSON.stringify({ ops: done + batch, bundleBytes: bundle.byteLength, exportMs: Math.round(exportMs), casNodes: cas.length,
      casBytes: cas.reduce((sum, node) => sum + node.bytes.byteLength, 0), cacheParts }));
  }
  if ((done + batch) % report < batch) { const now = performance.now(); console.log(JSON.stringify({ ops: done + batch, msPerOpWindow: +((now - mark) / report).toFixed(2), submitMs: Math.round(submitMs), waitMs: Math.round(waitMs) })); mark = now; }
}
console.log(JSON.stringify({ authored: total, ms: Math.round(performance.now() - t0), counters: ps.perfCounters?.() }));
if (values.merge) {
  if (!values.raw) await (await s.admitMember({ publicKey: b.identity.publicKey, wrapKey: b.wrapKey.publicKey, ...(b.pqWrapKey ? { pqWrapKey: b.pqWrapKey.publicKey } : {}), reader: true, writer: true })).materialized();
  const facts = await s.exportFacts();
  const r = await open(b);
  const m0 = performance.now();
  await r.mergeFacts({ ...facts, publicOps: facts.publicOps, retentions: [], evidence: [] });
  await (await r.readView()).release();
  console.log(JSON.stringify({ merged: facts.encryptedEnvelopes.length, ms: Math.round(performance.now() - m0) }));
}
process.exit(0);
