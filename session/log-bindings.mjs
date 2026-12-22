// The page owner's `log.*` methods over a log application session: what the log binds each topic
// to (its pinned program), which actions are sealed (a protected repository's program binding, see
// docs/PROTECTED_MERGES.md, and an effects program), and binding topics to new modules. An
// attached terminal (`tendril reducers`) calls them through the owner port's
// extensions; the log checks `can(bind)` on every binding, whoever asks.
import { domainLabel } from './log-primitives.mjs';
import { bindPageTopics, contentImports } from './log-page.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-page.mjs').PageTopicBinding} PageTopicBinding */
/** @typedef {{ readonly hash?: string, readonly bytes: Uint8Array | ArrayLike<number>, readonly links?: readonly string[] }} PackedNode An encoded CAS node under its hash, or bytes and links. */
/** @typedef {{ readonly specifier: string, readonly ref: string, readonly nodes: readonly PackedNode[] }} PackedPackage A package as `@chronolog/pack` packs it. */
/**
 * What `log.bind` takes: modules by specifier, packed packages, and each topic's module.
 * @typedef {object} BindLogTopicsInput
 * @property {Readonly<Record<string, string>>} [sources]
 * @property {readonly PackedPackage[]} [packages]
 * @property {Readonly<Record<string, PageTopicBinding>>} [topics]
 */
/**
 * @typedef {object} TopicBinding
 * @property {string} domain
 * @property {string} module
 * @property {string} export
 * @property {Readonly<Record<string, string>>} imports
 * @property {string} programHash
 * @property {unknown} [config]
 */
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const SPECIFIER = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const CAS_REF = /^cas:sha256-[0-9a-f]{64}$/u;

/**
 * The log's bindings and sealed actions, as the devices of the page see them.
 * @param {LogApplicationSession} app
 */
export function logBindings(app) {
  const registers = app.session.authority?.latest().registers;
  /** @type {Record<string, TopicBinding>} */
  const topics = {};
  for (const [topic, b] of [...(registers?.bindings ?? new Map())].sort(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0))) {
    topics[topic] = { domain: b.domain, module: b.module, export: b.exportName, imports: b.imports, programHash: b.programHash,
      ...(b.config == null ? {} : { config: b.config }) };
  }
  // A domain's topics: those the log was created with and those bound into it since
  const bound = [...(registers?.bindings ?? new Map())];
  const domains = app.genesis.domains.map(d => ({ domain: d.domain, label: domainLabel(d) === 'public' ? 'public' : 'group',
    topics: [...new Set([...d.topics, ...bound.filter(([, b]) => b.domain === d.domain).map(([t]) => t)])].sort() }));
  return { logId: app.logId, domains, topics, sealed: [...(registers?.seals ?? [])].sort() };
}

/**
 * Bind topics to modules: `sources` (specifier → ES module source) and packed `packages`
 * (`{ specifier, ref, nodes: [{ hash, bytes }] }`, encoded CAS nodes as `@chronolog/pack` returns them) go into the log's content first; `topics`
 * names each topic's module by specifier (`{ module, export? }`). A topic the log does not have yet
 * is bound into its default domain.
 * @param {LogApplicationSession} app
 * @param {BindLogTopicsInput} [input]
 */
export async function bindLogTopics(app, { sources = {}, packages = [], topics = {} } = {}) {
  if (!app.can('bind')) throw refused('LOG_BIND_DENIED', 'Binding topics needs the bind capability (an admin of the page)');
  for (const specifier of [...Object.keys(sources), ...packages.map(p => p?.specifier)]) {
    if (typeof specifier !== 'string' || !SPECIFIER.test(specifier)) throw refused('LOG_BIND_INVALID', `Invalid module specifier ${specifier}`);
  }
  const imports = await contentImports(app.cas, sources);
  // Keep what the log already imports under other specifiers
  for (const b of app.session.authority?.latest().registers.bindings?.values() ?? []) {
    for (const [spec, ref] of Object.entries(b.imports ?? {})) if (!(spec in imports)) imports[spec] = ref;
  }
  for (const pkg of packages) {
    if (!CAS_REF.test(pkg?.ref ?? '') || !Array.isArray(pkg.nodes)) throw refused('LOG_BIND_INVALID', `Package ${pkg?.specifier} needs a cas:sha256 ref and its nodes`);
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
 * @param {LogApplicationSession} app
 */
export function bindingExtensions(app) {
  return {
    methods: {
      'log.bindings': () => logBindings(app),
      'log.bind': (/** @type {BindLogTopicsInput} */ params) => bindLogTopics(app, params),
    },
    access: /** @type {import('./log-primitives.mjs').OwnerAccess} */ ({ 'log.bindings': 'read', 'log.bind': 'write' }),
  };
}
