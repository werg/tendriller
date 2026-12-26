#!/usr/bin/env node
// Bytes per new Desktop page (docs/design/SHARED_OS_IMAGE.md), in a deploy's order: fill the
// bench's isolated packed host with the release's OS images (scripts/fill-shared-images.ts,
// recorded as `fill`), publish the official open Desktop template page as the operator
// (scripts/publish-official-templates.ts; its release makes the template's files public), then
// create private Desktop pages one after another, as workspace agents of `--accounts` accounts do
// in turn (setup new, deploy --init), each from a workspace that, like a user's, has no image
// package. Each page records what its creation sent the host: requests, request bytes, the bytes of
// the shared image routes and the routes it used. No page should send any of the image, and every
// page after the first (the template page; without it, the first Desktop) sends only what is its
// own: the host holds the template's files as public files and the kit's tools as kit content, and
// a page takes another account's private files only by sending them.
//
//   node scripts/bench/desktop-create.ts [--root DIR] [--pages 3] [--accounts 1] [--access private]
//     [--no-official-template] [--out FILE] [--max-page-bytes N] [--legacy-setup]
//
// The run fails when a page after the first sent more than --max-page-bytes request bytes
// (default MAX_LATER_PAGE_BYTES).
//
// Each page also records where its time went (`phases`, scripts/bench/phases.ts): the CLI
// processes run with scripts/bench/trace-preload.ts, which records the phases the tools, kit and
// SDK mark and every request the processes make, and each host request is put in the phase running
// when the host got it. `pulls` groups the page's `pullAfter` requests by the process, phase and
// code that made them, with how many came back empty. The raw trace is written next to --out
// (`<out>.<slug>.trace.jsonl`).
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { createLocalDispatcher } from '../first-app-fixture.ts';
import type { BenchRequestItem } from '../harness/front-worker.ts';
import { hostLog as createHostLog } from './host.ts';
import { buildIdentity, prepareWorld } from './workspace.ts';
import type { BenchBuildIdentity, BenchWorld, PageSpec } from './workspace.ts';
import { aggregateRoutes } from './stats.ts';
import { desktopRequestFailures, MAX_DESKTOP_REQUESTS, formatPhases, phaseBreakdown, pullBreakdown, readTrace, untracedRoutes } from './phases.ts';
import type { PhaseEntry, PullGroup } from './phases.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

interface DesktopCreateSample {
  slug: string;
  account: number;
  official: boolean;
  ms: number;
  requests: number;
  requestBytes: number;
  responseBytes: number;
  imageRequests: number;
  imageRequestBytes: number;
  routes: Array<{ endpoint: string; count: number; bytes: number; requestBytes: number }>;
  phases: PhaseEntry[];
  pulls: PullGroup[];
  ownerOpens: number;
  publicationLogProbes: number;
  separateOsServiceBinds: number;
  tracedFetches: number;
  untraced: Array<{ route: string; count: number }>;
}

interface DesktopCreateReport {
  format: 'tendriller-bench-desktop-create-v1';
  startedAt: string;
  environment: { measuredRoot: string; node: string; build: BenchBuildIdentity };
  pages: DesktopCreateSample[];
  fill?: BenchWorld['fill'];
  summary?: {
    officialTemplate: boolean;
    accounts: number;
    access: string;
    firstPageRequestBytes: number | null;
    laterPageRequestBytes: number | null;
    maxLaterPageBytes: number;
  };
}

