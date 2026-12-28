// The page owner's `log.*` methods over a log application session: what the log binds each topic
// to (its pinned program), which actions are sealed (a protected repository's program binding, see
// docs/PROTECTED_MERGES.md, and an effects program), and binding topics to new modules. An
// attached terminal (`tendril reducers`) calls them through the owner port's
// extensions; the log checks `can(bind)` on every binding, whoever asks.
import { domainsOf } from '@chronolog/peer-session';
import { domainLabel, type LogApplicationSession, type OwnerAccess } from './log-primitives.ts';
import { bindPageTopics, contentImports, type PageTopicBinding } from './log-page.ts';

export type { LogApplicationSession, PageTopicBinding };

/** An encoded CAS node under its hash, or bytes and links. */
export interface PackedNode {
  readonly hash?: string;
  readonly bytes: Uint8Array | ArrayLike<number>;
  readonly links?: readonly string[];
}

/** A package as `@chronolog/pack` packs it. */
export interface PackedPackage {
  readonly specifier: string;
  readonly ref: string;
  readonly nodes: readonly PackedNode[];
}

/** What `log.bind` takes: modules by specifier, packed packages, and each topic's module. */
export interface BindLogTopicsInput {
  readonly sources?: Readonly<Record<string, string>>;
  readonly packages?: readonly PackedPackage[];
  readonly topics?: Readonly<Record<string, PageTopicBinding>>;
}

export interface TopicBinding {
  readonly domain: string;
  readonly module: string;
  readonly export: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly programHash: string;
  readonly config?: unknown;
}

const refused = (code: string, message: string): Error & { code: string } =>
  Object.assign(Error(message), { code });
const SPECIFIER = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const CAS_REF = /^cas:sha256-[0-9a-f]{64}$/u;

/**
 * The log's bindings and sealed actions, as the devices of the page see them.
 */
export function logBindings(app: LogApplicationSession) {
  const registers = app.session.authority?.latest().registers;
  const topics: Record<string, TopicBinding> = {};
  for (const [topic, b] of [...(registers?.bindings ?? new Map())].sort(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0))) {
    topics[topic] = {
      domain: b.domain,
      module: b.module,
      export: b.exportName,
      imports: b.imports,
      programHash: b.programHash,
      ...(b.config == null ? {} : { config: b.config }),
    };
  }
  // A domain's topics: those bound into it
  const bound = [...(registers?.bindings ?? new Map())];
  const ds = domainsOf(app.genesis);
  const domains = ds.records.map((d) => ({
    domain: d.domain,
    label: domainLabel(d) === 'public' ? 'public' : 'group',
    topics: [...new Set(bound.filter(([t]) => ds.of(t) === d.domain).map(([t]) => t))].sort(),
  }));
  return { logId: app.logId, domains, topics, sealed: [...(registers?.seals ?? [])].sort() };
}

/**
 * Bind topics to modules: `sources` (specifier → ES module source) and packed `packages`
 * (`{ specifier, ref, nodes: [{ hash, bytes }] }`, encoded CAS nodes as `@chronolog/pack` returns them) go into the log's content first; `topics`
 * names each topic's module by specifier (`{ module, export? }`). A topic the log does not have yet
 * is bound into its default domain.
 */
export async function bindLogTopics(
  app: LogApplicationSession,
  { sources = {}, packages = [], topics = {} }: BindLogTopicsInput = {},
) {
  if (!app.can('bind')) {
    throw refused('LOG_BIND_DENIED', 'Binding topics needs the bind capability (an admin of the page)');
  }
  for (const specifier of [...Object.keys(sources), ...packages.map((p) => p?.specifier)]) {
    if (typeof specifier !== 'string' || !SPECIFIER.test(specifier)) {
      throw refused('LOG_BIND_INVALID', `Invalid module specifier ${specifier}`);
    }
  }
  const imports = await contentImports(app.cas, sources);
  // Keep what the log already imports under other specifiers
  for (const b of app.session.authority?.latest().registers.bindings?.values() ?? []) {
    for (const [spec, ref] of Object.entries(b.imports ?? {})) if (!(spec in imports)) imports[spec] = ref;
  }
  for (const pkg of packages) {
    if (!CAS_REF.test(pkg?.ref ?? '') || !Array.isArray(pkg.nodes)) {
      throw refused('LOG_BIND_INVALID', `Package ${pkg?.specifier} needs a cas:sha256 ref and its nodes`);
    }
    for (const node of pkg.nodes) {
      const bytes = node.bytes instanceof Uint8Array ? node.bytes : new Uint8Array(node.bytes);
      // Packed nodes arrive encoded, under their hash (their links are inside); others as bytes and links
      if (typeof node.hash === 'string') await app.cas.putRaw(node.hash, bytes, 'public');
      else await app.cas.put(bytes, node.links ?? [], 'public');
    }
    imports[pkg.specifier] = pkg.ref;
  }
  // Everything is content already: the import map names it by content address
  const bound = await bindPageTopics(app, { cas: app.cas, imports, topics });
  await app.sync().catch(() => {});
  return { bound, topics: logBindings(app).topics };
}

/**
 * The `log.*` owner extensions.
 */
export function bindingExtensions(app: LogApplicationSession) {
  return {
    methods: {
      'log.bindings': () => logBindings(app),
      'log.bind': (params: BindLogTopicsInput) => bindLogTopics(app, params),
    },
    access: { 'log.bindings': 'read', 'log.bind': 'write' } as OwnerAccess,
  };
}
