// Page building, initialization, /src seeding, and public/encrypted release publishing.
import { parseJsonObject } from './json.ts';
import { handInVerifiedApp, releaseVerifiedApp, verifiedOf, writeVerifiedPage, type Verified } from './verified-page.ts';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';
import type { PageBuildSession } from '@tendriller/core/sandbox-build';
import type { SourceRepo, SourceSession } from '@tendriller/core/source';
import type * as VerifiedOwnerKit from '@tendriller/kit/helpers/verified-owner';
import type * as PublishKit from '@tendriller/kit/publish';
import type * as NativePageKit from '@tendriller/kit/native-page';
import type * as PrepareHostKit from '@tendriller/kit/helpers/prepare-host';
import type * as PageDataKit from '@tendriller/kit/helpers/page-data';
import { assertPageDomain } from './page-domain.ts';
import { ensureKitPackageResolution } from './kit-resolve.ts';
import { resolveEntryFile, resolveEntryPath, SOURCE_MODULE_EXT_RE } from './page-config.ts';
import { reportProgress } from './progress.ts';
import { traceSpan } from './trace.ts';
import { bareUrlForPage, isPublicAccess, publicUrlGuidance } from './page-urls.ts';
export { declarePassive, pageListening } from './page-listening.ts';
import type { ListenPage, Listening } from './page-listening.ts';
import { checkReducerModule, liveReducerState, logBindings, publishReducers, type LogBinding } from './reducer-publish.ts';
import { readConversationReport, readPreparedConversationDeclaration, recordConversationDeclaration } from './conversation-delivery.ts';
import type { Workspace, PageContext } from './workspace.ts';
import type { BuildFiles, CollectInputs } from './page-derivation.ts';
import type { buildPortableEncryptedPage as BuildPortableEncryptedPage, packageEncryptedPlanBuild as PackageEncryptedPlanBuild, warmPageBuilder as WarmPageBuilder } from './sandbox-build.ts';
import type { composeWorkspacePage } from './source-layers.ts';
import type { pageGroupDeclarations, pageGroupsCommand } from './page-groups.ts';
export * from './template-registry.ts';
import {
  INSTANCE_FILE,
  INSTANCE_FORMAT,
  PAGE_MANIFEST_FILE,
  PAGE_MANIFEST_FORMAT,
  detectRepoRoot,
  failure,
  fillPattern,
  findSessionInstance,
  importSharedKitModule,
  instanceOutdated,
  instancePath,
  instanceSource,
  listInstances,
  loadTemplate,
  pageSource,
  readInstance,
  readJson,
  resolveKit,
  resolveParams,
  sessionIdentity,
  workspaceRuntime,
  writeJson,
  type InstanceSession,
  type PageInstance,
  type PageManifest,
  type PageSource,
  type PublicationOptions,
  type Template,
  type TemplateAccess,
} from './template-registry.ts';

const SOURCE_SEED_IGNORE = new Set(['dist', 'node_modules', '.git', '.DS_Store', 'origin.json', 'instance.json', 'template.json']);
const SOURCE_SEED_MAX_BYTES = 8 * 1024 * 1024;

export type { SourceRepo };

/**
 * The members publication calls on an open page log session, attached or native. Each answer's shape
 * depends on the question, so the caller names it.
 */
export type PublishSession = Omit<Partial<PageBuildSession>, 'content' | 'sync'> & Partial<SourceSession> & {
  content?: SourceSession['content'] & Partial<PageBuildSession['content']>;
  query(topic: string, input?: unknown): Promise<unknown>;
  extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
  sync?(): Promise<unknown>;
  groups?: object;
  releases?: () => { main?: { files?: Record<string, unknown> } | null } | null | Promise<{ main?: { files?: Record<string, unknown> } | null } | null>;
  branch?: (...args: never[]) => unknown;
  publishRelease?: unknown;
  cas?: ContentAddressedStore;
};

export interface OwnedSession {
  session: PublishSession;
  detach(): Promise<unknown>;
}

/** Opens (or lends) the session of the page `slug`. */
export type Attach = (slug: string, options?: { signal?: AbortSignal; autoStart?: boolean }) => Promise<OwnedSession>;
/** The same, as `page init` uses it to ask the open page its settings. */
export type AttachPage = Attach;

/** What a new page's log and host are told at genesis. */
export interface GenesisOptions {
  access?: TemplateAccess;
  ownerGrant?: string;
  paranoid?: boolean;
  browserFirst?: boolean;
  finality?: 'owners' | 'host';
  sandbox?: boolean;
}

/** The pinned build's inputs. */
export interface BundleParams {
  entry: string;
  workerEntry: string | null;
  sharedRuntime?: boolean;
  runtimeGroups?: number;
  compactWorker?: boolean;
  compactPage?: boolean;
  configuration: Record<string, unknown>;
  html: { params: Record<string, unknown>; pageName: string };
  modules?: string[];
  copy?: string[];
  worker?: unknown;
}

/** The composed folder of a page that builds on others. */
export type ComposedPage = NonNullable<Awaited<ReturnType<typeof composeWorkspacePage>>>;

/** A commit's regular files by path. */
export type CommitFiles = Map<string, Uint8Array | { bytes: Uint8Array }>;

/** How a page builds (see `pageBuildPlan`). */
export type BuildPlan = (
  | {
    mode: 'external';
    reason: string;
    source: PageSource;
    publication: PublicationOptions;
    buildPage: (page: PageContext, options: Record<string, unknown>) => unknown;
    verified?: Verified;
    label?: undefined;
    params?: undefined;
    pageDir?: undefined;
    collect?: undefined;
  }
  | {
    mode: 'copy';
    label: string;
    params: { root: string; entry?: undefined; workerEntry?: undefined; modules?: undefined; copy?: undefined; worker?: undefined; configuration?: undefined; html?: undefined };
    source: PageSource;
    pageDir: string;
    publication?: undefined;
    collect?: undefined;
    reason?: undefined;
  }
  | {
    mode: 'bundle';
    source: PageSource;
    pageDir: string;
    label: string;
    publication: PublicationOptions;
    params: BundleParams;
    collect: CollectInputs;
    reason?: undefined;
  }
) & { composed?: ComposedPage; ownDir?: string };

export type BundlePlan = Extract<BuildPlan, { mode: 'bundle' }>;

/** The agent session a companion page is made for. */
export interface NewSession {
  id: string;
  host?: string;
  cwd?: string;
  repo?: string;
  title?: string;
  startedAt?: Date;
}

/** Where one publication goes. */
export interface PublicationTarget {
  branch: string;
  group: string;
  mode: string;
  encrypted: boolean;
}

/** What the page log says about its visibility; nulls when it cannot say. */
export interface PrivacyMeta {
  privateLog: boolean | null;
  paranoid: boolean;
  hasPublicShell: boolean | null;
}

/** A publication's receipt, as far as the CLI reads it. */
export interface Published {
  publicationId?: string;
  publicPublicationId?: string;
  version?: number;
  publicVersion?: number;
  treeRoot?: string;
  [key: string]: unknown;
}

/** Files built ahead of setup, with their publisher when the standard kit can prepare one. */
export interface PreparedBuild {
  files: Map<string, Uint8Array>;
  publish?: (session: PublishSession, branch?: string) => Promise<Published>;
}

/** What a template's setup may call to publish with its own open session. */
export interface SetupPublication {
  prepare(): void;
  publish(session: PublishSession): Promise<void>;
  /** Starts the build that `begin` needs. */
  prepareBegin(): void;
  /** Puts the page's source and its first release into the new log's first writes, so that the page shows as soon as the host has its log. */
  begin(session: PublishSession): Promise<void>;
}

type PageBuilder = ReturnType<typeof WarmPageBuilder>;

/** An encrypted page's build: the app's files, and the public shell's. */
interface EncryptedBuild {
  readonly parts: Awaited<ReturnType<typeof BuildPortableEncryptedPage | typeof PackageEncryptedPlanBuild>>;
  readonly inLog: boolean;
  /** The public shell's files on the host, where they went there ahead. */
  readonly stored?: Promise<PublishKit.StoredFiles | null>;
}

interface DomainModule {
  definition?: unknown;
  imports?: Record<string, unknown>;
  topics?: Record<string, { module: string | null; export?: string; config?: unknown }>;
  groups?: unknown;
  observations?: unknown;
}

/**
 * Seed a page's `source` topic (`/src` inside Chronolog OS) from its local source directory
 * when `source` is bound and has no commits yet. Idempotent and best-effort.
 */
export async function seedInitialSourceRepo(
  session: PublishSession,
  sourceDir: string | null | undefined,
  { ref = 'refs/heads/main', message = 'Initial page source' }: { ref?: string; message?: string } = {},
): Promise<{ seeded: boolean; reason?: string; commitSha?: string | null; files?: number }> {
  if (!session || !sourceDir || !existsSync(sourceDir)) return { seeded: false, reason: 'missing_inputs' };
  const { createSourceRepo } = await import('@tendriller/core/source');
  let repo: SourceRepo;
  try { repo = createSourceRepo(session as Parameters<typeof createSourceRepo>[0]); }
  catch { return { seeded: false, reason: 'source_session_invalid' }; }
  const initialized = await repo.isInitialized().catch(() => false);
  if (!initialized) return { seeded: false, reason: 'source_unbound' };
  const existing = await repo.resolve(ref, { peel: true }).catch(() => null);
  if (existing) return { seeded: false, reason: 'already_seeded', commitSha: existing };
  const files: Record<string, Uint8Array> = {};
  let totalBytes = 0;
  const walk = async (dir: string, prefix = ''): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (SOURCE_SEED_IGNORE.has(entry.name) || (entry.name.startsWith('.') && entry.name !== '.tendriller')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) {
        const bytes = await readFile(full);
        if (totalBytes + bytes.byteLength > SOURCE_SEED_MAX_BYTES) continue;
        totalBytes += bytes.byteLength;
        files[rel] = bytes;
      }
    }
  };
  await walk(sourceDir);
  if (Object.keys(files).length === 0) return { seeded: false, reason: 'empty_source' };
  const committed = await repo.commit({ files, ref, message, skipIfUnchanged: true });
  const sha = committed as { commitSha?: string; sha?: string };
  return { seeded: true, files: Object.keys(files).length, commitSha: sha.commitSha ?? sha.sha ?? null };
}

async function importEsbuild(root: string): Promise<{ build: unknown }> {
  const require = createRequire(join(root, 'package.json'));
  try {
    return await import(pathToFileURL(require.resolve('esbuild')).href) as { build: unknown };
  } catch {
    // Fall back to the pinned esbuild-wasm already shipped with @tendriller/tools so custom
    // build pages do not require installing a separate native esbuild binary.
    const { loadPageBuilder } = await import('./page-derivation.ts');
    return (await loadPageBuilder()).esbuild;
  }
}

// A template instance stores only its inputs. Its build declaration lives with
// the template code, including when a Git commit supplies the instance.
async function pageSourceForDir(root: string, slug: string, dir: string): Promise<PageSource> {
  const defaultDir = join(root, 'pages', slug);
  if (resolve(dir) === resolve(defaultDir)) return pageSource(root, slug);
  const instance = await readJson(join(dir, INSTANCE_FILE), true) as PageInstance | null;
  if (instance?.format === INSTANCE_FORMAT) {
    const template = await loadTemplate(root, instance.template);
    return instanceSource(template, instance, join(defaultDir, 'dist'));
  }
  const manifest = await readJson(join(dir, PAGE_MANIFEST_FILE), true) as PageManifest | null;
  const origin = await readJson(join(dir, 'origin.json'), true) as PageInstance | null;
  return {
    kind: manifest?.format === PAGE_MANIFEST_FORMAT ? 'declarative' : 'source',
    directory: dir,
    output: join(defaultDir, 'dist'),
    instance: null,
    template: null,
    manifest: manifest?.format === PAGE_MANIFEST_FORMAT ? manifest : null,
    ...(origin?.format === INSTANCE_FORMAT ? { params: origin.params ?? {}, origin: { name: origin.template, version: origin.templateVersion } } : {}),
  };
}

/**
 * How pages/<slug> builds. `bundle`: declarative `tendril.json` page (built in-log via
 * `/pkg/tendril-build` or via the esbuild fallback for custom npm dependencies); `copy`: no build
 * step (the page's files, with index.html at the root); `external`: a custom `build.ts` / `build.mjs`
 * exporting `buildPage` (trust-only when published). `pageDir` is the folder the commit holds.
 */
