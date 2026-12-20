// Pure, layer-neutral MCP dispatcher for Chronolog OS / sandbox / Desktop tools (`contract/` layer).
// Shared by BOTH Hosted MCP (`server/src/mcp-participant.ts`) and local stdio MCP (`tools/cli/lib/mcp-stdio.mjs`)
// so argument normalization, read/write access classification, and invocation semantics never drift.
import {
  desktopDrawExcalidraw,
  desktopNotebookRun,
  desktopOpenApp,
  desktopSnapshot,
  execOsSandbox,
  forkAndTestSandbox,
  invokeLogTool,
  notebookSandboxOp,
  pageEnvApply,
  pageFsOp,
  pagePackageInstall,
  runSourceCheck,
} from './sandbox-tools.mjs';
import { runSandboxTestSuite } from './sandbox-test-runner.mjs';
import { runSpeculativeMachineForks } from './machine-fork-compare.mjs';
import { buildProcExecutionTimeline, replayProcFromFrame } from './proc-debugger.mjs';
import { classifyComputeTarget } from './burst-compute.mjs';

export const SANDBOX_MCP_TOOL_NAMES = new Set([
  'page_tool_run',
  'page_os_exec',
  'page_fs',
  'page_fork_and_test',
  'page_notebook',
  'desktop_snapshot',
  'desktop_open_app',
  'desktop_draw_excalidraw',
  'desktop_notebook_run',
  'page_env_apply',
  'page_package_install',
  'source_check',
  'page_test',
  'page_machine_fork',
  'page_proc_debug',
  'page_burst_classify',
]);

export const isSandboxMcpTool = (name) => SANDBOX_MCP_TOOL_NAMES.has(name);

/**
 * Shared JSON schema specifications for the unified Dev Box MCP tools, consumed by BOTH
 * Hosted Cloud MCP (`server/src/mcp-gateway.ts`) and local stdio MCP (`tools/cli/lib/mcp-stdio.mjs`)
 * so tool discovery and validation stay 100% in sync.
 */
