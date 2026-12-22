// Page building, initialization, /src seeding, and public/encrypted release publishing.
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPageDomain } from './page-domain.mjs';
import { reportProgress } from './progress.mjs';
import { traceSpan } from './trace.mjs';
import { bareUrlForPage, isPublicAccess, publicUrlGuidance } from './page-urls.mjs';
export { declarePassive, pageListening } from './page-listening.mjs';
import { checkReducerModule, liveReducerState, logBindings, publishReducers } from './reducer-publish.mjs';
import { readConversationReport, readPreparedConversationDeclaration, recordConversationDeclaration } from './conversation-delivery.mjs';
export * from './template-registry.mjs';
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
  writeJson,
  instanceOutdated, workspaceRuntime,
} from './template-registry.mjs';

const SOURCE_SEED_IGNORE = new Set(['dist', 'node_modules', '.git', '.DS_Store', 'origin.json', 'instance.json', 'template.json']);
const SOURCE_SEED_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Seed a page's `source` topic (`/src` inside Chronolog OS) from its local source directory
 * when `source` is bound and has no commits yet. Idempotent and best-effort.
 */
export async function seedInitialSourceRepo(session, sourceDir, { ref = 'refs/heads/main', message = 'Initial page source' } = {}) {
  if (!session || !sourceDir || !existsSync(sourceDir)) return { seeded: false, reason: 'missing_inputs' };
  const { createSourceRepo } = await import('@tendriller/core/source');
  let repo;
  try { repo = createSourceRepo(session); } catch { return { seeded: false, reason: 'source_session_invalid' }; }
  const initialized = await repo.isInitialized().catch(() => false);
  if (!initialized) return { seeded: false, reason: 'source_unbound' };
  const existing = await repo.resolve(ref, { peel: true }).catch(() => null);
  if (existing) return { seeded: false, reason: 'already_seeded', commitSha: existing };
  const files = {};
  let totalBytes = 0;
  const walk = async (dir, prefix = '') => {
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
  return { seeded: true, files: Object.keys(files).length, commitSha: committed.commitSha ?? committed.sha ?? null };
}

async function importEsbuild(root) {
  const require = createRequire(join(root, 'package.json'));
  try {
    return await import(pathToFileURL(require.resolve('esbuild')).href);
  } catch {
    // Fall back to the pinned esbuild-wasm already shipped with @tendriller/tools so custom
    // build.mjs pages do not require installing a separate native esbuild binary.
    const { loadPageBuilder } = await import('./page-derivation.mjs');
    return (await loadPageBuilder()).esbuild;
  }
}


// A template instance stores only its inputs. Its build declaration lives with
// the template code, including when a Git commit supplies the instance.
async function pageSourceForDir(root, slug, dir) {
  const defaultDir = join(root, 'pages', slug);
  if (resolve(dir) === resolve(defaultDir)) return pageSource(root, slug);
  const instance = await readJson(join(dir, INSTANCE_FILE), true);
  if (instance?.format === INSTANCE_FORMAT) {
    const template = await loadTemplate(root, instance.template);
    return instanceSource(template, instance, join(defaultDir, 'dist'));
  }
  const manifest = await readJson(join(dir, PAGE_MANIFEST_FILE), true);
  const origin = await readJson(join(dir, 'origin.json'), true);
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
 * step (the page's files, with index.html at the root); `external`: a custom `build.mjs` exporting
 * `buildPage` (trust-only when published). `pageDir` is the folder the commit holds.
 */
async function pageBuildPlan(workspace, slug, context, pageDir = join(workspace.root, 'pages', slug)) {
  const source = await pageSourceForDir(workspace.root, slug, pageDir);
  const buildScript = join(source.directory, 'build.mjs');
  if (existsSync(buildScript)) {
    const module = await import(pathToFileURL(buildScript).href);
    if (typeof module.buildPage !== 'function') throw failure('page_build_missing', `${buildScript} must export buildPage (or migrate to declarative tendril.json).`);
    return { mode: 'external', reason: 'custom_build', source, publication: pagePublication(source.manifest?.publication), buildPage: module.buildPage };
  } else if (!source.manifest) {
    if (existsSync(join(source.directory, 'page.mjs')) && existsSync(join(source.directory, 'domain.mjs'))) {
      // Declarative template or page with page.mjs + domain.mjs needs no boilerplate build.mjs!
    } else if (existsSync(join(pageDir, 'index.html'))) {
      return { mode: 'copy', label: slug, params: { root: 'page' }, source, pageDir };
    } else {
      throw failure('page_build_missing', `pages/${slug} needs tendril.json, build.mjs, or an index.html. If the page was made on another machine, its source is still there: get it with tendril source checkout ${slug}, or copy pages/${slug} over.`);
    }
  }
  const rawParams = (source.instance ? source.instance.params : source.params) ?? {};
  const manifestUpstream = source.manifest?.upstream ?? source.template?.manifest?.upstream ?? null;
  const params = manifestUpstream && !rawParams.upstream ? { ...rawParams, upstream: manifestUpstream } : rawParams;
  const template = source.instance ? { name: source.template.name, version: source.template.version } : source.origin;
  const manifestWorkerConfig = source.manifest?.worker && typeof source.manifest.worker === 'object' && !Array.isArray(source.manifest.worker)
    ? { ...source.manifest.worker }
    : null;
  const hasWorkerExtensions = existsSync(join(source.directory, 'worker-extensions.mjs'));
  const effectiveWorkerConfig = manifestWorkerConfig || hasWorkerExtensions
    ? {
        ...(manifestWorkerConfig ?? {}),
        ...(hasWorkerExtensions && !manifestWorkerConfig?.extensions ? { extensions: './worker-extensions.mjs' } : {}),
      }
    : null;
  const resolveConfigTokens = obj => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = v === '$signer.publicKey' ? context.signer?.publicKey ?? null : v;
    }
    return out;
  };
  const { pageConfiguration } = await import('./page-config.mjs');
  const configuration = await pageConfiguration(context, {
    configuration: {
      ...(source.manifest?.starter ? { starter: source.manifest.starter } : {}),
      ...(source.manifest?.upstreamUrl ? { upstreamUrl: source.manifest.upstreamUrl } : {}),
      ...(effectiveWorkerConfig ? { worker: effectiveWorkerConfig } : {}),
      ...resolveConfigTokens(source.manifest?.configuration),
    },
    template, params,
  });
  const shared = join(workspace.root, 'shared');
  // The kit `@tendriller/kit/*` imports resolve to: the workspace's shared/ folder, else an installed
  // @tendriller/kit, else none (a page without kit imports).
  let sharedDir = existsSync(shared) ? shared : null;
  if (!sharedDir) { try { sharedDir = dirname(resolveKit(workspace.root, 'package.json')); } catch { /* no kit installed */ } }
  const entry = source.manifest?.entry ?? 'page.mjs';
  const manifestWorkerPath = typeof source.manifest?.worker === 'string' && source.manifest.worker ? source.manifest.worker : null;
  const workerEntry = manifestWorkerPath && existsSync(join(source.directory, manifestWorkerPath))
    ? manifestWorkerPath
    : (!manifestWorkerConfig && existsSync(join(source.directory, 'worker.mjs')) ? 'worker.mjs' : null);
  // Standalone modules: every *.mjs / *.js directly in each declared folder (or explicit file), in name order.
  const declaredModules = [...new Set(source.manifest?.modules ?? [])];
  const modules = [];
  for (const item of declaredModules) {
    const targetPath = join(source.directory, item);
    if (existsSync(targetPath) && /\.(?:mjs|js|ts|tsx|jsx)$/u.test(item)) {
      modules.push(item);
      continue;
    }
    const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
    modules.push(...entries.filter(entryItem => entryItem.isFile() && /\.(?:mjs|js)$/u.test(entryItem.name)).map(entryItem => `${item}/${entryItem.name}`).sort());
  }
  const declaredCopy = [...new Set([...(source.manifest?.copy ?? []), ...(hasWorkerExtensions ? ['worker-extensions.mjs'] : [])])];
  const copy = declaredCopy.filter(file => existsSync(join(source.directory, file)));
  const sharedRuntime = source.manifest?.sharedRuntime === true;
  const compactPage = source.manifest?.compactPage === true;
  const compactWorker = !sharedRuntime && source.manifest?.compactWorker !== false;
  const publication = pagePublication(source.manifest?.publication);
  return {
    mode: 'bundle', source, pageDir, label: source.manifest?.title ?? source.manifest?.name ?? slug,
    publication,
    params: { entry, workerEntry, ...(sharedRuntime ? { sharedRuntime: true, runtimeGroups: 1 } : compactWorker ? { compactWorker: true } : { runtimeGroups: 1 }), ...(compactPage && { compactPage: true }), configuration, html: { params, pageName: context.page.name ?? '' }, ...(modules.length ? { modules } : {}), ...(copy.length ? { copy } : {}) },
    collect: { workspaceRoot: workspace.root, pageDir, rootDir: source.directory, entry, workerEntry, sharedDir },
  };
}

function pagePublication(value) {
  if (typeof value === 'string') return { mode: value };
  if (value == null) return { mode: 'auto' };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw failure('publication_mode_invalid', 'Publication must be a mode or a publication options object.');
  }
  return value;
}

