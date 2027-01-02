// Page forks on the page log: a copy of a page starts a new log seeded with the parent's data.
//
// The source device captures what it can read (each bound topic's state; a SQLite topic's
// database as its schema and rows), seals it to the target device's ML-KEM key, and hands it
// over in the browser (session/browser-forks.ts) or the workspace (tools/cli). The target
// creates the child log, binds each seeded topic to a seed program, writes one `seed` command per
// topic (encrypted like any write: the data never leaves the log's key groups), then binds the
// app's own programs, which keep the seeded state. Replay is deterministic: each command folds
// under the bindings its authority height names.
//
// Following and merging: on public domains every page writes its commands to its fork family
// (`writeTarget: 'family'`), and a copy's genesis names its parent (`forkOrigin`). A copy that
// follows its parent imports the parent's later family commands with their original signatures
// (`forks.familyFacts` on the parent, `forks.importFamily` on the copy); merging back imports the
// copy's into the parent. Each page's own rules decide every imported command. Private domains
// keep their writes on their own log, so a private page's copies neither follow nor merge.
import { publicNames } from '@chronolog/peer-session';
import type { BytesStore } from '@chronolog/peer-session';
import { connectLogService, decodeLogWire, encodeLogWire } from '@chronolog/peer-session/log-service';
import type { AuthorityAssertion } from '@chronolog/peer-session/log-service';
import { openKeyBytes, sealKeyBytes } from '../contract/key-envelope.ts';
import { ANYONE, DECIDER_ROLE, PAGE, grantsTo, registersOf, submitAssertions } from './log-grants.ts';
import { groupPolicyOf } from './log-groups.ts';
import type { KeyGroupPolicy } from './log-groups.ts';
import { bytesToHex, domainLabel, groupDomains, hexToBytes, publicParts, ROOT, somePublic } from './log-primitives.ts';
import type { Caught, LogApplicationSession, OwnerAccess, SignedFact } from './log-primitives.ts';
import { openPublicLog } from './log-public-reader.ts';
import { capturePrivateReleases, copyPrivateRelease, isReleasesTopic } from '../contract/private-publication.ts';
import type { KeyEnvelope } from '../contract/key-envelope.ts';
import type { CapturedRelease } from '../contract/private-publication.ts';
import type { WireContracts } from './browser-forks.ts';

/** A topic's program and configuration as a copy binds it again. */
export interface ForkBinding {
  readonly module: string;
  readonly exportName: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly builtins: Readonly<Record<string, string>>;
  readonly interpreter?: string;
  readonly initialState?: unknown;
  readonly config?: unknown;
}

/** A SQLite topic's database as its schema and rows; `rebuild` names the external-content virtual tables. */
export interface DatabaseDump {
  readonly schema: readonly string[];
  readonly tables: readonly { readonly name: string; readonly columns: readonly string[]; readonly rows: readonly (readonly unknown[])[] }[];
  readonly rebuild: readonly string[];
}

/** The `seed` command one topic starts with: its state, or its database and the rest of its state. */
export type ForkTopicSeed =
  | { readonly command: 'seed'; readonly kind: 'json'; readonly state: unknown }
  | ({ readonly command: 'seed'; readonly kind: 'sql'; readonly rest: Readonly<Record<string, unknown>> } & DatabaseDump);

/** A private page's declared groups by label, its bindings and its program sources (by hash), for a copy that knows no topics. */
export interface ForkLayout {
  readonly groups: Readonly<Record<string, KeyGroupPolicy>>;
  readonly bindings: Readonly<Record<string, ForkBinding>>;
  readonly modules: Readonly<Record<string, Uint8Array | { readonly bytes: Uint8Array; readonly links: readonly string[] }>>;
}

/** A place in a log's family commands: per public domain, the last final one taken. */
export type FamilyPlace = import('./log-public-reader.ts').FamilyPlace;

/** What a copy of a page starts with: one seed command per topic the source device could read. */
export interface ForkSeed {
  readonly v: 1;
  readonly parentLogId: string;
  readonly familyRootLogId: string;
  /** Where the parent's family commands stood when it was copied: a copy that follows takes what comes after. */
  readonly familyPlace: FamilyPlace;
  readonly starter: 'state' | 'clean';
  readonly seeds: Readonly<Record<string, ForkTopicSeed>>;
  /** Topics of key groups the source device does not hold: they start empty. */
  readonly skipped: readonly string[];
  /** A private page's app, opened here and sealed again by the copy's owner. */
  readonly releases?: readonly CapturedRelease[];
  readonly layout?: ForkLayout;
  readonly parentUrl?: string;
  readonly publicCasRoots?: readonly string[];
  readonly publicBindings?: Readonly<Record<string, ForkBinding>>;
  /** Public content the parent's host does not hold yet (deflated bodies). */
  readonly inlineCas?: readonly { readonly hash: string; readonly bytes: Uint8Array }[];
  readonly publicAccess?: { readonly openRead?: boolean; readonly anyoneWrites?: boolean };
}

/** A seed kept on the device until every topic is seeded, with what is done. */
export type PendingForkSeed = Omit<ForkSeed, 'releases'> & {
  releases?: readonly CapturedRelease[];
  done?: readonly string[];
  publicAccessApplied?: boolean;
};

export interface SealedForkSeed {
  readonly v: 1;
  readonly key: KeyEnvelope;
  readonly iv: string;
  readonly ct: Uint8Array;
}

/** What opening a sealed seed needs of a device's log identity. */
export interface ForkIdentity {
  readonly publicKeyHex: string;
  readonly wrapPublicKey: Uint8Array;
  readonly wrapSecretKey: Uint8Array;
}

export interface CaptureForkOptions {
  readonly starter?: 'state' | 'clean';
  readonly parentUrl?: string | null;
  readonly publicWrite?: boolean;
  /** Anyone reads the copy (implied by `publicWrite`): what only a key group reads stays out of it. */
  readonly publicCopy?: boolean;
  readonly cleanWindows?: boolean;
  readonly desktopMeta?: object | null;
  /** States to copy in place of the log's, by topic. */
  readonly topicOverrides?: Readonly<Record<string, unknown>> | null;
}

/** A binding of the copy's own app, as `bindTopics` takes it. */
export type TopicBindParams = Parameters<LogApplicationSession['session']['bindTopics']>[0][number];

export interface SeedForkOptions {
  readonly contentImports: (cas: LogApplicationSession['cas'], imports: Record<string, string>) => Promise<Record<string, string>>;
  readonly parentUrl?: string | null;
  readonly fetch?: typeof fetch;
  /** Bind the parent's programs from the sources the seed carries (a device with no topics of its own). */
  readonly bindLayout?: boolean;
  readonly targetBindings?: readonly TopicBindParams[] | null;
}

export interface PublicAccessOptions {
  readonly openRead?: boolean;
  readonly anyoneWrites?: boolean;
  /** Where the log has parts that everybody can read (`publicParts`): guests write there. */
  readonly open?: readonly string[];
  readonly existingRoles?: readonly { readonly name: string }[] | null;
  readonly existingGrants?: readonly { readonly subject: string; readonly role: string; readonly target: string }[] | null;
  readonly includeDeciderGrant?: boolean;
}

/** One imported family command: `ok` only when this page keeps it; a refusal carries its code (`QUOTA`, `UNAUTHORIZED`, ...). */
export type FamilyImportResult = Awaited<ReturnType<LogApplicationSession['importFamilyFacts']>>[number];

export interface FollowRound {
  readonly following: boolean;
  readonly reason?: string;
  readonly imported: number;
  readonly refused: number;
  readonly codes?: Readonly<Record<string, number>>;
}
export interface ParentFollower {
  follow(): Promise<FollowRound>;
  close(): Promise<void>;
}

/** The parent a copy follows; `keepParentWriters` admits its writers here. */
export type FollowedParent = { readonly parentUrl: string; readonly parentLogId: string; readonly keepParentWriters?: boolean };

/** What the forks code reads of a page's `configuration.json`. */
export interface ForkConfiguration {
  readonly page_url?: string;
  readonly privateLog?: boolean;
  readonly applicationId?: string;
  readonly forkHandoff?: WireContracts['pageForkHandoff'] | null;
  readonly forkReceiverPresent?: boolean;
}

/** A target device's request for a copy (`page.branch.prepare`). */
export interface ForkPrepareRequest {
  readonly requestId: string;
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly mode?: string;
  readonly starter?: 'state' | 'clean' | 'follow';
  readonly publicWrite?: boolean;
  readonly publicRead?: boolean;
  readonly cleanWindows?: boolean;
  readonly carryPrivateState?: boolean;
  readonly desktopMeta?: object | null;
}
export interface PreparedFork {
  readonly sealed: SealedForkSeed;
  readonly skipped: readonly string[];
  readonly parentLogId: string;
  readonly familyPlace: FamilyPlace;
}


