// Build & preview MCP tool specs and execution handlers for `tendril mcp-stdio`.
// Routes `page_build`, `page_preview`, and `page_os_preview` across both in-log Chronolog OS
// sandbox builds (public & encrypted) and isolated governed public builds.
import type { buildPageOnSandbox } from '@tendriller/core/sandbox-build';
import type { SourceSession } from '../../../contract/source.ts';
import type { AttachedSession } from './agent.ts';
import type { McpPages, ToolArguments } from './mcp-stdio.ts';
import type { WasmPageExecutor } from './runtime-bundle.ts';
import { buildTools, runBuildTool } from './sandbox-build.ts';

export const unifiedBuildTools = [...buildTools.map(tool => {
  if (tool.name === 'page_build') {
    return {
      name: 'page_build',
      description: 'Build, lint, AST-inspect, and optionally publish a Tendriller page 100% in-log inside its os/<name> Wasm OS reducer via /pkg/tendril-build (Oxc Wasm) on both public and private pages (defaults to ephemeral preview: true on an isolated branch). Pass ref to build a committed revision, or engine="sdk"|"isolated" for isolated public governed builds.',
      inputSchema: {
        type: 'object',
        properties: {
          ...tool.inputSchema.properties,
          engine: { type: 'string', enum: ['wasm', 'sdk', 'isolated'] },
          topic: { type: 'string', minLength: 1, maxLength: 128 },
          domain: { type: 'string', minLength: 1, maxLength: 64 },
          pageDir: { type: 'string', minLength: 1, maxLength: 256 },
          outDir: { type: 'string', minLength: 1, maxLength: 256 },
          importmapPath: { type: 'string', maxLength: 256 },
          minify: { type: 'boolean' },
          lint: { type: 'boolean' },
          lintOnly: { type: 'boolean' },
          astPath: { type: 'string', minLength: 1, maxLength: 256 },
          preview: { type: 'boolean' },
          publishBranch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
          group: { type: 'string', minLength: 1, maxLength: 128 },
          sourceFiles: { type: 'object', additionalProperties: { type: 'string' } },
        },
        additionalProperties: false,
      },
    };
  }
  if (tool.name === 'page_preview') {
    return {
      ...tool,
      description: 'Publish an exact reviewed build (commitSha + treeRoot) to a non-default UI branch on either a public or private encrypted page.',
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          group: { type: 'string', minLength: 1, maxLength: 128 },
          topic: { type: 'string', minLength: 1, maxLength: 128 },
          domain: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    };
  }
  return tool;
}),
  {
    name: 'page_verify_build',
    description: 'Independently verify a published public or encrypted release by re-running tendril-build.wasm on an ephemeral branch from its attested sourceCommit and checking bit-identical output SHA-256 parity.',
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
        group: { type: 'string', minLength: 1, maxLength: 128 },
        ref: { type: 'string', minLength: 1, maxLength: 256 },
        topic: { type: 'string', minLength: 1, maxLength: 128 },
        domain: { type: 'string', minLength: 1, maxLength: 64 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'page_propose_ui',
    description: 'Build and publish a self-contained UI proposal branch (proposal-<id>, encrypted automatically on private pages) with reducer lint and verifiable buildAttestation from /src or supplied edits.',
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,47}$' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, maxLength: 512 },
              oldText: { type: 'string' },
              newText: { type: 'string' },
              replaceAll: { type: 'boolean' },
              content: { type: 'string' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        sourceFiles: { type: 'object', additionalProperties: { type: 'string' } },
        message: { type: 'string', maxLength: 240 },
        commitSource: { type: 'boolean' },
        publish: { type: 'boolean' },
        group: { type: 'string', minLength: 1, maxLength: 128 },
        topic: { type: 'string', minLength: 1, maxLength: 128 },
        domain: { type: 'string', minLength: 1, maxLength: 64 },
      },
      additionalProperties: false,
    },
  },
];

const MCP_BUILD_TOOL_NAMES: ReadonlySet<string> = new Set(['page_build', 'page_preview', 'page_os_preview', 'page_verify_build', 'page_propose_ui']);

export const isMcpBuildTool = (name: string): boolean => MCP_BUILD_TOOL_NAMES.has(name);

type PageBuildSession = NonNullable<Parameters<typeof buildPageOnSandbox>[0]>;

/** The daemon's session serves the build's surface, typed loosely. */
const buildSession = (session: unknown): PageBuildSession => session as PageBuildSession;

const sourceSession = (session: unknown): SourceSession => session as SourceSession;

const toBytes = (entry: { bytes?: Uint8Array } | Uint8Array): Uint8Array =>
  entry instanceof Uint8Array ? entry : (entry.bytes ?? new Uint8Array());