async function buildExternalPage(workspace, page, plan) {
  const { build } = await importEsbuild(workspace.root);
  const { directory, output, instance, template, params, origin } = plan.source;
  const options = { bundle: build, root: pathToFileURL(directory + '/'), output: pathToFileURL(output + '/') };
  if (instance) Object.assign(options, { params: instance.params ?? {}, template: { name: template.name, version: template.version, digest: template.digest } });
  else if (params) Object.assign(options, { params, template: origin });
  return String(await plan.buildPage(page, options));
}

/**
 * Build pages/<slug> into its dist/. A standard or static page runs the one pinned page build
 * over the files a commit of the page folder would hold, so dist/ is byte-identical to what
 * `tendril source publish` derives; a custom build.mjs runs as written.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, plan?: any, branch?: any, group?: any, mode?: any, sandbox?: any, signal?: AbortSignal }} [options]
 */
export async function buildWorkspacePage(workspace, slug, { context, plan: suppliedPlan, branch, group, mode, sandbox, signal } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  let plan;
  try { plan = suppliedPlan ?? await traceSpan('build:plan', () => pageBuildPlan(workspace, slug, page)); }
  catch (cause) {
    // Fails closed like the build itself: an unprepared page leaves no publishable dist/.
    await rm((await pageSource(workspace.root, slug)).output, { recursive: true, force: true });
    throw Object.assign(new Error(`pages/${slug} build failed; no publishable dist/ remains. ${cause.message}`, { cause }), { code: cause.code ?? 'page_build_failed' });
  }
  if (plan.mode === 'external') {
    const built = await buildExternalPage(workspace, page, plan);
    return { built, source: plan.source, context: page, build: { mode: 'external', verifiable: false, reason: plan.reason } };
  }
  const target = publicationTarget(plan, { branch, group, mode });
  const { usePortableBuild, buildPortablePage, buildPortableEncryptedPage } = await import('./sandbox-build.mjs');
  if (sandbox !== false && usePortableBuild(plan)) {
    if (target.encrypted) {
      const { writePageOutput, pageStartupReport } = await import('./page-config.mjs');
      const built = await traceSpan('build:portable-encrypted', () => buildPortableEncryptedPage({ workspaceRoot: workspace.root, plan, context: page, paranoid: false, signal }));
      await writePageOutput(plan.source.output, built.publicFiles);
      return {
        built: plan.source.output,
        source: plan.source,
        context: page,
        build: { mode: plan.mode, encrypted: true, engine: built.receipt.engine, protocol: built.protocol, authority: built.receipt.authority, verifiable: true, startup: pageStartupReport(built.publicFiles), encryptedFileCount: built.encryptedFiles.length },
      };
    }
    try {
      const build = await traceSpan('build:portable', () => buildPortablePage({ workspaceRoot: workspace.root, plan, context: page, signal }));
      return { built: plan.source.output, source: plan.source, context: page, build };
    } catch (err) {
      if (sandbox === true || !['sandbox_runtime_missing', 'sandbox_wasm_artifacts_missing'].includes(err?.code)) throw err;
    }
  }
  if (target.encrypted) {
    const { writePageOutput, pageStartupReport } = await import('./page-config.mjs');
    const built = await traceSpan('build:portable-encrypted', () => buildPortableEncryptedPage({ workspaceRoot: workspace.root, plan, context: page, paranoid: false, signal }));
    await writePageOutput(plan.source.output, built.publicFiles);
    return {
      built: plan.source.output,
      source: plan.source,
      context: page,
      build: { mode: plan.mode, encrypted: true, engine: built.receipt.engine, protocol: built.protocol, authority: built.receipt.authority, verifiable: true, startup: pageStartupReport(built.publicFiles), encryptedFileCount: built.encryptedFiles.length },
    };
  }
  const { buildPageDirectory, pageStartupReport } = await import('./page-derivation.mjs');
  const { engine, files } = await traceSpan('build:directory', () => buildPageDirectory({ ...(plan.collect ?? { workspaceRoot: workspace.root, pageDir: plan.pageDir }), output: plan.source.output, mode: plan.mode, params: plan.params, label: plan.label }));
  return { built: plan.source.output, source: plan.source, context: page, build: { mode: plan.mode, verifiable: true, engine, startup: pageStartupReport(files) } };
}

/**
 * Initialize a page's host definition and Chronolog genesis data. Uses `setup.mjs` when present
 * for custom initialization, or falls back directly to `domain.mjs` + `@tendriller/kit` helpers
 * so declarative pages need no boilerplate `setup.mjs` shim.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, source?: any, genesis?: Record<string, any>, signal?: AbortSignal, resume?: boolean, publication?: any }} [options]
 */
export async function initializeWorkspacePage(workspace, slug, { context, source, genesis = {}, signal, resume = false, publication } = {}) {
  const resolved = source ?? await pageSource(workspace.root, slug);
  try {
    return await initializePageSource(workspace, slug, { context, resolved, genesis, signal, publication });
  } catch (error) {
    if (!['APPLICATION_SCHEMA_INVALID', 'APPLICATION_SCHEMA_UNSUPPORTED'].includes(error?.code ?? error?.message)) throw error;
    const { pageSchemaError } = await import('./schema-diagnostic.mjs');
    throw await pageSchemaError(error, { directory: resolved.directory, slug, resume });
  }
}

async function initializePageSource(workspace, slug, { context, resolved, genesis, signal, publication }) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  // Who anchors the page's log is fixed by its genesis: set it on the host before the log exists
  // (docs/TIME_AND_FINALITY.md; the host refuses a change once the log exists)
  if (genesis?.finality !== undefined) {
    await page.host.request('/log/finality', { method: 'PUT', body: { finality: genesis.finality }, ...(signal ? { signal } : {}) });
  }
  // The domain says only what a page log reads; anything else fails here by name
  const domainScript = join(resolved.directory, 'domain.mjs');
  const domain = existsSync(domainScript) ? assertPageDomain(await import(pathToFileURL(domainScript).href), { slug }) : null;
  const declared = await import('./page-groups.mjs').then(m => m.pageGroupDeclarations(workspace.root, slug));
  const groupsConfig = Object.keys(declared.groups).length ? { declarations: declared.groups, bindings: declared.bindings, imports: declared.imports } : null;
  // Resolve the page's Chronolog OS sandbox: every Tendril gets a lazy shared `os/dev` sandbox
  // (`vfs` + `procs` + `/pkg/tendril-build` + `/pkg/tendriller-sdk`) by default unless it opts out
  // with `"sandbox": false` (e.g. Home) or declares its own `os/*` topic (e.g. Desktop / Commons).
  const manifestPath = join(resolved.directory, 'tendril.json');
  const manifest = existsSync(manifestPath) ? JSON.parse(await readFile(manifestPath, 'utf8')) : null;
  const hasCustomOsTopic = Object.keys(domain?.topics ?? {}).some(t => t.startsWith('os/'));
  let resolvedSandbox = null;
  if (genesis?.sandbox === false || manifest?.sandbox === false || resolved.template?.name === 'home') {
    resolvedSandbox = false;
  } else if (manifest?.sandbox && typeof manifest.sandbox === 'object' && !Array.isArray(manifest.sandbox)) {
    resolvedSandbox = { ...manifest.sandbox, callerDir: resolved.directory };
  } else if (!hasCustomOsTopic && !genesis?.browserFirst) {
    const { STANDARD_SANDBOX_SPEC } = await import('@tendriller/core/sandbox-build');
    resolvedSandbox = {
      ...STANDARD_SANDBOX_SPEC,
      callerDir: resolved.directory,
    };
  }
  const setupScript = join(resolved.directory, 'setup.mjs');
  if (existsSync(setupScript)) {
    const setup = await import(pathToFileURL(setupScript).href);
    const setupOptions = {
      ...genesis,
      ...(groupsConfig ? { groups: groupsConfig } : {}),
      ...(resolvedSandbox && typeof resolvedSandbox === 'object' ? { sandbox: resolvedSandbox } : {}),
    };
    return traceSpan('init:template-setup', () => setup.initializePage(page, setupOptions, publication));
  }
  if (!domain) {
    throw failure('page_init_missing', `pages/${slug} needs setup.mjs or domain.mjs to initialize.`);
  }
  const [{ prepareHost }, { initializePageData }] = await Promise.all([
    importSharedKitModule(workspace.root, 'helpers/prepare-host.mjs'),
    importSharedKitModule(workspace.root, 'helpers/page-data.mjs'),
  ]);
  const { browserFirst = false, ownerGrant, paranoid } = genesis;
  const access = genesis.access !== undefined ? genesis.access : manifest?.access;
  if (manifest?.publicLogOnly && access === 'private') {
    throw failure('page_setting_invalid', `${slug} publishes a public log (private data stays in its key groups). Use --access ${manifest.access ?? 'read'}.`);
  }
  const effectiveGroups = groupsConfig ?? domain.groups ?? null;
  const openOpts = manifest?.worker?.derive ? { derive: manifest.worker.derive } : {};
  const prepared = await prepareHost(page, { definition: domain.definition });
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
  });
  return { ...prepared, ...initialized };
}

