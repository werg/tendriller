#!/usr/bin/env node
// Bytes per new Desktop page (docs/design/SHARED_OS_IMAGE.md): fill the bench's isolated packed
// host with the release's OS images as a deploy does (scripts/fill-shared-images.mjs, recorded as
// `fill`), then create Desktop pages one after another, as a workspace agent does (setup new, init,
// deploy), from a workspace that, like a user's, has no image package. Each page records what its
// creation sent the host: requests, request bytes, the bytes of the shared image routes and the
// routes it used. No page should send any of the image, and a page after the first sends only what
// is its own: the host holds the template's files and the kit's tools from the first (its shared
// publication files and kit content).
//
//   node scripts/bench/desktop-create.mjs [--root DIR] [--pages 3] [--out FILE] [--max-page-bytes N]
//
// The run fails when a page after the first sent more than --max-page-bytes request bytes
// (default MAX_LATER_PAGE_BYTES).
//
// Each page also records where its time went (`phases`, scripts/bench/phases.mjs): the CLI
// processes run with scripts/bench/trace-preload.mjs, which records the phases the tools, kit and
// SDK mark and every request the processes make, and each host request is put in the phase running
// when the host got it. `pulls` groups the page's `pullAfter` requests by the process, phase and
// code that made them, with how many came back empty. The raw trace is written next to --out
// (`<out>.<slug>.trace.jsonl`).
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { createLocalDispatcher } from '../first-app-fixture.mjs';
import { hostLog as createHostLog } from './host.mjs';
import { buildIdentity, prepareWorld } from './workspace.mjs';
import { aggregateRoutes } from './stats.mjs';
import { formatPhases, phaseBreakdown, pullBreakdown, readTrace, untracedRoutes } from './phases.mjs';

const root = resolve(import.meta.dirname, '../..');
/** Request bytes a Desktop after the first may send: its log's facts and its own content, well under 1 MB. */
const MAX_LATER_PAGE_BYTES = 1_000_000;
const { values } = parseArgs({ options: {
  root: { type: 'string' }, port: { type: 'string', default: '8798' }, pages: { type: 'string', default: '3' }, out: { type: 'string' },
  keep: { type: 'boolean' }, 'max-page-bytes': { type: 'string', default: String(MAX_LATER_PAGE_BYTES) },
} });
const count = Number(values.pages), port = Number(values.port);
const limit = Number(values['max-page-bytes']);
if (!(limit > 0)) throw new Error(`--max-page-bytes must be a positive number of bytes, not ${values['max-page-bytes']}`);
const measured = resolve(values.root ?? root);
const outPath = resolve(values.out ?? join(root, 'test-results/bench', `desktop-create-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
const log = message => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
setGlobalDispatcher(createLocalDispatcher());

const sum = (items, key) => items.reduce((n, item) => n + (item[key] ?? 0), 0);
const result = { format: 'tendriller-bench-desktop-create-v1', startedAt: new Date().toISOString(), environment: { measuredRoot: measured, node: process.version, build: await buildIdentity(measured) }, pages: [] };
const directory = await mkdtemp(join(tmpdir(), 'tbc-'));
let world;
try {
  const pages = Array.from({ length: count }, (_, i) => ({ slug: `desktop-${i}`, template: 'desktop', browserFirst: false, access: 'write' }));
  const tracePreload = join(import.meta.dirname, 'trace-preload.mjs');
  world = await prepareWorld({ root: measured, directory, port, pages, log, tracePreload, aroundPage: async (slug, service, work) => {
    const hostLog = createHostLog(service);
    const trace = join(directory, `trace-${slug}.jsonl`);
    const seq = await hostLog.seq(), started = Date.now();
    process.env.TENDRIL_BENCH_TRACE = trace;
    let done;
    try { done = await work(); } finally { delete process.env.TENDRIL_BENCH_TRACE; }
    const ended = Date.now();
    const items = await hostLog.since(seq);
    const records = await readTrace(trace);
    await mkdir(resolve(outPath, '..'), { recursive: true });
    await copyFile(trace, `${outPath.replace(/\.json$/u, '')}.${slug}.trace.jsonl`).catch(() => {});
    const image = items.filter(item => /\/shared-images(\/|$)|\/_tendril\/shared\//u.test(item.route ?? ''));
    const sample = {
      slug, ms: ended - started, requests: items.length, requestBytes: sum(items, 'requestBytes'), responseBytes: sum(items, 'bytes'),
      imageRequests: image.length, imageRequestBytes: sum(image, 'requestBytes'),
      routes: aggregateRoutes(items).slice(0, 10).map(({ endpoint, count, bytes, requestBytes }) => ({ endpoint, count, bytes, requestBytes })),
      phases: phaseBreakdown({ records, requests: items, start: started, end: ended }),
      pulls: pullBreakdown({ records, start: started }),
      tracedFetches: records.filter(r => r.type === 'fetch').length,
      untraced: untracedRoutes({ records, requests: items }),
    };
    result.pages.push(sample);
    log(`${slug}: ${sample.requests} requests, ${(sample.requestBytes / 1e6).toFixed(2)} MB sent (${(sample.imageRequestBytes / 1e6).toFixed(2)} MB to the shared image), ${sample.ms} ms`);
    log(`${slug} phases: ${formatPhases(sample.phases)}`);
    log(`${slug} pullAfter: ${sample.pulls.slice(0, 4).map(g => `${g.count} by ${g.step}${g.phase ? ' › ' + g.phase : ''} (${g.caller.slice(0, 3).join(' < ') || '?'}): ${g.empty} empty, ${g.withEntries} with entries, ${g.distinctCursors} cursors, gap ${g.medianGapMs} ms`).join('; ') || 'none traced'}`);
    return done;
  } });
  result.fill = world.fill;
  const later = result.pages.slice(1);
  result.summary = {
    firstPageRequestBytes: result.pages[0]?.requestBytes ?? null,
    laterPageRequestBytes: later.length ? Math.max(...later.map(p => p.requestBytes)) : null,
    maxLaterPageBytes: limit,
  };
  console.log(JSON.stringify(result.summary));
  const over = later.filter(p => p.requestBytes > limit);
  if (over.length > 0) {
    process.exitCode = 1;
    console.error(`Pages after the first sent more than ${limit} bytes: ${over.map(p => `${p.slug} ${p.requestBytes}`).join(', ')}`);
  }
} finally {
  await mkdir(resolve(outPath, '..'), { recursive: true });
  await writeFile(outPath, JSON.stringify(result, null, 2) + '\n');
  log(`wrote ${outPath}`);
  await world?.host.dispose().catch(() => {});
  if (!values.keep) await rm(directory, { recursive: true, force: true });
}