async function pageBuildPlan(
  workspace: Workspace,
  slug: string,
  context: PageContext,
  pageDir: string = join(workspace.root, 'pages', slug),
  { files, repo, signal }: { files?: CommitFiles; repo?: SourceRepo | null; signal?: AbortSignal } = {},
): Promise<BuildPlan> {
  // A page that builds on others is built from the folder that composes them (`composed`)
  const { composeWorkspacePage } = await import('./source-layers.ts');
  const composed = await composeWorkspacePage(workspace, slug, pageDir, { files, repo, signal });
  if (!composed) return folderBuildPlan(workspace, slug, context, pageDir);
  const plan = await folderBuildPlan(workspace, slug, context, composed.directory);
  if (plan.mode !== 'bundle') return { ...plan, composed, ownDir: pageDir };
  return { ...plan, composed, ownDir: pageDir, collect: { ...plan.collect, confined: true } };
}

async function folderBuildPlan(workspace: Workspace, slug: string, context: PageContext, pageDir: string): Promise<BuildPlan> {
  const source = await pageSourceForDir(workspace.root, slug, pageDir);
  const verified = verifiedOf(source.manifest, source.directory, source.params);
  if (verified) {
    const { pageConfiguration } = await import('./page-config.ts');
    return {
      mode: 'external',
      reason: 'verified',
      source,
      publication: { mode: 'public' },
      verified,
      buildPage: async page => writeVerifiedPage(source.output, await pageConfiguration(page, { configuration: source.manifest?.configuration ?? {} }), verified),
    };
  }
  const buildScript = resolveEntryPath(source.directory, 'build');
  if (buildScript) {
    const module = await import(pathToFileURL(buildScript).href) as { buildPage?: (page: PageContext, options: Record<string, unknown>) => unknown };
    if (typeof module.buildPage !== 'function') throw failure('page_build_missing', `${buildScript} must export buildPage (or migrate to declarative tendril.json).`);
    return { mode: 'external', reason: 'custom_build', source, publication: pagePublication(source.manifest?.publication), buildPage: module.buildPage };
  } else if (!source.manifest) {
    if (resolveEntryFile(source.directory, 'page') && resolveEntryFile(source.directory, 'domain')) {
      // Declarative template or page with page.(ts|mjs) + domain.(ts|mjs) needs no boilerplate build script!
    } else if (existsSync(join(pageDir, 'index.html'))) {
      return { mode: 'copy', label: slug, params: { root: 'page' }, source, pageDir };
    } else {
      throw failure('page_build_missing', `pages/${slug} needs tendril.json, build.ts/build.mjs, or an index.html. If the page was made on another machine, its source is still there: get it with tendril source checkout ${slug}, or copy pages/${slug} over.`);
    }
  }
  const rawParams = source.params ?? {};
  const manifestUpstream = source.manifest?.upstream ?? source.template?.manifest?.upstream ?? null;
  const params = manifestUpstream && !Array.isArray(manifestUpstream) && !rawParams.upstream ? { ...rawParams, upstream: manifestUpstream } : rawParams;
  const template = source.instance && source.template ? { name: source.template.name, version: source.template.version } : source.origin;
  const manifestWorkerConfig = source.manifest?.worker && typeof source.manifest.worker === 'object' && !Array.isArray(source.manifest.worker)
    ? { ...source.manifest.worker }
    : null;
  const extFile = resolveEntryFile(source.directory, 'worker-extensions');
  const effectiveWorkerConfig = manifestWorkerConfig || extFile
    ? {
        ...(manifestWorkerConfig ?? {}),
        ...(extFile && !manifestWorkerConfig?.extensions ? { extensions: `./${extFile}` } : {}),
      }
    : null;
  const resolveConfigTokens = (obj: unknown): Record<string, unknown> => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = v === '$signer.publicKey' ? context.signer?.publicKey ?? null : v;
    }
    return out;
  };
  const { pageConfiguration } = await import('./page-config.ts');
  const configuration = await pageConfiguration(context, {
    configuration: {
      ...(source.manifest?.starter ? { starter: source.manifest.starter } : {}),
      ...(source.manifest?.upstreamUrl ? { upstreamUrl: source.manifest.upstreamUrl } : {}),
      ...(effectiveWorkerConfig ? { worker: effectiveWorkerConfig } : {}),
      ...resolveConfigTokens(source.manifest?.configuration),
    },
    template,
    params,
  });
  const shared = join(workspace.root, 'shared');
  // The kit `@tendriller/kit/*` imports resolve to: the workspace's shared/ folder, else an installed
  // @tendriller/kit, else none (a page without kit imports).
  let sharedDir: string | null = existsSync(shared) ? shared : null;
  if (!sharedDir) { try { sharedDir = dirname(resolveKit(workspace.root, 'package.json')); } catch { /* no kit installed */ } }
  const entry = source.manifest?.entry ?? resolveEntryFile(source.directory, 'page') ?? 'page.mjs';
  const manifestWorkerPath = typeof source.manifest?.worker === 'string' && source.manifest.worker ? source.manifest.worker : null;
  const workerEntry = manifestWorkerPath && existsSync(join(source.directory, manifestWorkerPath))
    ? manifestWorkerPath
    : (!manifestWorkerConfig ? resolveEntryFile(source.directory, 'worker') : null);
  // Standalone modules: every *.ts / *.tsx / *.mts / *.mjs / *.js / *.jsx (excluding .d.ts) directly in each declared folder (or explicit file), in name order.
  const declaredModules = [...new Set(source.manifest?.modules ?? [])];
  const modules: string[] = [];
  for (const item of declaredModules) {
    const targetPath = join(source.directory, item);
    if (existsSync(targetPath) && SOURCE_MODULE_EXT_RE.test(item) && !item.endsWith('.d.ts')) {
      modules.push(item);
      continue;
    }
    const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
    modules.push(
      ...entries
        .filter(entryItem => entryItem.isFile() && SOURCE_MODULE_EXT_RE.test(entryItem.name) && !entryItem.name.endsWith('.d.ts'))
        .map(entryItem => `${item}/${entryItem.name}`)
        .sort(),
    );
  }
  const declaredCopy = [...new Set([...(source.manifest?.copy ?? []), ...(extFile ? [extFile] : [])])];
  const copy = declaredCopy.filter(file => existsSync(join(source.directory, file)));
  const sharedRuntime = source.manifest?.sharedRuntime === true;
  const compactPage = source.manifest?.compactPage === true;
  // One flat worker.mjs only when asked: it inlines what Chronolog loads on demand (its proof
  // kernels), which puts it past `file_bytes`, the largest file a release may hold.
  const compactWorker = !sharedRuntime && source.manifest?.compactWorker === true;
  const publication = pagePublication(source.manifest?.publication);
  return {
    mode: 'bundle',
    source,
    pageDir,
    label: source.manifest?.title ?? source.manifest?.name ?? slug,
    publication,
    params: {
      entry,
      workerEntry,
      ...(sharedRuntime ? { sharedRuntime: true, runtimeGroups: 1 } : compactWorker ? { compactWorker: true } : { runtimeGroups: 1 }),
      ...(compactPage && { compactPage: true }),
      configuration,
      html: { params, pageName: context.page.name ?? '' },
      ...(modules.length ? { modules } : {}),
      ...(copy.length ? { copy } : {}),
    },
    collect: { workspaceRoot: workspace.root, pageDir, rootDir: source.directory, entry, workerEntry, sharedDir },
  };
}

function pagePublication(value: PageManifest['publication'] | null): PublicationOptions {
  if (typeof value === 'string') return { mode: value };
  if (value == null) return { mode: 'auto' };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw failure('publication_mode_invalid', 'Publication must be a mode or a publication options object.');
  }
  return value;
}

async function buildExternalPage(
  workspace: Workspace,
  page: PageContext,
  plan: Extract<BuildPlan, { mode: 'external' }>,
): Promise<string> {
  const { build } = await importEsbuild(workspace.root);
  const { directory, output, instance, template, params, origin } = plan.source;
  const options: Record<string, unknown> = { bundle: build, root: pathToFileURL(directory + '/'), output: pathToFileURL(output + '/') };
  if (instance && template) Object.assign(options, { params: instance.params ?? {}, template: { name: template.name, version: template.version, digest: template.digest } });
  else if (params) Object.assign(options, { params, template: origin });
  return String(await plan.buildPage(page, options));
}

export interface BuildWorkspacePageOptions {
  context?: PageContext;
  plan?: BuildPlan;
  branch?: string;
  group?: string;
  mode?: string;
  sandbox?: boolean;
  signal?: AbortSignal;
}

/**
 * Build pages/<slug> into its dist/. A standard or static page runs the one pinned page build
 * over the files a commit of the page folder would hold, so dist/ is byte-identical to what
 * `tendril source publish` derives; a custom build.ts / build.mjs runs as written.
 */
export async function buildWorkspacePage(
  workspace: Workspace,
  slug: string,
  { context, plan: suppliedPlan, branch, group, mode, sandbox, signal }: BuildWorkspacePageOptions = {},
) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  let plan: BuildPlan;
  try { plan = suppliedPlan ?? await traceSpan('build:plan', () => pageBuildPlan(workspace, slug, page)); }
  catch (thrown) {
    const cause = thrown as Error & { code?: string };
    // Fails closed like the build itself: an unprepared page leaves no publishable dist/.
    await rm((await pageSource(workspace.root, slug)).output, { recursive: true, force: true });
    throw Object.assign(new Error(`pages/${slug} build failed; no publishable dist/ remains. ${cause.message}`, { cause }), { code: cause.code ?? 'page_build_failed' });
  }
  if (plan.mode === 'external') {
    const built = await buildExternalPage(workspace, page, plan);
    return { built, source: plan.source, context: page, build: { mode: 'external', verifiable: false, reason: plan.reason } };
  }
  const target = publicationTarget(plan, { branch, group, mode });
  const { usePortableBuild, buildPortablePage, buildPortableEncryptedPage } = await import('./sandbox-build.ts');
  if (sandbox !== false && usePortableBuild(plan)) {
    if (target.encrypted) {
      const { writePageOutput, pageStartupReport } = await import('./page-config.ts');
      const built = await traceSpan('build:portable-encrypted', () => buildPortableEncryptedPage({ workspaceRoot: workspace.root, plan: plan as BundlePlan, context: page, paranoid: false, signal }));
      await writePageOutput(plan.source.output, built.publicFiles);
      return {
        built: plan.source.output,
        source: plan.source,
        context: page,
        build: {
          mode: plan.mode,
          encrypted: true,
          engine: built.receipt.engine,
          protocol: built.protocol,
          authority: built.receipt.authority,
          verifiable: true,
          startup: pageStartupReport(built.publicFiles),
          encryptedFileCount: built.encryptedFiles.length,
        },
      };
    }
    try {
      const build = await traceSpan('build:portable', () => buildPortablePage({ workspaceRoot: workspace.root, plan: plan as BundlePlan, context: page, signal }));
      return { built: plan.source.output, source: plan.source, context: page, build };
    } catch (err) {
      if (sandbox === true || !['sandbox_runtime_missing', 'sandbox_wasm_artifacts_missing'].includes((err as { code?: string })?.code ?? '')) throw err;
    }
  }
  if (target.encrypted) {
    const { writePageOutput, pageStartupReport } = await import('./page-config.ts');
    const built = await traceSpan('build:portable-encrypted', () => buildPortableEncryptedPage({ workspaceRoot: workspace.root, plan: plan as BundlePlan, context: page, paranoid: false, signal }));
    await writePageOutput(plan.source.output, built.publicFiles);
    return {
      built: plan.source.output,
      source: plan.source,
      context: page,
      build: {
        mode: plan.mode,
        encrypted: true,
        engine: built.receipt.engine,
        protocol: built.protocol,
        authority: built.receipt.authority,
        verifiable: true,
        startup: pageStartupReport(built.publicFiles),
        encryptedFileCount: built.encryptedFiles.length,
      },
    };
  }
  const { buildPageDirectory, pageStartupReport } = await import('./page-derivation.ts');
  const { engine, files } = await traceSpan('build:directory', () => buildPageDirectory({
    ...(plan.collect ?? { workspaceRoot: workspace.root, pageDir: plan.pageDir }),
    output: plan.source.output,
    mode: plan.mode,
    params: plan.params,
    label: plan.label,
  }));
  return { built: plan.source.output, source: plan.source, context: page, build: { mode: plan.mode, verifiable: true, engine, startup: pageStartupReport(files) } };
}

export interface InitializeWorkspacePageOptions {
  context?: PageContext;
  source?: PageSource;
  genesis?: GenesisOptions;
  signal?: AbortSignal;
  resume?: boolean;
  publication?: SetupPublication;
  /** What has to hold before anything of the page's log is at its host; throws where it does not. */
  ready?: () => Promise<unknown>;
}

/**
 * Initialize a page's host definition and Chronolog genesis data. Uses `setup.ts` / `setup.mjs`
 * when present for custom initialization, or falls back directly to `domain.ts` / `domain.mjs` +
 * `@tendriller/kit` helpers so declarative pages need no boilerplate setup shim.
 */
