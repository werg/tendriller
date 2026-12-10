// Local MCP builds a verified source snapshot in memory. SDK selection, configuration and
// publication are owner-side decisions. Source code cannot opt itself into a host build hook.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pageConfiguration, runPageBuild, PAGE_BUILD_PROTOCOL } from './page-derivation.mjs';
import { buildRuntimeBundle, buildRuntimePage, RUNTIME_PAGE_PROTOCOL } from './runtime-bundle.mjs';

const failure = (code, message) => Object.assign(Error(message), { code });
const decoder = new TextDecoder('utf-8', { fatal: true });
const ref = { type: 'string', minLength: 1, maxLength: 256 };

export const buildTools = [
  {
    name: 'page_build',
    description: 'Build a public static or declarative source commit in memory. Returns the commit SHA and release treeRoot for review. Does not publish.',
    inputSchema: { type: 'object', properties: { ref }, additionalProperties: false },
  },
  {
    name: 'page_preview',
    description: 'Publish the exact public build reviewed with page_build to a non-default UI branch. This signs a real release. It does not change the page default route.',
    inputSchema: { type: 'object', properties: {
      commitSha: { type: 'string', pattern: '^[a-f0-9]{40}$' },
      treeRoot: { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' },
      branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
    }, required: ['commitSha', 'treeRoot', 'branch'], additionalProperties: false },
  },
];

function validate(name, args) {
  const schema = buildTools.find(tool => tool.name === name)?.inputSchema;
  if (!schema || (schema.required ?? []).some(key => !Object.hasOwn(args, key))) throw failure('invalid_arguments', 'Missing build arguments.');
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties[key];
    if (!Object.hasOwn(schema.properties, key) || typeof value !== 'string' || !value.trim() || value.length > 256 ||
        (field.pattern && !new RegExp(field.pattern, 'u').test(value))) throw failure('invalid_arguments', 'Invalid ' + key);
  }
}

/** Reuse the same SDK, including concurrent cold requests. Never cache page inputs or releases. */
export function workspaceRuntime(workspaceRoot) {
  let ready;
  return () => ready ??= (async () => {
    const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/log-service');
    const sharedDir = join(workspaceRoot, 'shared');
    return buildRuntimeBundle({
      workspaceRoot,
      sharedDir: existsSync(sharedDir) ? sharedDir : undefined,
      cas: new ContentAddressedStore({ store: new MemoryBytesStore() }),
    });
  })().catch(error => { ready = undefined; throw error; });
}

export async function buildPublicSnapshot({ commitFiles, runtime, context, source }) {
  source.assertPublicSourceSafe(commitFiles.keys());
  for (const path of ['build.mjs', 'publish.mjs', 'instance.json']) {
    if (commitFiles.has(path)) throw failure('page_build_unsupported', 'Use the workspace CLI for ' + path + '.');
  }
  const files = new Map([...commitFiles].map(([path, { bytes }]) => ['page/' + path, bytes]));
  if (!files.has('page/tendril.json')) {
    const params = { mode: 'copy', root: 'page', protocol: PAGE_BUILD_PROTOCOL };
    return { built: await runPageBuild({ files, params }, {}), protocol: params.protocol };
  }
  const raw = JSON.parse(decoder.decode(files.get('page/tendril.json')));
  const manifest = source.validatePageManifest(raw);
  if (raw.publication != null && raw.publication !== 'public' && raw.publication !== 'auto') {
    throw failure('publication_mode_unsupported', 'Use the workspace CLI for custom publication policies.');
  }
  if (manifest.html !== 'index.html' || !/^page\.(m?js|jsx|tsx?)$/u.test(manifest.entry)) {
    throw failure('page_build_unsupported', 'Expected index.html and a page module at the root.');
  }
  if (!Array.isArray(raw.copy ?? [])) throw failure('invalid_arguments', 'copy must list files.');
  const copy = (raw.copy ?? []).map(path => {
    if (typeof path !== 'string' || path !== source.normalizeSourcePath(path) ||
        /^(?:index\.html|page\.mjs|worker\.mjs|configuration\.json|tendriller-boot\.json|importmap\.json|(?:runtime|assets)\/.*)$/u.test(path)) {
      throw failure('page_build_collision', 'Invalid copy target.');
    }
    return path;
  });
  const configuration = await pageConfiguration(context, { configuration: {
    ...(manifest.starter ? { starter: manifest.starter } : {}),
    ...(manifest.upstreamUrl ? { upstreamUrl: manifest.upstreamUrl } : {}),
  } });
  const sdk = await runtime();
  const params = {
    protocol: RUNTIME_PAGE_PROTOCOL, entry: manifest.entry, root: 'page', copy, configuration,
    workerEntry: manifest.worker ?? (files.has('page/worker.mjs') ? 'worker.mjs' : null),
    html: { pageName: context.page.name ?? '' },
  };
  const built = await buildRuntimePage({ runtime: sdk, files, params });
  return { built, protocol: params.protocol, runtimeRoot: sdk.treeRoot };
}

/** The preview always rebuilds the named immutable commit and checks the tree before any upload. */
export async function runBuildTool(name, args, { repo, context, runtime, session, signal, source, publication }) {
  validate(name, args);
  if (await repo.isPrivateLog() !== false) throw failure('private_source', 'Use the encrypted workspace publication workflow for private pages.');
  const preview = name === 'page_preview';
  if (preview && (args.branch === 'main' || args.branch === (await repo.branches()).defaultBranch)) {
    throw failure('preview_branch_required', 'Select a non-default preview branch.');
  }
  signal?.throwIfAborted();
  const { files: commitFiles, commit } = await repo.readAllFiles(preview ? args.commitSha : args.ref);
  if (preview && commit.sha !== args.commitSha) throw failure('preview_commit_mismatch', 'Commit changed.');
  const { built, protocol, runtimeRoot } = await buildPublicSnapshot({ commitFiles, runtime, context, source });
  const release = await publication.preparePublication([...built].map(([path, bytes]) => ({ path, bytes })));
  const receipt = {
    commitSha: commit.sha, treeRoot: release.treeRoot, protocol, ...(runtimeRoot ? { runtimeRoot } : {}),
    files: release.files.length, bytes: release.files.reduce((sum, file) => sum + file.size, 0),
  };
  signal?.throwIfAborted();
  if (!preview) return { ...receipt, published: false };
  if (release.treeRoot !== args.treeRoot) throw failure('preview_tree_mismatch', 'Build changed. Review a new page_build result.');
  // The owner signs the release. There is deliberately no fallback to a bootstrap upload.
  const uploaded = await publication.uploadReleaseAssets(
    (path, init) => context.host.request(path, { ...init, signal }), release.files, release.assets);
  signal?.throwIfAborted();
  await session.publishRelease({ branch: args.branch, treeRoot: release.treeRoot, entry: 'index.html',
    files: publication.releaseFileRecord(release.files) });
  return { ...receipt, uploaded, published: true, branch: args.branch,
    url: context.page.pageUrl.replace(/\/+$/u, '') + '/~' + args.branch + '/' };
}
