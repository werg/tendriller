// Pure, layer-neutral MCP dispatcher for Chronolog OS / sandbox / Desktop tools (`contract/` layer).
// Shared by BOTH Hosted MCP (`server/src/mcp-participant.ts`) and local stdio MCP (`tools/cli/lib/mcp-stdio.mjs`)
// so argument normalization, read/write access classification, and invocation semantics never drift.
import {
  desktopDrawExcalidraw,
  desktopInstallApp,
  desktopNotebookRun,
  desktopOpenApp,
  desktopSnapshot,
  execOsSandbox,
  forkAndTestSandbox,
  invokeLogTool,
  notebookSandboxOp,
  pageFsOp,
  runSourceCheck,
} from './sandbox-tools.mjs';
import { pageEnv } from './page-env.mjs';
import { summarizeStops, withStops } from './page-stops.mjs';
import { runSandboxTestSuite } from './sandbox-test-runner.mjs';
import { runSpeculativeMachineForks } from './machine-fork-compare.mjs';
import { buildProcExecutionTimeline, replayProcFromFrame } from './proc-debugger.mjs';

/** @import { EnvLock, EnvManifest, PageEnvKit, SandboxSession, SandboxSourceFiles } from './sandbox-tools-types.mjs' */
/**
 * A tool as both MCP servers list it.
 * @typedef {object} DevBoxMcpToolSpec
 * @property {string} name
 * @property {string} description
 * @property {'applications:read' | 'applications:write'} scope
 * @property {boolean} readOnly
 * @property {boolean} [administers] only an administrator may do it: not offered to a page's anonymous guests
 * @property {Record<string, Record<string, unknown>>} properties
 * @property {readonly string[]} required
 */

/** @type {ReadonlySet<string>} */
export const SANDBOX_MCP_TOOL_NAMES = new Set([
  'page_tool_run',
  'page_os_exec',
  'page_fs_read',
  'page_fs_write',
  'page_fork_and_test',
  'page_notebook_read',
  'page_notebook_run',
  'desktop_snapshot',
  'desktop_open_app',
  'desktop_draw_excalidraw',
  'desktop_notebook_run',
  'page_env_read',
  'page_env_write',
  'desktop_install_app',
  'source_check',
  'page_test',
  'page_machine_fork',
  'page_proc_debug',
  'sandbox_take_back_command',
]);

/** @param {string} name */
export const isSandboxMcpTool = (name) => SANDBOX_MCP_TOOL_NAMES.has(name);

/**
 * Shared JSON schema specifications for the unified Dev Box MCP tools, consumed by BOTH
 * Hosted Cloud MCP (`server/src/mcp-gateway.ts`) and local stdio MCP (`tools/cli/lib/mcp-stdio.mjs`)
 * so tool discovery and validation stay 100% in sync.
 * @type {readonly DevBoxMcpToolSpec[]}
 */
