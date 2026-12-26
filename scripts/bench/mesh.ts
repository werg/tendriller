#!/usr/bin/env node
// Peer mesh benchmark: N real browser members of one published notes page (each a fresh
// Chromium profile = a device of the owner account, admitted by the online owner tab), on the
// same isolated packed host as `npm run bench`. For each member count it measures what users
// wait for on a peer-to-peer page and what the server pays:
//
//   join         navigation -> can author, and navigation -> first direct link, per joiner
//   formation    after the last joiner can author: until every member holds its expected links
//                (min(8, N-1) ring neighbours: chronolog's default `maxNeighbours`), links per member
//   write        a member writes a note (backend.submit); until every other member renders it,
//                and the host requests that write cost
//   signal       group signal (cursor-like, `signals.send` on a joined topic) -> every other member,
//                and how it came (`via: peer | relay`)
//   presence     a presence section set on one member -> visible in every other member's list
//   idle, active server cost per page-minute (scripts/bench/cost-model.ts): requests, bytes, held
//                sockets, Durable Object requests, incoming socket messages, modelled wakeups and
//                USD per page-month, with all members open and idle, then with each member writing
//                a note and sending a signal once a minute
//
//   node scripts/bench/mesh.ts [--members 2,6,12] [--root DIR] [--writes 5] [--signals 5]
//        [--idle-minutes 2] [--active-minutes 2] [--no-links] [--block ROUTE_REGEX] [--out FILE]
//
// --no-links removes RTCPeerConnection from every member tab (as on a network where no link can
// form): everything goes through the service, on the same build. --block fails every request whose
// path matches (e.g. a notary/finality route): normal flows must not wait for it. --write-block
// fails matching requests only while the writes are measured (e.g. `pullAfter`: then a write can
// reach the other members only over links). A build without a
// mesh (production before the peer fabric) runs the same scenarios: links stay 0.
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { cpus, freemem, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import type { Browser, Page } from '@playwright/test';
import { chooseSeparateAccess, createLocalDispatcher, localCertificatePin } from '../first-app-fixture.ts';
import type { H2Front } from '../harness/h2-front.ts';
import { hostLog as createHostLog } from './host.ts';
import { buildIdentity, prepareWorld } from './workspace.ts';
import type { BenchBuildIdentity, BenchWorld } from './workspace.ts';
import { launchBrowser, newProfile } from './browser.ts';
import type { BenchProfile, PageBench } from './browser.ts';
import { pageCost } from './cost-model.ts';
import { aggregateRoutes, summarize, table } from './stats.ts';
import type { NumericSummary } from './stats.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

type PageCostReport = ReturnType<typeof pageCost>;

interface WriteReport {
  samples: Array<{ author: number; localMaterializedMs: number | null; remoteMs: Array<number | null> }>;
  localMaterializedMs: NumericSummary;
  remoteMs: NumericSummary;
  lastReceiverMs: NumericSummary;
  missed: number;
  deliveries: number;
  factsReceivedOverLinks: number | null;
  factsSentOverLinks: number | null;
  factCounters: { before: unknown[]; after: unknown[] };
  blocked: string | null;
  blockedRequests: number;
  hostRequestsPerWrite: number | null;
  pullsPerWritePerReceiver: number | null;
  hostRoutes: Array<{ endpoint: string; count: number }>;
}

interface SizeReport {
  members: number;
  join?: {
    canAuthorMs: NumericSummary;
    firstLinkMs: NumericSummary;
    joinersWithoutLink: number;
    probe: unknown;
  };
  formation?: {
    expectedLinks: number;
    expectedFrom: string;
    allFirstLinkMs: number | null;
    allExpectedLinksMs: number | null;
    timedOut: boolean;
    links: NumericSummary;
    membersShort: number;
    missingLinkEnds: number;
    via: string;
  };
  write?: WriteReport;
  writeLinksOnly?: WriteReport;
  signal?: {
    unavailable?: boolean;
    joined?: number;
    joinErrors?: unknown[];
    ms?: NumericSummary;
    missed?: number;
    viaPeer?: number;
    viaRelay?: number;
  };
  presence?: {
    unavailable?: boolean;
    ms?: NumericSummary;
    missed?: number;
  };
  finality?: {
    ms: NumericSummary;
    missed: number;
    errors: string[];
    windowMs: number;
  };
  idle?: PageCostReport;
  active?: PageCostReport;
  loadAverage?: Array<number | null>;
  freeMemMiB?: number;
}

interface MeshWindow {
  __bench?: PageBench;
  __benchMesh?: {
    firstLinkAt: number | null;
    maxLinks: number;
    signals: Array<{ at: number; payload?: { token?: string }; via: unknown }>;
    presence: Array<{ at: number; token: string }>;
    abort?: AbortController;
    signalError?: string;
    stopPresence?: () => void;
  };
  __benchSession?: {
    presence?: {
      available?: boolean;
      self?: string;
      entries(): Array<{ state?: { activity?: { summary?: unknown } } }>;
      onChange(cb: () => void): () => void;
      set(section: string, value: Record<string, unknown>): Promise<unknown>;
    };
    peers?: { list?: () => Promise<Array<{ facts?: { factsReceived?: number; factsSent?: number } }>> };
    history(opts: { final: boolean; limit: number; cursor?: unknown }): Promise<{ commands?: unknown[]; more?: boolean; next?: unknown }>;
  };
  __benchLast?: Promise<number>;
  RTCPeerConnection?: unknown;
  webkitRTCPeerConnection?: unknown;
  tendril?: {
    transport?: {
      install(session: unknown): unknown;
      status?: () => { state?: string; authenticatedPeers?: number; connections?: Array<{ via: string[] }> };
    };
    signals?: {
      subscribe(opts: { topics: string[]; signal: AbortSignal }): AsyncIterable<{ payload?: { token?: string }; via?: unknown }>;
      send(topic: string, payload: Record<string, unknown>): Promise<unknown>;
    };
    application?: {
      backend: {
        submit(tx: { operationId: string; updates: unknown[] }): Promise<{ materialized(): Promise<unknown> }>;
      };
    };
  };
}

interface MeshMember {
  index: number;
  profile: BenchProfile;
  page: Page;
  joinedAt: number;
  joinWallMs: number;
  canAuthorMs: number | null;
  firstLinkMs?: number | null;
  probe: { signals: boolean; presence: boolean; session: boolean; peersList: boolean; self: string | null };
}

interface MeshResult {
  format: 'tendriller-bench-mesh-v1';
  startedAt: string;
  finishedAt?: string;
  options: {
    sizes: number[];
    writes: number;
    signals: number;
    presence: number;
    idleMs: number;
    activeMs: number;
    noLinks: boolean;
    block: string | null;
    writeBlock: string | null;
  };
  environment: {
    measuredRoot: string;
    cpus: number;
    loadAverageAtStart: Array<number | null>;
    loadAverageAtEnd?: Array<number | null>;
    freeMemMiBAtStart: number;
    node: string;
    build: BenchBuildIdentity;
    chromium?: string;
  };
  sizes: Record<string, SizeReport>;
  error?: string;
}

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({
  options: {
    members: { type: 'string', default: '2,6,12' },
    root: { type: 'string' },
    port: { type: 'string', default: '8796' },
    writes: { type: 'string', default: '5' },
    signals: { type: 'string', default: '5' },
    presence: { type: 'string', default: '3' },
    'idle-minutes': { type: 'string', default: '2' },
    'active-minutes': { type: 'string', default: '2' },
    'join-batch': { type: 'string', default: '3' },
    'formation-timeout': { type: 'string', default: '180' },
    'finality-minutes': { type: 'string', default: '0' },
    'no-links': { type: 'boolean' },
    block: { type: 'string' },
    'write-block': { type: 'string' },
    'rate-limit': { type: 'string', default: '100000' },
    out: { type: 'string' },
    headed: { type: 'boolean' },
    keep: { type: 'boolean' },
    h1: { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log(import.meta.url);
  process.exit(0);
}
const int = (name: keyof typeof values, min = 0): number => {
  const value = Number(values[name]);
  if (!Number.isFinite(value) || value < min) throw Error(`--${name} must be a number >= ${min}`);
  return value;
};
const sizes = values.members
  .split(',')
  .map(Number)
  .filter((n) => Number.isSafeInteger(n) && n >= 2)
  .sort((a, b) => a - b);
if (!sizes.length) throw Error('--members needs sizes >= 2');
const writes = int('writes');
const signalCount = int('signals');
const presenceCount = int('presence');
const finalityMs = int('finality-minutes') * 60_000;
const idleMs = int('idle-minutes') * 60_000;
const activeMs = int('active-minutes') * 60_000;
const joinBatch = int('join-batch', 1);
const formationTimeoutMs = int('formation-timeout', 1) * 1000;
const measured = resolve(values.root ?? root);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outPath = resolve(values.out ?? join(root, 'test-results/bench', `mesh-${stamp}.json`));
const log = (message: string): void => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const round = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
/** Chronolog's ring neighbourhood (LogPeersOptions.maxNeighbours default). */
const MAX_NEIGHBOURS = 8;
// The measured build's own ring overlay (`wantedNeighbours`): past maxNeighbours + 1 members a
// member links ring neighbours at a few distances, which can be fewer than maxNeighbours (7 at 12).
type WantedNeighboursFn = (self: string, peers: string[], maxNeighbours: number) => Set<string>;
const topology: WantedNeighboursFn | null = await import(
  pathToFileURL(join(measured, 'node_modules/@chronolog/peer-session/index.mjs')).href
).then(
  (module: { wantedNeighbours?: WantedNeighboursFn }) => (typeof module.wantedNeighbours === 'function' ? module.wantedNeighbours : null),
  () => null,
);
const SIGNAL_TOPIC = 'bench-cursor';

const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);

/** Per-tab instrumentation beyond browser.ts: first direct link, links over time, received signals. */
function meshInstrument({ noLinks }: { noLinks: boolean }): void {
  const win = window as typeof window & MeshWindow;
  if (noLinks) {
    try {
      const target = win as unknown as { RTCPeerConnection?: unknown; webkitRTCPeerConnection?: unknown };
      delete target.RTCPeerConnection;
      delete target.webkitRTCPeerConnection;
    } catch {}
  }
  const mesh: NonNullable<MeshWindow['__benchMesh']> = (win.__benchMesh = { firstLinkAt: null, maxLinks: 0, signals: [], presence: [] });
  // The page's session is private to the page; the bench reads its presence and link counters by
  // catching the session the page registers with `tendril.transport.install` (window.tendril is
  // frozen, so a copy with a wrapped `transport` is defined in its place). Measurement only.
  const define = Object.defineProperty;
  Object.defineProperty = function <T>(target: T, key: PropertyKey, descriptor: PropertyDescriptor & ThisType<unknown>): T {
    if ((target as unknown) === win && key === 'tendril' && descriptor?.value?.transport?.install) {
      Object.defineProperty = define;
      const api = descriptor.value as { transport: { install(session: unknown): unknown } };
      const transport = api.transport;
      const wrapped = Object.freeze({
        ...transport,
        install(session: unknown) {
          win.__benchSession = session as MeshWindow['__benchSession'];
          return transport.install(session);
        },
      });
      const copy = Object.create(Object.getPrototypeOf(api) as object | null, {
        ...Object.getOwnPropertyDescriptors(api),
        transport: { value: wrapped, enumerable: true },
      }) as object;
      descriptor = { ...descriptor, value: Object.freeze(copy) };
    }
    return define.call(Object, target, key, descriptor) as T;
  };
  const timer = setInterval(() => {
    let status: { authenticatedPeers?: number | null } | null = null;
    try { status = win.tendril?.transport?.status?.() ?? null; } catch {}
    const links = status?.authenticatedPeers ?? 0;
    if (links > 0 && mesh.firstLinkAt === null) mesh.firstLinkAt = performance.now();
    mesh.maxLinks = Math.max(mesh.maxLinks, links);
  }, 50);
  addEventListener('pagehide', () => clearInterval(timer));
}

/** Install a signal subscription and a presence watcher in a member tab (after it can author). */
async function listen(page: Page) {
  return page.evaluate(async (topic: string) => {
    const win = window as typeof window & MeshWindow;
    const signals = win.tendril?.signals;
    const session = win.__benchSession;
    const mesh = win.__benchMesh!;
    const probe = {
      signals: typeof signals?.subscribe === 'function',
      presence: Boolean(session?.presence?.available),
      session: Boolean(session),
      peersList: typeof session?.peers?.list === 'function',
      self: session?.presence?.self?.slice?.(0, 16) ?? null,
    };
    if (probe.signals && signals) {
      mesh.abort = new AbortController();
      // Subscribing joins the topic's group (the mesh links its members).
      (async () => {
        try {
          for await (const signal of signals.subscribe({ topics: [topic], signal: mesh.abort!.signal })) {
            mesh.signals.push({
              at: Date.now(),
              payload: (signal.payload ?? undefined) as { token?: string } | undefined,
              via: (signal as { via?: unknown }).via,
            });
          }
        } catch (error) {
          mesh.signalError = String((error as Error)?.message ?? error).slice(0, 200);
        }
      })();
    }
    if (probe.presence && session?.presence) {
      const pres = session.presence;
      const seen = (): void => {
        for (const entry of pres.entries()) {
          const token = entry?.state?.activity?.summary;
          if (typeof token === 'string' && token.startsWith('bench ') && !mesh.presence.some((item) => item.token === token)) {
            mesh.presence.push({ at: Date.now(), token });
          }
        }
      };
      mesh.stopPresence = pres.onChange(seen);
      seen();
    }
    return probe;
  }, SIGNAL_TOPIC);
}

/** Facts this member received and sent over its links (`app.peers.list()` counters), when the session exposes them. */
const factCounters = (page: Page): Promise<{ links: number; factsReceived: number; factsSent: number } | null> =>
  page
    .evaluate(async () => {
      try {
        const win = window as typeof window & MeshWindow;
        const list = await win.__benchSession?.peers?.list?.();
        if (!Array.isArray(list)) return null;
        return list.reduce(
          (sum, info) => ({
            links: sum.links + 1,
            factsReceived: sum.factsReceived + (info.facts?.factsReceived ?? 0),
            factsSent: sum.factsSent + (info.facts?.factsSent ?? 0),
          }),
          { links: 0, factsReceived: 0, factsSent: 0 },
        );
      } catch {
        return null;
      }
    })
    .catch(() => null);

const linkState = (page: Page): Promise<{ state: string; links: number; via: string[]; error?: string }> =>
  page
    .evaluate(() => {
      const win = window as typeof window & MeshWindow;
      let status = null;
      try { status = win.tendril?.transport?.status?.(); } catch {}
      return {
        state: status?.state ?? 'missing',
        links: status?.authenticatedPeers ?? 0,
        via: (status?.connections ?? []).map((c) => c.via.join('+')),
      };
    })
    .catch((error: unknown) => ({
      state: 'error',
      links: 0,
      via: [],
      error: String((error as Error)?.message ?? error).slice(0, 120),
    }));

const build = await buildIdentity(measured);
const result: MeshResult = {
  format: 'tendriller-bench-mesh-v1',
  startedAt: new Date().toISOString(),
  options: {
    sizes,
    writes,
    signals: signalCount,
    presence: presenceCount,
    idleMs,
    activeMs,
    noLinks: Boolean(values['no-links']),
    block: values.block ?? null,
    writeBlock: values['write-block'] ?? null,
  },
  environment: {
    measuredRoot: measured,
    cpus: cpus().length,
    loadAverageAtStart: loadavg().map((v) => round(v)),
    freeMemMiBAtStart: Math.round(freemem() / 2 ** 20),
    node: process.version,
    build,
  },
  sizes: {},
};
const directory = ownedTempDir('tbm-', { keep: values.keep });
let world: BenchWorld | undefined;
let browser: Browser | undefined;
let front: H2Front | undefined;
const profiles: BenchProfile[] = [];
const checkpoint = async (): Promise<void> => {
  await mkdir(resolve(outPath, '..'), { recursive: true });
  await writeFile(outPath, JSON.stringify(result, null, 2) + '\n');
};
try {
  world = await prepareWorld({
    root: measured,
    directory,
    port: int('port', 1024),
    pages: ['mesh'],
    log,
    rateLimit: Number(values['rate-limit']),
    trackSockets: true,
  });
  const hostLog = createHostLog(world.service);
  if (values.block) await hostLog.shape({ failRate: 1, routes: values.block });
  if (!values.h1) {
    const { startH2Front } = await import('../harness/h2-front.ts');
    front = await startH2Front({ upstreamPort: world.host.port ?? int('port', 1024) });
  }
  browser = await launchBrowser({
    certificatePin: front?.certificatePin ?? (await localCertificatePin(int('port', 1024))),
    port: int('port', 1024),
    frontPort: front?.port,
    headless: !values.headed,
  });
  result.environment.chromium = browser.version();
  const url = world.pages.mesh.page_url;
  const members: MeshMember[] = [];

  /** Open one member (fresh profile = new device); the first is the page's creating owner tab. */
  const join = async (index: number): Promise<MeshMember> => {
    const profile = await newProfile(browser!, { label: `m${index}`, expected: 0 });
    profiles.push(profile);
    await profile.context.addInitScript(meshInstrument, { noLinks: Boolean(values['no-links']) });
    const page = await profile.context.newPage();
    const started = Date.now();
    await page.goto(url, { waitUntil: 'commit', timeout: 120_000 });
    if (index === 0) await chooseSeparateAccess(page);
    await page.waitForFunction(
      () => (window as typeof window & MeshWindow).__bench?.marks.canAuthor !== undefined,
      null,
      { timeout: 300_000, polling: 100 },
    );
    const marks = await page.evaluate(() => {
      const win = window as typeof window & MeshWindow;
      return { canAuthor: win.__bench!.marks.canAuthor, firstLink: win.__benchMesh!.firstLinkAt };
    });
    const probe = await listen(page);
    const member: MeshMember = {
      index,
      profile,
      page,
      joinedAt: Date.now(),
      joinWallMs: Date.now() - started,
      canAuthorMs: round(marks.canAuthor),
      probe,
    };
    members.push(member);
    return member;
  };

  for (const size of sizes) {
    log(`mesh: grow to ${size} members (load ${loadavg()[0].toFixed(1)}, free ${Math.round(freemem() / 2 ** 30)} GiB)`);
    const entry: SizeReport = (result.sizes[size] = { members: size });
    const joiners: MeshMember[] = [];
    while (members.length < size) {
      const batch: number[] = [];
      for (let i = 0; i < joinBatch && members.length + batch.length < size; i++) batch.push(members.length + batch.length);
      // The creating owner opens first and alone: every later device needs an online member to admit it.
      if (!members.length) {
        joiners.push(await join(0));
        continue;
      }
      joiners.push(...(await Promise.all(batch.map((index) => join(index)))));
    }
    const lastJoin = Date.now();
    // Mesh formation: every member holds the links its build wants (the ring overlay over the
    // members' keys, ordered as the build orders them; key prefixes order the same), else min(8, N-1).
    const selves = members.map((member) => member.probe?.self ?? null);
    const overlay =
      topology && selves.every((s): s is string => Boolean(s))
        ? selves.map((self) => topology(self, selves as string[], MAX_NEIGHBOURS).size)
        : null;
    const expectedOf = (index: number): number => overlay?.[index] ?? Math.min(MAX_NEIGHBOURS, size - 1);
    const expected = Math.min(...members.map((_, index) => expectedOf(index)));
    let states: Array<{ state: string; links: number; via: string[]; error?: string }> = [];
    let allFirst: number | null = null;
    let allFull: number | null = null;
    while (Date.now() - lastJoin < formationTimeoutMs) {
      states = await Promise.all(members.map((member) => linkState(member.page)));
      if (allFirst === null && states.every((state) => state.links >= 1)) allFirst = Date.now() - lastJoin;
      if (states.every((state, index) => state.links >= expectedOf(index))) {
        allFull = Date.now() - lastJoin;
        break;
      }
      await sleep(250);
    }
    for (const joiner of joiners) {
      const firstLink = await joiner.page
        .evaluate(() => (window as typeof window & MeshWindow).__benchMesh!.firstLinkAt)
        .catch(() => null);
      joiner.firstLinkMs = round(firstLink);
    }
    const linkCounts = states.map((state) => state.links);
    const firstLinksFinite = joiners.map((j) => j.firstLinkMs).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    entry.join = {
      canAuthorMs: summarize(joiners.map((j) => j.canAuthorMs).filter((v): v is number => typeof v === 'number')),
      firstLinkMs: summarize(firstLinksFinite),
      joinersWithoutLink: joiners.filter((j) => typeof j.firstLinkMs !== 'number' || !Number.isFinite(j.firstLinkMs)).length,
      probe: joiners[0]?.probe,
    };
    const viaCounts: Record<string, number> = {};
    for (const via of states.flatMap((state) => state.via)) viaCounts[via] = (viaCounts[via] ?? 0) + 1;
    entry.formation = {
      expectedLinks: expected,
      expectedFrom: overlay ? 'overlay' : 'min(8, N-1)',
      allFirstLinkMs: allFirst,
      allExpectedLinksMs: allFull,
      timedOut: allFull === null,
      links: summarize(linkCounts),
      membersShort: linkCounts.filter((count, index) => count < expectedOf(index)).length,
      missingLinkEnds: linkCounts.reduce((sum, count, index) => sum + Math.max(0, expectedOf(index) - count), 0),
      via: Object.entries(viaCounts).map(([via, count]) => `${via}:${count}`).join(' '),
    };
    log(`mesh ${size}: canAuthor median ${entry.join.canAuthorMs.median} ms, first link median ${entry.join.firstLinkMs.median ?? '-'} ms; all ${expected} links ${allFull ?? 'TIMEOUT'} ms (links ${linkCounts.join(',')})`);
    await checkpoint();

    // Write -> visible on every other member: first on the default paths, then with the service's
    // pulls failing (`links only`: a write can then reach a member only over the mesh; a build
    // without links misses them all). `--write-block` replaces the first phase's shaping.
    // `app.peers.list()` fact counters, read through the tab's port, stayed 0 even when the
    // links-only phase delivered every write (integration b03d1ad7): they are recorded, not trusted.
    const writePhase = async (block: string | undefined, tag: string): Promise<WriteReport> => {
      const writeSamples: WriteReport['samples'] = [];
      const factsBefore = await Promise.all(members.map((member) => factCounters(member.page)));
      if (block) await hostLog.shape({ failRate: 1, routes: block });
      const writeSeq = await hostLog.seq();
      for (let k = 0; k < writes; k++) {
        const author = members[k % members.length];
        const text = `mesh ${size} ${tag} ${k} ${randomUUID()}`;
        const receivers = members.filter((member) => member !== author);
        const waits = receivers.map((member) =>
          member.page
            .evaluate((t: string) => (window as typeof window & MeshWindow).__bench!.waitForText!(t, 30_000), text)
            .then((at) => (typeof at === 'number' ? at : null), () => null),
        );
        const t0 = await author.page.evaluate(async (t: string) => {
          const win = window as typeof window & MeshWindow;
          const started = Date.now();
          const operation = await win.tendril!.application!.backend.submit({
            operationId: crypto.randomUUID(),
            updates: [{ topic: 'notes', input: { command: 'putNote', arguments: { noteId: crypto.randomUUID(), text: t } } }],
          });
          win.__benchLast = operation.materialized().then(() => Date.now());
          return started;
        }, text);
        const materializedAt = await author.page.evaluate(() => (window as typeof window & MeshWindow).__benchLast ?? null).catch(() => null);
        const seenAt = await Promise.all(waits);
        writeSamples.push({
          author: author.index,
          localMaterializedMs: materializedAt === null ? null : materializedAt - t0,
          remoteMs: seenAt.map((at) => (at === null ? null : at - t0)),
        });
        await sleep(500);
      }
      const remote = writeSamples.flatMap((sample) => sample.remoteMs);
      const writeItems = await hostLog.since(writeSeq);
      if (block) await hostLog.shape({ failRate: values.block ? 1 : 0, routes: values.block ?? null });
      // Let members that missed a write while blocked catch up before the next phase.
      if (block) await sleep(3_000);
      const factsAfter = await Promise.all(members.map((member) => factCounters(member.page)));
      const factDelta = (field: 'factsReceived' | 'factsSent'): number | null =>
        factsAfter.every((v): v is NonNullable<typeof v> => Boolean(v)) &&
        factsBefore.every((v): v is NonNullable<typeof v> => Boolean(v))
          ? factsAfter.reduce((sum, after, i) => sum + after[field] - factsBefore[i][field], 0)
          : null;
      return {
        samples: writeSamples,
        localMaterializedMs: summarize(writeSamples.map((s) => s.localMaterializedMs).filter((v): v is number => v !== null && Number.isFinite(v))),
        remoteMs: summarize(remote.filter((v): v is number => v !== null && Number.isFinite(v))),
        lastReceiverMs: summarize(
          writeSamples
            .map((s) => Math.max(...s.remoteMs.map((v) => v ?? Infinity)))
            .filter((v): v is number => Number.isFinite(v)),
        ),
        missed: remote.filter((v) => v === null).length,
        deliveries: remote.length,
        factsReceivedOverLinks: factDelta('factsReceived'),
        factsSentOverLinks: factDelta('factsSent'),
        factCounters: { before: factsBefore, after: factsAfter },
        blocked: block ?? null,
        blockedRequests: writeItems.filter((item) => item.fault).length,
        hostRequestsPerWrite: round(writeItems.length / Math.max(1, writes)),
        pullsPerWritePerReceiver: round(
          writeItems.filter((item) => /pullAfter/.test(item.route)).length / Math.max(1, writes) / Math.max(1, members.length - 1),
        ),
        hostRoutes: aggregateRoutes(writeItems).slice(0, 12).map(({ endpoint, count }) => ({ endpoint, count })),
      };
    };
    entry.write = await writePhase(values['write-block'], 'write');
    log(`mesh ${size}: write -> all members median ${entry.write.remoteMs.median} ms, last receiver p90 ${entry.write.lastReceiverMs.p90} ms, ${entry.write.hostRequestsPerWrite} host requests/write (${entry.write.pullsPerWritePerReceiver} pulls/write/receiver)`);
    entry.writeLinksOnly = await writePhase('/_tendril/log/pullAfter', 'links-only');
    log(`mesh ${size}: links only (service pulls failing): median ${entry.writeLinksOnly.remoteMs.median} ms, missed ${entry.writeLinksOnly.missed}/${entry.writeLinksOnly.deliveries}`);
    await checkpoint();

    // Group signal (cursor-like) -> every other member.
    if (members[0].probe.signals) {
      // Every member subscribed (and so joined the group) in listen(); report subscription failures.
      const joinedAll = await Promise.all(
        members.map((member) => member.page.evaluate(() => (window as typeof window & MeshWindow).__benchMesh?.signalError ?? true)),
      );
      await sleep(1_000);
      const signalSamples: Array<{ sender: number; ms: Array<number | null>; via: unknown[] }> = [];
      for (let k = 0; k < signalCount; k++) {
        const sender = members[k % members.length];
        const token = `bench-signal ${size} ${k} ${randomUUID()}`;
        const t0 = await sender.page.evaluate(
          async ({ topic, tok }: { topic: string; tok: string }) => {
            const started = Date.now();
            await (window as typeof window & MeshWindow).tendril!.signals!.send(topic, { token: tok, x: 1, y: 2 });
            return started;
          },
          { topic: SIGNAL_TOPIC, tok: token },
        );
        const deadline = Date.now() + 15_000;
        let arrivals: Array<{ at: number; via: unknown } | null> = [];
        while (Date.now() < deadline) {
          arrivals = await Promise.all(
            members
              .filter((member) => member !== sender)
              .map((member) =>
                member.page.evaluate(
                  (tok: string) => (window as typeof window & MeshWindow).__benchMesh!.signals.find((item) => item.payload?.token === tok) ?? null,
                  token,
                ),
              ),
          );
          if (arrivals.every(Boolean)) break;
          await sleep(50);
        }
        signalSamples.push({
          sender: sender.index,
          ms: arrivals.map((item) => (item ? item.at - t0 : null)),
          via: arrivals.map((item) => item?.via ?? null),
        });
        await sleep(300);
      }
      const ms = signalSamples.flatMap((sample) => sample.ms);
      const via = signalSamples.flatMap((sample) => sample.via);
      entry.signal = {
        joined: joinedAll.filter((value) => value === true).length,
        joinErrors: joinedAll.filter((value) => value !== true).slice(0, 3),
        ms: summarize(ms.filter((v): v is number => v !== null && Number.isFinite(v))),
        missed: ms.filter((v) => v === null).length,
        viaPeer: via.filter((v) => v === 'peer').length,
        viaRelay: via.filter((v) => v === 'relay').length,
      };
      log(`mesh ${size}: signal median ${entry.signal.ms!.median} ms (peer ${entry.signal.viaPeer}, relay ${entry.signal.viaRelay}, missed ${entry.signal.missed})`);
    } else entry.signal = { unavailable: true };

    // Presence section -> visible on every other member.
    if (members[0].probe.presence) {
      const presenceSamples: Array<{ sender: number; ms: Array<number | null> }> = [];
      for (let k = 0; k < presenceCount; k++) {
        const sender = members[k % members.length];
        const token = `bench ${size} ${k} ${randomUUID().slice(0, 8)}`;
        const t0 = await sender.page.evaluate(async (tok: string) => {
          const started = Date.now();
          await (window as typeof window & MeshWindow).__benchSession!.presence!.set('activity', { phase: 'bench', summary: tok });
          return started;
        }, token);
        const deadline = Date.now() + 30_000;
        let arrivals: Array<number | null> = [];
        while (Date.now() < deadline) {
          arrivals = await Promise.all(
            members
              .filter((member) => member !== sender)
              .map((member) =>
                member.page.evaluate(
                  (tok: string) => (window as typeof window & MeshWindow).__benchMesh!.presence.find((item) => item.token === tok)?.at ?? null,
                  token,
                ),
              ),
          );
          if (arrivals.every(Boolean)) break;
          await sleep(50);
        }
        presenceSamples.push({ sender: sender.index, ms: arrivals.map((at) => (at ? at - t0 : null)) });
        await sleep(300);
      }
      const ms = presenceSamples.flatMap((sample) => sample.ms);
      entry.presence = {
        ms: summarize(ms.filter((v): v is number => v !== null && Number.isFinite(v))),
        missed: ms.filter((v) => v === null).length,
      };
      log(`mesh ${size}: presence median ${entry.presence.ms!.median} ms (missed ${entry.presence.missed})`);
    } else entry.presence = { unavailable: true };
    await checkpoint();

    // Finality: a note one member writes, until every member lists it among the log's final commands
    // (`history({ final: true })`). On a page its host anchors this takes the settlement's slack plus
    // its interval; null means it was not final within --finality-minutes.
    if (finalityMs) {
      const token = `final ${size} ${randomUUID().slice(0, 8)}`;
      const t0 = await members[0].page.evaluate(async (text: string) => {
        const started = Date.now();
        await (window as typeof window & MeshWindow).tendril!.application!.backend.submit({
          operationId: crypto.randomUUID(),
          updates: [{ topic: 'notes', input: { command: 'putNote', arguments: { noteId: crypto.randomUUID(), text } } }],
        });
        return started;
      }, token);
      const listedFinal = (page: Page): Promise<boolean | string> =>
        page
          .evaluate(async (text: string) => {
            try {
              let cursor: unknown;
              for (let i = 0; i < 40; i++) {
                const found = await (window as typeof window & MeshWindow).__benchSession!.history({
                  final: true,
                  limit: 256,
                  ...(cursor ? { cursor } : {}),
                });
                if (JSON.stringify(found.commands ?? []).includes(text)) return true;
                if (!found.more) return false;
                cursor = found.next;
              }
              return false;
            } catch (error) {
              return `error: ${String((error as Error)?.message ?? error).slice(0, 160)}`;
            }
          }, token)
          .catch((error: unknown) => `error: ${String((error as Error)?.message ?? error).slice(0, 160)}`);
      const at: Array<number | null> = members.map(() => null);
      const errors = new Set<string>();
      log(`mesh ${size}: waiting up to ${finalityMs / 60_000} min for a write to be final on every member`);
      while (Date.now() < t0 + finalityMs && at.some((v) => v === null)) {
        const seen = await Promise.all(members.map((member) => listedFinal(member.page)));
        seen.forEach((v, i) => {
          if (v === true && at[i] === null) at[i] = Date.now() - t0;
          else if (typeof v === 'string') errors.add(v);
        });
        if (at.some((v) => v === null)) await sleep(5_000);
      }
      entry.finality = {
        ms: summarize(at.filter((v): v is number => v !== null && Number.isFinite(v))),
        missed: at.filter((v) => v === null).length,
        errors: [...errors].slice(0, 3),
        windowMs: finalityMs,
      };
      log(`mesh ${size}: write final on every member after ${entry.finality.ms.max ?? '-'} ms (missed ${entry.finality.missed}${errors.size ? `, ${[...errors][0]}` : ''})`);
      await checkpoint();
    }

    // Server cost per page-minute: idle, then active.
    const costWindow = async (name: 'idle' | 'active', ms: number, activity: (until: number) => Promise<void>): Promise<void> => {
      if (!ms) return;
      const seq = await hostLog.seq();
      const start = await hostLog.socketStats(0);
      const startMs = Date.now();
      log(`mesh ${size}: ${name} window ${ms / 60_000} min`);
      await activity(startMs + ms);
      const remaining = startMs + ms - Date.now();
      if (remaining > 0) await sleep(remaining);
      const end = await hostLog.socketStats(startMs);
      const items = (await hostLog.since(seq)).filter((item) => item.t <= startMs + ms);
      entry[name] = pageCost({ items, sockets: { start, end }, members: members.length, windowMs: ms, startMs });
      log(`mesh ${size}: ${name}: ${entry[name].requestsPerMemberMinute} req/member/min, ${entry[name].socketsPerMember} sockets/member, ${entry[name].wakeupsPerMinute} wakeups/min, $${entry[name].usdPerPageMonth}/page-month`);
    };
    await costWindow('idle', idleMs, async () => {});
    await costWindow('active', activeMs, async (until) => {
      // Each member writes a note and sends a signal once a minute, spread over the minute.
      const period = 60_000;
      const step = period / members.length;
      for (let k = 0; Date.now() < until - 1_000; k++) {
        const member = members[k % members.length];
        await member.page
          .evaluate(
            async ({ topic, n }: { topic: string; n: number }) => {
              const win = window as typeof window & MeshWindow;
              const backend = win.tendril!.application!.backend;
              await backend.submit({
                operationId: crypto.randomUUID(),
                updates: [{ topic: 'notes', input: { command: 'putNote', arguments: { noteId: crypto.randomUUID(), text: `active ${n}` } } }],
              });
              await win.tendril!.signals?.send?.(topic, { k: n })?.catch?.(() => {});
            },
            { topic: SIGNAL_TOPIC, n: k },
          )
          .catch(() => {});
        await sleep(step);
      }
    });
    entry.loadAverage = loadavg().map((v) => round(v));
    entry.freeMemMiB = Math.round(freemem() / 2 ** 20);
    await checkpoint();
  }
  result.environment.loadAverageAtEnd = loadavg().map((v) => round(v));
  result.finishedAt = new Date().toISOString();
  await checkpoint();
  printReport(result);
  console.log(`\nmesh: wrote ${outPath}`);
} catch (error) {
  result.error = String((error as Error)?.stack ?? error).split('\n').slice(0, 8).join('\n');
  await checkpoint().catch(() => {});
  console.error(result.error);
  process.exitCode = 1;
} finally {
  for (const value of profiles) await value.context.close().catch(() => {});
  await browser?.close().catch(() => {});
  await front?.close().catch(() => {});
  await world?.host.dispose().catch(() => {});
  if (!values.keep) await rm(directory, { recursive: true, force: true }).catch(() => {});
  await dispatcher.close().catch(() => {});
}

function printReport(report: MeshResult): void {
  const rows: Array<{ members: string; metric: string; value: unknown }> = [];
  for (const [size, entry] of Object.entries(report.sizes)) {
    const add = (metric: string, value: unknown): void => {
      rows.push({ members: size, metric, value: value ?? '-' });
    };
    add('join canAuthor median ms', entry.join?.canAuthorMs.median);
    add('join first link median ms', entry.join?.firstLinkMs.median);
    add(`formation all ${entry.formation?.expectedLinks} links ms`, entry.formation?.allExpectedLinksMs ?? 'timeout');
    add('links per member min/median', `${entry.formation?.links.min}/${entry.formation?.links.median}`);
    add('write -> member median ms', entry.write?.remoteMs.median);
    add('write -> last member p90 ms', entry.write?.lastReceiverMs.p90);
    add('host requests per write', entry.write?.hostRequestsPerWrite);
    add('pulls per write per receiver', entry.write?.pullsPerWritePerReceiver);
    add(
      'links-only write median ms (missed)',
      entry.writeLinksOnly ? `${entry.writeLinksOnly.remoteMs.median} (${entry.writeLinksOnly.missed}/${entry.writeLinksOnly.deliveries})` : '-',
    );
    add(
      'signal median ms (peer/relay)',
      entry.signal?.ms ? `${entry.signal.ms.median} (${entry.signal.viaPeer}/${entry.signal.viaRelay})` : 'n/a',
    );
    add('presence median ms', entry.presence?.ms?.median ?? 'n/a');
    for (const name of ['idle', 'active'] as const) {
      const cost = entry[name];
      if (cost) {
        add(`${name} req/member/min`, cost.requestsPerMemberMinute);
        add(`${name} sockets/member`, cost.socketsPerMember);
        add(`${name} DO wakeups/min (model)`, cost.wakeupsPerMinute);
        add(`${name} USD/page-month (model)`, cost.usdPerPageMonth);
      }
    }
  }
  console.log('\n' + table(rows, ['members', 'metric', 'value']));
}