export async function initializeWorkspacePage(
  workspace: Workspace,
  slug: string,
  { context, source, genesis = {}, signal, resume = false, publication, ready }: InitializeWorkspacePageOptions = {},
): Promise<Record<string, unknown>> {
  const resolved = source ?? await pageSource(workspace.root, slug);
  try {
    return await initializePageSource(workspace, slug, { context, resolved, genesis, signal, publication, ready });
  } catch (error) {
    const { code, message } = (error ?? {}) as { code?: string; message?: string };
    if (!['APPLICATION_SCHEMA_INVALID', 'APPLICATION_SCHEMA_UNSUPPORTED'].includes(code ?? message ?? '')) throw error;
    const { pageSchemaError } = await import('./schema-diagnostic.ts');
    throw await pageSchemaError(error, { directory: resolved.directory, slug, resume });
  }
}

async function initializePageSource(
  workspace: Workspace,
  slug: string,
  { context, resolved, genesis, signal, publication, ready }: { context?: PageContext; resolved: PageSource; genesis: GenesisOptions; signal?: AbortSignal; publication?: SetupPublication; ready?: () => Promise<unknown> },
): Promise<Record<string, unknown>> {
  const page = context ?? await workspace.pageContext(slug, { signal });
  // Who anchors the page's log is fixed by its genesis: set it on the host before the log exists
  // (docs/TIME_AND_FINALITY.md; the host refuses a change once the log exists)
  if (genesis?.finality !== undefined) {
    await page.host.request('/log/finality', { method: 'PUT', body: { finality: genesis.finality }, ...(signal ? { signal } : {}) });
  }
  // The domain says only what a page log reads; anything else fails here by name
  ensureKitPackageResolution(workspace.root);
  const domainScript = resolveEntryPath(resolved.directory, 'domain');
  const verified = verifiedOf(resolved.manifest, resolved.directory, resolved.params);
  const domain: DomainModule | null = verified
    ? (await importSharedKitModule<typeof VerifiedOwnerKit>(workspace.root, 'helpers/verified-owner')).verifiedDomain(verified)
    : domainScript
      ? assertPageDomain(await import(pathToFileURL(domainScript).href) as DomainModule, { slug, fileName: basename(domainScript) })
      : null;
  const declared = await import('./page-groups.ts').then(m => m.pageGroupDeclarations(workspace.root, slug));
  const groupsConfig = Object.keys(declared.groups).length ? { declarations: declared.groups, bindings: declared.bindings, imports: declared.imports } : null;
  // Resolve the page's Chronolog OS sandbox: every Tendril gets a lazy shared `os/dev` sandbox
  // (`vfs` + `procs` + `/pkg/tendril-build` + `/pkg/tendriller-sdk`) by default unless it opts out
  // with `"sandbox": false` (e.g. Home) or declares its own `os/*` topic (e.g. Desktop / Commons).
  const manifestPath = join(resolved.directory, 'tendril.json');
  const manifest = existsSync(manifestPath) ? parseJsonObject(await readFile(manifestPath, 'utf8'), 'tendril.json') as PageManifest : null;
  const hasCustomOsTopic = Object.keys(domain?.topics ?? {}).some(t => t.startsWith('os/'));
  let resolvedSandbox: false | Record<string, unknown> | null = null;
  if (genesis?.sandbox === false || manifest?.sandbox === false || manifest?.verified !== undefined || resolved.template?.name === 'home') {
    resolvedSandbox = false;
  } else if (manifest?.sandbox && typeof manifest.sandbox === 'object' && !Array.isArray(manifest.sandbox)) {
    // One without a name is the standard one with these settings: `"sandbox": { "network": "any" }`
    const standard = 'name' in manifest.sandbox ? {} : (await import('@tendriller/core/sandbox-build')).STANDARD_SANDBOX_SPEC;
    resolvedSandbox = { ...standard, ...manifest.sandbox, callerDir: resolved.directory };
  } else if (!hasCustomOsTopic && !genesis?.browserFirst) {
    const { STANDARD_SANDBOX_SPEC } = await import('@tendriller/core/sandbox-build');
    resolvedSandbox = { ...STANDARD_SANDBOX_SPEC, callerDir: resolved.directory };
  }
  const setupScript = resolveEntryPath(resolved.directory, 'setup');
  if (setupScript) {
    await ready?.();
    const setup = await import(pathToFileURL(setupScript).href) as {
      initializePage(page: PageContext, options: Record<string, unknown>, publication?: SetupPublication): Promise<Record<string, unknown>>;
    };
    const setupOptions: Record<string, unknown> = {
      ...genesis,
      ...(groupsConfig ? { groups: groupsConfig } : {}),
      ...(resolvedSandbox && typeof resolvedSandbox === 'object' ? { sandbox: resolvedSandbox } : {}),
    };
    return traceSpan('init:template-setup', () => setup.initializePage(page, setupOptions, publication));
  }
  if (!domain && Array.isArray(manifest?.upstream)) {
    // An upstream's modules run in the page, never in this process
    throw failure('page_init_upstream', `pages/${slug} takes its app from another page. Publish it (\`tendril page publish ${slug} --bootstrap\`) and open it in the owner's browser once to create its log.`);
  }
  if (!domain) {
    throw failure('page_init_missing', `pages/${slug} needs setup.ts/setup.mjs or domain.ts/domain.mjs to initialize.`);
  }
  const [{ prepareHost }, { initializePageData }] = await Promise.all([
    importSharedKitModule<typeof PrepareHostKit>(workspace.root, 'helpers/prepare-host'),
    importSharedKitModule<typeof PageDataKit>(workspace.root, 'helpers/page-data'),
  ]);
  const { browserFirst = false, ownerGrant, paranoid } = genesis;
  const access = genesis.access !== undefined ? genesis.access : manifest?.access;
  if (manifest?.publicLogOnly && access === 'private') {
    throw failure('page_setting_invalid', `${slug} publishes a public log (private data stays in its key groups). Use --access ${manifest.access ?? 'read'}.`);
  }
  const effectiveGroups = groupsConfig ?? domain.groups ?? null;
  const openOpts = typeof manifest?.worker === 'object' && manifest.worker?.derive ? { derive: manifest.worker.derive } : {};
  if (browserFirst) await ready?.();
  // The host learns the definition while the log is made on this device
  // Where the host is out of reach, an agent that can't listen either hears that first: it says what to do
  const preparing = prepareHost(page, { definition: domain.definition } as Parameters<typeof prepareHost>[1])
    .catch(async (error: unknown) => { await ready?.(); throw error; });
  const allReady = () => Promise.all([preparing, ready?.()]);
  allReady().catch(() => {}); // `initializePageData` hears of it, or the line after it
  // (A page that anyone reads is published as it is, not sealed)
  if (!browserFirst && (access ?? 'private') === 'private') void preparing.then(() => publication?.prepareBegin(), () => {}); // a build reads what the preparation records
  const initialized = await initializePageData(page, {
    imports: domain.imports,
    topics: domain.topics,
    ...(effectiveGroups ? { groups: effectiveGroups } : {}),
    ...(resolvedSandbox && typeof resolvedSandbox === 'object' ? { sandbox: resolvedSandbox } : {}),
    ...(Object.keys(openOpts).length ? { open: openOpts } : {}),
    browserFirst,
    ownerGrant,
    ...(access === undefined ? {} : { access }),
    paranoid,
    ...(publication ? { beforeHandIn: async (owner: { session: unknown }) => { await preparing; await publication.begin(owner.session as PublishSession); } } : {}),
    ready: allReady,
  } as Parameters<typeof initializePageData>[1]);
  const [prepared] = await allReady();
  return { ...prepared, ...initialized };
}

export interface AttachOrOpenOptions {
  waitMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onWait?: (note: string) => void;
  attachPage?: (workspace: Workspace, slug: string, options?: Record<string, unknown>) => Promise<OwnedSession>;
  openNativePage?: (page: PageContext, options: object) => Promise<{ session: PublishSession; close(): Promise<unknown> }>;
}

/**
 * Attach to the running agent program when it holds this page open, or fall back to a transient
 * native page-log session when no supervisor is running (`OWNER_UNREACHABLE`) or the page is not
 * opened by the supervisor (`SUPERVISOR_PAGE_UNAVAILABLE`).
 */
export async function attachOrOpenPageSession(
  workspace: Workspace,
  slug: string,
  page: PageContext,
  options: AttachOrOpenOptions = {},
): Promise<OwnedSession> {
  const { attachPage } = await import('./agent.ts');
  const waitMs = typeof options.waitMs === 'number' && options.waitMs >= 0 ? options.waitMs : 60_000;
  const pollMs = typeof options.pollMs === 'number' && options.pollMs > 0 ? options.pollMs : 500;
  const deadline = Date.now() + waitMs;
  let noted = false;
  while (true) {
    try {
      // Never auto-start a background on-demand daemon from deploy/publish paths; when no agent
      // daemon is running, fall through to the clean transient openNativePage session below.
      const opener = options.attachPage ?? attachPage;
      return await opener(workspace, slug, { autoStart: false, ...options }) as OwnedSession;
    } catch (error) {
      const { code } = (error ?? {}) as { code?: string };
      if (code !== 'OWNER_UNREACHABLE' && code !== 'SUPERVISOR_PAGE_UNAVAILABLE') throw error;
      try {
        const openNative = options.openNativePage ?? (await importSharedKitModule<typeof NativePageKit>(workspace.root, 'native-page')).openNativePage;
        const opened = await openNative(page, {});
        return { session: opened.session as unknown as PublishSession, detach: () => opened.close() };
      } catch (openErr) {
        if ((openErr as { code?: string })?.code !== 'BYTES_STORE_IN_USE' || Date.now() >= deadline) throw openErr;
        if (!noted) {
          noted = true;
          const note = `Waiting for agent service to finish opening "${slug}" (up to ${Math.max(1, Math.round(waitMs / 1000))}s)…\n`;
          if (typeof options.onWait === 'function') options.onWait(note);
          else process.stderr.write(note);
        }
        // Supervisor holds log.sqlite while finishing page startup; wait briefly and retry attachPage.
        await new Promise(resolveWait => setTimeout(resolveWait, pollMs));
        options.signal?.throwIfAborted();
      }
    }
  }
}

/**
 * A page this machine joined: wait until the page's log lets this agent publish.
 */
export async function ensurePublishRole(
  workspace: Workspace,
  slug: string,
  {
    waitMs = 60_000,
    pollMs = 1_000,
    required = true,
    signal,
    open = attachOrOpenPageSession,
    onWait = note => { process.stderr.write(note); },
  }: { waitMs?: number; pollMs?: number; required?: boolean; signal?: AbortSignal; open?: typeof attachOrOpenPageSession; onWait?: (note: string) => void } = {},
): Promise<boolean> {
  const page = await workspace.pageContext(slug, { signal });
  if ((await page.readPrivate('initialized.json', true) as { joined?: boolean } | null)?.joined !== true) return true;
  if (typeof (await page.host.request('/log/page', { signal }) as { logId?: unknown } | undefined)?.logId !== 'string') return true;
  const address = `${page.service}/auth/page?tendril=${page.page.id}&bare=1`;
  const owned = await open(workspace, slug, page, { signal });
  // The wait is for the other device's answer: however long opening the page here took, it gets all of it
  const deadline = Date.now() + waitMs;
  try {
    for (let noted = false; ; noted = true) {
      const state = await owned.session.extensions?.call('admission.refresh', []) as { canAdmit?: boolean } | null;
      if (state?.canAdmit) return true;
      if (Date.now() >= deadline) break;
      if (!noted) onWait(`Waiting for a device that administers "${slug}" to give this agent its publishing role. The owner can open the page to do it now.\n`);
      await new Promise(resolveWait => setTimeout(resolveWait, pollMs));
      signal?.throwIfAborted();
    }
  } finally { await owned.detach(); }
  if (!required) return false;
  throw failure('publish_role_pending', `This agent may not publish "${slug}" yet: no device that administers the page has given it the role. Ask the owner to open ${address} and leave it open, then run this again. If the owner allowed only chat and edits, ask again with \`tendril connect ${page.page.id} --role operator\`.`, 75);
}

