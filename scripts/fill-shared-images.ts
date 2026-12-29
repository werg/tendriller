#!/usr/bin/env node
// Fill a host's shared OS image store (docs/design/SHARED_OS_IMAGE.md): for each root the host's
// release admits (its OS images, its kit content and its nixpkgs catalogue) and it does not hold whole, send the nodes it
// still lacks, parent before child, from this checkout's installed image, tools and apps. Idempotent and cheap when nothing is lacking: it asks
// the host first and hashes the image only when a root is missing. Runs after each deploy, and on
// local hosts (dev, dev:host, the bench and the Desktop e2e), so no Desktop finds its host empty.
//
//   node scripts/fill-shared-images.ts <service-url> [--best-effort]
//   node scripts/fill-shared-images.ts <service-url> --wait [--bound <seconds>]
//
// A root the host admits that this checkout cannot provide fails the run, unless --best-effort
// (local hosts: a release other than the checkout's). `--wait` fills nothing: it polls the host
// until it holds every root its release admits whole, and fails after `--bound` seconds (default
// 1800): live acceptance waits for it before it opens a Desktop or the Commons.
//
// Each run reports how long it took, and adds it to the GitHub step summary when there is one.
import { readFileSync } from 'node:fs';
import { encodeCasBody, encodeCasNode } from '@chronolog/peer-session/kernel';
import { kitContent, nixCatalogue, osImage, type OsImageResult } from './lib/os-images.ts';
import { deploymentConvergence } from './deployment-convergence.ts';

export interface SharedFrameNode {
  hash: string;
  bytes: Uint8Array;
}

interface EncodedSharedNode extends SharedFrameNode {
  plainBytes: number;
}

interface CasNode {
  bytes: Uint8Array;
  links: readonly string[];
}

export interface SharedCasStore {
  get(hash: string, label: string): Promise<CasNode | null>;
}

interface SharedRootAnswer {
  state?: string;
  missing?: string[];
  stored?: number;
  error?: { code?: string };
}

export interface FillTally {
  nodes: number;
  bytes: number;
}

export interface FillSharedImageOptions {
  fetch?: typeof globalThis.fetch;
  log?: (line: string) => void;
  concurrency?: number;
  progressMs?: number;
  tally?: FillTally | null;
  quiet?: boolean;
}

export interface FilledRootEntry {
  root: string;
  sent: number;
  build?: boolean;
}

export interface FailedRootEntry {
  root: string;
  error: string;
}

export interface FillHostImagesResult {
  filled: FilledRootEntry[];
  complete: string[];
  missing: string[];
  failed: FailedRootEntry[];
}

export interface FillHostImagesOptions {
  fetch?: typeof globalThis.fetch;
  log?: (line: string) => void;
  osImage?: () => Promise<OsImageResult | null>;
  /** The roots of the release just deployed: nothing is sent until the host lists exactly these. */
  release?: readonly string[];
  sleep?: (ms: number) => Promise<void>;
}

export interface HostImageStatesResult {
  images: string[];
  states: Record<string, string>;
}

export interface WaitForHostImagesOptions {
  fetch?: typeof globalThis.fetch;
  log?: (line: string) => void;
  boundMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  /** The roots of the release just deployed: a host listing others is asked again. */
  release?: readonly string[];
}

