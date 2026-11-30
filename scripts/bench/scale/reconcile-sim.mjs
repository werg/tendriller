#!/usr/bin/env node
// Sync-v3 mailbox reconcile cost against history length, without a browser or host: Chronolog's own
// createHttpSyncHandler (the host side) over an in-memory store that lists N envelope ids, `--tomb`
// of them tombstones (listed as held, no bytes: evicted or covered by a checkpoint, as
// server/src/sync-store.ts listScopeIds does), and the Chronolog client reconciling from:
//   empty    a device that holds nothing
//   cover    a device that adopted a checkpoint covering exactly the tombstoned ids (host-sync `cover`)
//   live     a device that holds every live envelope but not the tombstoned ones (after the backfill
//            clears the cover, or any full replica that never held the evicted ones)
//   full     a device that holds everything (steady state of an old member)
// Prints requests, request/response bytes, pulled and converged per case.
//   node scripts/bench/scale/reconcile-sim.mjs [--n 2000,10000,50000] [--tomb 0.5] [--bytes 600] [--rounds 2]
import { parseArgs } from 'node:util';
import { createHttpSyncClient, createHttpSyncHandler, decodeHttpSyncPayload, FactIdSet } from '@chronolog/peer-session/mirror';
import { parseCounts } from './plan.mjs';

const { values } = parseArgs({ options: { n: { type: 'string', default: '2000,10000,50000' }, tomb: { type: 'string', default: '0.5' },
  bytes: { type: 'string', default: '600' }, rounds: { type: 'string', default: '2' }, cases: { type: 'string', default: 'empty,cover,live,full' } } });
const hex = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');

for (const n of parseCounts(values.n)) {
  const ids = Array.from({ length: n }, hex);
  const tombs = new Set(ids.slice(0, Math.round(n * Number(values.tomb))));
  const payload = new Uint8Array(Number(values.bytes));
  const store = {
    async listIds() { return ids; },
    async getFacts(_scope, wanted) { return wanted.filter(id => !tombs.has(id)).map(id => ({ id, bytes: payload })); },
    async putFacts(_scope, items) { return { accepted: items.length }; },
  };
  const handler = createHttpSyncHandler({ store, basePath: '/_tendril' });
  for (const name of values.cases.split(',')) {
    const held = new FactIdSet();
    if (name === 'live' || name === 'full') for (const id of ids) if (name === 'full' || !tombs.has(id)) held.add(id);
    const reconcileIds = () => { const set = new FactIdSet(); for (const id of held.ids('')) set.add(id); if (name === 'cover') for (const id of tombs) set.add(id); return set; };
    const net = { requests: 0, up: 0, down: 0 };
    const fetch = async (url, init) => {
      net.requests++; net.up += init.body.byteLength;
      const response = await handler(new Request(url, init));
      const bytes = new Uint8Array(await response.arrayBuffer()); net.down += bytes.byteLength;
      if (process.env.TRACE) { const q = decodeHttpSyncPayload(init.body), r = decodeHttpSyncPayload(bytes);
        console.log(JSON.stringify({ up: { ranges: q.ranges.map(x => 'ids' in x ? `L${x.prefix}:${x.ids.length}` : `S${x.prefix}:${x.count}`).join(','), want: q.want.length, push: q.push.length },
          down: { ranges: r.ranges.length, push: r.push.length, want: r.want.length, more: r.more ?? false } })); }
      return new Response(bytes, { status: response.status, headers: response.headers });
    };
    const client = createHttpSyncClient('https://host.test/_tendril', { fetch });
    const rounds = [];
    for (let round = 0; round < Number(values.rounds); round++) {
      const before = { ...net }, started = performance.now();
      const result = await client.reconcile('mailbox', { ids: reconcileIds(), getFacts: async () => [],
        onReceive: async items => { for (const item of items) held.add(item.id); return items.map(item => item.id); } });
      rounds.push({ requests: net.requests - before.requests, upKiB: Math.round((net.up - before.up) / 1024), downKiB: Math.round((net.down - before.down) / 1024),
        pulled: result.pulled, converged: result.converged, ms: Math.round(performance.now() - started) });
    }
    console.log(JSON.stringify({ n, tombstones: tombs.size, case: name, rounds }));
  }
}