/** Best-effort auto-checkpoint of domains past `minDelta` settled entries since their last checkpoint (or any settled entry when `checkpointed === 0`). */
async function checkpointSessionIfDue(
  session: PublishSession,
  { minDelta = 64, waitForFinalMs = 0 }: { minDelta?: number; waitForFinalMs?: number } = {},
): Promise<unknown[]> {
  if (typeof session?.extensions?.call !== 'function') return [];
  if (minDelta > 0) {
    type CpStatus = { domain: string; tip?: number; checkpointed?: number; unfinal?: number | null };
    const readStatus = () => session.extensions!.call('log.checkpointStatus', []).catch(() => null) as Promise<CpStatus[] | null>;
    let status = await readStatus();
    if (!Array.isArray(status)) return [];
    const isDue = (s: CpStatus) => (s.checkpointed ?? 0) === 0
      ? (s.tip ?? 0) >= 1
      : ((s.tip ?? 0) - (s.checkpointed ?? 0)) >= minDelta;
    // Right after first publish, host finality anchoring may still be settling (quietMs 500 ms,
    // intervalMs 5 s): wait briefly so a brand-new encrypted page gets its initial checkpoint
    // instead of forcing every cold open to replay from genesis.
    if (waitForFinalMs > 0 && status.some(s => (s.checkpointed ?? 0) === 0 && !isDue(s))) {
      const deadline = Date.now() + waitForFinalMs;
      while (Date.now() < deadline) {
        await new Promise(resolveWait => setTimeout(resolveWait, 400));
        const next = await readStatus();
        if (!Array.isArray(next)) break;
        status = next;
        if (status.every(s => (s.checkpointed ?? 0) > 0 || isDue(s))) break;
      }
    }
    const due = status.filter(isDue);
    if (due.length === 0) return [];
    const out: unknown[] = [];
    for (const item of due) {
      const published = await session.extensions.call('log.checkpoint', [item.domain]).catch(() => []);
      if (Array.isArray(published)) out.push(...published);
    }
    return out;
  }
  return await session.extensions.call('log.checkpoint', []) as unknown[];
}

/** After a publication. The agent program that holds the page open makes the checkpoint by itself: the page works without it. A session of this command makes it here. */
const checkpointPublished = (session: PublishSession): Promise<unknown> =>
  Promise.resolve(session.extensions?.call('log.checkpointSoon', [])).catch(() => checkpointSessionIfDue(session, { waitForFinalMs: 6_000 })).catch(() => {});

/**
 * Publish fresh domain checkpoint(s) for a workspace page so cold opens stay fast.
 */
export async function checkpointWorkspacePage(
  workspace: Workspace,
  slug: string,
  {
    context,
    minDelta = 0,
    attach = null,
    signal,
  }: { context?: PageContext; minDelta?: number; attach?: ((slug: string, page: PageContext) => Promise<OwnedSession>) | null; signal?: AbortSignal } = {},
) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  const owned = typeof attach === 'function'
    ? await attach(slug, page)
    : await attachOrOpenPageSession(workspace, slug, page, { signal });
  try {
    const checkpoints = await checkpointSessionIfDue(owned.session, { minDelta });
    return { slug, id: page.page.id, checkpoints };
  } finally {
    await owned.detach();
  }
}

export interface PublishWorkspacePageOptions {
  context?: PageContext;
  plan?: BuildPlan;
  source?: PageSource;
  session?: PublishSession;
  derivation?: string | null;
  branch?: string;
  runtime?: string;
  publicationMode?: string;
  group?: string;
  signal?: AbortSignal;
}

/**
 * Sign and upload the built pages/<slug>/dist/ as the page's next `release`.
 */
export async function publishWorkspacePage(
  workspace: Workspace,
  slug: string,
  { context, plan, source, session, derivation, branch, runtime, publicationMode, group, signal }: PublishWorkspacePageOptions = {},
): Promise<Published> {
  const resolved = source ?? await pageSource(workspace.root, slug);
  const page = context ?? await workspace.pageContext(slug, { signal });
  const target = publicationTarget(plan ?? await pageBuildPlan(workspace, slug, page), { branch, group, mode: publicationMode });
  if (target.encrypted) {
    return buildAndPublishWorkspacePage(workspace, slug, {
      context: page,
      branch,
      group,
      mode: publicationMode,
      ...(session ? { attach: async () => ({ session, detach: async () => {} }) } : {}),
      ...(derivation ? { derivation } : {}),
      signal,
    });
  }
  const publishScript = resolveEntryPath(resolved.directory, 'publish');
  const options = {
    root: pathToFileURL(resolved.output + '/'),
    ...(session ? { session } : {}),
    ...(derivation ? { derivation, runtime } : {}),
    ...(branch ? { branch } : {}),
  };
  const { publishPage } = (publishScript
    ? await import(pathToFileURL(publishScript).href)
    : await importSharedKitModule<typeof PublishKit>(workspace.root, 'publish')) as {
    publishPage(page: PageContext, options: Record<string, unknown>): Promise<Published>;
  };
  // A page with a log takes its release as a fact on the log: through the running agent program
  // when there is one, else through a transient native log session opened here.
  const hasLog = !session && typeof page.host?.request === 'function'
    && typeof (await traceSpan('publish:log-probe', () => page.host.request('/log/page', { signal })) as { logId?: unknown } | null)?.logId === 'string';
  const published = !hasLog ? await traceSpan('publish:page', () => publishPage(page, options)) : await (async () => {
    const owned = await traceSpan('session:attach', () => attachOrOpenPageSession(workspace, slug, page, { signal }));
    try {
      const res = await traceSpan('publish:page', () => publishPage(page, { ...options, session: owned.session }));
      await traceSpan('checkpoint', () => checkpointSessionIfDue(owned.session, { minDelta: 64 })).catch(() => {});
      return res;
    }
    finally { await traceSpan('session:detach', () => owned.detach()); }
  })();
  if (derivation && published?.derivation !== derivation) {
    throw failure('publish_provenance_unsupported', `pages/${slug}'s publish script predates source provenance; run tendril workspace upgrade and publish again.`);
  }
  return published;
}

/** Exported read-only view of a page's build plan (`mode`, `publication`, etc.). */
export async function inspectPageBuildPlan(
  workspace: Workspace,
  slug: string,
  { context, signal }: { context?: PageContext; signal?: AbortSignal } = {},
): Promise<BuildPlan> {
  const page = context ?? await workspace.pageContext(slug, { signal });
  return pageBuildPlan(workspace, slug, page);
}

/** Whether the page log is private, paranoid, and already has a public boot shell (`privatePub.meta`). */
async function readSessionPrivacyMeta(session: PublishSession | null | undefined): Promise<PrivacyMeta> {
  if (typeof session?.extensions?.call === 'function') {
    try {
      const meta = await session.extensions.call('privatePub.meta', []) as Partial<Record<keyof PrivacyMeta, unknown>> | null;
      if (meta && typeof meta === 'object') {
        if (typeof meta.privateLog === 'boolean') {
          return {
            privateLog: meta.privateLog,
            paranoid: Boolean(meta.paranoid),
            hasPublicShell: typeof meta.hasPublicShell === 'boolean' ? meta.hasPublicShell : null,
          };
        }
      }
    } catch { /* fall back */ }
  }
  return { privateLog: null, paranoid: false, hasPublicShell: null };
}

// A connected auto build must know its log visibility before writing public files.
function needsPrivateRelease(plan: BuildPlan, target: PublicationTarget, privacy: PrivacyMeta): boolean {
  if (target.encrypted) return true;
  if (plan.mode !== 'bundle' || target.mode !== 'auto') return false;
  if (privacy.privateLog === null) {
    throw failure('publication_privacy_unknown', 'Could not determine whether the connected log is private.');
  }
  return privacy.privateLog;
}

interface GroupKeys {
  list?(): readonly string[] | Promise<readonly string[]>;
  policy?(id: string): { label?: string | null } | null | Promise<{ label?: string | null } | null>;
}
const groupKeys = (session: PublishSession): GroupKeys | undefined => session?.groups as GroupKeys | undefined;

/** Resolve a group id or declared group label (`default`, 64-hex id, or label from `groups.status`), failing closed on unknown labels. */
export async function resolvePublicationGroup(session: PublishSession, rawGroup: string | null | undefined): Promise<string> {
  if (!rawGroup || rawGroup === 'default' || /^[0-9a-f]{64}$/u.test(rawGroup)) return rawGroup || 'default';
  let entries: ({ id?: string; label?: string | null } | null)[] = [];
  if (typeof session?.extensions?.call === 'function') {
    entries = (await session.extensions.call('groups.status', []).catch(() => []) as typeof entries | null) ?? [];
  } else if (typeof groupKeys(session)?.list === 'function') {
    const groups = groupKeys(session)!;
    const ids = await Promise.resolve(groups.list?.()).catch(() => []);
    entries = await Promise.all((ids ?? []).map(async (id: string) => ({
      id,
      label: (await Promise.resolve(groups.policy?.(id)).catch(() => null))?.label ?? null,
    })));
  }
  const match = entries.find(item => item?.label === rawGroup && /^[0-9a-f]{64}$/u.test(item?.id ?? ''));
  if (match) return match.id!;
  throw failure('group_unknown', `Key group "${rawGroup}" is not a known declared group on this page (expected "default", a 64-hex group id, or a declared group label).`);
}

function publicationTarget(
  plan: BuildPlan,
  { branch = 'main', group, mode }: { branch?: string; group?: string; mode?: string } = {},
): PublicationTarget {
  if (typeof branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch)) {
    throw failure('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes, starting with a letter or digit.');
  }
  const declaredMode = (mode === 'auto' ? undefined : mode) ?? plan.publication?.mode ?? 'auto';
  const rawGroup = group ?? plan.publication?.branchGroups?.[branch] ?? plan.publication?.group ?? 'default';
  if (!['auto', 'public', 'encrypted'].includes(declaredMode)) {
    throw failure('publication_mode_invalid', 'Publication mode must be auto, public, or encrypted.');
  }
  if (typeof rawGroup !== 'string' || !rawGroup) {
    throw failure('group_unknown', 'Publication group must name a key group.');
  }
  if (declaredMode === 'public' && rawGroup !== 'default') {
    throw failure('publication_mode_conflict', 'A restricted publication group requires encrypted publication.');
  }
  const encrypted = declaredMode === 'encrypted' || rawGroup !== 'default';
  if (encrypted && plan.mode !== 'bundle') {
    throw failure('encrypted_publication_unsupported', 'Encrypted publication requires a standard bundled build.');
  }
  return { branch, group: rawGroup, mode: declaredMode, encrypted };
}

/** Build and publish a workspace page directly as a two-layer encrypted release. */
export async function publishEncryptedWorkspacePage(
  workspace: Workspace,
  slug: string,
  {
    context,
    plan,
    session,
    branch,
    group,
    derivation,
    skipPublicShell = false,
    signal,
  }: { context?: PageContext; plan?: BuildPlan; session?: PublishSession; branch?: string; group?: string; derivation?: string | null; skipPublicShell?: boolean; signal?: AbortSignal } = {},
) {
  if (!session) throw failure('encrypted_publish_session_required', `Publishing ${slug} as an encrypted two-layer release requires an open Chronolog session.`);
  const page = context ?? await workspace.pageContext(slug, { signal });
  const selected = plan ?? await pageBuildPlan(workspace, slug, page);
  const target = publicationTarget(selected, { branch, group, mode: 'encrypted' });
  const privacy = await readSessionPrivacyMeta(session);
  return publishEncryptedPlan(workspace, page, selected, { session, target, privacy, skipPublicShell, derivation });
}

/**
 * Attempt an ephemeral in-log page build inside the page's own Chronolog (`os/*` topic with
 * `/pkg/tendril-build`). Returns `null` when the session has no OS topic/builder installed
 * (unless `requireSandbox` is true, in which case it throws) or when the page uses custom
 * non-SDK bundler features.
 */