export const DEVBOX_MCP_TOOL_SPECS = Object.freeze(/** @type {DevBoxMcpToolSpec[]} */ ([
  {
    name: 'page_env_read',
    description: 'List the packages installed in a page’s Linux, or search the packages that can be installed.',
    scope: 'applications:read',
    readOnly: true,
    administers: true,
    properties: {
      search: { type: 'string', maxLength: 128, description: 'Words to find in names, commands and descriptions; empty lists every package. Leave out to list what is installed.' },
      topic: { type: 'string', maxLength: 128 },
    },
    required: [],
  },
  {
    name: 'page_env_write',
    description: 'Install or remove packages in a page’s Linux: {"add": ["nixpkgs:figlet", "pypi:rich"]}. Applies at once; preview: true only shows the plan. nixpkgs:<name> works everywhere; page:/shared/tool.wasm installs a program built on the page (rename with mytool=page:/…). pypi:, npm: and local files need the tendril CLI or local MCP server. manifest takes a whole chronolog.env.json or its lock. Needs an administrator.',
    scope: 'applications:write',
    readOnly: false,
    administers: true,
    properties: {
      add: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 1024 }, maxItems: 64 },
      remove: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 }, maxItems: 64, description: 'Installed names, or the specs they came from. What came only with them goes too.' },
      manifest: { type: 'object', description: 'A whole chronolog.env.json, or its lock.' },
      prune: { type: 'boolean', description: 'With manifest: also remove what it does not list.' },
      preview: { type: 'boolean' },
      topic: { type: 'string', maxLength: 128 },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    required: [],
  },
  {
    name: 'desktop_install_app',
    description: 'Install, upgrade or remove (remove: true) a Desktop window app: a Wasm GUI program of at most 1 MiB from the page\'s drive (vfsPath) or packageBase64. Needs an administrator. Commands for the terminal install with page_env_write.',
    scope: 'applications:write',
    readOnly: false,
    administers: true,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      title: { type: 'string', maxLength: 80 },
      vfsPath: { type: 'string', maxLength: 512 },
      packageBase64: { type: 'string' },
      base: { type: 'string', maxLength: 128, description: 'The build being replaced.' },
      remove: { type: 'boolean' },
      preview: { type: 'boolean' },
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    required: ['name'],
  },
  {
    name: 'page_test',
    description: 'Run deterministic in-log tests & typechecks (JS node:test/assert in QuickJS, Oxc --lint, Python unittest, or C wcc+wasm-tools) inside an isolated branch and return a canonical tendriller/test-receipt/v1.',
    scope: 'applications:read',
    readOnly: true,
    properties: {
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      domain: { type: 'string', minLength: 1, maxLength: 64 },
      drive: { type: 'string', minLength: 1, maxLength: 64 },
      pageDir: { type: 'string', maxLength: 256 },
      kind: { type: 'string', enum: ['auto', 'js', 'typecheck', 'python', 'c'] },
      testFiles: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', maxLength: 512 },
            text: { type: 'string' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      preview: { type: 'boolean' },
    },
    required: [],
  },
  {
    name: 'page_machine_fork',
    description: 'O(1) CoW-fork the entire Dev Box across N competing speculative candidates in parallel, apply edits, run builds/tests on isolated branches, and return a ranked side-by-side comparison with the winning candidate.',
    scope: 'applications:read',
    readOnly: true,
    properties: {
      domain: { type: 'string', minLength: 1, maxLength: 64 },
      topic: { type: 'string', minLength: 1, maxLength: 128 },
      drive: { type: 'string', minLength: 1, maxLength: 64 },
      candidates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', maxLength: 128 },
            edits: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string', maxLength: 512 },
                  text: { type: 'string' },
                },
                required: ['path', 'text'],
                additionalProperties: false,
              },
            },
            cmd: { type: 'string' },
            testKind: { type: 'string', enum: ['auto', 'js', 'typecheck', 'python', 'c'] },
            testFiles: { type: 'array' },
            buildPageDir: { type: 'string', maxLength: 256 },
            pageDir: { type: 'string', maxLength: 256 },
            lint: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    required: ['candidates'],
  },
  {
    name: 'page_proc_debug',
    description: 'Inspect deterministic per-quantum execution timelines (stdout/stderr/VFS deltas, checkpointRoot) for a Chronolog OS process or CoW-fork & replay forward from a chosen step with file/stdin patches.',
    scope: 'applications:read',
    readOnly: true,
    properties: {
      op: { type: 'string', enum: ['inspect', 'replay'] },
      pid: { type: 'string', minLength: 1, maxLength: 64 },
      procsTopic: { type: 'string', minLength: 1, maxLength: 64 },
      vfsTopic: { type: 'string', minLength: 1, maxLength: 64 },
      domain: { type: 'string', minLength: 1, maxLength: 64 },
      fromFrame: { type: 'object' },
      patchFiles: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', maxLength: 512 },
            text: { type: 'string' },
          },
          required: ['path', 'text'],
          additionalProperties: false,
        },
      },
      stdin: { type: 'string' },
      maxSteps: { type: 'integer', minimum: 1, maximum: 64 },
    },
    required: ['pid'],
  },
  {
    name: 'sandbox_take_back_command',
    description: 'Take back the one command a page stopped at, so that the changes waiting behind it go on. Only for members who may moderate the page. It is dropped for everyone and cannot be undone: call it with factId alone first, tell the person what it asks, and pass confirmed: true once they agree. factId is in `stopped` of desktop_snapshot or describe_application.',
    scope: 'applications:write',
    readOnly: false,
    administers: true,
    properties: {
      factId: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      confirmed: { type: 'boolean', description: 'The person agreed to what the call without it asked.' },
    },
    required: ['factId'],
  },
]));

