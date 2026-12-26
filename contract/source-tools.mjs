// The page source tools, defined once. Hosted MCP (`server/src/mcp-gateway.ts`), the local stdio
// MCP server (`tendril mcp`) and the CLI (`tendril source`) dispatch through this table to a
// `createSourceRepo(session)` repository (`@tendriller/core/source`); each surface adds only its
// page selector (`applicationId` or `page`).
import { validateSchema } from './index.mjs';

/** @import { GitIdentity } from '@chronolog/peer-session' */
/** @import { QuickJsSandbox } from '@chronolog/peer-session/kernel' */
/** @import { SourceCommit, SourceRepo } from './source.mjs' */
/** @import { AddUpstreamOptions, RemoveUpstreamOptions, UpdateUpstreamsOptions, UpstreamContext } from './source-upstreams-types.mjs' */
/** A `createSourceRepo(session)` repository. @typedef {SourceRepo} SourceRepoLike */
/**
 * `dryRunReducer` loads a changed reducer module in a sandbox and throws when it does not load.
 * `upstreams`: how to reach the pages this one builds on.
 * @typedef {{ readonly author?: GitIdentity, readonly dryRunReducer?: (path: string, source: string) => Promise<void>, readonly upstreams?: UpstreamContext }} SourceToolContext
 */
/** @typedef {{ readonly type: 'object', readonly properties: Readonly<Record<string, object>>, readonly required?: readonly string[], readonly additionalProperties: false }} SourceToolSchema */
/**
 * `runSourceTool` checks `args` against `inputSchema` first, so each `run` names the fields its schema allows.
 * @typedef {{
 *   readonly name: string,
 *   readonly scope: 'read' | 'write',
 *   readonly description: string,
 *   readonly inputSchema: SourceToolSchema,
 *   run(repo: SourceRepo, args: Record<string, unknown>, context?: SourceToolContext): Promise<unknown>,
 * }} SourceTool
 */

const ref = { type: 'string', minLength: 1, maxLength: 256, description: 'Branch, tag, full ref or commit SHA (default HEAD).' };
const cursor = { type: 'string', minLength: 1, maxLength: 4096, description: 'The `cursor` of the previous page.' };
/** @param {number} max */
const limit = max => ({ type: 'integer', minimum: 1, maximum: max });
// The page log's command id (`COMMAND_ID_RE`, 128 characters), less room for a push's chunk suffixes
const operationId = { type: 'string', minLength: 1, maxLength: 96, pattern: '^[A-Za-z0-9][A-Za-z0-9_.:#-]*$', description: 'Stable id (letters, digits, `_.:#-`); a retry with the same id returns the first outcome.' };
/** @param {Record<string, object>} properties @param {readonly string[]} [required] @returns {SourceToolSchema} */
const object = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });
/** @param {string} code @param {string} message */
const fail = (code, message) => Object.assign(new Error(message), { code });
const decoder = new TextDecoder('utf-8', { fatal: true });
// What a page log gives its programs (Chronolog's `DEFAULT_GENESIS_LIMITS.maxMemoryBytes`)
const REDUCER_MEMORY_BYTES = 256 * 1024 * 1024;
const commit = { type: 'string', pattern: '^[0-9a-f]{40}$', description: 'A commit of the upstream page (default its newest).' };
const upstreamName = { type: 'string', minLength: 1, maxLength: 2048, description: 'An upstream: its library name, `base` for the only base layer, its address, or the start of its log id.' };
const upstreams = () => import('./source-upstreams.mjs');
/** Text as UTF-8, other bytes as base64. */
const contentOf = (/** @type {Uint8Array} */ bytes) => { try { return { encoding: 'utf-8', content: decoder.decode(bytes) }; } catch { return { encoding: 'base64', content: base64(bytes) }; } };

/** @param {SourceCommit} c */
const commitView = c => ({ sha: c.sha, parents: c.parents, treeSha: c.treeSha, treeHash: c.treeHash, files: c.files, bytes: c.bytes,
  author: c.author, committer: c.committer, message: c.message, signed: c.signed });