async function tryInLogSandboxBuild({
  session,
  plan,
  commitFiles = null,
  requireSandbox = false,
}: { session: PublishSession; plan: BuildPlan; commitFiles?: CommitFiles | null; requireSandbox?: boolean }) {
  if (!session || typeof session.branch !== 'function' || typeof session.query !== 'function') {
    if (requireSandbox) throw failure('sandbox_session_required', 'An in-log sandbox build requires an open Chronolog session with an os/* sandbox.');
    return null;
  }
  const hasCustomBundlerOpts = (Array.isArray(plan.publication?.sharedDependencies) && plan.publication.sharedDependencies.length > 0)
    || (plan.publication?.encryptedBlobs && Object.keys(plan.publication.encryptedBlobs).length > 0)
    || (Array.isArray(plan.params?.modules) && plan.params.modules.length > 0)
    || Boolean(plan.params?.workerEntry && plan.publication?.genericWorker !== true);
  if (hasCustomBundlerOpts) {
    if (requireSandbox) throw failure('sandbox_custom_bundler_required', 'This page declares custom bundler options (sharedDependencies/encryptedBlobs/modules/custom worker.mjs) not supported by the in-log Oxc builder.');
    return null;
  }
  const { findOsTopic } = await import('@tendriller/core/tool-discovery');
  const osTopic = await findOsTopic(session as Parameters<typeof findOsTopic>[0]);
  if (!osTopic) {
    if (requireSandbox) throw failure('sandbox_os_missing', 'This page has no os/* Chronolog OS sandbox bound.');
    return null;
  }
  const osEnv = await session.query(osTopic, { query: 'environment' }).catch(() => null) as { packages?: Record<string, unknown> } | null;
  if (!osEnv?.packages?.['tendril-build']) {
    if (requireSandbox) throw failure('sandbox_builder_missing', `Package "tendril-build" is not installed on ${osTopic}.`);
    return null;
  }
  const rootDir = plan.collect?.rootDir ?? plan.pageDir!;
  const copySet = new Set(plan.params?.copy ?? []);
  const BINARY_ASSET_RE = /\.(?:png|webp|jpe?g|gif|ico|wasm|woff2?|ttf|otf|mp3|ogg|mp4|bin|wad)$/iu;
  const shouldStageFile = (relPath: string, bytes: Uint8Array | string): boolean => {
    if (!copySet.has(relPath)) return true;
    if (BINARY_ASSET_RE.test(relPath)) return false;
    if (bytes instanceof Uint8Array && bytes.byteLength > 200 * 1024) return false;
    return true;
  };
  let sourceFiles: Record<string, Uint8Array>;
  if (commitFiles) {
    sourceFiles = Object.fromEntries(
      [...commitFiles.entries()]
        .map(([p, v]): [string, Uint8Array] => [p, v instanceof Uint8Array ? v : v.bytes])
        .filter(([p, b]) => shouldStageFile(p, b)),
    );
  } else {
    const { collectDirectorySourceFiles } = await import('./source-git.ts');
    const { files, fileModes } = await collectDirectorySourceFiles(rootDir);
    sourceFiles = Object.fromEntries(
      Object.entries(files).filter(([p, b]) => fileModes[p] !== '120000' && shouldStageFile(p, b)),
    );
  }
  const { buildPageOnSandbox } = await import('@tendriller/core/sandbox-build');
  let built;
  try {
    built = await buildPageOnSandbox(session as Parameters<typeof buildPageOnSandbox>[0], {
      topic: osTopic,
      pageDir: '/mnt/src',
      outDir: '/mnt/dist',
      preview: true,
      minify: true,
      lint: true,
      sourceFiles,
    });
  } catch (err) {
    const { code } = (err ?? {}) as { code?: string };
    if ((code === 'sandbox_stage_failed' || code === 'sandbox_stage_refused') && !requireSandbox) return null;
    throw err;
  }
  if (!built?.ok) {
    if (!requireSandbox && built?.stage !== 'lint' && typeof built?.rejectionCode === 'string' && /^(?:os|vfs):/u.test(built.rejectionCode)) {
      return null;
    }
    const detail = built?.stage === 'lint'
      ? JSON.stringify(built.lint?.diagnostics ?? built.lint)
      : (built?.stderr || built?.stdout || built?.rejectionCode || 'unknown build error');
    throw failure(built?.stage === 'lint' ? 'sandbox_lint_failed' : 'sandbox_build_failed', `In-log sandbox build failed (${built?.stage ?? 'build'}): ${detail}`);
  }
  return { built, sourceFiles, osTopic };
}

async function publishEncryptedPlan(
  workspace: Workspace,
  page: PageContext,
  plan: BuildPlan,
  {
    session,
    target,
    privacy,
    skipPublicShell,
    derivation,
    sandbox,
    commitFiles,
    built: given,
    first = false,
  }: {
    session?: PublishSession; target: PublicationTarget; privacy: PrivacyMeta; skipPublicShell?: boolean; derivation?: string | null; sandbox?: boolean; commitFiles?: CommitFiles;
    built?: EncryptedBuild;
    /** Among a new log's first writes: nothing of the log is at the host yet, so a checkpoint is made later (`checkpointPublished`). */
    first?: boolean;
  },
): Promise<Published> {
  if (!session || !privacy.privateLog) {
    throw failure('encrypted_publication_unsupported', 'Encrypted publication requires a connected session on a private log.');
  }
  const { branch } = target;
  const group = await resolvePublicationGroup(session, target.group);
  const { paranoid } = privacy;
  let built: EncryptedBuild['parts'] | null = given?.parts ?? null;
  let inLog = given?.inLog ?? false;
  if (!built && sandbox !== false) {
    const sandboxed = await tryInLogSandboxBuild({ session, plan, commitFiles, requireSandbox: sandbox === true });
    if (sandboxed) {
      const { packageEncryptedPlanBuild } = await import('./sandbox-build.ts');
      built = await packageEncryptedPlanBuild(plan as BundlePlan, sandboxed.built, { commitFiles, paranoid, sourceDerivation: derivation });
      inLog = true;
    }
  }
  const { writePageOutput } = await import('./page-config.ts');
  const { publishEncryptedPage } = await importSharedKitModule<typeof PublishKit>(workspace.root, 'publish');
  if (!built) {
    const { buildPortableEncryptedPage } = await import('./sandbox-build.ts');
    built = await buildPortableEncryptedPage({
      workspaceRoot: workspace.root,
      plan: plan as BundlePlan,
      context: page,
      commitFiles: commitFiles instanceof Map
        ? new Map([...commitFiles].map(([p, v]) => [p, v instanceof Uint8Array ? v : v.bytes]))
        : undefined,
      paranoid,
      sourceDerivation: derivation,
    });
  }
  const existingReleases = typeof session.releases === 'function'
    ? await Promise.resolve().then(() => session.releases?.()).catch(() => null) as { main?: { files?: Record<string, unknown> } } | null
    : null;
  const hasPublicShell = privacy.hasPublicShell ?? Boolean(existingReleases?.main?.files?.['shell.mjs']);
  // Confidential branch names stay in the encrypted log. The public shell is always on main.
  const publishPublicShell = !skipPublicShell && (branch === 'main' || !hasPublicShell);
  if (publishPublicShell) await writePageOutput(plan.source.output, built.publicFiles);
  const published = await publishEncryptedPage(page, {
    session,
    publicRoot: publishPublicShell ? pathToFileURL(plan.source.output + '/') : null,
    encryptedFiles: built.encryptedFiles,
    externalBlobs: built.externalBlobs,
    entry: built.entry,
    css: built.css,
    params: built.encryptedParams,
    group,
    branch,
    derivation,
    ...(publishPublicShell && given?.stored ? { stored: await given.stored } : {}),
    runtime: inLog ? 'tendriller-page-build/v3-wasm' : 'tendriller-private-page-build/v1',
  } as Parameters<typeof publishEncryptedPage>[1]).catch(async (error: Error & { code?: string }) => {
    if (error?.code !== 'private_release_group_not_held') throw error;
    const { askToJoinGroup } = await import('./page-groups.ts');
    throw await askToJoinGroup(
      workspace,
      page.page.slug,
      session as PublishSession & Required<Pick<PublishSession, 'extensions'>>,
      group,
      error,
    );
  }) as Published;
  if (!first && !paranoid && typeof session.extensions?.call === 'function') {
    await checkpointPublished(session);
  }
  return {
    ...published,
    build: {
      mode: 'encrypted-two-layer',
      engine: built.receipt.engine,
      inLog,
      authority: built.receipt.authority,
      group,
      branch,
      paranoid,
      publicShellUpdated: publishPublicShell && !published.publicUnchanged,
    },
  };
}

/** A throwaway CAS: a page log's release names no derivation, so its build inputs are kept nowhere. */
async function scratchCas() {
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/log-service');
  return new ContentAddressedStore({ store: new MemoryBytesStore() });
}

export interface PublishFromSourceOptions {
  session?: PublishSession;
  repo: SourceRepo;
  pageDir?: string;
  commitSha?: string;
  commitFiles?: CommitFiles;
  branch?: string;
  group?: string;
  publicationMode?: string;
  skipPublicShell?: boolean;
  signal?: AbortSignal;
}

/**
 * Build pages/<slug> from the commit just pushed (`commitFiles`: its regular files) and publish it
 * naming that build's derivation.
 */
export async function publishFromSource(
  workspace: Workspace,
  slug: string,
  { session, repo, pageDir, commitSha, commitFiles, branch, group, publicationMode, skipPublicShell = false, signal }: PublishFromSourceOptions,
): Promise<Published> {
  const context = await workspace.pageContext(slug, { signal });
  const plan = await pageBuildPlan(workspace, slug, context, pageDir, { files: commitFiles, repo, signal });
  if (plan.composed) commitFiles = plan.composed.files;
  const target = publicationTarget(plan, { branch, group, mode: publicationMode });
  if (plan.mode !== 'external') {
    const privacy = await readSessionPrivacyMeta(session);
    const autoPrivate = usesAutomaticPrivateRelease(plan, target);
    if (target.encrypted || (session && autoPrivate && needsPrivateRelease(plan, target, privacy))) {
      if (!session || !privacy.privateLog) {
        throw failure('encrypted_publication_unsupported', 'Encrypted publication requires a connected session on a private log.');
      }
      const { derivation } = await repo.derivation({ ref: commitSha });
      return publishEncryptedPlan(workspace, context, plan, { session, target, privacy, skipPublicShell, derivation, commitFiles });
    }
    const { usePortableBuild, buildPortablePage } = await import('./sandbox-build.ts');
    if (privacy.privateLog === false && usePortableBuild(plan)) {
      const build = await buildPortablePage({
        workspaceRoot: workspace.root,
        plan: plan as BundlePlan,
        context,
        commitFiles: commitFiles as Map<string, Uint8Array> | undefined,
        signal,
      });
      const { derivation } = await repo.derivation({ ref: commitSha });
      const published = await publishWorkspacePage(workspace, slug, {
        context,
        plan,
        source: plan.source,
        session,
        derivation,
        branch,
        runtime: build.protocol,
        publicationMode,
        group,
        signal,
      });
      if (published.treeRoot !== build.treeRoot) throw failure('publish_tree_mismatch', 'Published tree differs from the Oxc build.');
      return { ...published, build };
    }
    const { pinnedPageBuild, writePageOutput, PAGE_BUILD_PROTOCOL } = await import('./page-derivation.ts');
    // On a page log a release names no derivation: the build is recorded in a scratch store only
    const buildCas = session?.cas ?? await repo.buildCas() ?? await scratchCas();
    const build = await pinnedPageBuild({
      cas: buildCas,
      commitFiles: commitFiles as BuildFiles,
      mode: plan.mode,
      collect: plan.collect ?? { workspaceRoot: workspace.root, pageDir: plan.pageDir },
      params: plan.params,
    });
    // A page log's repo reads only `ref`; the pinned inputs ride along
    const pinned = { ref: commitSha, fn: build.fn, params: build.params, inputs: build.inputs };
    const { derivation } = await repo.derivation(pinned);
    await writePageOutput(plan.source.output, build.files);
    const published = await publishWorkspacePage(workspace, slug, {
      context,
      plan,
      source: plan.source,
      session,
      derivation,
      branch,
      runtime: PAGE_BUILD_PROTOCOL,
      publicationMode,
      group,
      signal,
    });
    if (published.treeRoot !== build.treeRoot) {
      throw failure('publish_tree_mismatch', `The published tree ${published.treeRoot} is not the pinned build's ${build.treeRoot}.`);
    }
    return { ...published, build: { mode: plan.mode, verifiable: true, fn: build.fn } };
  }
  const { derivation } = await repo.derivation({ ref: commitSha });
  await buildExternalPage(workspace, context, plan);
  const published = await publishWorkspacePage(workspace, slug, {
    context,
    plan,
    source: plan.source,
    session,
    derivation,
    branch,
    runtime: `tendril-cli/node-${process.versions.node}`,
    publicationMode,
    group,
    signal,
  });
  return { ...published, build: { mode: 'external', verifiable: false, reason: plan.reason } };
}

export interface PublishFromCommitOptions {
  session?: PublishSession;
  repo: SourceRepo;
  branch?: string;
  ref?: string;
  commitSha?: string;
  group?: string;
  publicationMode?: string;
  skipPublicShell?: boolean;
  signal?: AbortSignal;
}

/**
 * Build and publish an already-pushed commit from the page's self-hosted `source` repository
 * without synthesizing a new commit.
 */
