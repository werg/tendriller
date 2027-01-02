// The page source tools, defined once. Hosted MCP (`server/src/mcp-gateway.ts`), the local stdio
// MCP server (`tendril mcp`) and the CLI (`tendril source`) dispatch through this table to a
// `createSourceRepo(session)` repository (`@tendriller/core/source`); each surface adds only its
// page selector (`applicationId` or `page`).
import { base64ToBytes, bytesToBase64 } from './codec.ts';
import { validateSchema } from './index.ts';
import type { GitIdentity } from '@chronolog/peer-session';
import type { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import type { SourceCommit, SourceRepo } from './source.ts';
import type { AddUpstreamOptions, RemoveUpstreamOptions, UpdateUpstreamsOptions, UpstreamContext } from './source-upstreams-types.d.mts';

/** A `createSourceRepo(session)` repository. */
export type SourceRepoLike = SourceRepo;

/**
 * `dryRunReducer` loads a changed reducer module in a sandbox and throws when it does not load.
 * `upstreams`: how to reach the pages this one builds on.
 */
export interface SourceToolContext {
  readonly author?: GitIdentity;
  readonly dryRunReducer?: (path: string, source: string) => Promise<void>;
  readonly upstreams?: UpstreamContext;
}

export interface SourceToolSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, object>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

/** A file of a `source_commit` patch: its text, its bytes, or null where it goes. */
export type PatchedFile = string | null | { readonly base64: string };
export const patchedFile = (file: PatchedFile): string | Uint8Array | null => typeof file === 'object' && file !== null ? base64ToBytes(file.base64) : file;

/** `runSourceTool` checks `args` against `inputSchema` first, so each `run` names the fields its schema allows. */
export interface SourceTool {
  readonly name: string;
  readonly scope: 'read' | 'write';
  readonly description: string;
  readonly inputSchema: SourceToolSchema;
  run(repo: SourceRepo, args: Record<string, unknown>, context?: SourceToolContext): Promise<unknown>;
}

const ref = { type: 'string', minLength: 1, maxLength: 256, description: 'Branch, tag, full ref or commit SHA (default HEAD).' };
const cursor = { type: 'string', minLength: 1, maxLength: 4096, description: 'The `cursor` of the previous page.' };
const limit = (max: number) => ({ type: 'integer', minimum: 1, maximum: max });
// The page log's command id (`COMMAND_ID_RE`, 128 characters), less room for a push's chunk suffixes.
// An id that a native supervisor scoped to its caller has 99 (session/native.ts)
const operationId = { type: 'string', minLength: 1, maxLength: 112, pattern: '^[A-Za-z0-9][A-Za-z0-9_.:#-]*$', description: 'Stable id (letters, digits, `_.:#-`); a retry with the same id returns the first outcome.' };
const object = (properties: Record<string, object>, required: readonly string[] = []): SourceToolSchema => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
const fail = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
const decoder = new TextDecoder('utf-8', { fatal: true });
// What a page log gives its programs (Chronolog's `DEFAULT_GENESIS_LIMITS.maxMemoryBytes`)
const REDUCER_MEMORY_BYTES = 256 * 1024 * 1024;
const commit = { type: 'string', pattern: '^[0-9a-f]{40}$', description: 'A commit of the upstream page (default its newest).' };
const upstreamName = { type: 'string', minLength: 1, maxLength: 2048, description: 'An upstream: its library name, `base` for the only base layer, its address, or the start of its log id.' };
const upstreams = () => import('./source-upstreams.ts');

/** Text as UTF-8, other bytes as base64. */
const contentOf = (bytes: Uint8Array) => {
  try { return { encoding: 'utf-8', content: decoder.decode(bytes) }; }
  catch { return { encoding: 'base64', content: bytesToBase64(bytes) }; }
};

const commitView = (c: SourceCommit) => ({
  sha: c.sha,
  parents: c.parents,
  treeSha: c.treeSha,
  treeHash: c.treeHash,
  files: c.files,
  bytes: c.bytes,
  author: c.author,
  committer: c.committer,
  message: c.message,
  signed: c.signed,
});

export const SOURCE_TOOLS: readonly SourceTool[] = Object.freeze([
  {
    name: 'source_refs',
    scope: 'read',
    description: 'List the branches, tags and conflict refs (`refs/conflicts/<opId>` keeps a concurrent push that lost the race) of this page’s self-hosted Git source, 256 per page.',
    inputSchema: object({ prefix: { type: 'string', maxLength: 256 }, cursor, limit: limit(256) }),
    run: (repo, args) => repo.refs(args as { readonly prefix?: string; readonly cursor?: string; readonly limit?: number }),
  },
  {
    name: 'source_tree',
    scope: 'read',
    description: 'List files (path, mode, Git blob SHA, size) of this page’s self-hosted Git source at `ref` (default HEAD), paginated. Works without local git.',
    inputSchema: object({ ref, cursor, limit: limit(10_000) }),
    run: (repo, args) => {
      const a = args as { readonly ref?: string; readonly cursor?: string; readonly limit?: number };
      return repo.tree(a.ref, a);
    },
  },
  {
    name: 'source_read',
    scope: 'read',
    description: 'Read one file of this page’s self-hosted Git source at `ref` (default HEAD), verified against its Git SHA. Text comes back as UTF-8; other bytes as base64.',
    inputSchema: object({ path: { type: 'string', minLength: 1, maxLength: 4096 }, ref }, ['path']),
    async run(repo, args) {
      const a = args as { readonly path: string; readonly ref?: string };
      const file = await repo.read(a.ref, a.path);
      const { bytes, ...meta } = file;
      return { ...meta, size: bytes.byteLength, ...contentOf(bytes) };
    },
  },
  {
    name: 'source_log',
    scope: 'read',
    description: 'The Git commit log of this page’s self-hosted source from `ref` (default HEAD), newest first, paginated.',
    inputSchema: object({ ref, cursor, limit: limit(256) }),
    async run(repo, args) {
      const a = args as { readonly ref?: string; readonly cursor?: string; readonly limit?: number };
      const page = await repo.log({ ...a, limit: a.limit ?? 20 });
      return { head: page.head, commits: page.commits.map(commitView), cursor: page.cursor };
    },
  },
  {
    name: 'source_diff',
    scope: 'read',
    description: 'Paths added, modified or deleted between `base` (default the first parent of `head`) and `head` (default HEAD), paginated.',
    inputSchema: object({ base: ref, head: ref, cursor, limit: limit(10_000) }),
    run: (repo, args) => {
      const a = args as { readonly base?: string; readonly head?: string; readonly cursor?: string; readonly limit?: number };
      return repo.diff(a.base, a.head, a);
    },
  },
  {
    name: 'source_publication',
    scope: 'read',
    description: 'The published release of `branch` (default branch when omitted) and the source commit at `ref` (default that branch’s HEAD); `drift` is true when there is source but no release yet, else null.',
    inputSchema: object({ ref, branch: { type: 'string', minLength: 1, maxLength: 48, pattern: '^[a-z0-9][a-z0-9_-]{0,47}$', description: 'Published UI branch name (defaults to the page default branch).' } }),
    run: (repo, args) => repo.publication(args as { readonly ref?: string; readonly branch?: string }),
  },
  {
    name: 'source_branches',
    scope: 'read',
    description: 'List all published UI branches, their policies, participant routes, and source branch heads.',
    inputSchema: object({}),
    run: repo => repo.branches(),
  },
  {
    name: 'source_delete_ref',
    scope: 'write',
    description: 'Delete a non-default branch, tag, or resolved conflict ref (`refs/conflicts/...`) from this page’s self-hosted Git source.',
    inputSchema: object({
      ref: { type: 'string', minLength: 1, maxLength: 256, description: 'Full ref name (e.g. refs/heads/feat or refs/conflicts/main/...).' },
      expectedOldSha: { type: 'string', pattern: '^[0-9a-f]{40}$' },
      operationId,
    }, ['ref', 'operationId']),
    run: (repo, args) => {
      const a = args as { readonly ref: string; readonly expectedOldSha?: string; readonly operationId: string };
      return repo.deleteRef({
        ref: a.ref.startsWith('refs/') ? a.ref : `refs/heads/${a.ref}`,
        ...(a.expectedOldSha ? { expectedOldSha: a.expectedOldSha } : {}),
        operationId: a.operationId,
      });
    },
  },
  {
    name: 'source_default_branch',
    scope: 'write',
    description: 'Change the default branch of this page’s source, and serve its release at the page address if it has one (administrators only). `visitorsGetIt` says whether it had.',
    inputSchema: object({
      branch: { type: 'string', minLength: 1, maxLength: 48, pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
      operationId,
    }, ['branch', 'operationId']),
    async run(repo, args) {
      const a = args as { readonly branch: string; readonly operationId: string };
      await repo.setDefaultBranch(a.branch, { operationId: a.operationId });
      return { defaultBranch: a.branch, updated: true, visitorsGetIt: await repo.serveDefault(a.branch) };
    },
  },
  {
    name: 'source_branch_policy',
    scope: 'write',
    description: 'Set who reads and writes a published UI branch (the `branch_policy` register of the page log; administrators). `read.groups` restricts reads to verified org groups (`github-org:<org>`, `github-team:<org>/<team>`, `google-domain:<domain>`), which the host attests per member and refreshes when membership changes.',
    inputSchema: object({
      branch: { type: 'string', minLength: 1, maxLength: 48, pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
      policy: { type: 'object', description: '{ kind?, owner?, label?, description?, read?: { mode: all|members|restricted, keys?, accounts?, links?, groups?, hidden? }, write?: { mode: admins|publishers|restricted, keys?, scopes?, allowOwnerAccount? } }' },
      operationId,
    }, ['branch', 'policy', 'operationId']),
    run: (repo, args) => {
      const a = args as { readonly branch: string; readonly policy: object; readonly operationId: string };
      return repo.configureBranch(a.branch, a.policy);
    },
  },
  {
    name: 'source_route',
    scope: 'write',
    description: 'Route a participant to a published branch at the page address (the `route` register of the page log): canonical targets `acct:<id>`, `pid:<64-hex>`, `invite:<32-hex>` or `link:<id>` (legacy `account:`/`pk:` are normalized); `branch: null` clears it.',
    inputSchema: object({
      target: { type: 'string', minLength: 1, maxLength: 3907, pattern: '^(?:pid:[0-9a-f]{64}|pk:(?:[0-9a-f]{64}|[0-9a-f]{3904})|(?:acct|account|invite|link):[A-Za-z0-9_.:-]{1,128})$' },
      branch: { anyOf: [{ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' }, { type: 'null' }] },
      operationId,
    }, ['target', 'branch', 'operationId']),
    run: (repo, args) => {
      const a = args as { readonly target: string; readonly branch: string | null; readonly operationId: string };
      return repo.route(a.target, a.branch);
    },
  },
  {
    name: 'source_commit',
    scope: 'write',
    description: 'Commit file additions, edits or deletions (`null` deletes, `{ "base64": "…" }` is a binary file) to this page’s self-hosted Git source (no local git needed). Set `expectedOldSha` to the commit you edited; a concurrent change then keeps yours under refs/conflicts/. `dryRunReducerPath` first loads a changed reducer module in QuickJS. Keep `operationId` unchanged on retry.',
    inputSchema: object({
      patch: { type: 'object', maxProperties: 256, additionalProperties: { anyOf: [
        { type: 'string', maxLength: 4 * 1024 * 1024 }, { type: 'null' },
        object({ base64: { type: 'string', maxLength: 6 * 1024 * 1024, pattern: '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$' } }, ['base64']),
      ] } },
      message: { type: 'string', minLength: 1, maxLength: 4096 },
      ref,
      expectedOldSha: { type: 'string', pattern: '^[0-9a-f]{40}$' },
      dryRunReducerPath: { type: 'string', minLength: 1, maxLength: 4096 },
      operationId,
    }, ['patch', 'message', 'operationId']),
    async run(repo, args, { author, dryRunReducer } = {}) {
      const a = args as {
        readonly patch: Readonly<Record<string, PatchedFile>>;
        readonly message: string;
        readonly ref?: string;
        readonly expectedOldSha?: string;
        readonly dryRunReducerPath?: string;
        readonly operationId: string;
      };
      if (!Object.keys(a.patch).length) throw fail('invalid_arguments', 'patch needs at least one path.');
      if (a.dryRunReducerPath) {
        if (typeof dryRunReducer !== 'function') throw fail('dry_run_unavailable', 'Reducer dry runs are not available here.');
        const path = a.dryRunReducerPath.replace(/^\/+/u, '');
        if (/\.[cm]?tsx?$/u.test(path)) throw fail('dry_run_unavailable', `${path} is TypeScript, which runs only once compiled: \`tendril source check\` does both.`);
        const patched = Object.hasOwn(a.patch, path) ? patchedFile(a.patch[path]!) : undefined;
        const source = typeof patched === 'string' || patched === null ? patched
          : new TextDecoder().decode(patched ?? (await repo.read(a.expectedOldSha ?? a.ref, path)).bytes);
        if (source === null) throw fail('dry_run_missing', `${path} is deleted by this patch.`);
        await dryRunReducer(path, source);
      }
      return repo.commit({
        patch: Object.fromEntries(Object.entries(a.patch).map(([path, file]) => [path, patchedFile(file)])),
        message: a.message,
        operationId: a.operationId,
        ...(a.ref ? { ref: a.ref.startsWith('refs/') ? a.ref : `refs/heads/${a.ref}` } : {}),
        ...(a.expectedOldSha ? { expectedOldSha: a.expectedOldSha } : {}),
        ...(author ? { author } : {}),
      });
    },
  },
  {
    name: 'source_upstreams',
    scope: 'read',
    description: 'The public pages this page builds on (`upstream` in tendril.json): address, log, pinned commit, whether it keeps a copy, and what they offer that it does not take. `check` asks each for a newer version (`status`: current, available, older, unrelated, unreachable). Changes nothing.',
    inputSchema: object({ check: { type: 'boolean' }, name: upstreamName, ref }),
    async run(repo, args, context) {
      return (await upstreams()).listUpstreams(repo, args as { readonly check?: boolean; readonly name?: string; readonly ref?: string }, context?.upstreams);
    },
  },
  {
    name: 'source_upstream_files',
    scope: 'read',
    description: 'The files this page’s upstreams bring, as they lie beneath its own; with `path`, that file’s content. To change one, commit your version at the same path: the page’s own file covers the upstream’s, and later updates merge into it.',
    inputSchema: object({ path: { type: 'string', minLength: 1, maxLength: 4096 }, ref }),
    async run(repo, args) {
      const a = args as { readonly ref?: string; readonly path?: string };
      const { readUpstreamFiles } = await upstreams();
      if (a.path === undefined) return readUpstreamFiles(repo, { ref: a.ref });
      const { bytes, ...found } = await readUpstreamFiles(repo, { ref: a.ref, path: a.path });
      return { ...found, size: bytes.byteLength, ...contentOf(bytes) };
    },
  },
  {
    name: 'source_upstream_add',
    scope: 'write',
    description: 'Build this page on another public page: its files lie beneath the page’s own, or with `as` they are a library imported by that name. Fetches and keeps the pinned version. Its reducers, groups, Worker options, sandbox and configuration (`offers`) apply only when named in `inherit`: tell the user what they grant first.',
    inputSchema: object({
      from: { type: 'string', minLength: 1, maxLength: 2048, description: 'The page’s address.' },
      as: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,47}$' },
      commit,
      inherit: { type: 'array', maxItems: 5, items: { type: 'string', enum: ['reducers', 'groups', 'worker', 'sandbox', 'configuration'] } },
      omit: { type: 'array', maxItems: 256, items: { type: 'string', minLength: 1, maxLength: 1024 }, description: 'Files or folders of it to leave out.' },
      update: { type: 'string', enum: ['auto', 'ask'] },
      ref,
      operationId,
    }, ['from', 'operationId']),
    async run(repo, args, { author, upstreams: context } = {}) {
      return (await upstreams()).addUpstream(repo, { ...(args as unknown as AddUpstreamOptions), author }, context);
    },
  },
  {
    name: 'source_upstream_update',
    scope: 'write',
    description: 'Move this page’s upstreams (all, or `name`) to their newest version. Files the page did not change follow; changed files merge three ways. `status` per upstream: `updated`; `conflict` (the merge with Git markers is on `branch`: resolve it there, then push it on); `rules` (it changes reducers, Worker code or authority: show the user, then pass `acceptRules`); `older` or `unrelated` (refused without `allowRewind`). Publishes nothing. `auto` takes only clean updates of entries marked `"update": "auto"`.',
    inputSchema: object({
      name: upstreamName,
      auto: { type: 'boolean' },
      commit,
      from: { type: 'string', minLength: 1, maxLength: 2048, description: 'A new address of the same page.' },
      allowRewind: { type: 'boolean' },
      acceptRules: { type: 'boolean' },
      ref,
      operationId,
    }, ['operationId']),
    async run(repo, args, { author, upstreams: context } = {}) {
      return (await upstreams()).updateUpstreams(repo, { ...(args as unknown as UpdateUpstreamsOptions), author }, context);
    },
  },
  {
    name: 'source_upstream_remove',
    scope: 'write',
    description: 'Stop building this page on an upstream. The page’s own files stay.',
    inputSchema: object({ name: upstreamName, ref, operationId }, ['name', 'operationId']),
    async run(repo, args, { author } = {}) {
      return (await upstreams()).removeUpstream(repo, { ...(args as unknown as RemoveUpstreamOptions), author });
    },
  },
] satisfies readonly SourceTool[]);

export const SOURCE_TOOL_NAMES: readonly string[] = Object.freeze(SOURCE_TOOLS.map(tool => tool.name));

/** The tool named `name`, or null. */
export function sourceTool(name: string): SourceTool | null {
  return SOURCE_TOOLS.find(tool => tool.name === name) ?? null;
}

/**
 * MCP tool descriptors with a surface's page selector merged in (`{ applicationId }` for hosted
 * MCP, `{ page }` for stdio).
 */
export function sourceToolDescriptors(selector: Readonly<Record<string, object>>, required: readonly string[] = Object.keys(selector)) {
  return SOURCE_TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema: { ...inputSchema, properties: { ...selector, ...inputSchema.properties }, required: [...required, ...(inputSchema.required ?? [])] },
  }));
}

/**
 * Validate `args` (without the surface's page selector) and run the tool against `repo`.
 */
export async function runSourceTool(
  name: string,
  repo: SourceRepo,
  args: Record<string, unknown> | null | undefined,
  context: SourceToolContext = {},
): Promise<unknown> {
  const tool = sourceTool(name);
  if (!tool) throw fail('unknown_tool', `Unknown source tool: ${name}`);
  const issues = validateSchema(tool.inputSchema, args ?? {});
  const first = issues[0];
  if (first) throw fail('invalid_arguments', `${first.path} ${first.message}`);
  return tool.run(repo, args ?? {}, context);
}

/**
 * Load one reducer module the way the page log's programs run it (QuickJS with the standard
 * library and `chronolog:sqlite`), without binding anything: a syntax error, a missing import or a
 * missing export fails here instead of on every later write. `sandbox`: the reducer sandbox to load
 * it in (a Worker passes one over its static QuickJS module and builtin runtime; it stays the
 * caller's); default, an in-process QuickJS that loads SQLite when the module imports it. Resolves `{ ok: true }` or `{ ok: false, code, error }`.
 */
export async function checkReducerModule({
  specifier,
  source,
  exportName = 'default',
  sandbox,
}: {
  readonly specifier: string;
  readonly source: string;
  readonly exportName?: string;
  readonly sandbox?: QuickJsSandbox;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly error: string }> {
  const [{ ContentAddressedStore, DEFAULT_PROGRAM_BUILTINS, MemoryBytesStore, createBuiltinRuntime, seedStandardModules }, { QuickJsSandbox }] =
    await Promise.all([import('@chronolog/peer-session/log-service'), import('@chronolog/peer-session/kernel')]);
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const imports = { ...(await seedStandardModules(cas)), [specifier]: `cas:sha256-${await cas.put(new TextEncoder().encode(source), [], 'public')}` };
  // SQLite-CAS loads only if the module imports it (the installed package's file)
  const own = sandbox ?? new QuickJsSandbox({ builtins: createBuiltinRuntime() });
  let res: { ok: boolean; code?: string; detail?: string };
  try {
    // `describe` is optional: a module that loads and lacks it reports only the missing method
    res = await own.invoke({
      imports,
      builtins: DEFAULT_PROGRAM_BUILTINS,
      moduleSpecifier: specifier,
      exportName,
      method: 'describe',
      logId: '00'.repeat(32),
      state: null,
      payload: null,
      topics: {},
      cas,
      casPartition: 'public',
      readOnly: true,
      maxMemoryBytes: REDUCER_MEMORY_BYTES,
      maxFuel: 10_000_000,
    });
  } catch (cause) {
    const error = cause as { readonly code?: string; readonly message?: string } | null | undefined;
    return { ok: false, code: error?.code ?? 'vm:module_load_error', error: String(error?.message ?? error) };
  } finally { if (own !== sandbox) own.dispose?.(); }
  if (res.ok || res.code === 'vm:missing_method:describe') return { ok: true };
  return { ok: false, code: res.code ?? 'vm:module_load_error', error: res.detail ? `${res.code}: ${res.detail}` : (res.code ?? 'vm:module_load_error') };
}