export const SOURCE_TOOLS = Object.freeze(/** @satisfies {readonly SourceTool[]} */ ([
  {
    name: 'source_refs',
    scope: 'read',
    description: 'List the branches, tags and conflict refs (`refs/conflicts/<opId>` keeps a concurrent push that lost the race) of this page’s self-hosted Git source, 256 per page.',
    inputSchema: object({ prefix: { type: 'string', maxLength: 256 }, cursor, limit: limit(256) }),
    /** @param {SourceRepo} repo @param {{ readonly prefix?: string, readonly cursor?: string, readonly limit?: number }} args */
    run: (repo, args) => repo.refs(args),
  },
  {
    name: 'source_tree',
    scope: 'read',
    description: 'List files (path, mode, Git blob SHA, size) of this page’s self-hosted Git source at `ref` (default HEAD), paginated. Works without local git.',
    inputSchema: object({ ref, cursor, limit: limit(10_000) }),
    /** @param {SourceRepo} repo @param {{ readonly ref?: string, readonly cursor?: string, readonly limit?: number }} args */
    run: (repo, args) => repo.tree(args.ref, args),
  },
  {
    name: 'source_read',
    scope: 'read',
    description: 'Read one file of this page’s self-hosted Git source at `ref` (default HEAD), verified against its Git SHA. Text comes back as UTF-8; other bytes as base64.',
    inputSchema: object({ path: { type: 'string', minLength: 1, maxLength: 4096 }, ref }, ['path']),
    /** @param {SourceRepo} repo @param {{ readonly path: string, readonly ref?: string }} args */
    async run(repo, args) {
      const file = await repo.read(args.ref, args.path);
      const { bytes, ...meta } = file;
      return { ...meta, size: bytes.byteLength, ...contentOf(bytes) };
    },
  },
  {
    name: 'source_log',
    scope: 'read',
    description: 'The Git commit log of this page’s self-hosted source from `ref` (default HEAD), newest first, paginated.',
    inputSchema: object({ ref, cursor, limit: limit(256) }),
    /** @param {SourceRepo} repo @param {{ readonly ref?: string, readonly cursor?: string, readonly limit?: number }} args */
    async run(repo, args) {
      const page = await repo.log({ ...args, limit: args.limit ?? 20 });
      return { head: page.head, commits: page.commits.map(commitView), cursor: page.cursor };
    },
  },
  {
    name: 'source_diff',
    scope: 'read',
    description: 'Paths added, modified or deleted between `base` (default the first parent of `head`) and `head` (default HEAD), paginated.',
    inputSchema: object({ base: ref, head: ref, cursor, limit: limit(10_000) }),
    /** @param {SourceRepo} repo @param {{ readonly base?: string, readonly head?: string, readonly cursor?: string, readonly limit?: number }} args */
    run: (repo, args) => repo.diff(args.base, args.head, args),
  },
  {
    name: 'source_publication',
    scope: 'read',
    description: 'The published release of `branch` (default branch when omitted) and the source commit at `ref` (default that branch’s HEAD). A release does not name the commit it was built from, so `source` and `drift` are null (`reason: "no_derivation"`); `drift` is true when there is source but no release yet.',
    inputSchema: object({ ref, branch: { type: 'string', minLength: 1, maxLength: 48, pattern: '^[a-z0-9][a-z0-9_-]{0,47}$', description: 'Published UI branch name (defaults to the page default branch).' } }),
    /** @param {SourceRepo} repo @param {{ readonly ref?: string, readonly branch?: string }} args */
    run: (repo, args) => repo.publication(args),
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
    /** @param {SourceRepo} repo @param {{ readonly ref: string, readonly expectedOldSha?: string, readonly operationId: string }} args */
    run: (repo, args) => repo.deleteRef({
      ref: args.ref.startsWith('refs/') ? args.ref : `refs/heads/${args.ref}`,
      ...(args.expectedOldSha ? { expectedOldSha: args.expectedOldSha } : {}),
      operationId: args.operationId,
    }),
  },
  {
    name: 'source_default_branch',
    scope: 'write',
    description: 'Change the default branch of this page’s self-hosted Git source (administrators only).',
    inputSchema: object({
      branch: { type: 'string', minLength: 1, maxLength: 48, pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
      operationId,
    }, ['branch', 'operationId']),
    /** @param {SourceRepo} repo @param {{ readonly branch: string, readonly operationId: string }} args */
    async run(repo, args) {
      await repo.setDefaultBranch(args.branch, { operationId: args.operationId });
      return { defaultBranch: args.branch, updated: true };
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
    /** @param {SourceRepo} repo @param {{ readonly branch: string, readonly policy: object, readonly operationId: string }} args */
    run: (repo, args) => repo.configureBranch(args.branch, args.policy),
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
    /** @param {SourceRepo} repo @param {{ readonly target: string, readonly branch: string | null, readonly operationId: string }} args */
    run: (repo, args) => repo.route(args.target, args.branch),
  },
  {
    name: 'source_commit',
    scope: 'write',
    description: 'Commit file additions, edits or deletions (`null` deletes) to this page’s self-hosted Git source (no local git needed). Set `expectedOldSha` to the commit you edited; a concurrent change then keeps yours under refs/conflicts/. `dryRunReducerPath` first loads a changed reducer module in QuickJS. Keep `operationId` unchanged on retry.',
    inputSchema: object({
      patch: { type: 'object', maxProperties: 256, additionalProperties: { anyOf: [{ type: 'string', maxLength: 4 * 1024 * 1024 }, { type: 'null' }] } },
      message: { type: 'string', minLength: 1, maxLength: 4096 },
      ref,
      expectedOldSha: { type: 'string', pattern: '^[0-9a-f]{40}$' },
      dryRunReducerPath: { type: 'string', minLength: 1, maxLength: 4096 },
      operationId,
    }, ['patch', 'message', 'operationId']),
    /**
     * @param {SourceRepo} repo
     * @param {{ readonly patch: Readonly<Record<string, string | null>>, readonly message: string, readonly ref?: string, readonly expectedOldSha?: string, readonly dryRunReducerPath?: string, readonly operationId: string }} args
     * @param {SourceToolContext} [context]
     */
    async run(repo, args, { author, dryRunReducer } = {}) {
      if (!Object.keys(args.patch).length) throw fail('invalid_arguments', 'patch needs at least one path.');
      if (args.dryRunReducerPath) {
        if (typeof dryRunReducer !== 'function') throw fail('dry_run_unavailable', 'Reducer dry runs are not available here.');
        const path = args.dryRunReducerPath.replace(/^\/+/u, '');
        const patched = args.patch[path];
        const source = typeof patched === 'string' ? patched
          : patched === null ? null : new TextDecoder().decode((await repo.read(args.expectedOldSha ?? args.ref, path)).bytes);
        if (source === null) throw fail('dry_run_missing', `${path} is deleted by this patch.`);
        await dryRunReducer(path, source);
      }
      return repo.commit({
        patch: args.patch, message: args.message, operationId: args.operationId,
        ...(args.ref ? { ref: args.ref.startsWith('refs/') ? args.ref : `refs/heads/${args.ref}` } : {}),
        ...(args.expectedOldSha ? { expectedOldSha: args.expectedOldSha } : {}),
        ...(author ? { author } : {}),
      });
    },
  },
  {
    name: 'source_upstreams',
    scope: 'read',
    description: 'The public pages this page builds on (`upstream` in tendril.json): address, log, pinned commit, whether it keeps a copy, and what they offer that it does not take. `check` asks each for a newer version (`status`: current, available, older, unrelated, unreachable). Changes nothing.',
    inputSchema: object({ check: { type: 'boolean' }, name: upstreamName, ref }),
    /** @param {SourceRepo} repo @param {{ readonly check?: boolean, readonly name?: string, readonly ref?: string }} args @param {SourceToolContext} [context] */
    async run(repo, args, context) { return (await upstreams()).listUpstreams(repo, args, context?.upstreams); },
  },
  {
    name: 'source_upstream_files',
    scope: 'read',
    description: 'The files this page’s upstreams bring, as they lie beneath its own; with `path`, that file’s content. To change one, commit your version at the same path: the page’s own file covers the upstream’s, and later updates merge into it.',
    inputSchema: object({ path: { type: 'string', minLength: 1, maxLength: 4096 }, ref }),
    /** @param {SourceRepo} repo @param {{ readonly ref?: string, readonly path?: string }} args */
    async run(repo, args) {
      const { readUpstreamFiles } = await upstreams();
      if (args.path === undefined) return readUpstreamFiles(repo, { ref: args.ref });
      const { bytes, ...found } = await readUpstreamFiles(repo, { ref: args.ref, path: args.path });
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
      ref, operationId,
    }, ['from', 'operationId']),
    /** @param {SourceRepo} repo @param {Pick<AddUpstreamOptions, keyof AddUpstreamOptions>} args @param {SourceToolContext} [context] */
    async run(repo, args, { author, upstreams: context } = {}) { return (await upstreams()).addUpstream(repo, { ...args, author }, context); },
  },
  {
    name: 'source_upstream_update',
    scope: 'write',
    description: 'Move this page’s upstreams (all, or `name`) to their newest version. Files the page did not change follow; changed files merge three ways. `status` per upstream: `updated`; `conflict` (the merge with Git markers is on `branch`: resolve it there, then push it on); `rules` (it changes reducers, Worker code or authority: show the user, then pass `acceptRules`); `older` or `unrelated` (refused without `allowRewind`). Publishes nothing. `auto` takes only clean updates of entries marked `"update": "auto"`.',
    inputSchema: object({
      name: upstreamName, auto: { type: 'boolean' }, commit,
      from: { type: 'string', minLength: 1, maxLength: 2048, description: 'A new address of the same page.' },
      allowRewind: { type: 'boolean' }, acceptRules: { type: 'boolean' }, ref, operationId,
    }, ['operationId']),
    /** @param {SourceRepo} repo @param {Pick<UpdateUpstreamsOptions, keyof UpdateUpstreamsOptions>} args @param {SourceToolContext} [context] */
    async run(repo, args, { author, upstreams: context } = {}) { return (await upstreams()).updateUpstreams(repo, { ...args, author }, context); },
  },
  {
    name: 'source_upstream_remove',
    scope: 'write',
    description: 'Stop building this page on an upstream. The page’s own files stay.',
    inputSchema: object({ name: upstreamName, ref, operationId }, ['name', 'operationId']),
    /** @param {SourceRepo} repo @param {Pick<RemoveUpstreamOptions, keyof RemoveUpstreamOptions>} args @param {SourceToolContext} [context] */
    async run(repo, args, { author } = {}) { return (await upstreams()).removeUpstream(repo, { ...args, author }); },
  },
]));

export const SOURCE_TOOL_NAMES = Object.freeze(SOURCE_TOOLS.map(tool => tool.name));

/** The tool named `name`, or null. @param {string} name @returns {SourceTool | null} */
export function sourceTool(name) {
  return SOURCE_TOOLS.find(tool => tool.name === name) ?? null;
}

/**
 * MCP tool descriptors with a surface's page selector merged in (`{ applicationId }` for hosted
 * MCP, `{ page }` for stdio).
 * @param {Readonly<Record<string, object>>} selector @param {readonly string[]} [required]
 */
export function sourceToolDescriptors(selector, required = Object.keys(selector)) {
  return SOURCE_TOOLS.map((/** @type {SourceTool} */ { name, description, inputSchema }) => ({
    name, description,
    inputSchema: { ...inputSchema, properties: { ...selector, ...inputSchema.properties }, required: [...required, ...(inputSchema.required ?? [])] },
  }));
}

/**
 * Validate `args` (without the surface's page selector) and run the tool against `repo`.
 * @param {string} name @param {SourceRepo} repo @param {Record<string, unknown> | null | undefined} args @param {SourceToolContext} [context] `upstreams`: how to reach the pages this one builds on
 * @returns {Promise<unknown>}
 */
export async function runSourceTool(name, repo, args, context = {}) {
  const tool = sourceTool(name);
  if (!tool) throw fail('unknown_tool', `Unknown source tool: ${name}`);
  const issues = validateSchema(tool.inputSchema, args ?? {});
  if (issues.length) throw fail('invalid_arguments', `${issues[0].path} ${issues[0].message}`);
  return tool.run(repo, args ?? {}, context);
}

/**
 * Load one reducer module the way the page log's programs run it (QuickJS with the standard
 * library and `chronolog:sqlite`), without binding anything: a syntax error, a missing import or a
 * missing export fails here instead of on every later write. `sandbox`: the reducer sandbox to load
 * it in (a Worker passes one over its static QuickJS module and builtin runtime; it stays the
 * caller's); default, an in-process QuickJS that loads SQLite when the module imports it. Resolves `{ ok: true }` or `{ ok: false, code, error }`.
 * @param {{ readonly specifier: string, readonly source: string, readonly exportName?: string, readonly sandbox?: QuickJsSandbox }} options
 * @returns {Promise<{ readonly ok: true } | { readonly ok: false, readonly code: string, readonly error: string }>}
 */
export async function checkReducerModule({ specifier, source, exportName = 'default', sandbox }) {
  const [{ ContentAddressedStore, DEFAULT_PROGRAM_BUILTINS, MemoryBytesStore, createBuiltinRuntime, seedStandardModules }, { QuickJsSandbox }] =
    await Promise.all([import('@chronolog/peer-session/log-service'), import('@chronolog/peer-session/kernel')]);
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const imports = { ...(await seedStandardModules(cas)), [specifier]: `cas:sha256-${await cas.put(new TextEncoder().encode(source), [], 'public')}` };
  // SQLite-CAS loads only if the module imports it (the installed package's file)
  const own = sandbox ?? new QuickJsSandbox({ builtins: createBuiltinRuntime() });
  let res;
  try {
    // `describe` is optional: a module that loads and lacks it reports only the missing method
    res = await own.invoke({ imports, builtins: DEFAULT_PROGRAM_BUILTINS, moduleSpecifier: specifier, exportName, method: 'describe',
      logId: '00'.repeat(32), state: null, payload: null, topics: {}, cas, casPartition: 'public',
      readOnly: true, maxMemoryBytes: REDUCER_MEMORY_BYTES, maxFuel: 10_000_000 });
  } catch (cause) {
    const error = /** @type {{ readonly code?: string, readonly message?: string } | null | undefined} */ (cause);
    return { ok: false, code: error?.code ?? 'vm:module_load_error', error: String(error?.message ?? error) };
  } finally { if (own !== sandbox) own.dispose?.(); }
  if (res.ok || res.code === 'vm:missing_method:describe') return { ok: true };
  return { ok: false, code: res.code, error: res.detail ? `${res.code}: ${res.detail}` : res.code };
}

/** @param {Uint8Array} bytes */
function base64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