/** `put_shared_content` frames: hash (32 bytes), length (u32 BE), node body (server/src/shared-content-http.ts). */
export function encodeSharedFrames(nodes: readonly SharedFrameNode[]): Uint8Array {
  const out = new Uint8Array(nodes.reduce((n, node) => n + 36 + node.bytes.byteLength, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const node of nodes) {
    out.set(Buffer.from(node.hash, 'hex'), at);
    view.setUint32(at + 32, node.bytes.byteLength);
    out.set(node.bytes, at + 36);
    at += 36 + node.bytes.byteLength;
  }
  return out;
}

/**
 * Bytes per fill call, framing included (the host takes 32 MiB). A Worker may run the
 * FILL_CONCURRENCY calls in one isolate, whose memory is 128 MB: each holds its body (stored as
 * its pack, not copied), so 4 calls of 8 MiB hold about 32 MiB together.
 */
export const FILL_BYTES = 8 * 1024 * 1024;
/**
 * Canonical bytes per fill call, as its nodes inflate (the host takes 32 MiB,
 * SHARED_CALL_PLAIN_BYTES): what the host inflates and hashes for one call, one node at a time.
 */
export const FILL_PLAIN_BYTES = 32 * 1024 * 1024;
/** Nodes per fill call: the host takes at most SHARED_BATCH_NODES (1024) a call (server/src/shared-content.ts). */
export const FILL_NODES = 1024;
/** Attempts per fill call before a busy, restarting or unreachable host fails the fill. */
export const FILL_ATTEMPTS = 8;

/** Fill calls in flight at once, each on its own nodes. Each call's storage work is a few operations. */
export const FILL_CONCURRENCY = 4;
/**
 * Builds an OS image pins (roots of their own, outside its closure) filled at once, each whole with
 * the per-root caps above. Builds are many small roots, so a fill of them waits on calls, not bytes.
 */
export const BUILD_FILL_CONCURRENCY = 8;
/** A fill says how far it got at least this often. */
export const FILL_PROGRESS_MS = 5_000;

/**
 * Send `cas`'s nodes of `root` to `service` until it holds the root whole; returns the nodes sent.
 * The host walks the root's graph over what it holds and names what it lacks (a node another of
 * its images holds is taken from there, never sent). This sends those in calls of at most
 * FILL_NODES nodes, FILL_BYTES and FILL_PLAIN_BYTES, FILL_CONCURRENCY at once and without a walk each (`advance=0`),
 * then asks again: one round per level of the image. A host that holds the root whole answers the
 * first ask. Nodes go as Chronolog stores them (`encodeCasBody`), and the host keeps them so.
 */
export async function fillSharedImage(
  service: string,
  cas: SharedCasStore,
  root: string,
  {
    fetch: fetcher = globalThis.fetch,
    log = () => {},
    concurrency = FILL_CONCURRENCY,
    progressMs = FILL_PROGRESS_MS,
    tally = null,
    quiet = false,
  }: FillSharedImageOptions = {},
): Promise<number> {
  const url = `${service.replace(/\/+$/u, '')}/_tendril/shared/roots/${root}`;
  // A busy host (429), a restarting one (5xx), one still changing release or a dropped connection is retried with backoff: what
  // a call stored stays stored, and the next answer asks only for what is still missing
  const send = async (nodes: readonly SharedFrameNode[], advance = true): Promise<SharedRootAnswer> => {
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      let answer: SharedRootAnswer | null;
      try {
        response = await fetcher(advance ? url : `${url}?advance=0`, {
          method: 'POST',
          body: encodeSharedFrames(nodes) as BodyInit,
          headers: { 'Content-Type': 'application/octet-stream' },
          signal: AbortSignal.timeout(300_000),
        });
        answer = await response.json().catch(() => null) as SharedRootAnswer | null;
      } catch (error) {
        if (attempt >= FILL_ATTEMPTS) throw error;
        log(`${root}: ${error instanceof Error ? error.message : String(error)}; retrying (${attempt}/${FILL_ATTEMPTS})`);
        await new Promise(resolve => setTimeout(resolve, Math.min(60_000, 2_000 * 2 ** attempt)));
        continue;
      }
      if (response.ok && answer) return answer;
      // Just after a deploy an edge machine of the release before can answer, which does not admit what the host lists
      const transient = response.status === 429 || response.status >= 500 || answer?.error?.code === 'shared_root_not_admitted';
      if (!transient || attempt >= FILL_ATTEMPTS) throw new Error(`SHARED_IMAGE_REFUSED:${root}:${answer?.error?.code ?? response.status}`);
      const wait = Number(response.headers.get('Retry-After'));
      log(`${root}: HTTP ${response.status}; retrying (${attempt}/${FILL_ATTEMPTS})`);
      await new Promise(resolve => setTimeout(resolve, Number.isFinite(wait) && wait > 0 ? Math.min(wait, 120) * 1000 : Math.min(60_000, 2_000 * 2 ** attempt)));
    }
  };
  const encoded = async (hash: string): Promise<EncodedSharedNode> => {
    const node = await cas.get(hash, 'public');
    if (node === null) throw new Error(`SHARED_IMAGE_NODE_MISSING:${hash}`);
    const plain = encodeCasNode(node.bytes, node.links);
    const bytes = encodeCasBody(plain);
    if (bytes.byteLength + 36 > FILL_BYTES) throw new Error(`SHARED_IMAGE_NODE_TOO_LARGE:${hash}:${bytes.byteLength}`);
    return { hash, bytes, plainBytes: plain.byteLength };
  };
  let answer = await send([]);
  if (answer.state === 'complete') return 0;
  let sent = 0, bytes = 0, shown = Date.now(), idle = 0;
  const started = shown;
  while (answer.state !== 'complete') {
    const missing = answer.missing ?? [];
    let at = 0, stored = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (at < missing.length) {
        // Claimed before any wait, so no two calls carry the same node; split further by bytes
        const claimed = missing.slice(at, at += FILL_NODES);
        for (let from = 0; from < claimed.length;) {
          const nodes: EncodedSharedNode[] = [];
          let size = 0, plainSize = 0;
          for (; from < claimed.length; from++) {
            const hash = claimed[from];
            if (hash === undefined) continue;
            const node = await encoded(hash);
            if (nodes.length > 0 && (size + node.bytes.byteLength + 36 > FILL_BYTES || plainSize + node.plainBytes > FILL_PLAIN_BYTES)) break;
            nodes.push(node);
            size += node.bytes.byteLength + 36;
            plainSize += node.plainBytes;
          }
          const uploaded = await send(nodes, false);
          stored += uploaded.stored ?? 0;
          sent += nodes.length;
          bytes += size;
          if (tally !== null) { tally.nodes += nodes.length; tally.bytes += size; }
          if (!quiet && Date.now() - shown >= progressMs) {
            shown = Date.now();
            log(`${root}: ${sent} nodes, ${Math.round(bytes / 1048576)} MiB sent (${Math.round(bytes / 1048576 / ((shown - started) / 1000))} MiB a second)`);
          }
        }
      }
    }));
    answer = await send([]);
    // Every node named missing is one the host waits for: a round that stores none is stuck
    if (stored > 0) idle = 0;
    else if (++idle >= 3) throw new Error(`SHARED_IMAGE_STALLED:${root}:missing=${(answer.missing ?? []).length}:first=${answer.missing?.[0]}`);
  }
  if (!quiet) log(`${root}: complete, ${sent} nodes (${Math.round(bytes / 1048576)} MiB) sent in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return sent;
}

/**
 * Fill every root `service` admits and lacks from this checkout's image, tools and apps, and the
 * builds each OS image's packages pin (`osImage` `builds`: roots of their own, outside the image's
 * closure; none from an older wasm-os), BUILD_FILL_CONCURRENCY at once. A build whose calls fail
 * past their attempts is logged by root and listed in `failed` (and `missing`); the others go on.
 * Returns the roots filled (with the nodes sent; `build` for a build), those already whole, those
 * this checkout cannot provide, and the builds that failed. `osImage` computes a profile's image.
 */
export async function fillHostImages(
  service: string,
  { fetch: fetcher = globalThis.fetch, log = () => {}, osImage: imageOf = osImage, release, sleep }: FillHostImagesOptions = {},
): Promise<FillHostImagesResult> {
  const base = service.replace(/\/+$/u, '');
  const images = release === undefined
    ? await listImageRoots(base, fetcher)
    : await deploymentConvergence(async () => ofRelease(await listImageRoots(base, fetcher), release), { attempts: 60, ...(sleep ? { wait: sleep } : {}) });
  const states = await readRootStates(base, images, fetcher);
  const complete = images.filter(root => states[root] === 'complete');
  const lacking = images.filter(root => states[root] !== 'complete');
  const filled: FilledRootEntry[] = [];
  const failed: FailedRootEntry[] = [];
  // The kit's content first (the tools and apps a setup installs): it hashes in seconds
  const kit = lacking.length > 0 ? await kitContent() : null;
  const kitRoot = kit?.ref.slice('cas:sha256-'.length);
  if (kit !== null && kitRoot && lacking.includes(kitRoot)) {
    log(`${kitRoot} (kit content): filling`);
    filled.push({ root: kitRoot, sent: await fillSharedImage(base, kit.cas as SharedCasStore, kitRoot, { fetch: fetcher, log }) });
  }
  // The catalogue: its packages come from the release its index names, once, only when the host lacks it
  const catalogue = lacking.length > 0 ? await nixCatalogue() : null;
  const catalogueRoot = catalogue?.ref.slice('cas:sha256-'.length);
  if (catalogue !== null && catalogueRoot && lacking.includes(catalogueRoot)) {
    log(`${catalogueRoot} (nixpkgs catalogue): filling`);
    try {
      filled.push({ root: catalogueRoot, sent: await fillSharedImage(base, await catalogue.store() as SharedCasStore, catalogueRoot, { fetch: fetcher, log }) });
    } catch (error) {
      // The images below do not need it: a host without it refuses catalogue installs, by name
      const message = error instanceof Error ? error.message : String(error);
      log(`${catalogueRoot}: the nixpkgs catalogue failed: ${message}`);
      failed.push({ root: catalogueRoot, error: message });
    }
  }
  if (filled.length + failed.length < lacking.length) {
    const hashing = Date.now();
    log("Hashing this checkout's OS image…");
    const image = await imageOf();
    if (image !== null) log(`Hashed the OS image in ${Math.round((Date.now() - hashing) / 1000)} s`);
    if (image === null) { log('No OS image (@chronolog/wasm-os-nixpkgs) is installed here'); }
    else {
      const root = image.ref.slice('cas:sha256-'.length);
      const unfilled = (hash: string) => lacking.includes(hash) && !filled.some(f => f.root === hash) && !failed.some(f => f.root === hash);
      if (unfilled(root)) {
        log(`${root} (OS image): filling`);
        filled.push({ root, sent: await fillSharedImage(base, image.cas as SharedCasStore, root, { fetch: fetcher, log }) });
      }
      // The builds its packages pin, which its closure does not carry: several at once
      const pending = (image.builds ?? []).filter(unfilled);
      if (pending.length > 0) {
        const started = Date.now(), tally: FillTally = { nodes: 0, bytes: 0 };
        let next = 0, done = 0;
        await Promise.all(Array.from({ length: Math.min(BUILD_FILL_CONCURRENCY, pending.length) }, async () => {
          while (next < pending.length) {
            const build = pending[next++];
            if (build === undefined) break;
            // Each call is retried (FILL_ATTEMPTS, logged with the root); one that still fails fails its root alone
            try {
              filled.push({ root: build, build: true, sent: await fillSharedImage(base, image.cas as SharedCasStore, build, { fetch: fetcher, log, tally, quiet: true }) });
              done++;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              log(`${build}: a build the OS image pins failed: ${message}`);
              failed.push({ root: build, error: message });
            }
          }
        }));
        log(`Builds the OS image pins: ${done} filled${done < pending.length ? `, ${pending.length - done} failed` : ''}, ` +
          `${tally.nodes} nodes (${(tally.bytes / 1048576).toFixed(1)} MiB) sent in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      }
    }
  }
  return { filled, complete, missing: lacking.filter(root => !filled.some(f => f.root === root)), failed };
}