const root = resolve(import.meta.dirname, '../..');
/** Request bytes a Desktop after the first may send: its log's facts and its own content, well under 1 MB. */
const MAX_LATER_PAGE_BYTES = 1_000_000;
const { values } = parseArgs({
  options: {
    root: { type: 'string' },
    port: { type: 'string', default: '8798' },
    pages: { type: 'string', default: '3' },
    out: { type: 'string' },
    keep: { type: 'boolean' },
    'max-page-bytes': { type: 'string', default: String(MAX_LATER_PAGE_BYTES) },
    accounts: { type: 'string', default: '1' },
    access: { type: 'string', default: 'private' },
    'official-template': { type: 'boolean', default: true },
    'legacy-setup': { type: 'boolean' },
  },
  allowNegative: true,
});
const count = Number(values.pages);
const port = Number(values.port);
const accounts = Number(values.accounts);
if (!(Number.isSafeInteger(accounts) && accounts >= 1)) throw new Error(`--accounts must be a positive whole number, not ${values.accounts}`);
const official = values['official-template'];
const limit = Number(values['max-page-bytes']);
if (!(limit > 0)) throw new Error(`--max-page-bytes must be a positive number of bytes, not ${values['max-page-bytes']}`);
const measured = resolve(values.root ?? root);
const outPath = resolve(values.out ?? join(root, 'test-results/bench', `desktop-create-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
const log = (message: string): void => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
setGlobalDispatcher(createLocalDispatcher());

const sum = (items: BenchRequestItem[], key: 'requestBytes' | 'bytes'): number => items.reduce((n, item) => n + (item[key] ?? 0), 0);
const result: DesktopCreateReport = {
  format: 'tendriller-bench-desktop-create-v1',
  startedAt: new Date().toISOString(),
  environment: { measuredRoot: measured, node: process.version, build: await buildIdentity(measured) },
  pages: [],
};
const directory = ownedTempDir('tbc-', { keep: values.keep });
let world: BenchWorld | undefined;
try {
  // Desktops of accounts 1..N in turn after the operator's template page (account 0's own without it)
  const pages: PageSpec[] = [
    ...(official ? [{ official: 'desktop' }] : []),
    ...Array.from({ length: count }, (_, i): PageSpec => ({
      slug: `desktop-${i}`,
      template: 'desktop',
      browserFirst: false,
      access: values.access,
      account: (official ? 1 : 0) + (i % accounts),
    })),
  ];
  const tracePreload = join(import.meta.dirname, 'trace-preload.ts');
  world = await prepareWorld({
    root: measured,
    directory,
    port,
    pages,
    log,
    tracePreload,
    combinedDesktopSetup: !values['legacy-setup'],
    aroundPage: async (slug, service, work) => {
      const hostLog = createHostLog(service);
      const trace = join(directory, `trace-${slug}.jsonl`);
      const seq = await hostLog.seq();
      const started = Date.now();
      process.env.TENDRIL_BENCH_TRACE = trace;
      let done: Awaited<ReturnType<typeof work>>;
      try {
        done = await work();
      } finally {
        delete process.env.TENDRIL_BENCH_TRACE;
      }
      const ended = Date.now();
      const items = await hostLog.since(seq);
      const records = await readTrace(trace);
      await mkdir(resolve(outPath, '..'), { recursive: true });
      await copyFile(trace, `${outPath.replace(/\.json$/u, '')}.${slug}.trace.jsonl`).catch(() => {});
      const image = items.filter((item) => /\/shared-images(\/|$)|\/_tendril\/shared\//u.test(item.route ?? ''));
      const matched = pages.find((p) => p.slug === slug);
      const sample: DesktopCreateSample = {
        slug,
        account: matched?.account ?? 0,
        official: !matched,
        ms: ended - started,
        requests: items.length,
        requestBytes: sum(items, 'requestBytes'),
        responseBytes: sum(items, 'bytes'),
        imageRequests: image.length,
        imageRequestBytes: sum(image, 'requestBytes'),
        routes: aggregateRoutes(items)
          .sort((a, b) => b.requestBytes - a.requestBytes)
          .slice(0, 10)
          .map(({ endpoint, count: routeCount, bytes, requestBytes }) => ({ endpoint, count: routeCount, bytes, requestBytes })),
        phases: phaseBreakdown({ records, requests: items, start: started, end: ended }),
        pulls: pullBreakdown({ records, start: started }),
        ownerOpens: records.filter((r) => r.type === 'span' && r.name === 'session:open').length,
        publicationLogProbes: records.filter((r) => r.type === 'span' && r.name === 'publish:log-probe').length,
        separateOsServiceBinds: records.filter((r) => r.type === 'span' && r.name === 'desktop:os-services').length,
        tracedFetches: records.filter((r) => r.type === 'fetch').length,
        untraced: untracedRoutes({ records, requests: items }),
      };
      result.pages.push(sample);
      log(`${slug}: ${sample.requests} requests, ${(sample.requestBytes / 1e6).toFixed(2)} MB sent (${(sample.imageRequestBytes / 1e6).toFixed(2)} MB to the shared image), ${sample.ms} ms`);
      log(`${slug} phases: ${formatPhases(sample.phases)}`);
      log(
        `${slug} pullAfter: ${sample.pulls
          .slice(0, 4)
          .map((g) => `${g.count} by ${g.step}${g.phase ? ' › ' + g.phase : ''} (${g.caller.slice(0, 3).join(' < ') || '?'}): ${g.empty} empty, ${g.withEntries} with entries, ${g.distinctCursors} cursors, gap ${g.medianGapMs} ms`)
          .join('; ') || 'none traced'}`,
      );
      return done;
    },
  });
  result.fill = world.fill;
  const later = result.pages.slice(1);
  result.summary = {
    officialTemplate: official,
    accounts,
    access: values.access,
    firstPageRequestBytes: result.pages[0]?.requestBytes ?? null,
    laterPageRequestBytes: later.length ? Math.max(...later.map((p) => p.requestBytes)) : null,
    maxLaterPageBytes: limit,
  };
  console.log(JSON.stringify(result.summary));
  const over = later.filter((p) => p.requestBytes > limit);
  if (over.length > 0) {
    process.exitCode = 1;
    console.error(`Pages after the first sent more than ${limit} bytes: ${over.map((p) => `${p.slug} ${p.requestBytes}`).join(', ')}`);
  }
  if (!values['legacy-setup']) {
    if (official && values.access === 'private') {
      const failures = desktopRequestFailures(result.pages);
      if (failures.length) {
        process.exitCode = 1;
        console.error(`Expected at most ${MAX_DESKTOP_REQUESTS} requests per private Desktop: ${failures.map((p) => p.slug + ' ' + p.requests).join(', ')}`);
      }
    }
    const redundant = result.pages.filter((p) => p.ownerOpens !== 1 || p.publicationLogProbes !== 0 || p.separateOsServiceBinds !== 0);
    if (redundant.length > 0) {
      process.exitCode = 1;
      console.error(
        `Expected one owner open, zero publication log probes and zero separate OS service binds: ${redundant
          .map((p) => `${p.slug} had ${p.ownerOpens} opens, ${p.publicationLogProbes} probes and ${p.separateOsServiceBinds} service binds`)
          .join(', ')}`,
      );
    }
  }
} finally {
  await mkdir(resolve(outPath, '..'), { recursive: true });
  await writeFile(outPath, JSON.stringify(result, null, 2) + '\n');
  log(`wrote ${outPath}`);
  await world?.host.dispose().catch(() => {});
  if (!values.keep) await rm(directory, { recursive: true, force: true });
}