/** The strings of a list argument. @param {unknown} v @returns {string[]} */
const list = v => (Array.isArray(v) ? v.filter(item => typeof item === 'string') : []);
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Determine whether a sandbox MCP tool invocation requires `'read'` or `'write'` permission.
 * @param {string} name
 * @param {unknown} [params]
 * @returns {'read' | 'write'}
 */
export function sandboxMcpToolAccess(name, params = {}) {
  const p = isPlainObject(params) ? params : {};
  if (name === 'page_tool_run') return p.preview !== false ? 'read' : 'write';
  if (name === 'page_os_exec') return (p.preview === true || p.ephemeral === 'always') ? 'read' : 'write';
  if (name === 'page_fs_read' || name === 'page_notebook_read' || name === 'page_env_read') return 'read';
  if (name === 'page_fs_write' || name === 'page_notebook_run') return 'write';
  if (name === 'page_fork_and_test') {
    const needsWrite = p.publishOnPass === true || (typeof p.proposeTitle === 'string' && p.proposeTitle.trim().length > 0);
    return needsWrite ? 'write' : 'read';
  }
  if (name === 'desktop_snapshot' || name === 'source_check' || name === 'page_machine_fork' || name === 'page_proc_debug') return 'read';
  if (name === 'page_test') return p.preview !== false ? 'read' : 'write';
  if (name === 'desktop_open_app' || name === 'desktop_draw_excalidraw' || name === 'desktop_notebook_run') return 'write';
  if (name === 'page_env_write') return p.preview === true ? 'read' : 'write';
  if (name === 'desktop_install_app') return p.preview === true ? 'read' : 'write';
  return 'write';
}

/**
 * Dispatch a sandbox/OS/Desktop MCP tool against a Chronolog `LogApplicationSession`.
 * @param {SandboxSession} session
 * @param {string} name
 * @param {unknown} [params] the caller's arguments, checked here
 * @param {{ deviceKey?: string | null, envKit?: () => Promise<PageEnvKit> }} [options] `envKit`: Chronolog OS for `page_env`
 * @returns {Promise<object>}
 */
