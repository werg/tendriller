// The page owner's `log.*` methods over a log application session: what the log binds each topic
// to (its pinned program), which actions are sealed (a protected repository's program binding, see
// docs/PROTECTED_MERGES.md, and an effects program), and binding topics to new modules. An
// attached terminal (`tendril reducers`) calls them through the owner port's
// extensions; the log checks `can(bind)` on every binding, whoever asks.
import { casRef, lawId, parseCasRef, readBlobDag, type Law } from '@chronolog/peer-session';
import { domainLabel, topicsIn, type LogApplicationSession, type OwnerAccess } from './log-primitives.ts';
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
      domain: app.session.domainOf(topic),
      module: b.module,
      export: b.exportName,
      imports: b.imports,
      programHash: b.programHash,
      ...(b.config == null ? {} : { config: b.config }),
    };
  }
  const domains = app.session.domains.map((d) => ({
    domain: d.domain,
    label: domainLabel(d) === 'public' ? 'public' : 'group',
    topics: topicsIn(app.session, d.domain),
  }));
  return { logId: app.logId, domains, topics, sealed: app.rules().filter(rule => rule.ways.length === 0).flatMap(({ at, may }) => may.map(held => `${held} ${at}`)).sort() };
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
 * Show a verified app release under its topic's bound law (`showLaw`, Spec 28 §4.2 part 1) before
 * submitting the `release` command.
 */
export async function showReleaseLaw(
  app: LogApplicationSession,
  { topic, release }: { readonly topic: string; readonly release: string },
): Promise<{ readonly program: string }> {
  if (typeof topic !== 'string' || !CAS_REF.test(release)) {
    throw refused('LOG_SHOW_LAW_INVALID', 'log.showLaw needs a topic name and a cas:sha256 release reference');
  }
  const bound = app.session.bindings().find((b) => b.topics.includes(topic));
  const asks = bound?.config as {
    readonly checkerSpec?: string;
    readonly spec?: string;
    readonly law?: string;
    readonly derive?: { readonly descriptors?: readonly string[] };
  } | null | undefined;
  if (!asks || typeof asks.checkerSpec !== 'string' || typeof asks.spec !== 'string') {
    throw refused('LOG_SHOW_LAW_MISSING', `Topic ${topic} is not bound with a release law specification`);
  }
  const lawSpec: Law = { checker: asks.checkerSpec, asks: [asks.spec, ''], shell: null, of: 'whole' };
  const law = asks.law ?? lawId(lawSpec);
  const hash = parseCasRef(release);
  const existing = app.session.isLawShown(hash, law) ? app.session.shownLaw(hash, law) : null;
  if (existing !== null && existing.output !== null) return { program: casRef(existing.output) };
  const visibility = app.content.visibilityFor(app.session.domainOf(topic));
  const descriptors = (asks.derive?.descriptors ?? []).map(parseCasRef);
  await app.session.publishContent([hash, asks.checkerSpec, ...descriptors]);
  let shown: Awaited<ReturnType<typeof app.session.showLaw>>;
  try {
    shown = await app.session.showLaw({
      program: hash,
      law,
      lawSpec,
      by: 'proof',
      from: hash,
      partition: visibility === 'public' ? 'public' : 'private',
    });
  } catch (error) {
    const err = error as { readonly code?: string; readonly detail?: string; readonly message?: string };
    if (err.code === 'AUTHORITY_UNAUTHORIZED') {
      throw refused('app:not_yours_to_release', 'The log refused this release: app:not_yours_to_release');
    }
    if (err.code === 'AUTHORITY_LAW_PROOF_INVALID') {
      throw refused('app:not_proved', `The log refused this release: app:not_proved: ${err.detail ?? err.message ?? ''}`);
    }
    throw error;
  }
  if (shown.output === null) {
    throw refused('app:not_proved', 'The log refused this release: app:not_proved: checker produced no program');
  }
  await app.sync().catch(() => {});
  return { program: casRef(shown.output) };
}

/**
 * Show a verified app release under its topic's bound law and submit the `release` command on the
 * owner session so the checked program bytes (stored in the owner's private CAS on private pages)
 * are sealed and published to the relay alongside the release.
 */
export async function releaseVerifiedTopic(
  app: LogApplicationSession,
  { topic, release }: { readonly topic: string; readonly release: string },
): Promise<{ readonly program: string }> {
  const shown = await showReleaseLaw(app, { topic, release });
  const hash = parseCasRef(release);
  const programHash = parseCasRef(shown.program);
  const domain = app.session.domainOf(topic);
  if (app.content.visibilityFor(domain) === 'private') {
    // On private pages, chronolog's release loader reads the checked program from the 'private'
    // partition, while runLawProofCheck writes it under the release's partition ('public', since
    // bindLogTopics stores verified/app publicly so the relay can fold law_show). Mirror it into
    // 'private' so submit/publishCheckpoint seals and delivers it to page readers.
    if (await readBlobDag(app.cas, programHash, 'private') === null) {
      const programBytes = await readBlobDag(app.cas, programHash, 'public');
      if (programBytes !== null) {
        const { putBlobDag } = await import('@chronolog/peer-session/kernel');
        await putBlobDag(app.cas, programBytes, 'private');
      }
    }
  }
  const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const op = await app.submit({
    operationId,
    updates: [{ topic, command: 'release', input: { release } }],
    content: [hash, programHash],
  });
  const done = await op.materialized();
  if (done.outcome === 'rejected') {
    await app.acknowledgeRefusal(operationId).catch(() => {});
    const code = String(done.rejectionCode ?? 'RELEASE_REFUSED');
    throw refused(code, `The log refused this release: ${code}`);
  }
  await app.sync().catch(() => {});
  if (app.content.visibilityFor(domain) === 'private') {
    await app.publishCheckpoint(domain);
  }
  return shown;
}

/**
 * The `log.*` owner extensions.
 */
export function bindingExtensions(app: LogApplicationSession) {
  return {
    methods: {
      'log.bindings': () => logBindings(app),
      'log.bind': (params: BindLogTopicsInput) => bindLogTopics(app, params),
      'log.showLaw': (params: { readonly topic: string; readonly release: string }) => showReleaseLaw(app, params),
      'log.release': (params: { readonly topic: string; readonly release: string }) => releaseVerifiedTopic(app, params),
    },
    access: { 'log.bindings': 'read', 'log.bind': 'write', 'log.showLaw': 'write', 'log.release': 'write' } as OwnerAccess,
  };
}