export const FORK_SEED_MODULE = 'tendriller/fork-seed';
const HEX64 = /^[0-9a-f]{64}$/u;
const SIGNING = /^[0-9a-f]{3904}$/u;
const WRAP = /^[0-9a-f]{2368}$/u;
const REQUEST = /^[A-Za-z0-9-]{8,96}$/u;
const SEAL_DOMAIN = 'tendriller/page-fork-seed/v1';
/** Bounds of one copy: the seed command of a topic, all topics, and a database's pages. */
export const FORK_TOPIC_MAX_BYTES = 4 * 1024 * 1024;
export const FORK_MAX_BYTES = 16 * 1024 * 1024;
const FORK_MAX_PAGES = 16_384;
export const FORK_MAX_CAS_NODES = 16_384;
export const FORK_MAX_CAS_BYTES = 64 * 1024 * 1024;
/** Most bytes of a private page's app (its sealed releases) one copy carries. */
export const FORK_MAX_RELEASE_BYTES = 64 * 1024 * 1024;
const refused = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
/** Family facts per call of `forks.familyFacts` / `forks.importFamily`. */
const FAMILY_PAGE = 256;

/**
 * A family cursor from a caller: `{ [domain]: { authorTimeMs, factId } }`, a place in a domain's
 * final facts in authored order, with whole numbers.
 */
function familyCursor(after: unknown): FamilyPlace {
  const out: Record<string, FamilyPlace[string]> = {};
  if (!after || typeof after !== 'object') return out;
  for (const [domain, place] of Object.entries(after as FamilyPlace)) {
    if (Number.isSafeInteger(place?.authorTimeMs) && HEX64.test(place?.factId)) {
      out[domain] = { authorTimeMs: place.authorTimeMs, factId: place.factId };
    }
  }
  return out;
}

const textEncoder = new TextEncoder();

/**
 * The seed program: an administrator's `seed` command sets the topic's state (JSON), or builds its
 * database from a schema and rows. The app's own program is bound right after and keeps the state.
 */
export const FORK_SEED_SOURCE = `import { withDb } from 'chronolog/sqlite-helpers';
const quote = name => '"' + String(name).replace(/"/g, '""') + '"';
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator')) return { ok: false, code: 'fork_seed_administrator' };
    const seed = tx.payload;
    if (!seed || seed.command !== 'seed') return { ok: false, code: 'fork_seed_only' };
    if (seed.kind === 'json') return { ok: true, state: seed.state };
    if (seed.kind !== 'sql' || !Array.isArray(seed.schema) || !Array.isArray(seed.tables)) return { ok: false, code: 'fork_seed_invalid' };
    const dbRoot = withDb(null, db => {
      for (const sql of seed.schema) db.exec(sql, [], { mode: 'admin' });
      for (const table of seed.tables) {
        const insert = 'INSERT INTO ' + quote(table.name) + ' (' + table.columns.map(quote).join(', ') + ') VALUES (' + table.columns.map(() => '?').join(', ') + ')';
        for (const row of table.rows) db.exec(insert, row, { mode: 'admin' });
      }
      for (const name of seed.rebuild ?? []) db.exec('INSERT INTO ' + quote(name) + ' (' + quote(name) + ') VALUES (\\'rebuild\\')', [], { mode: 'admin' });
      return db.commit();
    });
    return { ok: true, state: { ...(seed.rest ?? {}), dbRoot } };
  },
  query(state) { return state; },
};
`;

const CAS_REF_RE = /^cas:sha256-([0-9a-f]{64})$/u;

/** Private authored attachments/blobs that cannot be copied without re-sealing. */
function unportedAttachmentRefs(value: unknown, { allowPublicCas = false } = {}): boolean {
  const pending: unknown[] = [value];
  const seen = new Set<unknown>();
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string' && CAS_REF_RE.test(next)) {
      if (!allowPublicCas) return true;
      continue;
    }
    if (!next || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    const { profile, casRoots } = next as { readonly profile?: unknown; readonly casRoots?: unknown };
    if (!Array.isArray(next) && (profile === 'authored-content-v1' || profile === 'chronolog-blob-v2' || Array.isArray(casRoots))) return true;
    for (const child of Array.isArray(next) ? next : Object.values(next)) pending.push(child);
  }
  return false;
}

function collectPublicCasHashes(value: unknown, out: Set<string> = new Set()): Set<string> {
  const pending: unknown[] = [value];
  const seen = new Set<unknown>();
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string') {
      const m = CAS_REF_RE.exec(next);
      if (m?.[1]) out.add(m[1]);
      continue;
    }
    if (!next || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    for (const child of Array.isArray(next) ? next : Object.values(next)) pending.push(child);
  }
  return out;
}

/**
 * Take the public content under `roots` from a parent page's log into this one's store; returns the
 * roots its host does not hold already.
 */
export async function pullPublicCasFromParent(
  app: LogApplicationSession,
  {
    parentUrl,
    parentLogId,
    roots,
    fetch: doFetch = globalThis.fetch,
  }: {
    readonly parentUrl: string | null;
    readonly parentLogId: string;
    readonly roots: readonly string[];
    readonly fetch?: typeof fetch;
  },
): Promise<{ pulledRoots: string[] }> {
  if (!parentUrl || !HEX64.test(parentLogId ?? '') || !Array.isArray(roots) || roots.length === 0) return { pulledRoots: [] };
  const tooLarge = () => refused('PAGE_FORK_TOO_LARGE', 'This page has too much content to copy. Start a clean copy instead.');
  const want: string[] = [];
  const seen = new Set<string>();
  const heldByTarget = new Set<string>();
  const enqueue = (hashes: readonly string[]): void => {
    for (const hash of hashes) {
      if (!HEX64.test(hash) || seen.has(hash)) continue;
      if (seen.size >= FORK_MAX_CAS_NODES) throw tooLarge();
      seen.add(hash);
      want.push(hash);
    }
  };
  enqueue(roots);
  let bytes = 0;
  const count = (size: number): void => {
    bytes += size;
    if (bytes > FORK_MAX_CAS_BYTES) throw tooLarge();
  };
  const targetHost = app.session?.host ?? null;
  const probing = typeof targetHost?.holdsContent === 'function' ? targetHost : null;
  let host: ReturnType<typeof connectLogService> | null = null;
  while (want.length > 0) {
    const waveBatches: string[][] = [];
    while (want.length > 0 && waveBatches.length < 4) waveBatches.push(want.splice(0, 256));
    const batch = waveBatches.flat();
    // Skip any CAS root/node already held whole by the child log's host (shared OS images,
    // kit content, or same-host public parent lineage CAS) — zero downloads, zero re-uploads.
    if (probing && batch.length > 0) {
      try {
        const probes = await Promise.all(waveBatches.map((part) => probing.holdsContent(app.logId, publicNames(part))));
        for (const probe of probes) {
          for (const h of probe?.held ?? []) {
            if (typeof h === 'string') heldByTarget.add(h);
          }
        }
        if (heldByTarget.size > 0) app.session?.noteHostHolds?.(heldByTarget);
      } catch (error) {
        console.warn('Target content probe failed. Fetching unconfirmed roots from the parent.', error);
      }
    }
    const todo = new Set<string>();
    for (const hash of batch) {
      if (heldByTarget.has(hash)) continue;
      const existing = await app.cas.getTransferBody(hash, 'none', { links: true });
      if (existing === null) todo.add(hash);
      else {
        count(existing.plainByteLength);
        enqueue(existing.links);
      }
    }
    while (todo.size > 0) {
      host ??= connectLogService(new URL('_tendril/log', parentUrl).href, {
        fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit', cache: 'no-store' }),
        signals: false,
      });
      const got = await host.getContent(parentLogId, publicNames([...todo]));
      if (got.absent?.length || !got.nodes?.length) {
        throw refused(
          'PAGE_FORK_DATA_MISSING',
          `Parent page lacked public content ${(got.absent?.[0] ?? todo.values().next().value ?? '').slice(0, 12)}.`,
        );
      }
      const nodes = got.nodes.map((n) => {
        if (!todo.delete(n.hash) || n.partition !== 'public' || !(n.encoded instanceof Uint8Array)) {
          throw refused('PAGE_FORK_DATA_INVALID', 'The parent returned unexpected public content.');
        }
        count(n.encoded.byteLength);
        return { hash: n.hash, bytes: n.encoded, partition: 'public' as const };
      });
      await app.cas.putManyVerified(nodes);
      for (const n of nodes) enqueue((await app.cas.get(n.hash, 'public'))?.links ?? []);
    }
  }
  return { pulledRoots: roots.filter((h) => HEX64.test(h) && !heldByTarget.has(h)) };
}

/**
 * A SQLite topic's database as its schema and rows (virtual tables' shadow tables are rebuilt, not copied).
 */