export async function publishFromCommit(
  workspace: Workspace,
  slug: string,
  { session, repo, branch, ref, commitSha, group, publicationMode, skipPublicShell, signal }: PublishFromCommitOptions,
) {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const summary = await repo.summary();
  const targetBranch = branch ?? (ref && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref && !/^[0-9a-f]{40}$/u.test(ref) && !ref.startsWith('refs/') ? ref : summary.defaultBranch || 'main');
  const targetRef = commitSha ?? ref ?? `refs/heads/${targetBranch}`;
  const { commit, files } = await repo.readAllFiles(targetRef);
  const scratchBase = join(workspace.root, '.tendriller');
  await mkdir(scratchBase, { recursive: true });
  const scratch = await mkdtemp(join(scratchBase, `commit-${slug}-`));
  try {
    const commitFiles: CommitFiles = new Map();
    for (const [path, { bytes }] of files) {
      const full = join(scratch, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
      commitFiles.set(path, bytes);
    }
    const published = await publishFromSource(workspace, slug, {
      session,
      repo,
      pageDir: scratch,
      commitSha: commit.sha,
      commitFiles,
      branch: targetBranch,
      group,
      publicationMode,
      skipPublicShell,
      signal,
    });
    return { slug, branch: targetBranch, commitSha: commit.sha, treeSha: commit.treeSha, treeHash: commit.treeHash, ...published };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const timed = async <T>(timings: Record<string, number>, label: string, run: () => T | Promise<T>): Promise<T> => {
  const started = performance.now();
  reportProgress({ step: label });
  try { return await traceSpan(label, run); } finally { timings[label] = Math.round(performance.now() - started); }
};

export interface BuildAndPublishOptions {
  context?: PageContext;
  branch?: string;
  group?: string;
  mode?: string;
  bootstrap?: boolean;
  derivation?: string | null;
  skipPublicShell?: boolean;
  sandbox?: boolean;
  attach?: Attach;
  signal?: AbortSignal;
  timings?: Record<string, number>;
}

export async function buildAndPublishWorkspacePage(
  workspace: Workspace,
  slug: string,
  {
    context,
    branch,
    group,
    mode,
    bootstrap = false,
    derivation,
    skipPublicShell = false,
    sandbox,
    attach,
    signal,
    timings = {},
  }: BuildAndPublishOptions = {},
): Promise<Published> {
  const page = context ?? await workspace.pageContext(slug, { signal });
  const plan = await pageBuildPlan(workspace, slug, page);
  return publishBuildPlan(workspace, slug, page, plan, { branch, group, mode, bootstrap, derivation, skipPublicShell, sandbox, attach, signal, timings });
}

/**
 * Hands in a new version of a verified page's app, for an owner to let in on the page (docs/VERIFIED_PAGES.md "New versions"). Nothing is published by that.
 */
export async function handInWorkspacePage(
  workspace: Workspace,
  slug: string,
  { context, attach, signal }: { context?: PageContext; attach?: Attach; signal?: AbortSignal } = {},
) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  const plan = await pageBuildPlan(workspace, slug, page);
  const verified = 'verified' in plan ? plan.verified : null;
  if (!verified) throw failure('verified_invalid', `pages/${slug} is no verified page, so there is no app to hand in. Publish it with \`tendril page publish ${slug}\`.`);
  const { withSession } = await import('./session.ts');
  const kit = await importSharedKitModule<typeof VerifiedOwnerKit>(workspace.root, 'helpers/verified-owner');
  return withSession((options: { signal?: AbortSignal }) => (attach ?? ((ref, o) => attachOrOpenPageSession(workspace, ref, page, o)))(slug, options), async ({ session }) => {
    const is = await handInVerifiedApp(session, plan.source.directory, verified, kit);
    return { ...is, next: is.handedIn ? `An owner lets it in on the page. Tell them its number, ${is.number}, and that of its words, ${is.words}, in another way than on the page, so that they can compare.` : 'The page has this version already, or it waits for an owner.' };
  }, { signal });
}

function usesAutomaticPrivateRelease(plan: BuildPlan, target: PublicationTarget): boolean {
  // The generic encrypted shell cannot replace a custom Worker with app-specific extensions.
  return plan.mode === 'bundle' && target.mode === 'auto' &&
    (!plan.params.workerEntry || plan.publication.genericWorker === true);
}

async function publishBuildPlan(
  workspace: Workspace,
  slug: string,
  page: PageContext,
  plan: BuildPlan,
  {
    branch,
    group,
    mode,
    bootstrap = false,
    derivation,
    skipPublicShell,
    sandbox,
    attach,
    signal,
    timings,
    built: preparedBuild,
    encryptedBuild,
    hasLog = false,
  }: BuildAndPublishOptions & { timings: Record<string, number>; built?: PreparedBuild; encryptedBuild?: EncryptedBuild; hasLog?: boolean },
): Promise<Published> {
  const target = publicationTarget(plan, { branch, group, mode });
  // An agent that made the page's log recorded that; the host is asked about any other page
  const madeHere = async () => typeof page.readPrivate === 'function'
    && (await page.readPrivate('initialized.json', true).catch(() => null) as { creator?: unknown } | null)?.creator === 'agent';
  const probeLogId = async (): Promise<unknown> => hasLog || await madeHere() || (typeof page.host?.request === 'function'
    ? ((await traceSpan('publish:log-probe', () => page.host.request('/log/page', { signal }))) as { logId?: unknown } | null)?.logId ?? null
    : null);
  const publishStandard = async (
    session?: PublishSession,
    overrides: { branch?: string; group?: string; mode?: string; forceRebuild?: boolean } = {},
  ): Promise<Published> => {
    const outBranch = overrides.branch ?? branch;
    const outGroup = overrides.group ?? group;
    const outMode = overrides.mode ?? mode;
    if (preparedBuild && !overrides.forceRebuild) {
      const { writePageOutput } = await import('./page-derivation.ts');
      await writePageOutput(plan.source.output, preparedBuild.files);
      if (session && preparedBuild.publish) {
        return timed(timings, 'publish', () => traceSpan('publish:page', () => preparedBuild.publish!(session, outBranch)));
      }
    } else if (session && sandbox !== false && plan.mode === 'bundle' && (sandbox === true || (await import('./sandbox-build.ts')).usePortableBuild(plan))) {
      const sandboxed = await timed(timings, 'build:in-log', () => tryInLogSandboxBuild({ session, plan, requireSandbox: sandbox === true }));
      if (sandboxed) {
        const { BOOT_HINTS_FILE, pageBootHints, writePageOutput } = await import('./page-config.ts');
        const { interpolateHtml } = await import('@tendriller/core/sandbox-build');
        const outMap = new Map<string, Uint8Array>(
          (sandboxed.built.entries ?? []).map((e: { path: string; bytes: Uint8Array }) => [e.path, e.bytes]),
        );
        if (outMap.has('index.html') && plan.params?.html) {
          const rawHtml = new TextDecoder().decode(outMap.get('index.html'));
          const filled = interpolateHtml(rawHtml, plan.params.html.params ?? {}, plan.params.html.pageName ?? '');
          outMap.set('index.html', Buffer.from(filled, 'utf8'));
        }
        for (const relPath of plan.params?.copy ?? []) {
          if (outMap.has(relPath)) continue;
          const abs = existsSync(join(plan.pageDir, relPath)) ? join(plan.pageDir, relPath) : join(plan.source.directory, relPath);
          if (existsSync(abs)) outMap.set(relPath, await readFile(abs));
        }
        const extFile = resolveEntryFile(plan.source.directory, 'worker-extensions');
        if (extFile && !outMap.has(extFile)) {
          outMap.set(extFile, await readFile(join(plan.source.directory, extFile)));
        }
        const domainFile = outMap.has('domain.ts') ? 'domain.ts' : outMap.has('domain.mjs') ? 'domain.mjs' : null;
        const outExtFile = outMap.has('worker-extensions.ts') ? 'worker-extensions.ts' : outMap.has('worker-extensions.mjs') ? 'worker-extensions.mjs' : null;
        if (!plan.params?.workerEntry && domainFile) {
          const workerOpts = plan.params?.worker && typeof plan.params.worker === 'object' ? plan.params.worker : null;
          const extraLines = workerOpts
            ? Object.entries(workerOpts).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join('')
            : '';
          const workerSrc = `import { servePageWorker } from '/_tendril/sdk/kit-page-worker.mjs';\nimport * as domain from './${domainFile}';\n${outExtFile ? `import registerExtensions from './${outExtFile}';\n` : ''}servePageWorker({\n  definition: domain.definition,\n  imports: domain.imports,\n  topics: domain.topics,\n  groups: domain.groups,\n  observations: domain.observations ?? null,\n${extraLines}${outExtFile ? '  extensions: registerExtensions,\n' : ''}});\n`;
          outMap.set('worker.mjs', Buffer.from(workerSrc, 'utf8'));
        } else if (!outMap.has('worker.mjs') && !plan.params?.workerEntry) {
          const workerOpts = plan.params?.worker && typeof plan.params.worker === 'object' ? plan.params.worker : null;
          outMap.set('worker.mjs', Buffer.from(`import { servePageWorker } from '/_tendril/sdk/kit-page-worker.mjs';\nservePageWorker(${workerOpts ? JSON.stringify(workerOpts) : ''});\n`, 'utf8'));
        }
        if (!outMap.has('configuration.json') && plan.params?.configuration) {
          const sorted = Object.fromEntries(Object.entries(plan.params.configuration).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
          outMap.set('configuration.json', Buffer.from(JSON.stringify(sorted, null, 2) + '\n'));
        }
        if (!outMap.has(BOOT_HINTS_FILE)) {
          const entryFile = (plan.params?.entry ?? 'page.mjs').replace(/\.(?:tsx?|jsx)$/u, '.mjs');
          outMap.set(BOOT_HINTS_FILE, Buffer.from(JSON.stringify(pageBootHints([entryFile]), null, 2) + '\n'));
        }
        await writePageOutput(plan.source.output, outMap);
      } else {
        await timed(timings, 'build', () => buildWorkspacePage(workspace, slug, {
          context: page, plan, branch: outBranch ?? target.branch, group: outGroup ?? target.group, mode: 'public', sandbox, signal,
        }));
      }
    } else {
      await timed(timings, 'build', () => buildWorkspacePage(workspace, slug, {
        context: page, plan, branch: outBranch ?? target.branch, group: outGroup ?? target.group, mode: 'public', sandbox, signal,
      }));
    }
    return timed(timings, 'publish', () => publishWorkspacePage(workspace, slug, {
      context: page, plan, source: plan.source, session, branch: outBranch, group: outGroup, publicationMode: outMode, signal,
    }));
  };
  if (bootstrap) {
    if (!attach && await probeLogId()) {
      throw failure('bootstrap_not_needed', `pages/${slug} already has a page log. Run \`tendril page publish ${slug}\` without \`--bootstrap\` to publish its configured release.`);
    }
    const published = await publishStandard(undefined, { group: 'default', mode: 'public', forceRebuild: true });
    return {
      ...published,
      bootstrap: true,
      next: `Open ${page.page.pageUrl || slug} in the owner’s browser to create the page log and keys, then run \`tendril page publish ${slug}\` to switch to the encrypted release.`,
    };
  }
  if (plan.mode === 'external' && plan.verified) {
    const { verified } = plan;
    if (!attach && !await probeLogId()) return publishStandard();
    const { withSession } = await import('./session.ts');
    const kit = await importSharedKitModule<typeof VerifiedOwnerKit>(workspace.root, 'helpers/verified-owner');
    return withSession(
      (options?: { signal?: AbortSignal }) => (attach ?? ((ref, o) => attachOrOpenPageSession(workspace, ref, page, o)))(slug, options),
      async ({ session }) => {
        // The app first: a page that is there before it would have nothing to show
        const { released } = await timed(timings, 'release', () => releaseVerifiedApp(session as PublishSession, plan.source.directory, verified, kit));
        return { ...await publishStandard(session as PublishSession), released };
      },
      { signal },
    );
  }
  const automatic = usesAutomaticPrivateRelease(plan, target);
  const standard = !target.encrypted && !automatic;
  if (!target.encrypted) {
    if (standard && !attach) return publishStandard();
    // A browser-first page has no log yet. Publish its initial bootstrap as before.
    if (!attach && !await probeLogId()) return publishStandard();
  } else if (!attach && typeof page.host?.request === 'function') {
    if (!await probeLogId()) {
      throw Object.assign(failure(
        'browser_first_awaiting_owner',
        `pages/${slug} has no log yet (browser-first), so an encrypted release cannot be sealed yet. Run \`tendril page publish ${slug} --bootstrap\` to serve the initial owner-setup UI, open the page in the owner’s browser, then run \`tendril page publish ${slug}\` to publish the encrypted release.`,
        1,
      ), { awaitingOwnerInit: true });
    }
  }
  const { withSession } = await import('./session.ts');
  const attachOwner: Attach = attach ?? ((ref, options) => traceSpan('session:attach', () => attachOrOpenPageSession(workspace, ref, page, options)));
  return withSession((options?: { signal?: AbortSignal }) => attachOwner(slug, options), async ({ session }) => {
    const pubSession = session as PublishSession;
    const privacy = standard ? null : await readSessionPrivacyMeta(pubSession);
    const ownDir = plan.ownDir ?? plan.source?.directory;
    if (ownDir && existsSync(ownDir)) {
      await traceSpan('source:seed', () => seedInitialSourceRepo(pubSession, ownDir)).catch(() => {});
    }
    if (standard || !needsPrivateRelease(plan, target, privacy!)) {
      const result = await publishStandard(pubSession);
      await traceSpan('checkpoint', () => checkpointSessionIfDue(pubSession)).catch(() => {});
      return result;
    }
    return timed(timings, 'publish', () => publishEncryptedPlan(workspace, page, plan, {
      session: pubSession, target, privacy: privacy!, skipPublicShell, derivation, sandbox, ...(encryptedBuild ? { built: encryptedBuild } : {}),
    }));
  }, { signal });
}

/** The creation settings in `genesis` that the open page does not have, as `name value`; null when no agent program here answers for it. */
async function otherSettings(
  workspace: Workspace,
  slug: string,
  genesis: GenesisOptions,
  { signal, attach, waitMs = 120_000 }: { signal?: AbortSignal; attach?: AttachPage; waitMs?: number } = {},
): Promise<string[] | null> {
  const wanted = (['access', 'ownerGrant', 'paranoid'] as const).filter(name => genesis[name] !== undefined && genesis[name] !== null);
  if (!wanted.length) return [];
  attach ??= async (ref, options) => (await import('./agent.ts')).attachPage(workspace, ref, options) as Promise<OwnedSession>;
  const deadline = Date.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    let owned: OwnedSession;
    try { owned = await attach(slug, { signal, autoStart: false }); }
    catch {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) return null;
      await new Promise(resolveWait => setTimeout(resolveWait, 300));
      continue;
    }
    try {
      const current = await owned.session.extensions!.call('admission.state', []) as Record<string, unknown>;
      return wanted.filter(name => current[name] !== genesis[name]).map(name => `${name} is ${current[name]}`);
    } finally { await owned.detach(); }
  }
}

/**
 * `page init` again on a page the agent program already holds open.
 */
export async function alreadyInitialized(
  workspace: Workspace,
  slug: string,
  genesis: GenesisOptions,
  error: NodeJS.ErrnoException,
  options: { signal?: AbortSignal; attach?: AttachPage; waitMs?: number } = {},
) {
  if (error?.code !== 'BYTES_STORE_IN_USE') throw error;
  const marker = await (await workspace.pageContext(slug)).readPrivate('initialized.json', true).catch(() => null) as { creator?: string } | null;
  if (!marker) throw error;
  const other = await otherSettings(workspace, slug, genesis, options);
  if (other === null) throw error;
  if (other.length) {
    throw Object.assign(Error(`pages/${slug} is initialized with other settings (${other.join(', ')}) and open in tendril agent run, so nothing was changed. Change its settings there: tendril page access ${slug} <level>, tendril page paranoid ${slug} on|off, tendril page owner-grant ${slug} <role>.`), { code: 'page_already_initialized' });
  }
  return { creator: marker.creator, initialized: true, resumed: true };
}

type ConfirmHeard = (options: { shown: boolean }) => Promise<void>;

/**
 * Initialize a page and publish it. A private page of the standard build shows as soon as the host
 * has its log: its first release is among the log's first writes. Others are published once `confirm` is through.
 */
export async function initializeAndPublishWorkspacePage(
  workspace: Workspace,
  slug: string,
  {
    context,
    genesis = {},
    signal,
    resume = false,
    publish = true,
    timings = {},
    confirm = null,
    builder,
  }: { context?: PageContext; genesis?: GenesisOptions; signal?: AbortSignal; resume?: boolean; publish?: boolean; timings?: Record<string, number>;
    /**
     * Runs once the page has a log. `shown`: whether its first release went to the host with that log,
     * so that people can open the page already. Of a promise of it nothing is at the host before that is kept.
     */
    confirm?: ConfirmHeard | null | Promise<ConfirmHeard | null>;
    /** Builds the first release (`warmPageBuilder`). Whoever made it closes it. */
    builder?: Promise<PageBuilder | null> } = {},
) {
  const hearing = Promise.resolve(confirm);
  hearing.catch(() => {}); // `ready` hears of it
  const page = context ?? await workspace.pageContext(slug, { signal });
  let preparation: Promise<{ plan: BuildPlan; built?: PreparedBuild }> | undefined;
  let published: Published | undefined;
  let withoutCheckpoint = false;
  let encryptedBuild: Promise<EncryptedBuild | null> | undefined;
  const paranoid = genesis?.paranoid === true;
  const publication: SetupPublication | undefined = publish ? {
    prepare() {
      preparation ??= (async () => {
        const plan = await pageBuildPlan(workspace, slug, page);
        const target = publicationTarget(plan, {});
        const { usePortableBuild } = await import('./sandbox-build.ts');
        if (plan.mode !== 'bundle' || target.encrypted || usesAutomaticPrivateRelease(plan, target) || usePortableBuild(plan)) {
          return { plan };
        }
        // Keep the built files in memory until setup has succeeded.
        const { buildPageFiles } = await import('./page-derivation.ts');
        const built = await timed(timings, 'build', () => traceSpan('build:directory', () => buildPageFiles({
          ...plan.collect, mode: plan.mode, params: plan.params,
        })));
        if (!resolveEntryPath(plan.source.directory, 'publish')) {
          const kit = await importSharedKitModule<typeof PublishKit>(workspace.root, 'publish');
          if (kit.preparePagePublisher) {
            return { plan, built: { ...built, publish: await kit.preparePagePublisher(page, built.files) as PreparedBuild['publish'] } };
          }
        }
        return { plan, built };
      })();
      void preparation.catch(() => {});
    },
    async publish(session: PublishSession) {
      if (await hearing) return;
      await publishPrepared(async () => ({ session, detach: async () => {} }));
    },
    // Built while the setup waits for the host. The OS of a page being made can't build its first release: nothing of it is at the host yet
    prepareBegin() {
      publication!.prepare();
      encryptedBuild ??= preparation!.then(async ({ plan }) => {
        const target = publicationTarget(plan, {});
        if (plan.mode !== 'bundle' || (!target.encrypted && !usesAutomaticPrivateRelease(plan, target))) return null;
        const { buildPortableEncryptedPage } = await import('./sandbox-build.ts'), wasm = await builder;
        return { parts: await traceSpan('build:private', () => buildPortableEncryptedPage({ workspaceRoot: workspace.root, plan, context: page, paranoid, ...(wasm ? { wasm } : {}) })), inLog: false };
      });
      encryptedBuild.catch(() => {}); // `begin` hears of it
    },
    // Where a part fails here, the publication after this does it, and says why: it leaves what is in the log
    async begin(session: PublishSession) {
      publication!.prepareBegin();
      const { plan } = await preparation!, building = encryptedBuild;
      const target = publicationTarget(plan, {}), built = await building;
      if (!built) return;
      const ownDir = plan.ownDir ?? plan.source?.directory;
      if (ownDir && existsSync(ownDir)) await traceSpan('source:seed', () => seedInitialSourceRepo(session, ownDir));
      const privacy = await readSessionPrivacyMeta(session);
      if (!needsPrivateRelease(plan, target, privacy) || privacy.paranoid !== paranoid) { encryptedBuild = undefined; return; }
      // The shell's files go to the host meanwhile: nothing names them before the log is there
      const { storePageFiles } = await importSharedKitModule<typeof PublishKit>(workspace.root, 'publish');
      const stored = storePageFiles(page, built.parts.publicFiles).catch(() => null);
      const ready = { ...built, stored };
      encryptedBuild = Promise.resolve(ready);
      published = await traceSpan('publish:first', () => publishEncryptedPlan(workspace, page, plan, {
        session, target, privacy, sandbox: false, first: true, built: ready,
      }));
      withoutCheckpoint = true;
    },
  } : undefined;
  async function publishPrepared(attach?: Attach, { bootstrap = false } = {}) {
    if (!preparation) {
      published = await buildAndPublishWorkspacePage(workspace, slug, { context: page, attach, bootstrap, signal, timings });
      return;
    }
    const { plan, built } = await preparation;
    const first = await encryptedBuild?.catch(() => null);
    published = await publishBuildPlan(workspace, slug, page, plan, { attach, bootstrap, signal, timings, built, ...(first ? { encryptedBuild: first, hasLog: true } : {}) });
  }
  try {
    const initialized = await timed(timings, 'init', () => initializeWorkspacePage(workspace, slug, { context: page, genesis, signal, resume, publication, ready: () => hearing })
      .catch(error => alreadyInitialized(workspace, slug, genesis, error as NodeJS.ErrnoException, { signal })));
    const heard = await hearing, shown = published !== undefined;
    if (heard) await timed(timings, 'confirm', () => heard({ shown }));
    if (withoutCheckpoint) {
      const { withSession } = await import('./session.ts');
      await traceSpan('publish:checkpoint', () => withSession((options: { signal?: AbortSignal }) => attachOrOpenPageSession(workspace, slug, page, options),
        async ({ session }) => { await checkpointPublished(session as PublishSession); }, { signal })).catch(() => { signal?.throwIfAborted(); });
    }
    if (publish && !shown) {
      await publishPrepared(undefined, { bootstrap: Boolean(genesis?.browserFirst && !(initialized as { dataInitialized?: unknown }).dataInitialized) });
    }
    return { initialized, published };
  } finally {
    await preparation?.catch(() => {});
  }
}

// Private records of a session page's creation: started and never finished means that a retry goes on with it
const CREATION_STARTED = 'creation-started.json';
const CREATION_FINISHED = 'creation-finished.json';

export interface CreatePageFromTemplateOptions {
  template?: string;
  preset?: string;
  slug?: string;
  params?: Record<string, unknown>;
  session?: NewSession;
  name?: string;
  icon?: string;
  themeColor?: string;
  subdomain?: string;
  agentHandle?: string;
  agentBio?: string;
  publishOnly?: boolean;
  repoRoot?: string;
  genesis?: GenesisOptions;
  publish?: boolean;
  signal?: AbortSignal;
  listen?: ((page: ListenPage, options: { publishOnly: boolean }) => Promise<Listening>) | null;
  confirm?: ((page: ListenPage, listening: Listening, options: { shown: boolean }) => Promise<Listening>) | null;
}

export interface CreatePageFromTemplateResult {
  slug: string;
  id: string;
  page_url: string | null | undefined;
  template: string;
  session?: InstanceSession;
  open_url?: string;
  bare_url?: string;
  resumed?: boolean;
  params?: Record<string, unknown>;
  listening?: Listening;
  next?: string;
  [key: string]: unknown;
}

/**
 * Create a page from a template in one call: host page, instance record, genesis, build and signed publication.
 */
export async function createPageFromTemplate(workspace: Workspace, options: CreatePageFromTemplateOptions = {}): Promise<CreatePageFromTemplateResult> {
  let builder: Promise<PageBuilder> | undefined, ended = false;
  try {
    return await createFromTemplate(workspace, options, async () => {
      if (ended) throw Error('The page was not made.');
      return builder ??= import('./sandbox-build.ts').then(({ warmPageBuilder }) => warmPageBuilder(workspace.root));
    });
  } finally {
    ended = true;
    await builder?.then(started => started.close()).catch(() => {});
  }
}

async function createFromTemplate(
  workspace: Workspace,
  {
    template: name,
    preset,
    slug,
    params: raw = {},
    session,
    name: pageName,
    icon,
    themeColor,
    subdomain,
    agentHandle: pageAgentHandle,
    agentBio: pageAgentBio,
    publishOnly = false,
    repoRoot: givenRepoRoot,
    genesis = {},
    publish = true,
    listen = null,
    confirm = null,
    signal,
  }: CreatePageFromTemplateOptions,
  startBuilder: () => Promise<PageBuilder>,
): Promise<CreatePageFromTemplateResult> {
  if (name === 'home') throw Object.assign(new Error('Home requires an account reservation. Run `tendril home init` for the owner setup link.'), { code: 'home_setup_required', exit: 64 });
  const timings: Record<string, number> = {};
  const started = performance.now();
  const effectiveRepo = givenRepoRoot ?? session?.repo ?? detectRepoRoot();
  let resumedParams: Record<string, unknown> | null = null;
  const template = await loadTemplate(workspace.root, name, { repoRoot: effectiveRepo, preset });
  if (genesis.access === undefined && !genesis.browserFirst && template.manifest.access) genesis = { ...genesis, access: template.manifest.access };
  if (session) {
    const existing = await findSessionInstance(workspace.root, session.id);
    if (existing) {
      const page = await workspace.page(existing.slug).catch(() => null);
      const unfinished = page && await workspace.pageContext(existing.slug, { signal }).then(async at =>
        Boolean(await at.readPrivate?.(CREATION_STARTED, true)) && !await at.readPrivate?.(CREATION_FINISHED, true));
      if (unfinished && (!slug || slug === existing.slug)) { slug = existing.slug; resumedParams = existing.params ?? null; }
      else if (page && (!slug || slug === existing.slug)) {
        const bareUrl = bareUrlForPage(page);
        return {
          slug: existing.slug,
          id: page.id,
          page_url: page.page_url,
          ...(page.open_url ? { open_url: page.open_url } : {}),
          ...(bareUrl ? { bare_url: bareUrl } : {}),
          template: existing.template,
          session: existing.session,
          resumed: true,
        };
      }
    }
  }
  let params = resolveParams(template, raw);
  let sessionRecord: InstanceSession | undefined;
  if (session) {
    const identity = sessionIdentity({ id: session.id, title: typeof raw.title === 'string' && raw.title ? raw.title : session.title, repo: session.repo ?? session.cwd });
    slug ??= identity.slug;
    if (Object.hasOwn(template.manifest.params, 'title') && !raw.title) params = { ...params, title: identity.title };
    if (resumedParams) params = resumedParams;
    sessionRecord = {
      id: session.id,
      ...(session.host ? { host: session.host } : {}),
      ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(session.repo ? { repo: session.repo } : {}),
      startedAt: (session.startedAt ?? new Date()).toISOString(),
    };
  }
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(slug)) {
    throw failure('invalid_slug', 'Use a page slug of lowercase letters, digits and dashes (max 48), or pass --agent-session.');
  }
  const folder = join(workspace.root, 'pages', slug);
  const prior = await readInstance(workspace.root, slug);
  if (prior && prior.template !== template.name) throw failure('page_instance_mismatch', `pages/${slug} is an instance of ${prior.template}, not ${template.name}.`);
  if (!prior) {
    const present = await readdir(folder).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
    if (present.length) throw failure('page_folder_not_empty', `pages/${slug}/ already holds page source; choose another slug or continue that page.`);
  }
  const title = pageName ?? (template.manifest.page.name ? fillPattern(template.manifest.page.name, params) : '') ?? '';
  const hasAgentModule = resolveEntryFile(template.codeDirectory, 'agent') !== null
    || resolveEntryFile(template.codeDirectory, 'domain') !== null
    || existsSync(join(template.codeDirectory, 'verified', 'app.release'));
  const grantRole = (publishOnly || !hasAgentModule) ? 'operator' : undefined;
  // The host takes a while to make the page: what builds its first release (`prepareBegin`) starts meanwhile,
  // once the request is on its way, since it keeps this process busy
  const codeOf = (entry: string) => resolveEntryPath(template.codeDirectory, entry);
  let builder: Promise<PageBuilder | null> | undefined;
  const builds = publish && !genesis.browserFirst && (genesis.access ?? 'private') === 'private' && codeOf('domain') && !codeOf('setup') && !codeOf('build') && !codeOf('publish');
  const onRequested = () => { builder = new Promise<void>(resolve => { setTimeout(resolve, 50); }).then(startBuilder).catch(() => null); };
  const page = await timed(timings, 'create', () => workspace.createPage(slug, {
    name: (title || template.manifest.title).slice(0, 200),
    ...(grantRole ? { role: grantRole } : {}),
    ...(subdomain ? { subdomain } : {}),
    ...((icon ?? template.manifest.page.icon ?? template.manifest.icon) ? { icon: icon ?? template.manifest.page.icon ?? template.manifest.icon } : {}),
    ...((themeColor ?? template.manifest.page.themeColor) ? { theme_color: themeColor ?? template.manifest.page.themeColor } : {}),
    ...(pageAgentHandle !== undefined ? { agent_handle: pageAgentHandle } : {}),
    ...(pageAgentBio !== undefined ? { agent_bio: pageAgentBio } : {}),
  }, { signal, ...(builds ? { onRequested } : {}) }));
  const instance: PageInstance = prior ?? {
    format: INSTANCE_FORMAT,
    template: template.name,
    templateVersion: template.version,
    templateDigest: template.digest,
    runtime: await workspaceRuntime(workspace.root),
    ...(template.repoRoot ? { templateRepo: template.repoRoot } : {}),
    params,
    ...(sessionRecord ? { session: sessionRecord } : {}),
    createdAt: new Date().toISOString(),
  };
  const context = await workspace.pageContext(slug, { signal });
  if (session && !prior) await context.savePrivate?.(CREATION_STARTED, { template: template.name });
  await mkdir(folder, { recursive: true });
  if (!prior) await writeJson(instancePath(workspace.root, slug), instance);
  const bareUrl = bareUrlForPage(page);
  const result = {
    slug,
    id: page.id,
    page_url: page.page_url,
    ...(page.open_url ? { open_url: page.open_url } : {}),
    ...(bareUrl ? { bare_url: bareUrl } : {}),
    template: template.name,
    templateVersion: instance.templateVersion,
    params: instance.params,
    ...(instance.session ? { session: instance.session } : {}),
  };
  let listening = null as Listening | null;
  // The page is made on this device meanwhile. Nothing of its log goes to the host before this agent is known to listen
  const listens = listen ? timed(timings, 'listen', () => listen({ ...page, slug }, { publishOnly: Boolean(grantRole) })) : null;
  const heard = async (at: { shown: boolean }): Promise<void> => { if (listening && confirm) listening = await confirm({ ...page, slug }, listening, at); };
  const hearing = (async () => {
    listening = await listens;
    return confirm && listening?.state === 'open' && !genesis.browserFirst ? heard : null;
  })();
  const { initialized, published } = await initializeAndPublishWorkspacePage(workspace, slug, { context, genesis, signal, resume: true, publish, timings, confirm: hearing, ...(builder ? { builder } : {}) });
  if (!await hearing) await heard({ shown: published !== undefined });
  if (session) await context.savePrivate?.(CREATION_FINISHED, { template: template.name });
  const effectiveAccess = ((initialized as { access?: TemplateAccess }).access ?? genesis?.access);
  const publicAccess = isPublicAccess(effectiveAccess);
  const accessField = publicAccess ? { access: effectiveAccess } : {};
  const heardBy = listening ? { listening } : {};
  const first = listening?.next ? `${listening.next} ` : '';
  if (!publish) {
    return {
      ...result,
      ...accessField,
      ...heardBy,
      creator: (initialized as { creator?: unknown }).creator,
      timings: { ...timings, total: Math.round(performance.now() - started) },
      next: `tendril page publish ${slug}`,
    };
  }
  timings.total = Math.round(performance.now() - started);
  const declared = await readPreparedConversationDeclaration(workspace.paths?.pages, { id: page.id, initialized: true });
  await recordConversationDeclaration(workspace.root, slug, { pageId: page.id, declared }).catch(() => {});
  const conversationDelivery = await readConversationReport(workspace.root, slug, { pageId: page.id, declared });
  const sent = published!;
  return {
    ...result,
    ...accessField,
    creator: (initialized as { creator?: unknown }).creator,
    publicationId: sent.publicationId ?? sent.publicPublicationId,
    version: sent.version ?? sent.publicVersion,
    timings,
    ...heardBy,
    conversationDelivery,
    next: first + (publicAccess
      ? `${publicUrlGuidance({ access: effectiveAccess, bareUrl, hasOpenUrl: Boolean(page.open_url) })} Keep tendril agent run running: it admits the owner's browser and serves this page; it picks up the new page by itself.`
      : `Give the person ${page.open_url ? 'open_url (the owner-only first-open link; it lands on keyed page_url, the private address to bookmark)' : 'page_url (the keyed link for this private page)'} now. Keep tendril agent run running: it admits their browser and serves this page; it picks up the new page by itself.`),
  };
}

