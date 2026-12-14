#!/usr/bin/env node
// Bytes per new Desktop page (docs/design/SHARED_OS_IMAGE.md): fill the bench's isolated packed
// host with the release's OS images as a deploy does (scripts/fill-shared-images.mjs, recorded as
// `fill`), then create Desktop pages one after another, as a workspace agent does (setup new, init,
// deploy), from a workspace that, like a user's, has no image package. Each page records what its
// creation sent the host: requests, request bytes, the bytes of the shared image routes and the
// routes it used. No page should send any of the image.
//
//   node scripts/bench/desktop-create.mjs [--root DIR] [--pages 3] [--out FILE] [--max-page-bytes N]
//
// --max-page-bytes fails the run when a page after the first sent more than N request bytes.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { createLocalDispatcher } from '../first-app-fixture.mjs';
import { hostLog as createHostLog } from './host.mjs';
import { buildIdentity, prepareWorld } from './workspace.mjs';
import { aggregateRoutes } from './stats.mjs';

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({ options: {
  root: { type: 'string' }, port: { type: 'string', default: '8798' }, pages: { type: 'string', default: '3' }, out: { type: 'string' },
  keep: { type: 'boolean' }, 'max-page-bytes': { type: 'string' },
} });
const count = Number(values.pages), port = Number(values.port);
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
  world = await prepareWorld({ root: measured, directory, port, pages, log, aroundPage: async (slug, service, work) => {
    const hostLog = createHostLog(service);
    const seq = await hostLog.seq(), started = Date.now();
    const done = await work();
    const items = await hostLog.since(seq);
    const image = items.filter(item => /\/shared-images(\/|$)|\/_tendril\/shared\//u.test(item.route ?? ''));
    const sample = {
      slug, ms: Date.now() - started, requests: items.length, requestBytes: sum(items, 'requestBytes'), responseBytes: sum(items, 'bytes'),
      imageRequests: image.length, imageRequestBytes: sum(image, 'requestBytes'),
      routes: aggregateRoutes(items).slice(0, 10).map(({ endpoint, count, bytes, requestBytes }) => ({ endpoint, count, bytes, requestBytes })),
    };
    result.pages.push(sample);
    log(`${slug}: ${sample.requests} requests, ${(sample.requestBytes / 1e6).toFixed(2)} MB sent (${(sample.imageRequestBytes / 1e6).toFixed(2)} MB to the shared image), ${sample.ms} ms`);
    return done;
  } });
  result.fill = world.fill;
  const later = result.pages.slice(1);
  result.summary = {
    firstPageRequestBytes: result.pages[0]?.requestBytes ?? null,
    laterPageRequestBytes: later.length ? Math.max(...later.map(p => p.requestBytes)) : null,
  };
  console.log(JSON.stringify(result.summary));
  const limit = values['max-page-bytes'] === undefined ? null : Number(values['max-page-bytes']);
  if (limit !== null && later.some(p => p.requestBytes > limit)) {
    process.exitCode = 1;
    console.error(`A page after the first sent more than ${limit} bytes`);
  }
} finally {
  await mkdir(resolve(outPath, '..'), { recursive: true });
  await writeFile(outPath, JSON.stringify(result, null, 2) + '\n');
  log(`wrote ${outPath}`);
  await world?.host.dispose().catch(() => {});
  if (!values.keep) await rm(directory, { recursive: true, force: true });
}