/** A build in this process needs the workspace's page context and toolchain. */
const requireBuildContext = (pages: McpPages) => {
  if (!pages.buildContext) throw Object.assign(Error('This tool needs a Tendriller workspace: a public URL room cannot be built here.'), { code: 'workspace_required' });
  return pages.buildContext;
};

export interface McpBuildCall {
  name: string;
  args: ToolArguments;
  session: AttachedSession;
  pages: McpPages;
  signal?: AbortSignal;
}

export async function handleMcpBuildTool({ name, args, session, pages, signal }: McpBuildCall): Promise<Record<string, unknown>> {
  if (name === 'page_verify_build') {
    const { verifyReleaseBuild } = await import('@tendriller/core/sandbox-build');
    return {
      page: args.page,
      ...await verifyReleaseBuild(buildSession(session), {
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
        ...(args.group !== undefined ? { group: args.group } : {}),
        ...(args.ref !== undefined ? { ref: args.ref } : {}),
        ...(args.topic !== undefined ? { topic: args.topic } : {}),
        ...(args.domain !== undefined ? { domain: args.domain } : {}),
      }),
    };
  }

  if (name === 'page_propose_ui') {
    const { proposeUiBranch } = await import('@tendriller/core/sandbox-build');
    const context = typeof pages.buildContext === 'function' ? await pages.buildContext(args.page as string, signal).catch(() => null) : null;
    return {
      page: args.page,
      ...await proposeUiBranch(buildSession(session), {
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
        ...(args.edits !== undefined ? { edits: args.edits as NonNullable<Parameters<typeof proposeUiBranch>[1]>['edits'] } : {}),
        ...(args.sourceFiles !== undefined ? { sourceFiles: args.sourceFiles } : {}),
        ...(args.message !== undefined ? { message: args.message } : {}),
        commitSource: args.commitSource === true,
        publish: args.publish !== false,
        ...(args.group !== undefined ? { group: args.group } : {}),
        ...(args.topic !== undefined ? { topic: args.topic } : {}),
        ...(args.domain !== undefined ? { domain: args.domain } : {}),
        request: context?.host ? (path, init) => context.host.request(path, { ...init, signal }) : undefined,
        configuration: context?.page ? { applicationId: context.page.applicationId, ...(context.page.pageUrl ? { page_url: context.page.pageUrl } : {}) } : {},
        pageUrl: context?.page?.pageUrl ?? null,
      }),
    };
  }

  const explicitIsolatedBuild = name === 'page_build' && (args.engine === 'sdk' || args.engine === 'isolated');
  const useIsolatedBuildTool = name === 'page_os_preview'
    || explicitIsolatedBuild
    || (name === 'page_build' && args.ref !== undefined && args.pageDir === undefined && args.sourceFiles === undefined && typeof pages.buildContext === 'function' && await (async () => {
      const { createSourceRepo } = await import('@tendriller/core/source');
      const repo = createSourceRepo(sourceSession(session));
      if (await repo.isPrivateLog().catch(() => null) !== false) return false;
      const { logBindings } = await import('./reducer-publish.ts');
      const bound = await logBindings(session).catch(() => null);
      return !Object.keys(bound?.topics ?? {}).some(t => t.startsWith('os/'));
    })());

  if (useIsolatedBuildTool) {
    const { page, engine: rawEngine, ...rest } = args;
    const input = { ...rest, ...(rawEngine === 'sdk' ? { engine: 'sdk' } : {}) };
    const [context, source, publication] = await Promise.all([
      requireBuildContext(pages)(page as string, signal), import('@tendriller/core/source'), import('@tendriller/core/publication'),
    ]);
    return {
      page,
      ...await runBuildTool(name, input, {
        context,
        runtime: pages.runtime,
        wasm: pages.wasm as WasmPageExecutor | undefined,
        repo: name === 'page_os_preview' ? null : source.createSourceRepo(sourceSession(session)),
        session,
        signal,
        source,
        publication,
      }),
    };
  }

  if (name === 'page_preview') {
    const { page, group, topic, domain, ...input } = args;
    const [context, source, publication] = await Promise.all([
      requireBuildContext(pages)(page as string, signal), import('@tendriller/core/source'), import('@tendriller/core/publication'),
    ]);
    const repo = source.createSourceRepo(sourceSession(session));
    if (await repo.isPrivateLog().catch(() => null) === true) {
      const { buildPageOnSandbox, publishSandboxBuild } = await import('@tendriller/core/sandbox-build');
      const branches = await repo.branches();
      if (!input.branch || input.branch === 'main' || input.branch === branches.defaultBranch) {
        throw Object.assign(Error('Select a non-default preview branch.'), { code: 'preview_branch_required' });
      }
      const { readBuildFiles } = await import('@tendriller/core/source-upstreams');
      const { files: commitFiles, commit } = await readBuildFiles(repo, input.commitSha);
      if (commit.sha !== input.commitSha) throw Object.assign(Error('Commit changed.'), { code: 'preview_commit_mismatch' });
      const dec = new TextDecoder();
      const sourceFiles = Object.fromEntries([...commitFiles.entries()].map(([p, v]) => [p, dec.decode(toBytes(v))]));
      const built = await buildPageOnSandbox(buildSession(session), {
        ...(topic !== undefined ? { topic } : {}),
        ...(domain !== undefined ? { domain } : {}),
        sourceFiles,
        preview: true,
      });
      if (!built.ok || built.treeRoot !== input.treeRoot) {
        throw Object.assign(Error('Built treeRoot does not match the reviewed pin.'), { code: 'preview_tree_mismatch' });
      }
      const published = await publishSandboxBuild({
        request: context?.host ? (path, init) => context.host.request(path, { ...init, signal }) : undefined,
        session: buildSession(session),
        built,
        branch: input.branch,
        ...(group !== undefined ? { group } : {}),
        encrypted: true,
        configuration: context?.page ? { applicationId: context.page.applicationId, ...(context.page.pageUrl ? { page_url: context.page.pageUrl } : {}) } : {},
      });
      return {
        page,
        commitSha: commit.sha,
        treeRoot: built.treeRoot,
        branch: input.branch,
        encrypted: true,
        published: true,
        url: new URL(`#~${input.branch}`, context.page.pageUrl).href,
        ...(published as unknown as Record<string, unknown>),
      };
    }
    return {
      page,
      ...await runBuildTool(name, input, {
        context,
        runtime: pages.runtime,
        wasm: pages.wasm as WasmPageExecutor | undefined,
        repo,
        session,
        signal,
        source,
        publication,
      }),
    };
  }

  // In-log Chronolog OS `page_build` (public & private encrypted).
  const { buildPageOnSandbox, inspectPageAst, publishSandboxBuild } = await import('@tendriller/core/sandbox-build');
  if (typeof args.astPath === 'string' && args.astPath.trim()) {
    const astOut = await inspectPageAst(buildSession(session), {
      ...(args.topic !== undefined ? { topic: args.topic } : {}),
      ...(args.domain !== undefined ? { domain: args.domain } : {}),
      path: args.astPath,
    });
    return { page: args.page, ...astOut };
  }
  let sourceFiles = args.sourceFiles;
  let commitSha: string | null = null;
  if (sourceFiles === undefined && typeof args.ref === 'string' && args.ref.trim()) {
    const { createSourceRepo } = await import('@tendriller/core/source');
    const { readBuildFiles } = await import('@tendriller/core/source-upstreams');
    const { files: commitFiles, commit } = await readBuildFiles(createSourceRepo(sourceSession(session)), args.ref.trim());
    commitSha = commit.sha;
    const dec = new TextDecoder();
    sourceFiles = Object.fromEntries([...commitFiles.entries()].map(([p, v]) => [p, dec.decode(toBytes(v))]));
  }
  const built = await buildPageOnSandbox(buildSession(session), {
    ...(args.topic !== undefined ? { topic: args.topic } : {}),
    ...(args.domain !== undefined ? { domain: args.domain } : {}),
    ...(args.pageDir !== undefined ? { pageDir: args.pageDir } : {}),
    ...(args.outDir !== undefined ? { outDir: args.outDir } : {}),
    ...(args.importmapPath !== undefined ? { importmapPath: args.importmapPath } : {}),
    ...(args.minify !== undefined ? { minify: args.minify } : {}),
    ...(args.lint !== undefined ? { lint: args.lint } : {}),
    ...(args.lintOnly !== undefined ? { lintOnly: args.lintOnly } : {}),
    ...(sourceFiles !== undefined ? { sourceFiles } : {}),
    preview: args.preview !== false,
  });
  let published: unknown = null;
  if (typeof args.publishBranch === 'string' && args.publishBranch.trim() && built.ok) {
    const context = typeof pages.buildContext === 'function' ? await pages.buildContext(args.page as string, signal) : null;
    published = await publishSandboxBuild({
      request: context?.host ? (path, init) => context.host.request(path, { ...init, signal }) : undefined,
      session: buildSession(session),
      built,
      branch: args.publishBranch.trim(),
      ...(args.group !== undefined ? { group: args.group } : {}),
      configuration: context?.page ? { applicationId: context.page.applicationId, ...(context.page.pageUrl ? { page_url: context.page.pageUrl } : {}) } : {},
    });
  }
  const { assets: _omitAssets, entries: _omitEntries, ...summary } = built;
  return { page: args.page, ...(commitSha ? { commitSha } : {}), ...summary, ...(published ? { published } : {}) };
}