async function dumpDatabase(app: LogApplicationSession, rootHash: string, partition: 'public' | 'private'): Promise<DatabaseDump> {
  // SQLite-CAS loads on demand (the device's builtin runtime): a copy may be its first use here
  let sqliteDriver;
  try {
    sqliteDriver = await app.builtins.load('chronolog:sqlite');
  } catch (error) {
    throw refused(
      'PAGE_FORK_SQL_UNAVAILABLE',
      `This device could not load SQL to read the page's databases (${(error as Caught)?.message ?? error}). Check your connection and try again.`,
    );
  }
  const cas = app.cas;
  const release = cas.retainReads?.() ?? (() => {});
  try {
    const pages = await cas.reachable([rootHash]);
    if (pages.size > FORK_MAX_PAGES) throw refused('PAGE_FORK_TOO_LARGE', 'This page is too large to copy. Start a clean copy instead.');
    for (const hash of pages) await cas.ensureLoaded(hash);
    const db = sqliteDriver.openDb({
      dbRoot: rootHash,
      cas,
      partition,
      actor: '0'.repeat(64),
      opId: 'page-fork',
      opTimeMs: 0n,
      readOnly: true,
      onMissingCas: (hash) => {
        throw refused(
          'PAGE_FORK_DATA_MISSING',
          `This device lacks part of the page's data (${hash.slice(0, 12)}). Open the page until it finishes syncing, then copy it.`,
        );
      },
    });
    try {
      const master = db
        .query("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid", [])
        .rows.map(([type, name, sql]) => ({ type: String(type), name: String(name), sql: String(sql) }));
      const virtual = master.filter((e) => e.type === 'table' && /^CREATE\s+VIRTUAL\s+TABLE/iu.test(e.sql));
      const shadow = (name: string): boolean => virtual.some((v) => name.startsWith(v.name + '_'));
      const external = new Set(virtual.filter((v) => /content\s*=\s*'?[A-Za-z_]/iu.test(v.sql)).map((v) => v.name));
      const schema = master.filter((e) => !shadow(e.name)).map((e) => e.sql);
      const tables: { name: string; columns: string[]; rows: unknown[][] }[] = [];
      for (const e of master) {
        if (e.type !== 'table' || shadow(e.name) || external.has(e.name)) continue;
        const result = db.query(`SELECT * FROM "${e.name.replace(/"/gu, '""')}"`, []);
        tables.push({ name: e.name, columns: [...result.columns], rows: result.rows.map((row) => [...row]) });
      }
      return { schema, tables, rebuild: [...external] };
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

/**
 * A private page's layout for its copy: its declared groups with their policies, and each topic's binding with the program sources it names. A private page's tabs
 * run the generic shell, which knows no topics: the copy's genesis and programs come from here.
 * Program sources are public CAS content; they travel sealed in the seed all the same.
 * A declared key group with its topics and programs stays out of a public copy (`publicCopy`).
 */
async function privateLayout(app: LogApplicationSession, { publicCopy = false } = {}): Promise<ForkLayout> {
  const declared = groupDomains(app.session), sealed = new Set(declared.map(({ label }) => label));
  const groups = Object.fromEntries(publicCopy ? [] : declared.map(({ label, group }) => [label, groupPolicyOf(app.session.authority?.latest().registers, group)]));
  const bindings: Record<string, ForkBinding> = {};
  const modules: Record<string, Uint8Array | { readonly bytes: Uint8Array; readonly links: readonly string[] }> = {};
  let bytes = 0;
  for (const [topic, b] of app.session.authority?.latest().registers.bindings ?? new Map()) {
    if (isReleasesTopic(topic) || (publicCopy && sealed.has(app.session.domainOf(topic)))) continue;
    // The initial state comes along: a topic the copy does not seed (a clean copy) starts from it
    bindings[topic] = {
      module: b.module,
      exportName: b.exportName,
      imports: b.imports ?? {},
      builtins: b.builtins ?? {},
      ...(b.interpreter && b.interpreter !== 'quickjs' ? { interpreter: b.interpreter } : {}),
      ...(b.initialState !== undefined ? { initialState: b.initialState } : {}),
      ...(b.config !== undefined ? { config: b.config } : {}),
    };
    const refs = new Set<string>();
    for (const ref of [b.module, ...Object.values(b.imports ?? {})]) {
      const hash = CAS_REF_RE.exec(ref ?? '')?.[1];
      if (hash) refs.add(hash);
    }
    collectPublicCasHashes(b.config, refs);
    collectPublicCasHashes(b.initialState, refs);
    const queue = [...refs];
    while (queue.length > 0) {
      const wave = [...new Set(queue.splice(0, 128))].filter((hash) => !Object.hasOwn(modules, hash));
      const nodes = await Promise.all(wave.map((hash) => app.cas.get(hash, 'public')));
      const missing = wave.filter((_, i) => !(nodes[i]?.bytes instanceof Uint8Array));
      // The session asks again for what one answer had no room for
      if (missing.length > 0) await app.session.fetchContent(missing, undefined, { links: false }).catch(() => {});
      for (const [i, hash] of wave.entries()) {
        const node = nodes[i] ?? (await app.cas.get(hash, 'public'));
        if (!(node?.bytes instanceof Uint8Array)) {
          throw refused(
            'PAGE_FORK_DATA_MISSING',
            `This device lacks a program of the page (${hash.slice(0, 12)}). Open the page until it finishes syncing, then copy it.`,
          );
        }
        bytes += node.bytes.byteLength;
        if (bytes > FORK_MAX_BYTES) throw refused('PAGE_FORK_TOO_LARGE', "This page's programs are too large to copy.");
        const links = Array.isArray(node.links) ? node.links : [];
        modules[hash] = links.length > 0 ? { bytes: node.bytes, links } : node.bytes;
        for (const link of links) {
          if (HEX64.test(link) && !Object.hasOwn(modules, link)) queue.push(link);
        }
      }
    }
  }
  return { groups, bindings, modules };
}

/**
 * The settings and group policies of a copy made from `layout` (`privateLayout`): the app's topics
 * under `group` (the copy's page key group), and the topic of each declared group under a fresh key
 * group (`newGroup()`). A public copy (`privateLog: false`) has no key groups.
 */
export function layoutSettings(
  layout: ForkLayout,
  { group, newGroup, privateLog = true }: { readonly group: string; readonly newGroup: () => string; readonly privateLog?: boolean },
): { settings: Record<string, { readers: 'public' | { group: string } }>; policies: { group: string; policy: KeyGroupPolicy }[] } {
  if (!layout.groups || typeof layout.groups !== 'object') throw refused('PAGE_FORK_SEED_INVALID', 'The copy’s data is damaged. Retry from the source page.');
  const declared = privateLog ? Object.entries(layout.groups).map(([label, policy]) => ({ label, group: newGroup(), policy })) : [];
  return {
    settings: { [ROOT]: { readers: privateLog ? { group } : 'public' }, ...Object.fromEntries(declared.map(d => [d.label, { readers: { group: d.group } }])) },
    policies: declared.map(d => ({ group: d.group, policy: d.policy })),
  };
}

/**
 * The name that binds `topic` with others like it (`proc-tree/*` for `proc-tree/sh-1`), as Chronolog
 * resolves one: every part after the first is `*`. A name of one part has none.
 */
const familyOf = (topic: string): string | null => {
  const parts = topic.split('/');
  return parts.length > 1 ? parts[0] + '/*'.repeat(parts.length - 1) : null;
};

/**
 * One process's tree, as opposed to the family binding (`proc-tree/*`) every tree starts under: a
 * copy with clean windows leaves out the first and always takes the second, or nothing can start in it.
 */
const isOwnProcessTree = (topic: string): boolean => topic.startsWith('proc-tree/') && topic !== 'proc-tree/*';

/** The binding `topic` runs under: its own, its family's (`proc-tree/*`), or that of its longest bound prefix. */
function bindingForTopic<B>(bindings: ReadonlyMap<string, B>, topic: string): B | undefined {
  if (bindings.has(topic)) return bindings.get(topic);
  const family = familyOf(topic);
  if (family !== null && bindings.has(family)) return bindings.get(family);
  for (let i = topic.lastIndexOf('/'); i > 0; i = topic.lastIndexOf('/', i - 1)) {
    const prefix = topic.slice(0, i);
    if (bindings.has(prefix)) return bindings.get(prefix);
  }
  return undefined;
}

/**
 * Authority assertions granting public read and/or open anonymous writes + derivation deciding
 * on every part that everybody can read (`open`). Shared by `createLog({ initialAuthority })` and `seedForkLog` so
 * public/transitory rooms initialize their full access policy in 0 extra authority round trips.
 */
export function publicAccessAssertions({
  openRead = false,
  anyoneWrites = false,
  open = [],
  existingRoles = null,
  existingGrants = null,
  includeDeciderGrant = true,
}: PublicAccessOptions = {}): AuthorityAssertion[] {
  const assertions: AuthorityAssertion[] = [];
  const hasGrant = (subject: string, role: string, target: string): boolean =>
    existingGrants ? existingGrants.some((g) => g.subject === subject && g.role === role && g.target === target) : false;
  if (openRead && !hasGrant(ANYONE, 'reader', PAGE)) {
    assertions.push({ relation: 'grant', subject: ANYONE, role: 'reader', target: PAGE });
  }
  if (anyoneWrites) {
    const hasDeciderRole = Boolean(existingRoles?.some((r) => r.name === DECIDER_ROLE));
    if (!hasDeciderRole) {
      assertions.push({ relation: 'role', name: DECIDER_ROLE, label: 'Decides derivations', caps: ['decide'] });
    }
    // Chronolog validates a grant's role against registers *before* the fact: `role: 'decider'`
    // must land in an earlier fact (e.g. genesis `initialAuthority`) before granting it.
    if (includeDeciderGrant && hasDeciderRole && !hasGrant(ANYONE, DECIDER_ROLE, PAGE)) {
      assertions.push({ relation: 'grant', subject: ANYONE, role: DECIDER_ROLE, target: PAGE });
    }
    for (const topic of open) {
      const target = `topic:${topic}`;
      if (!hasGrant(ANYONE, 'writer', target)) {
        assertions.push({ relation: 'grant', subject: ANYONE, role: 'writer', target });
      }
    }
  }
  return assertions;
}

/**
 * What this device can copy of the page (`starter: 'state'`), or nothing (`'clean'`): each topic
 * it can read, as a seed command. Topics of key groups it does not hold start empty in the copy.
 * Either way a private page's app comes along: each sealed release this device can read, opened
 * here and sealed again by the copy's owner under the copy's key groups (`releases`). A device
 * that can read none of the page's releases cannot copy its app (`PAGE_FORK_RELEASE_UNREADABLE`).
 * A copy anyone reads (`publicCopy`, implied by `publicWrite`) publishes the app as public
 * content, and never takes a declared key group's topics or releases, even from a member.
 */
export async function captureForkSeed(
  app: LogApplicationSession,
  {
    starter = 'state',
    parentUrl = null,
    publicWrite = false,
    publicCopy = publicWrite,
    cleanWindows = false,
    desktopMeta = null,
    topicOverrides = null,
  }: CaptureForkOptions = {},
): Promise<ForkSeed> {
  if (!['state', 'clean'].includes(starter)) throw refused('PAGE_FORK_STARTER_INVALID', 'Start a copy from the current data or clean.');
  const seeds: Record<string, ForkTopicSeed> = {};
  const skipped: string[] = [];
  const publicBindings: Record<string, ForkBinding> = {};
  const casHashes = new Set<string>();
  let total = 0;
  const { releases, unreadable, withheld } = await capturePrivateReleases(app, { maxBytes: FORK_MAX_RELEASE_BYTES, pageOnly: publicCopy });
  if (unreadable.length > 0 && releases.length === 0) {
    throw refused(
      'PAGE_FORK_RELEASE_UNREADABLE',
      'This page’s app is sealed to keys this device does not hold, so a copy cannot carry it. Open the page here until it unlocks, or copy it from a device that opens it.',
    );
  }
  skipped.push(...unreadable, ...withheld);
  if (starter === 'state') {
    await app.caughtUp?.();
    await app.session?.flushDeferredFolds?.();
    const bindings = app.session.authority?.latest().registers.bindings ?? new Map();
    const ownGroup = domainLabel(app.session.domains.find((d) => d.domain === ROOT)) ?? null;
    // Include both explicitly bound topics and active ones their family binds (the process trees
    // under `proc-tree/*`).
    const allTopics = new Set(bindings.keys());
    const topicsByDomain = new Map<string, string[]>();
    const recordDomainTopic = (domain: string, t: string): void => {
      let list = topicsByDomain.get(domain);
      if (!list) topicsByDomain.set(domain, (list = []));
      list.push(t);
    };
    for (const d of app.session.domains) {
      try {
        const engine = app.session.getEngine(d.domain);
        for (const t of engine?.topics ?? []) {
          if (!allTopics.has(t) && bindingForTopic(bindings, t) !== undefined) allTopics.add(t);
        }
      } catch { /* unreadable or uninitialized domain */ }
    }
    // Hydrate any lazy segmented-checkpoint TopicPages for topics we are about to copy so
    // `app.topic(topic)` never throws `TOPIC_NOT_RESIDENT`.
    for (const topic of allTopics) {
      if (isReleasesTopic(topic)) continue;
      if (cleanWindows && isOwnProcessTree(topic)) continue;
      if (bindingForTopic(bindings, topic)) recordDomainTopic(app.session.domainOf(topic), topic);
    }
    await Promise.all(
      [...topicsByDomain.entries()].map(async ([domain, list]) => {
        try {
          const engine = app.session.getEngine(domain);
          if (typeof engine?.hydrateTopics === 'function' && list.length > 0) {
            await engine.hydrateTopics(list);
          }
        } catch { /* unreadable or uninitialized domain */ }
      }),
    );
    for (const topic of [...allTopics].sort()) {
      // The app's releases come along as `releases`, sealed again for the copy
      if (isReleasesTopic(topic)) continue;
      // For a clean-room transitory fork, skip ad-hoc user proc-tree topics (`isOwnProcessTree`).
      if (cleanWindows && isOwnProcessTree(topic)) continue;
      const group = app.groupOfTopic(topic);
      if (group !== null && !app.holdsGroup(group)) {
        skipped.push(topic);
        continue;
      }
      // A key group's topics stay encrypted: a public copy never takes them, even from a member
      if (publicCopy && group !== null && group !== ownGroup) {
        skipped.push(topic);
        continue;
      }
      const b = bindingForTopic(bindings, topic);
      if (!b) continue;
      // A topic that only its family binds (a process's tree under `proc-tree/*`) cannot be bound by
      // itself: the copy gets the family, and starts without that topic
      if (!bindings.has(topic) && familyOf(topic) !== null && bindings.has(familyOf(topic)!)) {
        skipped.push(topic);
        continue;
      }
      const canCarryCas = Boolean(parentUrl) && group === null;
      if (canCarryCas) {
        // Provisioner-bound topics still need their live reducer when they have no seeded data.
        for (const resource of [b.module, ...Object.values(b.imports ?? {})]) {
          const hash = CAS_REF_RE.exec(resource)?.[1] ?? resource;
          if (HEX64.test(hash ?? '')) casHashes.add(hash);
        }
        collectPublicCasHashes(b.config, casHashes);
        const binding: ForkBinding = {
          module: b.module,
          exportName: b.exportName,
          imports: b.imports,
          builtins: b.builtins,
          ...(b.interpreter && b.interpreter !== 'quickjs' ? { interpreter: b.interpreter } : {}),
          ...(b.config !== undefined ? { config: b.config } : {}),
        };
        total += textEncoder.encode(JSON.stringify(binding)).byteLength;
        if (total > FORK_MAX_BYTES) throw refused('PAGE_FORK_TOO_LARGE', 'This page is too large to copy. Start a clean copy instead.');
        publicBindings[topic] = binding;
      }
      const rawState = ((topicOverrides && Object.hasOwn(topicOverrides, topic)) ? topicOverrides[topic] : app.topic(topic)) as
        | (Readonly<Record<string, unknown>> & { readonly dbRoot?: string })
        | null
        | undefined;
      if (rawState === undefined || rawState === null) continue;
      // Every standard Tendril auto-provisions lazy sandbox/source infrastructure (`os/*`, `procs`,
      // `proc-tree/*`, `source`, and an empty `/shared` `vfs` drive). On a
      // private page (`!canCarryCas`), those infra topics hold public OS image refs or encrypted
      // Git blobs that aren't user attachments; skip them when unportable instead of blocking every
      // private page fork. Real private user files in `vfs` still reject with PAGE_FORK_RESOURCES_UNPORTED.
      const isSandboxInfraTopic = topic === 'source' || topic.startsWith('source/')
        || topic.startsWith('os/') || topic === 'procs' || topic === 'proc-tree' || topic.startsWith('proc-tree/');
      const skipIfUnportablePrivateInfra = async (
        candidate: { readonly treeRoot?: unknown; readonly [key: string]: unknown },
      ): Promise<boolean> => {
        if (canCarryCas || !unportedAttachmentRefs(candidate, { allowPublicCas: false })) return false;
        if (isSandboxInfraTopic) return true;
        if (topic === 'vfs' && typeof app.query === 'function') {
          try {
            const vfsRoot = typeof candidate?.treeRoot === 'string' ? CAS_REF_RE.exec(candidate.treeRoot)?.[1] : null;
            if (vfsRoot && typeof app.cas?.ensureLoaded === 'function') await app.cas.ensureLoaded(vfsRoot).catch(() => {});
            const tree = (await app.query(topic, { query: 'tree', arguments: {} })) as { readonly entries?: readonly { readonly kind?: string }[] } | null;
            if (Array.isArray(tree?.entries) && tree.entries.every((entry) => entry?.kind === 'dir')) return true;
          } catch { /* fall through to refusal */ }
        }
        return false;
      };
      const state = cleanWindows && topic === 'wm' && typeof rawState === 'object' && !Array.isArray(rawState)
        ? {
            ...rawState,
            windows: {},
            nextOrder: 1,
            forks: {},
            ...(desktopMeta && typeof desktopMeta === 'object' ? { desktopMeta } : {}),
          }
        : rawState;
      let seed: ForkTopicSeed;
      const root = typeof state === 'object' && !Array.isArray(state)
        ? /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(state.dbRoot ?? '')?.[1]
        : undefined;
      if (root && canCarryCas) {
        // Public SQLite-CAS database: carry `dbRoot` directly by public CAS reference (O(1),
        // zero SQLite WASM load or full-DB download/dump on the forking browser, matching VFS).
        if (unportedAttachmentRefs(state, { allowPublicCas: true })) {
          throw refused('PAGE_FORK_RESOURCES_UNPORTED', `Topic ${topic} has attachments, which a copy cannot carry yet. Start a clean copy instead.`);
        }
        casHashes.add(root);
        collectPublicCasHashes(state, casHashes);
        seed = { command: 'seed', kind: 'json', state };
      } else if (root) {
        const { dbRoot: _dbRoot, ...rest } = state;
        if (await skipIfUnportablePrivateInfra(rest)) {
          skipped.push(topic);
          continue;
        }
        if (unportedAttachmentRefs(rest, { allowPublicCas: canCarryCas })) {
          throw refused('PAGE_FORK_RESOURCES_UNPORTED', `Topic ${topic} has attachments, which a copy cannot carry yet. Start a clean copy instead.`);
        }
        if (canCarryCas) collectPublicCasHashes(rest, casHashes);
        seed = { command: 'seed', kind: 'sql', ...(await dumpDatabase(app, root, group === null ? 'public' : 'private')), rest };
      } else {
        if (await skipIfUnportablePrivateInfra(state)) {
          skipped.push(topic);
          continue;
        }
        if (unportedAttachmentRefs(state, { allowPublicCas: canCarryCas })) {
          throw refused('PAGE_FORK_RESOURCES_UNPORTED', `Topic ${topic} has attachments, which a copy cannot carry yet. Start a clean copy instead.`);
        }
        if (canCarryCas) collectPublicCasHashes(state, casHashes);
        seed = { command: 'seed', kind: 'json', state };
      }
      const bytes = textEncoder.encode(JSON.stringify(seed)).byteLength;
      if (bytes > FORK_TOPIC_MAX_BYTES) {
        throw refused('PAGE_FORK_TOO_LARGE', `Topic ${topic} is too large to copy (${Math.ceil(bytes / 1024)} KiB). Start a clean copy instead.`);
      }
      total += bytes;
      if (total > FORK_MAX_BYTES) throw refused('PAGE_FORK_TOO_LARGE', 'This page is too large to copy. Start a clean copy instead.');
      seeds[topic] = seed;
    }
  }
  if (casHashes.size > FORK_MAX_CAS_NODES) throw refused('PAGE_FORK_TOO_LARGE', 'This page has too much content to copy. Start a clean copy instead.');
  const publicCasRoots = [...casHashes].sort();
  // Derived public CAS trees (e.g. a VFS Prolly tree folded locally before the parent host
  // receives a checkpoint) exist in this device's CAS even when the parent host does not hold
  // them yet. Probe the parent host and inline any local-only nodes into the sealed seed so
  // forks never fail with PAGE_FORK_DATA_MISSING on uncheckpointed logs.
  const inlineCas: { hash: string; bytes: Uint8Array }[] = [];
  const host = app.session?.host;
  if (parentUrl && publicCasRoots.length > 0 && app.cas && typeof host?.holdsContent === 'function') {
    const queue = [...publicCasRoots];
    const visited = new Set(queue);
    let inlineBytes = 0;
    for (let cursor = 0; cursor < queue.length;) {
      const wave: string[][] = [];
      while (cursor < queue.length && wave.length < 4) {
        const chunk = queue.slice(cursor, cursor + 256);
        wave.push(chunk);
        cursor += chunk.length;
      }
      const probes = await Promise.all(wave.map((batch) => host.holdsContent(app.logId, publicNames(batch))));
      const local: string[] = [];
      for (let w = 0; w < wave.length; w++) {
        const probe = probes[w];
        const batch = wave[w];
        if (!probe || !batch) continue;
        const held = new Set(probe.held);
        for (const hash of batch) if (!held.has(hash)) local.push(hash);
      }
      for (let i = 0; i < local.length; i += 8) {
        const part = local.slice(i, i + 8);
        const transfers = await app.cas.getTransferBodies(part, 'deflate-raw', { links: true });
        for (const [j, transfer] of transfers.entries()) {
          if (transfer.ok !== true) throw transfer.error;
          // A nonresident node may still be served individually by the parent.
          if (transfer.value === null) continue;
          const { body, links } = transfer.value;
          inlineBytes += body.byteLength;
          if (total + inlineBytes > FORK_MAX_BYTES) throw refused('PAGE_FORK_TOO_LARGE', 'This page is too large to copy. Start a clean copy instead.');
          const hash = part[j];
          if (hash !== undefined) inlineCas.push({ hash, bytes: body });
          for (const link of links ?? []) {
            if (visited.has(link)) continue;
            if (visited.size >= FORK_MAX_CAS_NODES) throw refused('PAGE_FORK_TOO_LARGE', 'This page has too much content to copy. Start a clean copy instead.');
            visited.add(link);
            queue.push(link);
          }
        }
      }
    }
  }
  // Where the parent's family facts stood when it was copied: a copy that follows takes what comes after
  return {
    v: 1,
    parentLogId: app.logId,
    familyRootLogId: app.familyRootLogId,
    familyPlace: familyPlace(app),
    starter,
    seeds,
    skipped,
    ...(releases.length > 0 ? { releases } : {}),
    // A private page's tabs know its topics only from its sealed app: the copy's come from its log
    ...(somePublic(app.genesis) ? {} : { layout: await privateLayout(app, { publicCopy }) }),
    ...(parentUrl && (publicCasRoots.length > 0 || Object.keys(publicBindings).length > 0)
      ? { parentUrl, publicCasRoots, publicBindings, ...(inlineCas.length > 0 ? { inlineCas } : {}) }
      : {}),
    // A public copy opens to readers (the host serves it to anyone once its log says so); one with
    // anonymous participation also takes anyone's writes, as guests (`writer` on each public domain
    // for `@anyone`, which also lets them decide derivations there)
    ...(publicCopy || publicWrite ? { publicAccess: { openRead: true, ...(publicWrite ? { anyoneWrites: true } : {}) } } : {}),
  };
}

/**
 * Where this device's final history ends, per public domain (`app.familyFacts` `after`): after
 * every fact dated at or before the domain's final cut. Facts dated there can never appear later,
 * and a device that started from a checkpoint holds no facts before it, so the place is never
 * derived from the facts it holds. A domain with nothing final yet has no place (from its start).
 */
export function familyPlace(app: LogApplicationSession): FamilyPlace {
  const place: Record<string, FamilyPlace[string]> = {};
  for (const record of app.session.domains) {
    const { domain } = record;
    if (domainLabel(record) !== 'public') continue;
    const through = app.session.finality(domain).finalThroughMs;
    if (through !== null) place[domain] = { authorTimeMs: through, factId: 'f'.repeat(64) };
  }
  return place;
}

/**
 * The genesis `origin` of a copy made from `seed`: its parent and fork family, so the copy and its
 * parent admit each other's family-targeted commands (following, merging back).
 */
export async function forkOrigin(seed: ForkSeed): Promise<{
  readonly parentLogId: string;
  readonly familyRootLogId?: string;
  readonly parentThroughMs: 0;
  readonly bootstrapDerivationHash: string;
  readonly forkMode: 'clean-fork';
}> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', textEncoder.encode(encodeLogWire({ parentLogId: seed.parentLogId, starter: seed.starter, seeds: seed.seeds }))),
  );
  const root = HEX64.test(seed.familyRootLogId ?? '') ? seed.familyRootLogId : seed.parentLogId;
  return {
    parentLogId: seed.parentLogId,
    ...(root !== seed.parentLogId ? { familyRootLogId: root } : {}),
    parentThroughMs: 0,
    bootstrapDerivationHash: bytesToHex(digest),
    forkMode: 'clean-fork',
  };
}

/**
 * Seal a seed to a device's ML-KEM key: a fresh AES-256-GCM key in an ML-KEM envelope, and the seed under it.
 */
export async function sealForkSeed(seed: ForkSeed, wrapKeyHex: string, context: string): Promise<SealedForkSeed> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = textEncoder.encode(JSON.stringify([SEAL_DOMAIN, context]));
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, textEncoder.encode(encodeLogWire(seed))),
    );
    return { v: 1, key: await sealKeyBytes(wrapKeyHex, raw, SEAL_DOMAIN, context), iv: bytesToHex(iv), ct: ciphertext };
  } finally {
    raw.fill(0);
  }
}