/** How long `--wait` polls by default: a cold fill of a live host has taken about 14 minutes. */
export const WAIT_BOUND_MS = 1_800_000;
/** How often `--wait` asks the host. */
export const WAIT_INTERVAL_MS = 15_000;

/**
 * The image roots `service` admits. Throws when the listing cannot be read (`SHARED_IMAGES_UNLISTED:<status>`, which
 * includes a host too old to have the route) or is empty (`SHARED_IMAGES_EMPTY`): a deploy whose host admits no image
 * has nothing a Shared VM can start from, and that is a failure, never "nothing to fill".
 */
async function listImageRoots(base: string, fetcher: typeof globalThis.fetch): Promise<string[]> {
  const listed = await fetcher(`${base}/_tendril/shared/roots`, { signal: AbortSignal.timeout(30_000) });
  if (!listed.ok) {
    await listed.body?.cancel();
    throw new Error(`SHARED_IMAGES_UNLISTED:${listed.status}`);
  }
  const { images = [] } = await listed.json() as { images?: unknown };
  if (!Array.isArray(images) || images.length === 0) throw new Error('SHARED_IMAGES_EMPTY: the host admits no shared image roots');
  return images as string[];
}

/**
 * `listed`, once it is the roots of `release`. An edge can go on answering for the release before for a
 * while after a deploy, and everything that one lists is already whole: nothing of the new one is sent.
 */