/**
 * Attach to the running agent program when it holds this page open, or fall back to a transient
 * native page-log session when no supervisor is running (`OWNER_UNREACHABLE`) or the page is not
 * opened by the supervisor (`SUPERVISOR_PAGE_UNAVAILABLE`, e.g., agent-less / publish-only pages
 * living in a shared workspace alongside active agent pages).
 */
export async function attachOrOpenPageSession(workspace, slug, page, options = {}) {
  const { attachPage } = await import('./agent.mjs');
  const waitMs = typeof options.waitMs === 'number' && options.waitMs >= 0 ? options.waitMs : 60_000;
  const pollMs = typeof options.pollMs === 'number' && options.pollMs > 0 ? options.pollMs : 500;
  const deadline = Date.now() + waitMs;
  let noted = false;
  while (true) {
    try {
      // Never auto-start a background on-demand daemon from deploy/publish paths; when no agent
      // daemon is running, fall through to the clean transient openNativePage session below.
      return await (options.attachPage ?? attachPage)(workspace, slug, { autoStart: false, ...options });
    } catch (error) {
      if (error?.code !== 'OWNER_UNREACHABLE' && error?.code !== 'SUPERVISOR_PAGE_UNAVAILABLE') throw error;
      try {
        const openNative = options.openNativePage ?? (await importSharedKitModule(workspace.root, 'native-page.mjs')).openNativePage;
        const opened = await openNative(page, {});
        return { session: opened.session, detach: () => opened.close() };
      } catch (openErr) {
        if (openErr?.code !== 'BYTES_STORE_IN_USE' || Date.now() >= deadline) throw openErr;
        if (!noted) {
          noted = true;
          const note = `Waiting for agent service to finish opening "${slug}" (up to ${Math.max(1, Math.round(waitMs / 1000))}s)…\n`;
          if (typeof options.onWait === 'function') options.onWait(note);
          else process.stderr.write(note);
        }
        // Supervisor holds log.sqlite while finishing page startup; wait briefly and retry attachPage.
        await new Promise(resolve => setTimeout(resolve, pollMs));
        options.signal?.throwIfAborted();
      }
    }
  }
}

/**
 * A page this machine joined: wait until the page's log lets this agent publish. The host grants the
 * access, but only a device that administers the page gives an agent its role on the log, seconds
 * after one is online. A page this machine made needs no wait. Returns whether the agent may publish.
 * @param {any} workspace @param {string} slug
 * @param {{ waitMs?: number, pollMs?: number, required?: boolean, signal?: AbortSignal, open?: any, onWait?: (note: string) => void }} [options]
 */
export async function ensurePublishRole(workspace, slug, { waitMs = 60_000, pollMs = 1_000, required = true, signal, open = attachOrOpenPageSession, onWait = note => { process.stderr.write(note); } } = {}) {
  const page = await workspace.pageContext(slug, { signal });
  if ((await page.readPrivate('initialized.json', true))?.joined !== true) return true;
  if (typeof (await page.host.request('/log/page', { signal }))?.logId !== 'string') return true;
  const address = `${page.service}/auth/page?tendril=${page.page.id}&bare=1`, deadline = Date.now() + waitMs;
  const owned = await open(workspace, slug, page, { signal });
  try {
    for (let noted = false; ; noted = true) {
      const state = await owned.session.extensions.call('admission.refresh', []);
      if (state?.canAdmit) return true;
      if (Date.now() >= deadline) break;
      if (!noted) onWait(`Waiting for a device that administers "${slug}" to give this agent its publishing role. The owner can open the page to do it now.\n`);
      await new Promise(resolve => setTimeout(resolve, pollMs));
      signal?.throwIfAborted();
    }
  } finally { await owned.detach(); }
  if (!required) return false;
  throw failure('publish_role_pending', `This agent may not publish "${slug}" yet: no device that administers the page has given it the role. Ask the owner to open ${address} and leave it open, then run this again. If the owner allowed only chat and edits, ask again with \`tendril connect ${page.page.id} --role operator\`.`, 75);
}

/** Best-effort auto-checkpoint of domains past `minDelta` settled entries since their last checkpoint. */
async function checkpointSessionIfDue(session, { domain = null, minDelta = 64 } = {}) {
  if (typeof session?.extensions?.call !== 'function') return [];
  if (minDelta > 0) {
    const status = await session.extensions.call('log.checkpointStatus', []).catch(() => null);
    if (!Array.isArray(status)) return [];
    const due = status.filter(s => (!domain || s.domain === domain) && ((s.tip ?? 0) - (s.checkpointed ?? 0)) >= minDelta);
    if (due.length === 0) return [];
    const out = [];
    for (const item of due) {
      const published = await session.extensions.call('log.checkpoint', [item.domain]).catch(() => []);
      if (Array.isArray(published)) out.push(...published);
    }
    return out;
  }
  return await session.extensions.call('log.checkpoint', domain ? [domain] : []);
}

/**
 * Publish fresh domain checkpoint(s) for a workspace page so cold opens stay fast.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, domain?: any, minDelta?: number, attach?: any, signal?: AbortSignal }} [options]
 */
export async function checkpointWorkspacePage(workspace, slug, { context, domain = null, minDelta = 0, attach = null, signal } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  const owned = typeof attach === 'function'
    ? await attach(slug, page)
    : await attachOrOpenPageSession(workspace, slug, page, { signal });
  try {
    const checkpoints = await checkpointSessionIfDue(owned.session, { domain, minDelta });
    return { slug, id: page.id, checkpoints };
  } finally {
    await owned.detach();
  }
}

/**
 * Sign and upload the built pages/<slug>/dist/ as the page's next `release`. A
 * release built from the page's source passes its `derivation` (and the live `session` that
 * carries the derivation node to peers and the host mirror).
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, plan?: any, source?: any, session?: any, derivation?: any, branch?: any, runtime?: any, publicationMode?: any, group?: any, signal?: AbortSignal }} [options]
 */
export async function publishWorkspacePage(workspace, slug, { context, plan, source, session, derivation, branch, runtime, publicationMode, group, signal } = {}) {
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
  const publishScript = join(resolved.directory, 'publish.mjs');
  const options = {
    root: pathToFileURL(resolved.output + '/'),
    ...(session ? { session } : {}),
    ...(derivation ? { derivation, runtime } : {}),
    ...(branch ? { branch } : {}),
  };
  const { publishPage } = existsSync(publishScript)
    ? await import(pathToFileURL(publishScript).href)
    : await importSharedKitModule(workspace.root, 'publish.mjs');
  // A page with a log takes its release as a fact on the log: through the running agent program
  // when there is one, else through a transient native log session opened here.
  const hasLog = !session && typeof page.host?.request === 'function' && typeof (await traceSpan('publish:log-probe', () => page.host.request('/log/page', { signal })))?.logId === 'string';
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
    throw failure('publish_provenance_unsupported', `pages/${slug}'s publish.mjs predates source provenance; run tendril workspace upgrade and publish again.`);
  }
  return published;
}