export async function dispatchSandboxMcpTool(session, name, params = {}, { deviceKey = null, envKit } = {}) {
  const p = isPlainObject(params) ? params : {};
  /** An argument, if it is a string. @template {string} K @param {K} key @returns {{ [P in K]?: string }} */
  const str = (key) => (typeof p[key] === 'string' ? /** @type {{ [P in K]?: string }} */ ({ [key]: p[key] }) : {});
  /** @type {{ attest?: boolean | 'deferred' }} */
  const attest = typeof p.attest === 'boolean' || p.attest === 'deferred' ? { attest: p.attest } : {};

  if (name === 'sandbox_take_back_command') {
    if (typeof p.factId !== 'string') throw Object.assign(new Error('sandbox_take_back_command requires factId.'), { code: 'invalid_arguments' });
    const { factId, what, stopped, proposed } = await withStops(session).stopped.takeBack(p.factId, { confirmed: p.confirmed === true });
    return { factId, what, takenBack: proposed ? proposed.applied : true, ...(proposed ? { proposed } : {}), stopped: await summarizeStops(stopped) };
  }

  if (name === 'page_tool_run') {
    if (typeof p.topic !== 'string' || !p.topic.trim() || p.topic.length > 128) {
      throw Object.assign(new Error('page_tool_run requires a valid topic string.'), { code: 'invalid_arguments' });
    }
    return invokeLogTool(session, {
      topic: p.topic.trim(),
      ...str('domain'),
      ...str('command'),
      ...str('cmd'),
      ...(Array.isArray(p.argv) ? { argv: p.argv } : {}),
      ...str('cwd'),
      ...str('stdin'),
      ...(isPlainObject(p.input) ? { input: p.input } : {}),
      ...(Array.isArray(p.writes) ? { writes: p.writes } : {}),
      preview: p.preview !== false,
      ...str('ephemeral'),
      ...attest,
    });
  }

  if (name === 'page_os_exec') {
    return execOsSandbox(session, {
      ...str('topic'),
      ...str('domain'),
      ...str('cmd'),
      ...(Array.isArray(p.argv) ? { argv: p.argv } : {}),
      ...str('cwd'),
      ...str('stdin'),
      preview: p.preview === true,
      ...str('ephemeral'),
      ...attest,
      ...str('operationId'),
    });
  }

  if (name === 'page_fs_read' || name === 'page_fs_write') {
    const allowed = name === 'page_fs_read' ? ['read', 'list', 'symbols', 'search'] : ['write', 'edit', 'rm'];
    const op = typeof p.op === 'string' ? p.op : allowed[0];
    if (!allowed.includes(op)) {
      throw Object.assign(new Error(`${name}: op must be one of ${allowed.join(', ')}.`), { code: 'invalid_arguments' });
    }
    return pageFsOp(session, {
      op,
      ...str('path'),
      ...str('content'),
      ...str('oldText'),
      ...str('newText'),
      replaceAll: p.replaceAll === true,
      recursive: p.recursive === true,
      ...str('pattern'),
      ...str('glob'),
      ignoreCase: p.ignoreCase === true,
      ...str('drive'),
      ...str('topic'),
      ...str('domain'),
      ...str('operationId'),
      ...(p.expectedVersion === null ? { expectedVersion: null } : {}),
      ...str('expectedVersion'),
      ...(typeof p.expectedVersion === 'number' && Number.isSafeInteger(p.expectedVersion) ? { expectedVersion: p.expectedVersion } : {}),
    });
  }

  if (name === 'page_fork_and_test') {
    return forkAndTestSandbox(session, {
      ...str('cmd'),
      ...(Array.isArray(p.edits) ? { edits: p.edits } : {}),
      ...str('topic'),
      ...str('domain'),
      ...str('drive'),
      publishOnPass: p.publishOnPass === true,
      ...str('proposeTitle'),
      ...str('proposalPath'),
    });
  }

  if (name === 'page_notebook_read' || name === 'page_notebook_run') {
    const allowed = name === 'page_notebook_read' ? ['status', 'outputs'] : ['run', 'continue', 'fork'];
    const op = typeof p.op === 'string' ? p.op : allowed[0];
    if (!allowed.includes(op)) {
      throw Object.assign(new Error(`${name}: op must be one of ${allowed.join(', ')}.`), { code: 'invalid_arguments' });
    }
    return notebookSandboxOp(session, {
      op,
      ...str('pid'),
      ...str('cell'),
      ...str('source'),
      ...str('childPid'),
      ...(typeof p.maxQuanta === 'number' ? { maxQuanta: p.maxQuanta } : {}),
      ...str('topic'),
      ...str('domain'),
      deviceKey: deviceKey ?? session.publicKeyHex ?? null,
    });
  }

  if (name === 'desktop_snapshot') {
    return desktopSnapshot(session, {
      ...str('vfsPath'),
      ...(typeof p.journalLimit === 'number' ? { journalLimit: p.journalLimit } : {}),
    });
  }

  if (name === 'desktop_open_app') {
    return desktopOpenApp(session, {
      app: typeof p.app === 'string' ? p.app : 'terminal',
      ...str('id'),
      ...str('title'),
      ...str('seed'),
      ...str('build'),
      ...str('guests'),
      pinned: p.pinned === true,
      ...str('operationId'),
    });
  }

  if (name === 'desktop_draw_excalidraw') {
    return desktopDrawExcalidraw(session, {
      ...str('windowId'),
      shapes: Array.isArray(p.shapes) ? p.shapes : [],
      replace: p.replace === true,
      ...str('label'),
      ...str('operationId'),
    });
  }

  if (name === 'desktop_notebook_run') {
    return desktopNotebookRun(session, {
      ...str('windowId'),
      ...str('pid'),
      ...str('topic'),
      ...str('cell'),
      source: typeof p.source === 'string' ? p.source : '',
      ...(typeof p.maxQuanta === 'number' ? { maxQuanta: p.maxQuanta } : {}),
      deviceKey: deviceKey ?? session.publicKeyHex ?? null,
    });
  }

  if (name === 'page_env_read') {
    if (!envKit) throw Object.assign(new Error('This connection cannot read the package catalogue.'), { code: 'os_unavailable' });
    return pageEnv(session, await envKit(), {
      add: [],
      remove: [],
      manifest: null,
      prune: false,
      search: typeof p.search === 'string' ? p.search : null,
      preview: false,
      ...str('topic'),
    });
  }

  if (name === 'page_env_write') {
    if (!envKit) throw Object.assign(new Error('This connection cannot read the package catalogue.'), { code: 'os_unavailable' });
    const add = list(p.add), remove = list(p.remove);
    const manifest = isPlainObject(p.manifest) ? /** @type {EnvManifest | EnvLock} pageEnv checks its format */ (/** @type {unknown} */ (p.manifest)) : null;
    if (add.length === 0 && remove.length === 0 && !manifest) {
      throw Object.assign(new Error('Say what to add or remove, or pass a manifest. page_env_read lists what is installed.'), { code: 'invalid_arguments' });
    }
    return pageEnv(session, await envKit(), {
      add,
      remove,
      manifest,
      prune: p.prune === true,
      search: null,
      preview: p.preview === true,
      ...str('topic'),
      ...str('operationId'),
    });
  }

  if (name === 'desktop_install_app') {
    return desktopInstallApp(session, {
      name: typeof p.name === 'string' ? p.name : '',
      ...str('title'),
      ...str('vfsPath'),
      ...str('packageBase64'),
      ...str('base'),
      remove: p.remove === true,
      preview: p.preview === true,
      ...str('operationId'),
    });
  }

  if (name === 'source_check') {
    return runSourceCheck(session, {
      ...str('ref'),
      ...str('topic'),
      ...str('domain'),
      ...str('drive'),
      ...str('cmd'),
      lint: p.lint !== false,
      build: p.build !== false,
      minify: p.minify !== false,
      ...(isPlainObject(p.sourceFiles) ? { sourceFiles: /** @type {SandboxSourceFiles} */ (p.sourceFiles) } : {}),
    });
  }

  if (name === 'page_test') {
    return runSandboxTestSuite(session, {
      ...str('topic'),
      ...str('domain'),
      ...str('drive'),
      ...str('pageDir'),
      kind: typeof p.kind === 'string' ? p.kind : 'auto',
      ...(Array.isArray(p.testFiles) ? { testFiles: p.testFiles } : {}),
      preview: p.preview !== false,
    });
  }

  if (name === 'page_machine_fork') {
    return runSpeculativeMachineForks(session, {
      ...str('domain'),
      ...str('topic'),
      ...str('drive'),
      candidates: Array.isArray(p.candidates) ? p.candidates : [],
    });
  }

  if (name === 'page_proc_debug') {
    const op = typeof p.op === 'string' ? p.op : 'inspect';
    const procsTopic = typeof p.procsTopic === 'string' ? p.procsTopic : 'procs';
    const pid = typeof p.pid === 'string' ? p.pid : '';
    if (!pid) throw Object.assign(new Error('page_proc_debug requires pid.'), { code: 'invalid_arguments' });
    const proc = /** @type {import('./proc-debugger.mjs').ProcSnapshot | null} */ (await session.query(procsTopic, { query: 'get', arguments: { pid } }).catch(() => null));
    if (op === 'replay') {
      return replayProcFromFrame(session, {
        ...str('domain'),
        procsTopic,
        ...str('vfsTopic'),
        pid,
        fromFrame: isPlainObject(p.fromFrame) ? p.fromFrame : proc,
        ...(Array.isArray(p.patchFiles) ? { patchFiles: p.patchFiles } : {}),
        ...(typeof p.stdin === 'string' ? { stdin: p.stdin } : {}),
        ...(typeof p.maxSteps === 'number' && Number.isSafeInteger(p.maxSteps) ? { maxSteps: p.maxSteps } : {}),
      });
    }
    const snapshots = Array.isArray(p.snapshots) ? p.snapshots : (proc ? [proc] : []);
    return buildProcExecutionTimeline(snapshots);
  }

  throw Object.assign(new Error(`Unknown sandbox MCP tool: ${name}`), { code: 'unknown_tool' });
}