/**
 * Open a seed sealed to this device (`identity` is its log identity).
 */
export async function openForkSeed(sealed: SealedForkSeed, identity: ForkIdentity, context: string): Promise<ForkSeed> {
  if (sealed?.v !== 1 || !/^[0-9a-f]{24}$/u.test(sealed.iv ?? '') || !(sealed.ct instanceof Uint8Array)) {
    throw refused('PAGE_FORK_SEED_INVALID', 'The copy’s data is damaged. Retry from the source page.');
  }
  const raw = (await openKeyBytes(identity.wrapSecretKey, bytesToHex(identity.wrapPublicKey), sealed.key, SEAL_DOMAIN, context)) as Uint8Array<ArrayBuffer>;
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const aad = textEncoder.encode(JSON.stringify([SEAL_DOMAIN, context]));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: hexToBytes(sealed.iv) as Uint8Array<ArrayBuffer>, additionalData: aad },
      key,
      sealed.ct as Uint8Array<ArrayBuffer>,
    );
    const seed = decodeLogWire(new TextDecoder().decode(plain)) as ForkSeed;
    if (seed?.v !== 1 || !HEX64.test(seed.parentLogId ?? '') || !seed.seeds || typeof seed.seeds !== 'object') {
      throw refused('PAGE_FORK_SEED_INVALID', 'The copy’s data is damaged. Retry from the source page.');
    }
    return seed;
  } finally {
    raw.fill(0);
  }
}