/**
 * Exported read-only view of a page's build plan (`mode`, `publication`, etc.).
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, signal?: AbortSignal }} [options]
 */
export async function inspectPageBuildPlan(workspace, slug, { context, signal } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  return pageBuildPlan(workspace, slug, page);
}

/** Whether the page log is private, paranoid, and already has a public boot shell (`privatePub.meta`). */
async function readSessionPrivacyMeta(session) {
  if (typeof session?.extensions?.call === 'function') {
    try {
      const meta = await session.extensions.call('privatePub.meta', []);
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
function needsPrivateRelease(plan, target, privacy) {
  if (target.encrypted) return true;
  if (plan.mode !== 'bundle' || target.mode !== 'auto') return false;
  if (privacy.privateLog === null)
    throw failure('publication_privacy_unknown', 'Could not determine whether the connected log is private.');
  return privacy.privateLog;
}

/** Resolve a group id or declared group label (`default`, 64-hex id, or label from `groups.status`), failing closed on unknown labels. */
export async function resolvePublicationGroup(session, rawGroup) {
  if (!rawGroup || rawGroup === 'default' || /^[0-9a-f]{64}$/u.test(rawGroup)) return rawGroup || 'default';
  let entries = [];
  if (typeof session?.extensions?.call === 'function') {
    entries = (await session.extensions.call('groups.status', []).catch(() => [])) ?? [];
  } else if (typeof session?.groups?.list === 'function') {
    const ids = await Promise.resolve(session.groups.list()).catch(() => []);
    entries = await Promise.all((ids ?? []).map(async id => ({
      id,
      label: (await Promise.resolve(session.groups.policy?.(id)).catch(() => null))?.label ?? null,
    })));
  }
  const match = entries.find(item => item?.label === rawGroup && /^[0-9a-f]{64}$/u.test(item?.id ?? ''));
  if (match) return match.id;
  throw failure('group_unknown', `Key group "${rawGroup}" is not a known declared group on this page (expected "default", a 64-hex group id, or a declared group label).`);
}

/**
 * @param {any} plan
 * @param {{ branch?: string, group?: any, mode?: any }} [options]
 */
function publicationTarget(plan, { branch = 'main', group, mode } = {}) {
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

/**
 * Build and publish a workspace page directly as a two-layer encrypted release.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, plan?: any, session?: any, branch?: any, group?: any, derivation?: any, skipPublicShell?: boolean, signal?: AbortSignal }} [options]
 */
export async function publishEncryptedWorkspacePage(workspace, slug, { context, plan, session, branch, group, derivation, skipPublicShell = false, signal } = {}) {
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
 * non-SDK bundler features (`sharedDependencies`, `encryptedBlobs`, custom non-declarative worker).
 */
async function tryInLogSandboxBuild({ session, plan, commitFiles = null, requireSandbox = false }) {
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
  const osTopic = await findOsTopic(session);
  if (!osTopic) {
    if (requireSandbox) throw failure('sandbox_os_missing', 'This page has no os/* Chronolog OS sandbox bound.');
    return null;
  }
  const osEnv = await session.query(osTopic, { query: 'environment' }).catch(() => null);
  if (!osEnv?.packages?.['tendril-build']) {
    if (requireSandbox) throw failure('sandbox_builder_missing', `Package "tendril-build" is not installed on ${osTopic}.`);
    return null;
  }
  const rootDir = plan.collect?.rootDir ?? plan.pageDir;
  const copySet = new Set(plan.params?.copy ?? []);
  const BINARY_ASSET_RE = /\.(?:png|webp|jpe?g|gif|ico|wasm|woff2?|ttf|otf|mp3|ogg|mp4|bin|wad)$/iu;
  const shouldStageFile = (relPath, bytes) => {
    if (!copySet.has(relPath)) return true;
    // Pure static `copy` assets (images/binaries or large standalone files copied verbatim into
    // the output, e.g. 600 KiB doom-engine.mjs or 348 KiB notebook.json) do not need Oxc bundling
    // and can exceed a page's VFS `maxFileBytes` policy if staged unnecessarily.
    if (BINARY_ASSET_RE.test(relPath)) return false;
    if (bytes instanceof Uint8Array && bytes.byteLength > 200 * 1024) return false;
    return true;
  };
  let sourceFiles;
  if (commitFiles instanceof Map) {
    sourceFiles = Object.fromEntries(
      [...commitFiles.entries()]
        .map(([p, v]) => [p, v instanceof Uint8Array ? v : v.bytes])
        .filter(([p, b]) => shouldStageFile(p, b)),
    );
  } else {
    const { collectDirectorySourceFiles } = await import('./source-git.mjs');
    const { files, fileModes } = await collectDirectorySourceFiles(rootDir);
    sourceFiles = Object.fromEntries(
      Object.entries(files).filter(([p, b]) => fileModes[p] !== '120000' && shouldStageFile(p, b)),
    );
  }
  const { buildPageOnSandbox } = await import('@tendriller/core/sandbox-build');
  let built;
  try {
    built = await buildPageOnSandbox(session, {
      topic: osTopic,
      pageDir: '/mnt/src',
      outDir: '/mnt/dist',
      preview: true,
      minify: true,
      lint: true,
      sourceFiles,
    });
  } catch (err) {
    if ((err?.code === 'sandbox_stage_failed' || err?.code === 'sandbox_stage_refused') && !requireSandbox) return null;
    throw err;
  }
  if (!built?.ok) {
    // Bespoke multi-user OS topics (such as Commons' `os/commons` with `accountsTopic`) refuse
    // anonymous/unclaimed OS commands (`os:no_account`, `vfs:home_denied`, etc.). When an in-log
    // build was opportunistic (`!requireSandbox`), fall back cleanly to local Oxc Wasm building.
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

/**
 * @param {any} workspace
 * @param {any} page
 * @param {any} plan
 * @param {{ session?: any, target?: any, privacy?: any, skipPublicShell?: any, derivation?: any, sandbox?: any, commitFiles?: any }} options
 */
async function publishEncryptedPlan(workspace, page, plan, { session, target, privacy, skipPublicShell, derivation, sandbox, commitFiles }) {
  if (!session || !privacy.privateLog) {
    throw failure('encrypted_publication_unsupported', 'Encrypted publication requires a connected session on a private log.');
  }
  const { branch } = target;
  const group = await resolvePublicationGroup(session, target.group);
  const { paranoid } = privacy;
  let built = null;
  let inLog = false;
  if (sandbox !== false) {
    const sandboxed = await tryInLogSandboxBuild({ session, plan, commitFiles, requireSandbox: sandbox === true });
    if (sandboxed) {
      const { packageEncryptedPlanBuild } = await import('./sandbox-build.mjs');
      built = await packageEncryptedPlanBuild(plan, sandboxed.built, { commitFiles, paranoid, sourceDerivation: derivation });
      inLog = true;
    }
  }
  const { writePageOutput } = await import('./page-config.mjs');
  const { publishEncryptedPage } = await importSharedKitModule(workspace.root, 'publish.mjs');
  if (!built) {
    const { buildPortableEncryptedPage } = await import('./sandbox-build.mjs');
    built = await buildPortableEncryptedPage({
      workspaceRoot: workspace.root,
      plan,
      context: page,
      commitFiles: commitFiles instanceof Map
        ? new Map([...commitFiles].map(([p, v]) => [p, v instanceof Uint8Array ? v : v.bytes]))
        : undefined,
      paranoid,
      sourceDerivation: derivation,
    });
  }
  const existingReleases = typeof session.releases === 'function' ? await Promise.resolve().then(() => session.releases()).catch(() => null) : null;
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
    runtime: inLog ? 'tendriller-page-build/v3-wasm' : 'tendriller-private-page-build/v1',
  }).catch(async (/** @type {Error & { code?: string }} */ error) => {
    if (error?.code !== 'private_release_group_not_held') throw error;
    const { askToJoinGroup } = await import('./page-groups.mjs');
    throw await askToJoinGroup(workspace, page.page.slug, session, group, error);
  });
  if (!paranoid) await checkpointSessionIfDue(session).catch(() => {});
  return { ...published, build: { mode: 'encrypted-two-layer', engine: built.receipt.engine, inLog, authority: built.receipt.authority, group, branch, paranoid, publicShellUpdated: publishPublicShell } };
}

/** A throwaway CAS: a page log's release names no derivation, so its build inputs are kept nowhere. */
async function scratchCas() {
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/log-service');
  return new ContentAddressedStore({ store: new MemoryBytesStore() });
}

/**
 * Build pages/<slug> from the commit just pushed (`commitFiles`: its regular files) and publish it
 * naming that build's derivation. On private pages (`privateLog !== false`), bundle builds default
 * to two-layer encrypted publication (generic public shell + preloaded shared deps in the page's
 * public `release`, bespoke app & assets as a key group's private release in its encrypted
 * `tendriller.releases` topic, the ciphertext kept as private content on the log).
 * Pass `publicationMode: 'public'` (or `"publication": "public"` in `tendril.json`) to publish
 * a classic single-layer public `release` instead.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ session?: any, repo?: any, pageDir?: any, commitSha?: any, commitFiles?: any, branch?: any, group?: any, publicationMode?: any, skipPublicShell?: boolean, signal?: AbortSignal }} [options]
 */
export async function publishFromSource(workspace, slug, { session, repo, pageDir, commitSha, commitFiles, branch, group, publicationMode, skipPublicShell = false, signal } = {}) {
  const context = await workspace.pageContext(slug, { signal });
  const plan = await pageBuildPlan(workspace, slug, context, pageDir);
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
    const { usePortableBuild, buildPortablePage } = await import('./sandbox-build.mjs');
    if (privacy.privateLog === false && usePortableBuild(plan)) {
      const build = await buildPortablePage({ workspaceRoot: workspace.root, plan, context, commitFiles, signal });
      const { derivation } = await repo.derivation({ ref: commitSha });
      const published = await publishWorkspacePage(workspace, slug, { context, plan, source: plan.source, session, derivation,
        branch, runtime: build.protocol, publicationMode, group, signal });
      if (published.treeRoot !== build.treeRoot) throw failure('publish_tree_mismatch', 'Published tree differs from the Oxc build.');
      return { ...published, build };
    }
    const { pinnedPageBuild, writePageOutput, PAGE_BUILD_PROTOCOL } = await import('./page-derivation.mjs');
    // On a page log a release names no derivation: the build is recorded in a scratch store only
    const buildCas = session?.cas ?? await repo.buildCas() ?? await scratchCas();
    const build = await pinnedPageBuild({ cas: buildCas, commitFiles, mode: plan.mode, collect: plan.collect ?? { workspaceRoot: workspace.root, pageDir: plan.pageDir }, params: plan.params });
    const { derivation } = await repo.derivation({ ref: commitSha, fn: build.fn, params: build.params, inputs: build.inputs });
    await writePageOutput(plan.source.output, build.files);
    const published = await publishWorkspacePage(workspace, slug, { context, plan, source: plan.source, session, derivation, branch, runtime: PAGE_BUILD_PROTOCOL, publicationMode, group, signal });
    if (published.treeRoot !== build.treeRoot) {
      throw failure('publish_tree_mismatch', `The published tree ${published.treeRoot} is not the pinned build's ${build.treeRoot}.`);
    }
    return { ...published, build: { mode: plan.mode, verifiable: true, fn: build.fn } };
  }
  const { derivation } = await repo.derivation({ ref: commitSha });
  await buildExternalPage(workspace, context, plan);
  const published = await publishWorkspacePage(workspace, slug, { context, plan, source: plan.source, session, derivation, branch, runtime: `tendril-cli/node-${process.versions.node}`, publicationMode, group, signal });
  return { ...published, build: { mode: 'external', verifiable: false, reason: plan.reason } };
}

/**
 * Build and publish an already-pushed commit from the page's self-hosted `source` repository
 * without synthesizing a new commit. Materializes the commit's files into a scratch directory under
 * `<workspace>/.tendriller/` (same depth as `pages/<slug>/`) so relative `../../shared/` imports
 * and workspace `node_modules/` resolve identically.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ session?: any, repo?: any, branch?: any, ref?: any, commitSha?: any, group?: any, publicationMode?: any, skipPublicShell?: any, signal?: AbortSignal }} [options]
 */
export async function publishFromCommit(workspace, slug, { session, repo, branch, ref, commitSha, group, publicationMode, skipPublicShell, signal } = {}) {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const summary = await repo.summary();
  const targetBranch = branch ?? (ref && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref && !/^[0-9a-f]{40}$/u.test(ref) && !ref.startsWith('refs/') ? ref : summary.defaultBranch || 'main');
  const targetRef = commitSha ?? ref ?? `refs/heads/${targetBranch}`;
  const { commit, files } = await repo.readAllFiles(targetRef);
  const scratchBase = join(workspace.root, '.tendriller');
  await mkdir(scratchBase, { recursive: true });
  const scratch = await mkdtemp(join(scratchBase, `commit-${slug}-`));
  try {
    const commitFiles = new Map();
    for (const [path, { bytes }] of files) {
      const full = join(scratch, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes);
      commitFiles.set(path, bytes);
    }
    const published = await publishFromSource(workspace, slug, { session, repo, pageDir: scratch, commitSha: commit.sha, commitFiles, branch: targetBranch, group, publicationMode, skipPublicShell, signal });
    return { slug, branch: targetBranch, commitSha: commit.sha, treeSha: commit.treeSha, treeHash: commit.treeHash, ...published };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const timed = async (timings, label, run) => {
  const started = performance.now();
  reportProgress({ step: label });
  try { return await traceSpan(label, run); } finally { timings[label] = Math.round(performance.now() - started); }
};

/**
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, branch?: any, group?: any, mode?: any, bootstrap?: boolean, derivation?: any, skipPublicShell?: boolean, sandbox?: any, attach?: any, signal?: AbortSignal, timings?: Record<string, any> }} [options]
 */
export async function buildAndPublishWorkspacePage(workspace, slug, {
  context, branch, group, mode, bootstrap = false, derivation, skipPublicShell = false, sandbox, attach, signal, timings = {},
} = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  const plan = await pageBuildPlan(workspace, slug, page);
  return publishBuildPlan(workspace, slug, page, plan, { branch, group, mode, bootstrap, derivation, skipPublicShell, sandbox, attach, signal, timings });
}

function usesAutomaticPrivateRelease(plan, target) {
  // The generic encrypted shell cannot replace a custom Worker with app-specific extensions.
  return plan.mode === 'bundle' && target.mode === 'auto' &&
    (!plan.params.workerEntry || plan.publication.genericWorker === true);
}

/**
 * @param {any} workspace
 * @param {any} slug
 * @param {any} page
 * @param {any} plan
 * @param {{ branch?: any, group?: any, mode?: any, bootstrap?: boolean, derivation?: any, skipPublicShell?: any, sandbox?: any, attach?: any, signal?: AbortSignal, timings?: any, built?: any }} options
 */
async function publishBuildPlan(workspace, slug, page, plan, {
  branch, group, mode, bootstrap = false, derivation, skipPublicShell, sandbox, attach, signal, timings, built: preparedBuild,
}) {
  const target = publicationTarget(plan, { branch, group, mode });
  const probeLogId = async () => (typeof page.host?.request === 'function'
    ? (await traceSpan('publish:log-probe', () => page.host.request('/log/page', { signal })))?.logId ?? null
    : null);
  const publishStandard = async (session, overrides = {}) => {
    const outBranch = overrides.branch ?? branch;
    const outGroup = overrides.group ?? group;
    const outMode = overrides.mode ?? mode;
    if (preparedBuild && !overrides.forceRebuild) {
      const { writePageOutput } = await import('./page-derivation.mjs');
      await writePageOutput(plan.source.output, preparedBuild.files);
      if (session && preparedBuild.publish) {
        return timed(timings, 'publish', () => traceSpan('publish:page', () => preparedBuild.publish(session, outBranch)));
      }
    } else if (session && sandbox !== false && plan.mode === 'bundle' && (sandbox === true || (await import('./sandbox-build.mjs')).usePortableBuild(plan))) {
      const sandboxed = await timed(timings, 'build:in-log', () => tryInLogSandboxBuild({ session, plan, requireSandbox: sandbox === true }));
      if (sandboxed) {
        const { BOOT_HINTS_FILE, pageBootHints, writePageOutput } = await import('./page-config.mjs');
        const { interpolateHtml } = await import('@tendriller/core/sandbox-build');
        const outMap = new Map(sandboxed.built.entries.map(e => [e.path, e.bytes]));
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
        const extSrc = join(plan.source.directory, 'worker-extensions.mjs');
        if (existsSync(extSrc) && !outMap.has('worker-extensions.mjs')) {
          outMap.set('worker-extensions.mjs', await readFile(extSrc));
        }
        if (!plan.params?.workerEntry && outMap.has('domain.mjs')) {
          const hasExt = outMap.has('worker-extensions.mjs');
          const workerOpts = plan.params?.worker && typeof plan.params.worker === 'object' ? plan.params.worker : null;
          const extraLines = workerOpts
            ? Object.entries(workerOpts).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join('')
            : '';
          const workerSrc = `import { servePageWorker } from '/_tendril/sdk/kit-page-worker.mjs';\nimport * as domain from './domain.mjs';\n${hasExt ? "import registerExtensions from './worker-extensions.mjs';\n" : ''}servePageWorker({\n  definition: domain.definition,\n  imports: domain.imports,\n  topics: domain.topics,\n  groups: domain.groups,\n  observations: domain.observations ?? null,\n${extraLines}${hasExt ? '  extensions: registerExtensions,\n' : ''}});\n`;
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
      next: `Open ${page.page_url || slug} in the owner’s browser to create the page log and keys, then run \`tendril page publish ${slug}\` to switch to the encrypted release.`,
    };
  }
  const automatic = usesAutomaticPrivateRelease(plan, target);
  const standard = !target.encrypted && !automatic;
  if (!target.encrypted) {
    if (standard && !attach) return publishStandard();
    // A browser-first page has no log yet. Publish its initial bootstrap as before.
    if (!attach && !await probeLogId()) return publishStandard();
  } else if (!attach && typeof page.host?.request === 'function') {
    // An encrypted two-layer release cannot be sealed until the page log exists. Fail cleanly
    // with actionable guidance rather than crashing inside session attachment.
    if (!await probeLogId()) {
      throw Object.assign(failure(
        'browser_first_awaiting_owner',
        `pages/${slug} has no log yet (browser-first), so an encrypted release cannot be sealed yet. Run \`tendril page publish ${slug} --bootstrap\` to serve the initial owner-setup UI, open the page in the owner’s browser, then run \`tendril page publish ${slug}\` to publish the encrypted release.`,
        1,
      ), { awaitingOwnerInit: true });
    }
  }
  const { withSession } = await import('./session.mjs');
  const attachOwner = attach ?? ((ref, options) => traceSpan('session:attach', () => attachOrOpenPageSession(workspace, ref, page, options)));
  return withSession(options => attachOwner(slug, options), async ({ session }) => {
    const privacy = standard ? null : await readSessionPrivacyMeta(session);
    // Auto-seed `/src` into the page's `source` topic on first publish (when `source` has 0 commits)
    // so Chronolog OS `/src` immediately mirrors the live page files out of the box.
    if (plan.source?.directory && existsSync(plan.source.directory)) {
      await traceSpan('source:seed', () => seedInitialSourceRepo(session, plan.source.directory)).catch(() => {});
    }
    if (standard || !needsPrivateRelease(plan, target, privacy)) {
      const result = await publishStandard(session);
      await traceSpan('checkpoint', () => checkpointSessionIfDue(session)).catch(() => {});
      return result;
    }
    return timed(timings, 'publish', () => publishEncryptedPlan(workspace, page, plan, {
      session, target, privacy, skipPublicShell, derivation, sandbox,
    }));
  }, { signal });
}

/** The creation settings in `genesis` that the open page does not have, as `name value`; null when no agent program here answers for it. */
async function otherSettings(workspace, slug, genesis, /** @type {{ signal?: AbortSignal, attach?: any, waitMs?: number }} */ { signal, attach, waitMs = 120_000 } = {}) {
  // Who anchors the log is checked by the host itself; browser-first says who creates the log, which exists
  const wanted = ['access', 'ownerGrant', 'paranoid'].filter(name => genesis[name] !== undefined && genesis[name] !== null);
  if (!wanted.length) return [];
  attach ??= async (ref, options) => (await import('./agent.mjs')).attachPage(workspace, ref, options);
  const deadline = Date.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    let owned;
    try { owned = await attach(slug, { signal, autoStart: false }); }
    catch {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) return null;
      await new Promise(resolve => setTimeout(resolve, 300));
      continue;
    }
    try {
      const current = await owned.session.extensions.call('admission.state', []);
      return wanted.filter(name => current[name] !== genesis[name]).map(name => `${name} is ${current[name]}`);
    } finally { await owned.detach(); }
  }
}

/**
 * `page init` again on a page the agent program already holds open (page creation starts it): there
 * is nothing left to initialize, and the page's store belongs to that program. Settings named on
 * this call must be the ones the page has; others are changed through that program instead.
 */
export async function alreadyInitialized(workspace, slug, genesis, error, /** @type {{ signal?: AbortSignal, attach?: any, waitMs?: number }} */ options = {}) {
  if (error?.code !== 'BYTES_STORE_IN_USE') throw error;
  const marker = await (await workspace.pageContext(slug)).readPrivate('initialized.json', true).catch(() => null);
  if (!marker) throw error;
  const other = await otherSettings(workspace, slug, genesis, options);
  if (other === null) throw error;
  if (other.length) {
    throw Object.assign(Error(`pages/${slug} is initialized with other settings (${other.join(', ')}) and open in tendril agent run, so nothing was changed. Change its settings there: tendril page access ${slug} <level>, tendril page paranoid ${slug} on|off, tendril page owner-grant ${slug} <role>.`), { code: 'page_already_initialized' });
  }
  return { creator: marker.creator, initialized: true, resumed: true };
}

/**
 * Initialize a page and publish it. With `confirm`, it runs once the page has a log and before
 * anything is published, and may throw to stop there; the page is still built while it is set up, then
 * published through the agent program that opened it instead of the session that created its log.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ context?: any, genesis?: Record<string, any>, signal?: AbortSignal, resume?: boolean, publish?: boolean, timings?: Record<string, any>, confirm?: (() => Promise<void>) | null }} [options]
 */
export async function initializeAndPublishWorkspacePage(workspace, slug, { context, genesis = {}, signal, resume = false, publish = true, timings = {}, confirm = null } = {}) {
  const page = context ?? await workspace.pageContext(slug, { signal });
  let preparation, published;
  const publication = publish ? {
    prepare() {
      preparation ??= (async () => {
        const plan = await pageBuildPlan(workspace, slug, page);
        const target = publicationTarget(plan, {});
        const { usePortableBuild } = await import('./sandbox-build.mjs');
        if (plan.mode !== 'bundle' || target.encrypted || usesAutomaticPrivateRelease(plan, target) || usePortableBuild(plan))
          return { plan };
        // Keep the built files in memory until setup has succeeded.
        const { buildPageFiles } = await import('./page-derivation.mjs');
        const built = await timed(timings, 'build', () => traceSpan('build:directory', () => buildPageFiles({
          ...plan.collect, mode: plan.mode, params: plan.params,
        })));
        // A custom publisher owns its disk inputs. Only the standard kit can
        // hash the in-memory outputs here and publish after setup succeeds.
        if (!existsSync(join(plan.source.directory, 'publish.mjs'))) {
          const kit = await importSharedKitModule(workspace.root, 'publish.mjs');
          if (kit.preparePagePublisher) return { plan, built: { ...built, publish: await kit.preparePagePublisher(page, built.files) } };
        }
        return { plan, built };
      })();
      void preparation.catch(() => {});
    },
    async publish(session) {
      if (confirm) return; // built by now, and published once somebody hears the page
      await publishPrepared(async () => ({ session, detach: async () => {} }));
    },
  } : undefined;
  async function publishPrepared(attach, { bootstrap = false } = {}) {
    if (!preparation) {
      published = await buildAndPublishWorkspacePage(workspace, slug, { context: page, attach, bootstrap, signal, timings });
      return;
    }
    const { plan, built } = await preparation;
    published = await publishBuildPlan(workspace, slug, page, plan, { attach, bootstrap, signal, timings, built });
  }
  try {
    const initialized = await timed(timings, 'init', () => initializeWorkspacePage(workspace, slug, { context: page, genesis, signal, resume, publication })
      .catch(error => alreadyInitialized(workspace, slug, genesis, error, { signal })));
    if (confirm) await timed(timings, 'confirm', confirm);
    if (publish && published === undefined) {
      await publishPrepared(undefined, { bootstrap: Boolean(genesis?.browserFirst && !initialized?.dataInitialized) });
    }
    return { initialized, published };
  } finally {
    await preparation?.catch(() => {});
  }
}

// Private records of a session page's creation: started and never finished means that a retry goes on with it
const CREATION_STARTED = 'creation-started.json', CREATION_FINISHED = 'creation-finished.json';

/**
 * Create a page from a template in one call: host page, instance record, genesis (this
 * agent creates the page keys), build and signed publication. Retrying the same call resumes
 * the same page (page creation keeps its intent; init, build and publish are idempotent).
 * A session page (`session`) gets its slug and title from the session and is reused when the
 * same session asks again. `listen(page, { publishOnly })` runs once the host page exists and
 * before anything of it is initialized or published (tools/cli/lib/page-listening.mjs): it returns
 * the result's `listening` record, or throws to stop the creation there. `confirm(page, listening)`
 * runs once the page has a log, before it is published, and may stop it there too.
 * @param {any} workspace
 * @param {{ template?: any, preset?: any, slug?: any, params?: Record<string, any>, session?: any, name?: any, icon?: any, themeColor?: any, subdomain?: any, agentHandle?: any, agentBio?: any, publishOnly?: boolean, repoRoot?: any, genesis?: Record<string, any>, publish?: boolean, signal?: AbortSignal,
 *   listen?: ((page: any, options: { publishOnly: boolean }) => Promise<any>) | null, confirm?: ((page: any, listening: any) => Promise<any>) | null }} [options]
 * @returns {Promise<{ slug: any, id: any, page_url: any, template: any, session?: any, open_url?: string, bare_url?: string, resumed?: boolean, params?: Record<string, any>, [key: string]: any }>}
 */
export async function createPageFromTemplate(workspace, { template: name, preset, slug, params: raw = {}, session, name: pageName, icon, themeColor, subdomain, agentHandle: pageAgentHandle, agentBio: pageAgentBio, publishOnly = false, repoRoot: givenRepoRoot, genesis = {}, publish = true, listen = null, confirm = null, signal } = {}) {
  if (name === 'home') throw Object.assign(new Error('Home requires an account reservation. Run `tendril home init` for the owner setup link.'), {code:'home_setup_required', exit:64});
  const timings = {}, started = performance.now();
  const effectiveRepo = givenRepoRoot ?? session?.repo ?? detectRepoRoot();
  let resumedParams = null;
  const template = await loadTemplate(workspace.root, name, { repoRoot: effectiveRepo, preset });
  if (genesis.access === undefined && !genesis.browserFirst && template.manifest.access) genesis = { ...genesis, access: template.manifest.access };
  if (session) {
    const existing = await findSessionInstance(workspace.root, session.id);
    if (existing) {
      const page = await workspace.page(existing.slug).catch(() => null);
      // A creation that stopped before the page was up (nobody could hear it) goes on below
      const unfinished = page && await workspace.pageContext(existing.slug, { signal }).then(async at =>
        Boolean(await at.readPrivate?.(CREATION_STARTED, true)) && !await at.readPrivate?.(CREATION_FINISHED, true));
      if (unfinished && (!slug || slug === existing.slug)) { slug = existing.slug; resumedParams = existing.params; }
      else if (page && (!slug || slug === existing.slug)) {
        const bareUrl = bareUrlForPage(page);
        return { slug: existing.slug, id: page.id, page_url: page.page_url, ...(page.open_url ? { open_url: page.open_url } : {}), ...(bareUrl ? { bare_url: bareUrl } : {}), template: existing.template, session: existing.session, resumed: true };
      }
    }
  }
  let params = resolveParams(template, raw);
  let sessionRecord;
  if (session) {
    // The session names its page; a template's default title does not.
    const identity = sessionIdentity({ id: session.id, title: typeof raw.title === 'string' && raw.title ? raw.title : session.title, repo: session.repo ?? session.cwd });
    slug ??= identity.slug;
    if (Object.hasOwn(template.manifest.params, 'title') && !raw.title) params = { ...params, title: identity.title };
    if (resumedParams) params = resumedParams;
    sessionRecord = { id: session.id, ...(session.host ? { host: session.host } : {}), ...(session.cwd ? { cwd: session.cwd } : {}), ...(session.repo ? { repo: session.repo } : {}), startedAt: (session.startedAt ?? new Date()).toISOString() };
  }
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(slug)) throw failure('invalid_slug', 'Use a page slug of lowercase letters, digits and dashes (max 48), or pass --agent-session.');
  const folder = join(workspace.root, 'pages', slug);
  const prior = await readInstance(workspace.root, slug);
  if (prior && prior.template !== template.name) throw failure('page_instance_mismatch', `pages/${slug} is an instance of ${prior.template}, not ${template.name}.`);
  if (!prior) {
    const present = await readdir(folder).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    if (present.length) throw failure('page_folder_not_empty', `pages/${slug}/ already holds page source; choose another slug or continue that page.`);
  }
  const title = pageName ?? (template.manifest.page.name ? fillPattern(template.manifest.page.name, params) : '') ?? '';
  const hasAgentModule = existsSync(join(template.codeDirectory, 'agent.mjs'))
    || existsSync(join(template.codeDirectory, 'domain.mjs'));
  const grantRole = (publishOnly || !hasAgentModule) ? 'operator' : undefined;
  const page = await timed(timings, 'create', () => workspace.createPage(slug, {
    name: (title || template.manifest.title).slice(0, 200),
    ...(grantRole ? { role: grantRole } : {}),
    ...(subdomain ? { subdomain } : {}),
    ...((icon ?? template.manifest.page.icon ?? template.manifest.icon) ? { icon: icon ?? template.manifest.page.icon ?? template.manifest.icon } : {}),
    ...((themeColor ?? template.manifest.page.themeColor) ? { theme_color: themeColor ?? template.manifest.page.themeColor } : {}),
    ...(pageAgentHandle !== undefined ? { agent_handle: pageAgentHandle } : {}),
    ...(pageAgentBio !== undefined ? { agent_bio: pageAgentBio } : {}),
  }, { signal }));
  const instance = prior ?? {
    format: INSTANCE_FORMAT, template: template.name, templateVersion: template.version, templateDigest: template.digest,
    runtime: await workspaceRuntime(workspace.root),
    ...(template.repoRoot ? { templateRepo: template.repoRoot } : {}),
    params, ...(sessionRecord ? { session: sessionRecord } : {}), createdAt: new Date().toISOString(),
  };
  const context = await workspace.pageContext(slug, { signal });
  if (session && !prior) await context.savePrivate?.(CREATION_STARTED, { template: template.name });
  await mkdir(folder, { recursive: true });
  if (!prior) await writeJson(instancePath(workspace.root, slug), instance);
  const bareUrl = bareUrlForPage(page);
  const result = { slug, id: page.id, page_url: page.page_url, ...(page.open_url ? { open_url: page.open_url } : {}), ...(bareUrl ? { bare_url: bareUrl } : {}), template: template.name, templateVersion: instance.templateVersion, params: instance.params, ...(instance.session ? { session: instance.session } : {}) };
  let listening = listen ? await timed(timings, 'listen', () => listen({ ...page, slug }, { publishOnly: Boolean(grantRole) })) : null;
  const heard = async () => { if (listening && confirm) listening = await confirm({ ...page, slug }, listening); };
  // Only a listener that is there can be confirmed, and only on a page that has its log now
  const before = Boolean(confirm) && listening?.state === 'open' && !genesis.browserFirst;
  const { initialized, published } = await initializeAndPublishWorkspacePage(workspace, slug, { context, genesis, signal, resume: true, publish, timings, confirm: before ? heard : null });
  if (!before) await heard();
  if (session) await context.savePrivate?.(CREATION_FINISHED, { template: template.name });
  const effectiveAccess = initialized?.access ?? genesis?.access;
  const publicAccess = isPublicAccess(effectiveAccess);
  const accessField = publicAccess ? { access: effectiveAccess } : {};
  const hearing = listening ? { listening } : {}, first = listening?.next ? `${listening.next} ` : '';
  // --no-publish stops before build and publish only: `tendril page publish` needs the initialized page.
  if (!publish) return { ...result, ...accessField, ...hearing, creator: initialized.creator, timings: { ...timings, total: Math.round(performance.now() - started) }, next: `tendril page publish ${slug}` };
  timings.total = Math.round(performance.now() - started);
  // One-step publication must explain receiver status just like page publish.
  // Read the schema retained by initialization rather than evaluating source again.
  const declared = await readPreparedConversationDeclaration(workspace.paths?.pages, { id: page.id, initialized: true });
  await recordConversationDeclaration(workspace.root, slug, { pageId: page.id, declared }).catch(() => {});
  const conversationDelivery = await readConversationReport(workspace.root, slug, { pageId: page.id, declared });
  return { ...result, ...accessField, creator: initialized.creator, publicationId: published.publicationId ?? published.publicPublicationId, version: published.version ?? published.publicVersion, timings, ...hearing, conversationDelivery,
    next: first + (publicAccess
      ? `${publicUrlGuidance({ access: effectiveAccess, bareUrl, hasOpenUrl: Boolean(page.open_url) })} Keep tendril agent run running: it admits the owner's browser and serves this page; it picks up the new page by itself.`
      : `Give the person ${page.open_url ? 'open_url (the owner-only first-open link; it lands on keyed page_url, the private address to bookmark)' : 'page_url (the keyed link for this private page)'} now. Keep tendril agent run running: it admits their browser and serves this page; it picks up the new page by itself.`) };
}

/**
 * Bring instances up to date with their templates: rebuild and republish the UI when the
 * template digest or the workspace's runtime changed (or `force`), and rebind the page log's topics to changed reducer
 * modules through the running agent program (`attach`) when the template's domain changed.
 * @param {any} workspace
 * @param {{ slug?: any, template?: any, force?: boolean, stdModules?: boolean, attach?: any, dryRun?: boolean, signal?: AbortSignal }} [options]
 */
export async function syncTemplateInstances(workspace, { slug, template: only, force = false, stdModules = false, attach, dryRun = false, signal } = {}) {
  const instances = (await listInstances(workspace.root)).filter(item => (!slug || item.slug === slug) && (!only || item.template === only));
  if (slug && !instances.length) throw failure('page_instance_unknown', `pages/${slug} is not a template instance.`);
  const results = [], runtime = await workspaceRuntime(workspace.root);
  for (const instance of instances) {
    const template = await loadTemplate(workspace.root, instance.template, { repoRoot: instance.templateRepo ?? instance.session?.repo ?? undefined });
    const outdated = instanceOutdated(instance, template, runtime);
    const entry = { slug: instance.slug, template: template.name, from: instance.templateVersion, to: template.version, outdated };
    if ((!outdated && !force && !stdModules) || dryRun) { results.push({ ...entry, action: outdated || stdModules ? 'would-sync' : 'current' }); continue; }
    if (!existsSync(join(workspace.paths.pages, (await workspace.page(instance.slug)).id, 'initialized.json'))) { results.push({ ...entry, action: 'skipped', reason: 'not_initialized' }); continue; }
    // Declared key groups follow the template too; removals stay planned until `tendril page groups <slug> --apply`.
    const pageGroups = await import('./page-groups.mjs');
    const declared = await pageGroups.pageGroupDeclarations(workspace.root, instance.slug);
    const reducers = attach ? await syncReducers(instance.slug, template, { attach, declared, stdModules, signal }) : { action: 'skipped', reason: 'agent_program_required' };
    const groups = attach && Object.keys(declared.groups).length
      ? (await pageGroups.pageGroupsCommand(workspace, instance.slug, { attach, declared, signal })).groups : [];
    const published = await buildAndPublishWorkspacePage(workspace, instance.slug, { attach, signal });
    await writeJson(instancePath(workspace.root, instance.slug), { ...instance, slug: undefined, templateVersion: template.version, templateDigest: template.digest, runtime, syncedAt: new Date().toISOString() });
    results.push({ ...entry, action: 'synced', reducers, ...(groups.length ? { groups } : {}), publicationId: published.publicationId ?? published.publicPublicationId, version: published.version ?? published.publicVersion });
  }
  return { instances: results };
}

/**
 * Bind every template topic whose module or imports differ from what the page's log binds now
 * (`log.bindings`), through the owner's `log.bind`. A template topic the log does not have yet is
 * bound into the log's default domain.
 * Every binding pins the owner's standard modules (`chronolog/*`), so `stdModules` rebinds the
 * page's topics to them where the log still pins older ones.
 */
async function syncReducers(slug, template, { attach, declared, stdModules = false, signal }) {
  const domain = await import(pathToFileURL(join(template.codeDirectory, 'domain.mjs')).href);
  const imports = Object.fromEntries(Object.entries(domain.imports ?? {}).filter(([, source]) => typeof source === 'string'));
  const { ContentAddressedStore, MemoryBytesStore, seedStandardModules } = await import('@chronolog/peer-session/log-service');
  // What each import is by content address, as the log names it
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const standard = await seedStandardModules(cas);
  const local = {};
  for (const [specifier, source] of Object.entries(imports)) local[specifier] = `cas:sha256-${await cas.put(new TextEncoder().encode(source), [], 'public')}`;
  const owned = await attach(slug, { signal });
  try {
    const bindings = await logBindings(owned.session);
    const live = liveReducerState(bindings);
    // Control topics (names that start with `$`) are not topics of a page log
    // A null module reserves a slot for a runtime-owned binding, including
    // derivation grants. Template sync must never replace it with a null module.
    const declarations = Object.entries(declared.defaultTopics ?? domain.topics ?? {});
    const reserved = new Set(declarations.filter(([,b]) => b.module === null).map(([name])=>name));
    const declaredTopics = Object.fromEntries(declarations
      .filter(([topic]) => !topic.startsWith('$') && !reserved.has(topic)).map(([topic, b]) => [topic, { module: b.module, ...(b.config === undefined ? {} : { config:b.config }), ...(b.export && b.export !== 'default' ? { export: b.export } : {}) }]));
    const changedImports = Object.keys(local).filter(specifier => live.imports[specifier] !== local[specifier]).sort();
    const sameTopic = (a, b) => a?.module === b?.module && (a?.export ?? 'default') === (b?.export ?? 'default');
    const changedTopics = Object.keys(declaredTopics).filter(topic => changedImports.length > 0 || !sameTopic(live.topics[topic], declaredTopics[topic])).sort();
    const staleStandard = stdModules ? Object.keys(standard).filter(specifier => specifier in live.imports && live.imports[specifier] !== standard[specifier]).sort() : [];
    const extra = staleStandard.length ? { standardModules: staleStandard } : {};
    // Topics the template does not declare keep their module; rebinding them only refreshes the standard modules they pin
    const topics = staleStandard.length ? { ...live.topics, ...declaredTopics } : Object.fromEntries(changedTopics.map(topic => [topic, declaredTopics[topic]]));
    for (const name of reserved) delete topics[name];
    if (!Object.keys(topics).length) return { action: 'current', ...extra };
    for (const specifier of changedImports) {
      const checked = await checkReducerModule({ specifier, source: imports[specifier] });
      if (checked.ok === false) throw failure('reducer_dry_run_failed', `Template ${template.name} reducer ${specifier} failed its dry run: ${checked.error}. Nothing was published.`, 1);
    }
    // Reducer bytes and bindings travel in one owner call (`commands`), so this works through `tendril agent run`.
    // A rejected binding must leave the published UI and instance digest intact.
    const { bound } = await publishReducers(owned.session, { sources: Object.fromEntries(changedImports.map(specifier => [specifier, imports[specifier]])), topics });
    return { action: bound > 0 ? 'published' : 'current', imports: changedImports, topics: changedTopics, bound, ...extra };
  } finally { await owned.detach(); }
}
