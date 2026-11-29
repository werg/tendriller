#!/usr/bin/env node
// One table per scale result (scripts/bench/scale/run.mjs --out FILE): a row per rung.
//   node scripts/bench/scale/report.mjs FILE [FILE...]
import { readFile } from 'node:fs/promises';
import { table } from '../stats.mjs';

const kib = bytes => Number.isFinite(bytes) ? Math.round(bytes / 1024) : null;
const s = ms => Number.isFinite(ms) ? Math.round(ms / 100) / 10 : null;
for (const file of process.argv.slice(2)) {
  const result = JSON.parse(await readFile(file, 'utf8'));
  const rows = result.rungs.map(rung => {
    const waves = rung.grow?.waves ?? [];
    const lastWave = waves.at(-1);
    const cold = rung.visits?.[0]?.cold?.metrics ?? {}, warm = rung.visits?.[0]?.warm?.metrics ?? {};
    const probe = rung.probes?.[0] ?? {};
    const admits = rung.grow?.admits ?? [];
    const removal = rung.grow?.removals?.at(-1) ?? {};
    const meta = rung.admin?.net?.lastMailboxMeta ?? {};
    const syncRoutes = (rung.hostGrow?.routes ?? []).filter(route => /sync\/(control|mailbox)/.test(route.endpoint));
    return {
      ops: rung.admin?.held?.private ?? rung.target.ops, members: rung.admin?.members ?? null, epoch: rung.admin?.epoch ?? null,
      'author ms/op': lastWave ? Math.round(lastWave.authoredMs / lastWave.ops * 10) / 10 : null,
      'admin catch-up ms/op': lastWave?.adminCatchUpMs ? Math.round(lastWave.adminCatchUpMs / lastWave.ops) : null,
      'admit ms (median, last batch)': admits.at(-1)?.perMemberMs?.median ?? null,
      'rotation KiB': kib(removal.opBytes?.max), 'rotation s': s(removal.signedMs),
      'checkpoint KiB': kib(rung.checkpoint?.bytes), 'export s': s(rung.checkpoint?.exportMs),
      'stored': rung.checkpoint?.answer?.stored ?? (rung.checkpoint?.answer?.error ? 'error' : null),
      'mailbox items': meta.mailboxItems ?? null, 'trimmed': meta.mailboxTrimmed ?? null,
      'sync median ms': syncRoutes.map(route => route.ms?.median).join('/') || null,
      'probe admit s': s(probe.admittedMs), 'probe data s': s(probe.dataMs), 'probe error': probe.error ? probe.error.slice(0, 40) : null,
      'cold first data s': s(cold.dataRendered), 'cold current s': s(cold.historyCurrent), 'cold req': cold.requests ?? null,
      'cold down KiB': kib(cold.requestBytes), 'IDB KiB': kib(cold.indexedDbBytes),
      'warm data s': s(warm.dataRendered), 'warm current s': s(warm.historyCurrent),
      'workerd MiB': rung.workerdAfter?.[0] ? Math.round(rung.workerdAfter[0].rssKiB / 1024) : null,
      'host KiB': kib(rung.storage?.hostStateBytes), 'admin store MiB': rung.storage ? Math.round(rung.storage.adminStoreBytes / 1048576) : null,
    };
  });
  console.log(`# ${file}`);
  const columns = Object.keys(rows[0] ?? {});
  // Two halves, so the table stays readable.
  const half = Math.ceil(columns.length / 2);
  console.log(table(rows, columns.slice(0, half)));
  console.log(table(rows, ['ops', ...columns.slice(half)]));
  if (result.failures?.length) console.log('failures:', JSON.stringify(result.failures, null, 1).slice(0, 3000));
}