const seedKey = (logId: string): string => `tendriller/fork-seed/${logId}`;

/**
 * Seed a child log this device just created: bind each seeded topic to the seed program, write
 * its seed, and leave the app's bindings to `bindPageTopics` (they keep the seeded state). The
 * seed is kept on the device until every topic is seeded, so an interrupted copy resumes.
 */
export async function seedForkLog(
  app: LogApplicationSession,
  store: BytesStore,
  seed: ForkSeed | null,
  { contentImports, parentUrl = null, fetch: doFetch, bindLayout = false, targetBindings = null }: SeedForkOptions,
): Promise<{ seeded: string[]; finish?: () => Promise<void> }> {
  if (seed) await store.put(seedKey(app.logId), textEncoder.encode(encodeLogWire(seed)));
  const kept = await store.get(seedKey(app.logId));
  if (!kept) return { seeded: [] };
  // This device's own record of the seed it is working through
  const pending = decodeLogWire(new TextDecoder().decode(kept)) as PendingForkSeed;
  const casSourceUrl = pending.parentUrl ?? parentUrl;
  if (Array.isArray(pending.inlineCas) && pending.inlineCas.length > 0) {
    await app.cas.putManyVerified(pending.inlineCas.map((n) => ({ hash: n.hash, bytes: n.bytes, partition: 'public' as const })));
  }
  if (Array.isArray(pending.publicCasRoots) && pending.publicCasRoots.length > 0 && casSourceUrl) {
    const { pulledRoots } = await pullPublicCasFromParent(app, {
      parentUrl: casSourceUrl,
      parentLogId: pending.parentLogId,
      roots: pending.publicCasRoots,
      ...(doFetch ? { fetch: doFetch } : {}),
    });
    if (pulledRoots.length > 0) await app.session.publishContent(pulledRoots);
  }
  const map = await contentImports(app.cas, { [FORK_SEED_MODULE]: FORK_SEED_SOURCE });
  const module = map[FORK_SEED_MODULE];
  const seeded: string[] = [];
  // A copy opened by a device that knows no topics of its own (a private page's shell) binds the
  // parent's programs, from the sources the seed carries (each checked against its hash)
  const layoutBindings: NonNullable<PendingForkSeed['layout']>['bindings'] = bindLayout ? (pending.layout?.bindings ?? {}) : {};
  if (bindLayout) {
    for (const [hash, entry] of Object.entries(pending.layout?.modules ?? {})) {
      const bytes = entry instanceof Uint8Array ? entry : entry?.bytes;
      const links = entry instanceof Uint8Array ? [] : (Array.isArray(entry?.links) ? entry.links : []);
      if (!(bytes instanceof Uint8Array) || (await app.cas.put(bytes, links, 'public')) !== hash) {
        throw refused('PAGE_FORK_SEED_INVALID', 'The copy’s data is damaged. Retry from the source page.');
      }
    }
  }
  const targetByTopic = new Map(
    Array.isArray(targetBindings)
      ? targetBindings.map((b): [string, TopicBindParams] => [b.topic as string, b])
      : [],
  );
  const topics = [...new Set([...Object.keys(pending.seeds), ...Object.keys(pending.publicBindings ?? {}), ...Object.keys(layoutBindings)])].sort();
  // Fast path: public-domain topics with small JSON seeds (or no seed) can be bound directly
  // with `initialState` in one batched `bindTopics` authority fact instead of 3 round trips each!
  const INLINE_STATE_MAX_BYTES = 192 * 1024;
  const BATCH_MAX_BYTES = 384 * 1024;
  const canBatch = typeof app.session.bindTopics === 'function';
  const directBatches: TopicBindParams[][] = [];
  let currentBatch: TopicBindParams[] = [];
  let currentBatchBytes = 0;
  const remaining: { topic: string; pubBinding: ForkBinding | undefined; topicSeed: ForkTopicSeed | null }[] = [];
  for (const topic of topics) {
    if (pending.done?.includes(topic)) continue;
    const group = app.groupOfTopic(topic);
    if (group !== null && !app.holdsGroup(group)) continue;
    const pubBinding = pending.publicBindings?.[topic] ?? layoutBindings[topic];
    const target = targetByTopic.get(topic);
    const topicSeed = Object.hasOwn(pending.seeds, topic) ? (pending.seeds[topic] ?? null) : null;
    if (canBatch && group === null && pubBinding && (!topicSeed || topicSeed.kind === 'json')) {
      const initialState = topicSeed?.kind === 'json' ? topicSeed.state : pubBinding.initialState;
      const interpreter = target?.interpreter ?? pubBinding.interpreter;
      const spec: TopicBindParams = {
        topic,
        module: target ? target.module : pubBinding.module,
        exportName: target ? target.exportName : pubBinding.exportName,
        imports: target ? target.imports : pubBinding.imports,
        builtins: target ? target.builtins : pubBinding.builtins,
        ...(interpreter && interpreter !== 'quickjs' ? { interpreter } : {}),
        ...(initialState !== undefined ? { initialState } : {}),
        ...(pubBinding.config !== undefined ? { config: pubBinding.config } : target?.config !== undefined ? { config: target.config } : {}),
      };
      const specBytes = textEncoder.encode(JSON.stringify(spec)).byteLength;
      if (specBytes <= INLINE_STATE_MAX_BYTES) {
        if (currentBatch.length > 0 && currentBatchBytes + specBytes > BATCH_MAX_BYTES) {
          directBatches.push(currentBatch);
          currentBatch = [];
          currentBatchBytes = 0;
        }
        currentBatch.push(spec);
        currentBatchBytes += specBytes;
        continue;
      }
    }
    remaining.push({ topic, pubBinding, topicSeed });
  }
  if (currentBatch.length > 0) directBatches.push(currentBatch);
  for (const batch of directBatches) {
    const results = await app.session.bindTopics(batch);
    for (let i = 0; i < batch.length; i++) {
      const res = results[i];
      const item = batch[i];
      if (!item) continue;
      const topicName = (Array.isArray(item.topic) ? item.topic[0] : item.topic) as string;
      if (res?.ok !== true) throw refused(res?.code ?? 'PAGE_FORK_SEED_REJECTED', `Binding ${topicName} was refused: ${res?.code}`);
      pending.done = [...(pending.done ?? []), topicName];
      seeded.push(topicName);
    }
    await store.put(seedKey(app.logId), textEncoder.encode(encodeLogWire(pending)));
  }

  for (const { topic, pubBinding, topicSeed } of remaining) {
    const isNative = pubBinding?.interpreter && pubBinding.interpreter !== 'quickjs';
    if (isNative && pubBinding && (!topicSeed || topicSeed.kind === 'json')) {
      const bound = await app.session.bindTopic({
        topic,
        module: pubBinding.module,
        exportName: pubBinding.exportName,
        imports: pubBinding.imports,
        builtins: pubBinding.builtins,
        interpreter: pubBinding.interpreter,
        ...(topicSeed ? { initialState: topicSeed.state } : pubBinding.initialState !== undefined ? { initialState: pubBinding.initialState } : {}),
        ...(pubBinding.config !== undefined ? { config: pubBinding.config } : {}),
      });
      if (bound.ok !== true) throw refused(bound.code, `Binding native ${topic} was refused: ${bound.code}`);
    } else {
      if (topicSeed) {
        if (!module) throw refused('PAGE_FORK_SEED_MISSING', `Seeding ${topic} failed: missing seed module.`);
        const bound = await app.session.bindTopic({ topic, module, exportName: 'default', imports: map });
        if (bound.ok !== true) throw refused(bound.code, `Seeding ${topic} was refused: ${bound.code}`);
        // The seed is this copy's alone: never offered to the family (a merge back carries only later work).
        const result = await (await app.write(topic, 'seed', topicSeed, { target: 'log' })).materialized();
        if (result.outcome !== 'accepted') throw refused(result.rejectionCode ?? 'PAGE_FORK_SEED_REJECTED', `Seeding ${topic} was rejected: ${result.rejectionCode}`);
      }
      if (pubBinding) {
        const rebound = await app.session.bindTopic({
          topic,
          module: pubBinding.module,
          exportName: pubBinding.exportName,
          imports: pubBinding.imports,
          builtins: pubBinding.builtins,
          ...(isNative ? { interpreter: pubBinding.interpreter } : {}),
          ...(pubBinding.initialState !== undefined ? { initialState: pubBinding.initialState } : {}),
          ...(pubBinding.config !== undefined ? { config: pubBinding.config } : {}),
        });
        if (rebound.ok !== true) throw refused(rebound.code, `Rebinding ${topic} was refused: ${rebound.code}`);
      }
    }
    pending.done = [...(pending.done ?? []), topic];
    await store.put(seedKey(app.logId), textEncoder.encode(encodeLogWire(pending)));
    seeded.push(topic);
  }
  // The app of a private page: each release sealed again under this copy's key groups, by this
  // device (the host stores only the new ciphertext), or on a public copy published as public
  // content. Each one done leaves the kept seed.
  // A release of a declared group the copy lacks, or of a key group this device is not in (an agent's
  // copy), stays behind, as such topics do
  while (Array.isArray(pending.releases) && pending.releases.length > 0) {
    await copyPrivateRelease(app, pending.releases[0]).catch((error) => {
      if (!['private_release_group_missing', 'private_release_group_not_held'].includes((error as Caught)?.code ?? '')) throw error;
    });
    pending.releases = pending.releases.slice(1);
    await store.put(seedKey(app.logId), textEncoder.encode(encodeLogWire(pending)));
  }
  if (pending.publicAccess && !pending.publicAccessApplied && app.can?.('admin')) {
    const regs = registersOf(app);
    const needed = publicAccessAssertions({
      openRead: pending.publicAccess.openRead === true && app.openRole === null,
      anyoneWrites: pending.publicAccess.anyoneWrites === true,
      open: publicParts(app.genesis),
      existingRoles: app.roles(),
      existingGrants: app.grants(),
    });
    // Also honor openRole already granted at genesis so resumed seeds never emit duplicate facts.
    const filtered = needed.filter(
      (a) => !(a.relation === 'grant' && a.subject === ANYONE && a.role === 'reader' && a.target === PAGE && grantsTo(regs, ANYONE, PAGE).includes('reader')),
    );
    if (filtered.length > 0) await submitAssertions(app, filtered);
    if (pending.publicAccess.anyoneWrites === true) {
      const extra: AuthorityAssertion[] = [];
      if (!grantsTo(registersOf(app), ANYONE, PAGE).includes(DECIDER_ROLE)) {
        extra.push({ relation: 'grant', subject: ANYONE, role: DECIDER_ROLE, target: PAGE });
      }
      extra.push({
        relation: 'settings',
        topic: ROOT,
        limits: { guests: { windowMs: 60_000, perKey: 120, perAccount: 180, perDomain: 1200, maxEntryBytes: 64 * 1024, perNewKey: 60, newKeyMs: 0 } },
      });
      await submitAssertions(app, extra);
    }
    pending.publicAccessApplied = true;
    await store.put(seedKey(app.logId), textEncoder.encode(encodeLogWire(pending)));
  }
  return { seeded, finish: async () => { await store.delete?.(seedKey(app.logId)); } };
}

