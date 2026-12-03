#!/usr/bin/env node
// Host-side per-request cost of a sync-v3 mailbox request against mailbox history length: the
// handler builds a FactIdSet from every listed id (server/src/sync-store.ts listScopeIds lists all
// envelope digests, tombstones included) and answers the root summary. No I/O: CPU only.
import { FactIdSet } from '@chronolog/peer-session/mirror';
const hex = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
for (const n of [1_000, 10_000, 50_000, 100_000, 200_000, 400_000]) {
  const ids = Array.from({ length: n }, hex);
  const samples = [];
  for (let i = 0; i < 5; i++) { const t = performance.now(); const set = new FactIdSet(); for (const id of ids) set.add(id); set.summary(''); samples.push(performance.now() - t); }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({ ids: n, msPerRequest: Math.round(samples[2] * 10) / 10, idListMiB: Math.round(n * 65 / 1048576 * 10) / 10 }));
}
// The same set built from ids already in sorted order (a host that keeps its digests sorted, e.g.
// `SELECT digest ... ORDER BY digest` over the UNIQUE index), and a cached set reused as is.
for (const n of [10_000, 100_000, 200_000]) {
  const ids = Array.from({ length: n }, hex).sort();
  const t = performance.now(); const set = new FactIdSet(); for (const id of ids) set.add(id); set.summary('');
  const built = performance.now() - t;
  const t2 = performance.now(); set.summary(''); set.summary('a'); const cached = performance.now() - t2;
  console.log(JSON.stringify({ ids: n, presortedBuildMs: Math.round(built * 10) / 10, cachedSummaryMs: Math.round(cached * 100) / 100 }));
}
// A cached set that gains a few ids between requests (FactIdSet re-sorts lazily on the next read).
for (const n of [10_000, 100_000, 200_000]) {
  const set = new FactIdSet(); for (let i = 0; i < n; i++) set.add(hex()); set.summary('');
  const t = performance.now(); for (let i = 0; i < 16; i++) set.add(hex()); set.summary('');
  console.log(JSON.stringify({ ids: n, cachedPlus16Ms: Math.round((performance.now() - t) * 10) / 10 }));
}