/**
 * Bring instances up to date with their templates.
 */
export async function syncTemplateInstances(
  workspace: Workspace,
  {
    slug,
    template: only,
    force = false,
    stdModules = false,
    attach,
    dryRun = false,
    signal,
  }: { slug?: string; template?: string; force?: boolean; stdModules?: boolean; attach?: Attach; dryRun?: boolean; signal?: AbortSignal } = {},
) {
  const instances = (await listInstances(workspace.root)).filter(item => (!slug || item.slug === slug) && (!only || item.template === only));
  if (slug && !instances.length) throw failure('page_instance_unknown', `pages/${slug} is not a template instance.`);
  const results: Record<string, unknown>[] = [];
  const runtime = await workspaceRuntime(workspace.root);
  for (const instance of instances) {
    const template = await loadTemplate(workspace.root, instance.template, { repoRoot: instance.templateRepo ?? instance.session?.repo ?? undefined });
    const outdated = instanceOutdated(instance, template, runtime);
    const entry = { slug: instance.slug, template: template.name, from: instance.templateVersion, to: template.version, outdated };
    if ((!outdated && !force && !stdModules) || dryRun) { results.push({ ...entry, action: outdated || stdModules ? 'would-sync' : 'current' }); continue; }
    if (!existsSync(join(workspace.paths.pages, (await workspace.page(instance.slug)).id, 'initialized.json'))) {
      results.push({ ...entry, action: 'skipped', reason: 'not_initialized' });
      continue;
    }
    const pageGroups = await import('./page-groups.ts');
    const declared = await pageGroups.pageGroupDeclarations(workspace.root, instance.slug);
    const reducers = attach ? await syncReducers(instance.slug, template, { attach, declared, stdModules, signal }) : { action: 'skipped', reason: 'agent_program_required' };
    const groups = attach && Object.keys(declared.groups).length
      ? (await pageGroups.pageGroupsCommand(workspace, instance.slug, { attach: attach as Parameters<typeof pageGroupsCommand>[2]['attach'], declared, signal })).groups
      : [];
    const published = await buildAndPublishWorkspacePage(workspace, instance.slug, { attach, signal });
    await writeJson(instancePath(workspace.root, instance.slug), {
      ...instance,
      slug: undefined,
      templateVersion: template.version,
      templateDigest: template.digest,
      runtime,
      syncedAt: new Date().toISOString(),
    });
    results.push({
      ...entry,
      action: 'synced',
      reducers,
      ...(groups.length ? { groups } : {}),
      publicationId: published.publicationId ?? published.publicPublicationId,
      version: published.version ?? published.publicVersion,
    });
  }
  return { instances: results };
}