/**
 * The fork methods of a page's owner (`forks.describe`, `page.branch.prepare`): this page's
 * lineage (from its fork handoff) and sealing a copy of it to a target device.
 */
export function forkExtensions(
  app: LogApplicationSession,
  {
    configuration = null,
    store,
    fetch: doFetch,
    exportPrivateTopics = null,
  }: {
    configuration?: ForkConfiguration | null;
    store?: BytesStore;
    fetch?: typeof fetch;
    /** Gives the private topics a copy carries; without it a copy takes none. */
    exportPrivateTopics?: (() => Promise<Record<string, unknown> | null | undefined>) | null;
  } = {},
) {
  const prepared = new Map<string, Promise<PreparedFork>>();
  const followed = configuration?.forkHandoff;
  const follower = store && followed?.mode === 'open' && followed.parentUrl
    ? parentFollower(app, { handoff: { ...followed, parentUrl: followed.parentUrl }, store, ...(doFetch ? { fetch: doFetch } : {}) })
    : null;
  const access: OwnerAccess = {
    'forks.describe': 'read',
    'page.branch.prepare': 'read',
    'forks.familyFacts': 'read',
    'forks.importFamily': 'admin',
    'forks.followParent': 'admin',
  };
  return {
    methods: {
      'forks.describe': () => {
        const handoff = configuration?.forkHandoff ?? null;
        return {
          logId: app.logId,
          parentLogId: app.genesis.origin?.parentLogId ?? handoff?.parentLogId ?? null,
          familyRootLogId: app.familyRootLogId,
          label: handoff?.label ?? null,
          starter: handoff?.starter ?? null,
          // Following and merging carry public commands; a private page's writes stay on its own log
          canFollow: somePublic(app.genesis) && (!configuration || configuration.privateLog === false),
          follows: follower !== null,
          forks: [],
        };
      },
      /** This page's final family commands after `after` (a previous call's `next`), as signed. */
      'forks.familyFacts': async (input: { readonly after?: FamilyPlace | null; readonly limit?: number } = {}) => {
        const limit = Math.max(1, Math.min(FAMILY_PAGE, input?.limit !== undefined && Number.isInteger(input.limit) ? input.limit : FAMILY_PAGE));
        // Reaches before this device's checkpoint too (fetched from the page's log service)
        const { facts, next } = await app.fetchFamilyFacts(familyCursor(input?.after), limit);
        return { familyRootLogId: app.familyRootLogId, facts: facts.map((f) => ({ factId: f.factId, fact: encodeLogWire(f.entry) })), next };
      },
      /**
       * Admit another family page's commands with their signatures (follow, merge). This page's rules
       * decide each one. With `admitAuthors` (a copy following its parent's writers) an author this
       * page refuses is first admitted as a writer, from the facts its administrator chose to import.
       */
      'forks.importFamily': async (input: { readonly facts?: readonly string[]; readonly admitAuthors?: boolean } = {}) => {
        if (!Array.isArray(input?.facts) || input.facts.length > FAMILY_PAGE || !input.facts.every((f) => typeof f === 'string' && f.length > 0)) {
          throw refused('PAGE_FORK_IMPORT_INVALID', 'Send up to 256 encoded family entries.');
        }
        const results = await importFamily(
          app,
          input.facts.map((wire) => decodeLogWire(wire) as Parameters<LogApplicationSession['importFamilyFacts']>[0][number]),
          { admitAuthors: input.admitAuthors === true },
        );
        return {
          results: results.map((r) => ({ factId: r.factId, ok: r.ok, ...(r.known ? { known: true } : {}), ...(r.code ? { code: r.code } : {}) })),
        };
      },
      /**
       * A browser copy that follows its parent (`forkHandoff.mode` 'open'): take the parent's family
       * commands that came after the last ones this device took, from the parent's page log.
       */
      'forks.followParent': async () => {
        if (!follower) throw refused('PAGE_FORK_NOT_FOLLOWING', 'This page does not follow another page.');
        return follower.follow();
      },
      'page.branch.prepare': async (request: ForkPrepareRequest) => {
        if (!REQUEST.test(request?.requestId ?? '') || !SIGNING.test(request.publicKey ?? '') || !WRAP.test(request.wrapKey ?? '')) {
          throw refused('PAGE_FORK_HANDOFF_INVALID', 'The copy request is invalid. Retry from this page.');
        }
        // A copy that follows starts from the current data and takes the page's later public commands
        const follows = request.mode === 'open' || request.starter === 'follow';
        if (follows && !somePublic(app.genesis)) {
          throw refused('PAGE_FORK_FOLLOW_PRIVATE', 'A copy of a private page cannot follow it: its writes stay under its own keys. Make an independent copy.');
        }
        const starter = request.starter === 'follow' ? 'state' : (request.starter ?? 'state');
        const publicWrite = request.publicWrite === true;
        // A copy anyone reads: what only a key group reads stays out of it
        const publicCopy = publicWrite || request.publicRead === true;
        const cleanWindows = request.cleanWindows === true;
        const carryPrivateState = request.carryPrivateState === true;
        const desktopMeta = request.desktopMeta && typeof request.desktopMeta === 'object' ? request.desktopMeta : null;
        const key = `${request.requestId}/${request.publicKey}/${starter}/${publicWrite ? 'pw' : publicCopy ? 'pr' : 'ro'}/${cleanWindows ? 'cw' : 'full'}/${carryPrivateState ? 'priv' : 'pub'}`;
        if (!prepared.has(key)) {
          // A sealed copy can hold many megabytes: keep the last few, for a target that asks again
          for (const old of [...prepared.keys()].slice(0, -2)) prepared.delete(old);
          prepared.set(
            key,
            (async (): Promise<PreparedFork> => {
              const parentUrl = configuration?.page_url ? new URL('/', configuration.page_url).href : null;
              const topicOverrides = carryPrivateState && typeof exportPrivateTopics === 'function'
                ? await exportPrivateTopics()
                : null;
              const seed = await captureForkSeed(app, {
                starter,
                ...(parentUrl ? { parentUrl } : {}),
                ...(publicWrite ? { publicWrite: true } : {}),
                publicCopy,
                ...(cleanWindows ? { cleanWindows: true } : {}),
                ...(desktopMeta ? { desktopMeta } : {}),
                ...(topicOverrides ? { topicOverrides } : {}),
              });
              // The family place is no secret (heights and positions): a following copy starts after it
              return {
                sealed: await sealForkSeed(seed, request.wrapKey, `${request.requestId}/${request.publicKey}`),
                skipped: seed.skipped,
                parentLogId: seed.parentLogId,
                familyPlace: seed.familyPlace,
              };
            })().catch((error) => {
              prepared.delete(key);
              throw error;
            }),
          );
        }
        return prepared.get(key);
      },
    },
    access,
    follower,
  };
}