export const DEVBOX_MCP_TOOL_SPECS = Object.freeze([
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
    name: 'page_burst_classify',
    description: 'Classify whether a shell workload should execute instantaneously inside the browser Wasm Dev Box or burst to an attached native tendril daemon/cloud runner.',
    scope: 'applications:read',
    readOnly: true,
    properties: {
      cmd: { type: 'string', minLength: 1, maxLength: 4096 },
      mode: { type: 'string', enum: ['auto', 'wasm-only', 'burst-only'] },
      extraBurstPrefixes: { type: 'array', items: { type: 'string', maxLength: 128 } },
    },
    required: ['cmd'],
  },
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Determine whether a sandbox MCP tool invocation requires `'read'` or `'write'` permission.
 */
export function sandboxMcpToolAccess(name, params = {}) {
  const p = isPlainObject(params) ? params : {};
  if (name === 'page_tool_run') return p.preview !== false ? 'read' : 'write';
  if (name === 'page_os_exec') return (p.preview === true || p.ephemeral === 'always') ? 'read' : 'write';
  if (name === 'page_fs') {
    const op = typeof p.op === 'string' ? p.op : 'read';
    return (op === 'read' || op === 'list' || op === 'symbols' || op === 'search') ? 'read' : 'write';
  }
  if (name === 'page_fork_and_test') {
    const needsWrite = p.publishOnPass === true || (typeof p.proposeTitle === 'string' && p.proposeTitle.trim().length > 0);
    return needsWrite ? 'write' : 'read';
  }
  if (name === 'page_notebook') {
    const op = typeof p.op === 'string' ? p.op : 'status';
    return (op === 'status' || op === 'outputs') ? 'read' : 'write';
  }
  if (name === 'desktop_snapshot' || name === 'source_check' || name === 'page_machine_fork' || name === 'page_proc_debug' || name === 'page_burst_classify') return 'read';
  if (name === 'page_test') return p.preview !== false ? 'read' : 'write';
  if (name === 'desktop_open_app' || name === 'desktop_draw_excalidraw' || name === 'desktop_notebook_run') return 'write';
  if (name === 'page_env_apply' || name === 'page_package_install') return p.preview !== false ? 'read' : 'write';
  return 'write';
}

/**
 * Dispatch a sandbox/OS/Desktop MCP tool against a Chronolog `LogApplicationSession`.
 */
export async function dispatchSandboxMcpTool(session, name, params = {}, { deviceKey = null } = {}) {
  const p = isPlainObject(params) ? params : {};
  const str = (key) => (typeof p[key] === 'string' ? { [key]: p[key] } : {});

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
      ...(p.attest !== undefined ? { attest: p.attest } : {}),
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
      ...(p.attest !== undefined ? { attest: p.attest } : {}),
      ...str('operationId'),
    });
  }

  if (name === 'page_fs') {
    return pageFsOp(session, {
      op: typeof p.op === 'string' ? p.op : 'read',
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
      ...(typeof p.expectedVersion === 'string' || Number.isSafeInteger(p.expectedVersion) ? { expectedVersion: p.expectedVersion } : {}),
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

  if (name === 'page_notebook') {
    return notebookSandboxOp(session, {
      op: typeof p.op === 'string' ? p.op : 'status',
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

  if (name === 'page_env_apply') {
    return pageEnvApply(session, {
      lock: isPlainObject(p.lock) ? p.lock : null,
      ...str('topic'),
      ...str('drive'),
      ...str('sqlTopic'),
      ...str('domain'),
      prune: p.prune === true,
      preview: p.preview !== false,
      ...str('operationId'),
    });
  }

  if (name === 'page_package_install') {
    return pagePackageInstall(session, {
      kind: p.kind === 'gui' ? 'gui' : 'cli',
      name: typeof p.name === 'string' ? p.name : '',
      ...str('title'),
      ...str('description'),
      ...str('vfsPath'),
      ...str('wasmBase64'),
      ...str('packageBase64'),
      ...(typeof p.strip === 'boolean' ? { strip: p.strip } : {}),
      ...(p.base !== undefined ? { base: typeof p.base === 'string' ? p.base : null } : {}),
      remove: p.remove === true,
      ...str('topic'),
      ...str('domain'),
      preview: p.preview !== false,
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
      ...(isPlainObject(p.sourceFiles) ? { sourceFiles: p.sourceFiles } : {}),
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
    const proc = await session.query(procsTopic, { query: 'get', arguments: { pid } }).catch(() => null);
    if (op === 'replay') {
      return replayProcFromFrame(session, {
        ...str('domain'),
        procsTopic,
        ...str('vfsTopic'),
        pid,
        fromFrame: isPlainObject(p.fromFrame) ? p.fromFrame : proc,
        ...(Array.isArray(p.patchFiles) ? { patchFiles: p.patchFiles } : {}),
        ...(typeof p.stdin === 'string' ? { stdin: p.stdin } : {}),
        ...(Number.isSafeInteger(p.maxSteps) ? { maxSteps: p.maxSteps } : {}),
      });
    }
    const snapshots = Array.isArray(p.snapshots) ? p.snapshots : (proc ? [proc] : []);
    return buildProcExecutionTimeline(snapshots);
  }

  if (name === 'page_burst_classify') {
    return classifyComputeTarget(typeof p.cmd === 'string' ? p.cmd : '', {
      ...(typeof p.mode === 'string' ? { mode: p.mode } : {}),
      ...(Array.isArray(p.extraBurstPrefixes) ? { extraBurstPrefixes: p.extraBurstPrefixes } : {}),
    });
  }

  throw Object.assign(new Error(`Unknown sandbox MCP tool: ${name}`), { code: 'unknown_tool' });
}