/**
 * Bind every template topic whose module or imports differ from what the page's log binds now.
 */
async function syncReducers(
  slug: string,
  template: Template,
  { attach, declared, stdModules = false, signal }: { attach: Attach; declared: Awaited<ReturnType<typeof pageGroupDeclarations>>; stdModules?: boolean; signal?: AbortSignal },
) {
  ensureKitPackageResolution(dirname(dirname(template.codeDirectory)));
  const domainPath = resolveEntryPath(template.codeDirectory, 'domain') ?? join(template.codeDirectory, 'domain.mjs');
  const domain = await import(pathToFileURL(domainPath).href) as DomainModule;
  const imports = Object.fromEntries(Object.entries(domain.imports ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const { ContentAddressedStore, MemoryBytesStore, seedStandardModules } = await import('@chronolog/peer-session/log-service');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const standard = await seedStandardModules(cas) as Record<string, string>;
  const local: Record<string, string> = {};
  for (const [specifier, source] of Object.entries(imports)) {
    local[specifier] = `cas:sha256-${await cas.put(new TextEncoder().encode(source), [], 'public')}`;
  }
  const owned = await attach(slug, { signal });
  try {
    const bindings = await logBindings(owned.session);
    const live = liveReducerState(bindings);
    const declarations = Object.entries(declared.defaultTopics ?? domain.topics ?? {}) as [string, { module: string | null; export?: string; config?: unknown }][];
    const reserved = new Set(declarations.filter(([, b]) => b.module === null).map(([name]) => name));
    const declaredTopics = Object.fromEntries(
      declarations
        .filter(([topic]) => !topic.startsWith('$') && !reserved.has(topic))
        .map(([topic, b]) => [topic, {
          module: b.module!,
          ...(b.config === undefined ? {} : { config: b.config }),
          ...(b.export && b.export !== 'default' ? { export: b.export } : {}),
        }]),
    );
    const changedImports = Object.keys(local).filter(specifier => live.imports[specifier] !== local[specifier]).sort();
    const sameTopic = (a: { module?: string; export?: string } | undefined, b: { module?: string; export?: string } | undefined) =>
      a?.module === b?.module && (a?.export ?? 'default') === (b?.export ?? 'default');
    const changedTopics = Object.keys(declaredTopics).filter(topic => changedImports.length > 0 || !sameTopic(live.topics[topic], declaredTopics[topic])).sort();
    const staleStandard = stdModules
      ? Object.keys(standard).filter(specifier => specifier in live.imports && live.imports[specifier] !== standard[specifier]).sort()
      : [];
    const extra = staleStandard.length ? { standardModules: staleStandard } : {};
    const topics: Record<string, LogBinding> = staleStandard.length
      ? { ...live.topics, ...declaredTopics }
      : Object.fromEntries(changedTopics.flatMap(topic => {
        const binding = declaredTopics[topic];
        return binding ? [[topic, binding]] : [];
      }));
    for (const name of reserved) delete topics[name];
    if (!Object.keys(topics).length) return { action: 'current', ...extra };
    for (const specifier of changedImports) {
      const source = imports[specifier];
      if (source === undefined) continue;
      const checked = await checkReducerModule({ specifier, source });
      if (checked.ok === false) {
        throw failure('reducer_dry_run_failed', `Template ${template.name} reducer ${specifier} failed its dry run: ${checked.error}. Nothing was published.`, 1);
      }
    }
    const { bound } = await publishReducers(owned.session, {
      sources: Object.fromEntries(changedImports.flatMap(specifier => {
        const source = imports[specifier];
        return source !== undefined ? [[specifier, source]] : [];
      })),
      topics,
    });
    return { action: bound > 0 ? 'published' : 'current', imports: changedImports, topics: changedTopics, bound, ...extra };
  } finally { await owned.detach(); }
}