/**
 * Admit another family page's commands with their signatures (follow, merge). This page's rules
 * decide each one. Chronolog takes each command in as an import signed now that carries the
 * original, so a command final on the page it came from (and so a whole window old) is never
 * refused here as late; it folds once, by its author, at the import's place. With `admitAuthors`
 * (a copy following its parent's writers) Chronolog admits each author this page does not let
 * write, dated now, before the imports. The answer is the fold's: `ok` only for a command this page
 * keeps (or still holds provisionally); a refusal carries its code (`QUOTA` past the guest limits,
 * `UNAUTHORIZED` for an author who may not write here).
 */
export async function importFamily(
  app: LogApplicationSession,
  facts: readonly SignedFact[],
  { admitAuthors = false }: { admitAuthors?: boolean } = {},
): Promise<FamilyImportResult[]> {
  if (admitAuthors && !app.can('admit')) {
    throw refused('PAGE_FORK_ADMIT_REQUIRED', "Admitting the parent page's writers needs an administrator of this copy.");
  }
  const results = await app.importFamilyFacts(facts, admitAuthors ? { admitAuthors: 'writer' } : undefined);
  // Chronolog reports guest-limit and lateness refusals in lower case; Tendriller's codes are upper case
  return results.map((res) => (res.ok || !res.code || res.code === res.code.toUpperCase()) ? res : { ...res, code: res.code.toUpperCase() });
}