function ofRelease(listed: string[], release: readonly string[]): string[] {
  const unlisted = release.filter(root => !listed.includes(root));
  const other = listed.filter(root => !release.includes(root));
  if (unlisted.length > 0 || other.length > 0)
    throw new Error(`SHARED_IMAGES_OTHER_RELEASE: the host lists ${listed.length} roots, the release has ${release.length}; `
      + `not listed: ${unlisted.slice(0, 3).join(', ') || 'none'}; not of the release: ${other.slice(0, 3).join(', ') || 'none'}`);
  return listed;
}

/** The roots the checkout's built release admits (what `releaseSharedRoots` in server/src/shared-content.ts reads). */
function builtReleaseRoots(): string[] {
  const built = JSON.parse(readFileSync(new URL('../server/src/runtime-release.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const roots = ['osImages', 'kitContent', 'nixCatalogue', 'osImageBuilds'].flatMap(key => Array.isArray(built[key]) ? built[key] as string[] : []);
  if (roots.length === 0) throw new Error('SHARED_IMAGES_NO_RELEASE: the built release names no image root');
  return [...new Set(roots)];
}

/** Each admitted root's state on `service`: `{ images, states: { root: state } }`; throws when the host lists none. */
export async function hostImageStates(
  service: string,
  { fetch: fetcher = globalThis.fetch }: { fetch?: typeof globalThis.fetch } = {},
): Promise<HostImageStatesResult> {
  const base = service.replace(/\/+$/u, '');
  const images = await listImageRoots(base, fetcher);
  return { images, states: await readRootStates(base, images, fetcher) };
}

// Each image has independent readiness. Bound simultaneous requests while keeping
// release order for deterministic fill decisions and diagnostics.
async function readRootStates(
  base: string,
  images: readonly string[],
  fetcher: typeof globalThis.fetch,
): Promise<Record<string, string>> {
  const states: Record<string, string> = {};
  for (let at = 0; at < images.length; at += 8) {
    const group = images.slice(at, at + 8);
    const results = await Promise.all(group.map(async root => {
      const status = await fetcher(`${base}/_tendril/shared/roots/${root}`, { signal: AbortSignal.timeout(30_000) });
      if (status.ok) return ((await status.json()) as { state: string }).state;
      await status.body?.cancel();
      return `HTTP ${status.status}`;
    }));
    // A root nothing was sent for yet has no state
    group.forEach((root, i) => { states[root] = results[i] ?? 'empty'; });
  }
  return states;
}

/**
 * Wait until `service` holds every image root its release admits whole, asking every `intervalMs`;
 * throws `SHARED_IMAGES_INCOMPLETE` with each root's last state after `boundMs`. A host that is
 * unreachable or lists no images is asked again until the bound (it may be restarting), and then fails.
 */
export async function waitForHostImages(
  service: string,
  {
    fetch: fetcher = globalThis.fetch,
    log = () => {},
    boundMs = WAIT_BOUND_MS,
    intervalMs = WAIT_INTERVAL_MS,
    now = Date.now,
    sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
    release,
  }: WaitForHostImagesOptions = {},
): Promise<{ images: string[]; waitedMs: number }> {
  const started = now();
  let last: Record<string, string> | null = null;
  for (;;) {
    try {
      const { images, states } = await hostImageStates(service, { fetch: fetcher });
      if (release !== undefined) ofRelease(images, release);
      const lacking = images.filter(root => states[root] !== 'complete');
      if (lacking.length === 0) {
        log(`The host holds all ${images.length} image roots whole (${Math.round((now() - started) / 1000)} s)`);
        return { images, waitedMs: now() - started };
      }
      last = Object.fromEntries(lacking.map(root => [root, states[root] ?? 'missing']));
    } catch (error) {
      last = { error: error instanceof Error ? error.message : String(error) };
    }
    const elapsed = now() - started;
    if (elapsed >= boundMs) {
      throw Object.assign(
        new Error(`SHARED_IMAGES_INCOMPLETE after ${Math.round(elapsed / 1000)} s: ${JSON.stringify(last)}`),
        { code: 'SHARED_IMAGES_INCOMPLETE', last },
      );
    }
    log(`Waiting for the host's images (${Math.round(elapsed / 1000)} s): ${JSON.stringify(last)}`);
    await sleep(Math.min(intervalMs, boundMs - elapsed));
  }
}

/** Log a run's duration, and add it to the GitHub step summary when there is one. */
export async function reportDuration(
  line: string,
  { log = console.log, summary = process.env.GITHUB_STEP_SUMMARY }: { log?: (line: string) => void; summary?: string | undefined } = {},
): Promise<void> {
  log(line);
  if (summary) (await import('node:fs')).appendFileSync(summary, `${line}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [service, ...flags] = process.argv.slice(2);
  const bound = flags.includes('--bound') ? Number(flags[flags.indexOf('--bound') + 1]) : null;
  const known = flags.every((f, i) => ['--best-effort', '--wait', '--bound', '--this-release'].includes(f) || flags[i - 1] === '--bound');
  const serviceUrl = service ?? '';
  if (!/^https?:\/\//u.test(serviceUrl) || !known || (bound !== null && !(bound > 0 && flags.includes('--wait'))))
    throw new Error('usage: node scripts/fill-shared-images.ts <service-url> [--this-release] [--best-effort | --wait [--bound <seconds>]]');
  // A deploy says so: the host has to list this checkout's release before it is filled or waited for
  const release = flags.includes('--this-release') ? { release: builtReleaseRoots() } : {};
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  if (flags.includes('--wait')) {
    const { images } = await waitForHostImages(serviceUrl, { log: console.log, ...release, ...(bound ? { boundMs: bound * 1000 } : {}) });
    await reportDuration(`Shared OS images: ${serviceUrl} held ${images.length} image roots whole after waiting ${seconds()} s`);
  } else {
    const result = await fillHostImages(serviceUrl, { log: console.log, ...release });
    for (const { root, sent, build } of result.filled) if (!build) console.log(`${root}: complete, ${sent} nodes sent`);
    for (const root of result.complete) console.log(`${root}: already complete`);
    const sent = result.filled.reduce((n, f) => n + f.sent, 0);
    await reportDuration(`Shared OS images: filled ${result.filled.length} image roots of ${service} (${sent} nodes), ${result.complete.length} already whole, in ${seconds()} s`);
    const unprovided = result.missing.filter(root => !result.failed.some(f => f.root === root));
    for (const { root, error } of result.failed) console.error(`${root}: failed to fill: ${error}`);
    if (unprovided.length > 0) console.error(`This checkout cannot provide the host's image roots ${unprovided.join(', ')} (another release's image?)`);
    if (result.missing.length > 0) {
      if (!flags.includes('--best-effort')) process.exitCode = 1;
    }
  }
}