const followKey = (logId: string): string => `tendriller/fork-follow/${logId}`;

/**
 * Where a copy that follows its parent stands in the parent's family commands: what the copy was
 * made from (`seed.familyPlace`), kept on the device that made it, and moved on by each follow.
 */
export async function keepFollowPlace(store: BytesStore, logId: string, familyPlace: FamilyPlace): Promise<void> {
  await store.put(followKey(logId), textEncoder.encode(encodeLogWire({ v: 2, place: familyCursor(familyPlace) })));
}

/**
 * Follow a public parent from a copy: read the parent's log as anyone may (session/log-public-reader.ts,
 * which verifies it) and import the commands its authors signed for the family after the copy's
 * place. The copy's own log decides each one under the copy's rules. The place is the device's:
 * another device of the copy's owner does not follow until it makes one.
 */
export function parentFollower(
  app: LogApplicationSession,
  {
    handoff,
    store,
    fetch: doFetch = globalThis.fetch,
    openReader = openPublicLog,
  }: {
    handoff: FollowedParent;
    store: BytesStore;
    fetch?: typeof fetch;
    openReader?: typeof openPublicLog;
  },
): ParentFollower {
  let reader: ReturnType<typeof openPublicLog> | null = null;
  let running: Promise<FollowRound> | null = null;
  const round = async (): Promise<FollowRound> => {
    const kept = await store.get(followKey(app.logId));
    if (!kept) return { following: false, reason: 'PAGE_FORK_FOLLOW_PLACE_MISSING', imported: 0, refused: 0 };
    const state = decodeLogWire(new TextDecoder().decode(kept));
    reader ??= openReader(handoff.parentUrl, handoff.parentLogId, { fetch: doFetch }).catch((error) => {
      reader = null;
      throw error;
    });
    const parent = await reader;
    await parent.sync();
    let place = familyCursor((state as { readonly place?: unknown }).place);
    let imported = 0;
    let refusedCount = 0;
    const codes: Record<string, number> = {};
    for (;;) {
      const { facts, next } = await parent.familyFacts(place, FAMILY_PAGE);
      if (facts.length) {
        const signed = facts.map((f) => f.entry);
        for (const res of await importFamily(app, signed, { admitAuthors: handoff.keepParentWriters === true && app.can('admit') })) {
          if (res.ok) {
            if (!res.known) imported++;
          } else {
            refusedCount++;
            codes[String(res.code)] = (codes[String(res.code)] ?? 0) + 1;
          }
        }
      }
      place = next;
      await store.put(followKey(app.logId), textEncoder.encode(encodeLogWire({ v: 2, place })));
      if (facts.length < FAMILY_PAGE) break;
    }
    return { following: true, imported, refused: refusedCount, ...(refusedCount ? { codes } : {}) };
  };
  return {
    /** One follow round at a time; a call during one waits for it. */
    follow() {
      running ??= round().finally(() => {
        running = null;
      });
      return running;
    },
    async close() {
      const opened = await reader?.catch(() => null);
      reader = null;
      await opened?.close();
    },
  };
}

const HANDOFF_PROTOCOL = 'tendriller/page-fork/v2';
const HANDOFF_HEX = /^[0-9a-f]{64}$/u;
const handoffRequestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{8,96}$/u.test(value);
const handoffChannel = (applicationId: string | undefined, id: string): string => `${HANDOFF_PROTOCOL}:${applicationId}:${id}`;

function handoffOf(configuration: ForkConfiguration | null | undefined) {
  const value = configuration?.forkHandoff;
  if (!value) return null;
  if (
    !handoffRequestId(value.requestId) ||
    !HANDOFF_HEX.test(value.parentLogId ?? '') ||
    !['closed', 'open'].includes(value.mode) ||
    typeof value.label !== 'string' ||
    value.label.length > 100 ||
    !['clean', 'state', 'follow'].includes(value.starter) ||
    new URL(value.sourceOrigin).origin !== value.sourceOrigin
  ) {
    throw refused('PAGE_FORK_HANDOFF_INVALID', 'PAGE_FORK_HANDOFF_INVALID');
  }
  return value;
}

/**
 * The target page's Worker: send this device's keys to the source page and open the copy it
 * seals to them (`openLogPage`'s `forkSeed`). Lives in `log-forks.ts` (worker-only) so the
 * main-thread `browser-forks.ts` stays free of Chronolog engine imports.
 */
export async function receiveForkSeed({
  configuration,
  identity,
  signal,
  timeoutMs = 110_000,
  onProgress,
}: {
  configuration: ForkConfiguration;
  identity: ForkIdentity;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (stage: 'waiting-for-source' | 'receiving-seed' | 'opening-seed') => void;
}): Promise<ForkSeed> {
  const handoff = handoffOf(configuration);
  if (!handoff) throw refused('PAGE_FORK_HANDOFF_INVALID', 'PAGE_FORK_HANDOFF_INVALID');
  if (configuration.forkReceiverPresent !== true) {
    throw refused(
      'PAGE_FORK_SOURCE_REQUIRED',
      'Return to the source page’s Forks panel and retry this copy. Keep that page open until the copy is ready.',
    );
  }
  const channel = new BroadcastChannel(handoffChannel(configuration.applicationId, handoff.requestId));
  const keys = {
    protocol: HANDOFF_PROTOCOL,
    type: 'keys',
    requestId: handoff.requestId,
    applicationId: configuration.applicationId,
    publicKey: identity.publicKeyHex,
    wrapKey: bytesToHex(identity.wrapPublicKey),
    parentLogId: handoff.parentLogId,
  };
  try {
    return await new Promise<ForkSeed>((resolve, reject) => {
      let opening = false;
      let settled = false;
      const finish = (error?: unknown, seed?: ForkSeed): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        signal?.removeEventListener('abort', aborted);
        if (error) reject(error);
        else resolve(seed as ForkSeed);
      };
      const aborted = (): void => finish(signal?.reason ?? refused('PAGE_FORK_CANCELLED', 'PAGE_FORK_CANCELLED'));
      const deadline = setTimeout(
        () => finish(refused('PAGE_FORK_SOURCE_REQUIRED', 'The source page did not send the copy. Return there and retry this same copy.')),
        timeoutMs,
      );
      channel.onmessage = async ({ data }) => {
        if (
          data?.protocol !== HANDOFF_PROTOCOL ||
          data.requestId !== handoff.requestId ||
          data.applicationId !== configuration.applicationId
        ) {
          return;
        }
        if (data.type === 'error') {
          const code = typeof data.code === 'string' && data.code ? data.code : 'PAGE_FORK_PREPARE_FAILED';
          const message = typeof data.message === 'string' && data.message ? data.message : 'The source page failed to prepare this copy.';
          finish(refused(code, message));
          return;
        }
        if (opening || data.type !== 'package') {
          return;
        }
        opening = true;
        try {
          onProgress?.('receiving-seed');
          const seed = await openForkSeed(data.sealed, identity, `${handoff.requestId}/${identity.publicKeyHex}`);
          onProgress?.('opening-seed');
          const expectedStarter = handoff.starter === 'follow' ? 'state' : handoff.starter;
          if (seed.parentLogId !== handoff.parentLogId || seed.starter !== expectedStarter) {
            throw refused('PAGE_FORK_IDENTITY_MISMATCH', 'The copy does not match this page’s request.');
          }
          finish(null, seed);
        } catch (error) {
          finish(error);
        }
      };
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
      else {
        channel.postMessage(keys);
        onProgress?.('waiting-for-source');
      }
    });
  } finally {
    channel.close();
  }
}
