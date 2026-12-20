// SPDX-License-Identifier: MIT
/**
 * Hybrid In-Browser Wasm ↔ Local/Cloud Burst Compute Router (`tendriller/burst-job/v1`).
 *
 * Portable across browsers, Workers, and Node (zero `@chronolog/*` or `node:*` imports).
 *
 * Keeps fast, hermetic dev commands (`rg`, `jq`, `wcc`, `tendril-build`, `python3`, `js`,
 * `npm install`, `sqlite3`) instant inside the browser Wasm Dev Box while routing heavy native
 * workloads (`cargo build --release`, `docker`, `cmake`, `ffmpeg`, `ollama`, `gpu`, or explicit
 * `burst <cmd>`) to an authorized connected `tendril` native daemon over the existing Chronolog
 * workspace + CAS `writeTree` + `agent/request` / `signals` protocol.
 */

import { buildVfsCasWriteFacts, resolveVfsBlobUploader } from './vfs-write-tree.mjs';

export const BURST_JOB_FORMAT = 'tendriller/burst-job/v1';

const DEFAULT_BURST_PREFIXES = Object.freeze([
  'cargo build',
  'cargo test',
  'cargo check',
  'rustc',
  'docker',
  'podman',
  'cmake',
  'ninja',
  'ffmpeg',
  'ollama',
  'llama',
  'nvcc',
  'nvidia-smi',
  'nix build',
  'nix develop',
  'playwright',
]);

const DEFAULT_WASM_SAFE_CMDS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'fd', 'find', 'jq', 'sed', 'awk',
  'wcc', 'wasm-tools', 'tendril-build', 'js', 'node', 'python3', 'python', 'sqlite3',
  'npm', 'pip', 'git', 'make', 'sh', 'bash', 'echo', 'mkdir', 'cp', 'mv', 'rm', 'touch',
]);

/**
 * Classify whether a shell command should run instantaneously inside the browser Wasm sandbox
 * or burst to a connected native `tendril` daemon / cloud runner.
 */
export function classifyComputeTarget(rawCmd, {
  mode = 'auto', // 'auto' | 'wasm-only' | 'burst-only'
  extraBurstPrefixes = [],
  allowExplicitBurst = true,
} = {}) {
  const trimmed = String(rawCmd ?? '').trim();
  if (!trimmed) return { target: 'wasm-sandbox', cleanCmd: '', reason: 'empty' };

  // Explicit `burst <cmd>` or `@burst <cmd>` prefix always requests offload (unless wasm-only).
  const explicit = /^(?:burst|@burst|offload)\s+(.+)$/su.exec(trimmed);
  if (explicit) {
    if (mode === 'wasm-only' || !allowExplicitBurst) {
      return { target: 'wasm-sandbox', cleanCmd: explicit[1].trim(), reason: 'burst_disabled_by_policy', explicit: true };
    }
    return { target: 'burst', cleanCmd: explicit[1].trim(), reason: 'explicit_burst_prefix', explicit: true };
  }

  if (mode === 'wasm-only') return { target: 'wasm-sandbox', cleanCmd: trimmed, reason: 'policy_wasm_only', explicit: false };
  if (mode === 'burst-only') return { target: 'burst', cleanCmd: trimmed, reason: 'policy_burst_only', explicit: false };

  const lower = trimmed.toLowerCase();
  const prefixes = [...DEFAULT_BURST_PREFIXES, ...(Array.isArray(extraBurstPrefixes) ? extraBurstPrefixes : [])];
  for (const p of prefixes) {
    const pl = String(p).toLowerCase();
    if (lower === pl || lower.startsWith(`${pl} `) || lower.startsWith(`${pl}\t`)) {
      return { target: 'burst', cleanCmd: trimmed, reason: `heavy_native_toolchain:${pl}`, explicit: false };
    }
  }

  const firstToken = lower.split(/\s+/u, 1)[0];
  if (DEFAULT_WASM_SAFE_CMDS.has(firstToken)) {
    return { target: 'wasm-sandbox', cleanCmd: trimmed, reason: 'hermetic_wasm_builtin', explicit: false };
  }

  return { target: 'wasm-sandbox', cleanCmd: trimmed, reason: 'default_wasm_sandbox', explicit: false };
}

/**
 * Create a signed-ready `tendriller/burst-job/v1` offload envelope with zero-copy CAS workspace
 * input references (`inputTreeRef` + `inputHashes`) and explicit capability bounds.
 */
export function createBurstJobRequest({
  jobId = `burst-${globalThis.crypto.randomUUID()}`,
  cmd,
  cwd = '/shared',
  env = {},
  inputTreeRef = null,
  inputHashes = [],
  requesterKey = null,
  timeoutMs = 120_000,
  capabilities = { network: false, gpu: false, writeBack: true },
} = {}) {
  const cleanCmd = String(cmd ?? '').trim();
  if (!cleanCmd) throw new Error('Burst job requires a non-empty command.');
  return {
    format: BURST_JOB_FORMAT,
    jobId: String(jobId),
    cmd: cleanCmd,
    cwd: String(cwd || '/shared'),
    env: env && typeof env === 'object' ? { ...env } : {},
    inputTreeRef: inputTreeRef ?? null,
    inputHashes: Array.isArray(inputHashes) ? [...inputHashes] : [],
    requesterKey: requesterKey ?? null,
    timeoutMs: Math.max(5_000, Math.min(900_000, Number(timeoutMs) || 120_000)),
    capabilities: {
      network: Boolean(capabilities?.network),
      gpu: Boolean(capabilities?.gpu),
      writeBack: capabilities?.writeBack !== false,
    },
    createdAtMs: Date.now(),
  };
}

/**
 * Snapshot a VFS workspace directory into an immutable CAS tree (zero-copy offload payload),
 * submit a `tendriller/burst-job/v1` request to an authorized native runner, stream output,
 * and apply returned output artifacts back to VFS via CAS `writeTree` / `os.writeFiles`.
 */
export async function dispatchBurstCommand({
  session = null,
  os = null,
  domain = null,
  cmd,
  cwd = '/shared',
  inputFiles = null,
  env = {},
  capabilities = { network: false, gpu: false, writeBack: true },
  timeoutMs = 120_000,
  runner = null,
  onProgress = () => {},
} = {}) {
  if (!runner || typeof runner.execute !== 'function') {
    return {
      ok: false,
      code: 'BURST_RUNNER_UNAVAILABLE',
      exitCode: 127,
      stdout: '',
      stderr: 'No native burst compute runner is connected to this Tendril. Attach a local machine with `tendril agent run` (or `tendril hub runner`) to burst heavy native commands.',
    };
  }

  let inputTreeRef = null;
  let inputHashes = [];
  if (Array.isArray(inputFiles) && inputFiles.length > 0 && session) {
    onProgress(`Snapshotting ${inputFiles.length} workspace file(s) to CAS…`);
    const putBlob = await resolveVfsBlobUploader(session, { domain });
    if (putBlob) {
      const { facts } = await buildVfsCasWriteFacts(inputFiles, { putBlob, checkDirExists: async () => false });
      const treeUpdate = facts[0]?.updates?.find(u => u.command === 'writeTree');
      if (treeUpdate) {
        inputTreeRef = treeUpdate.input.arguments.tree;
        inputHashes = facts[0].hashes;
      }
    }
  }

  const request = createBurstJobRequest({
    cmd,
    cwd,
    env,
    inputTreeRef,
    inputHashes,
    timeoutMs,
    capabilities,
  });

  onProgress(`Offloading "${request.cmd}" to native burst runner…`);
  const result = await runner.execute(request, { onProgress });

  // Write returned artifacts back to VFS cleanly when writeBack is enabled.
  let writtenFiles = 0;
  if (capabilities.writeBack !== false && Array.isArray(result?.outputFiles) && result.outputFiles.length > 0 && os?.writeFiles) {
    onProgress(`Syncing ${result.outputFiles.length} output artifact(s) back into Chronolog VFS…`);
    await os.writeFiles(result.outputFiles);
    writtenFiles = result.outputFiles.length;
  }

  return {
    ok: Boolean(result?.ok && (result?.exitCode ?? 0) === 0),
    jobId: request.jobId,
    target: 'burst',
    runnerId: result?.runnerId ?? null,
    exitCode: Number(result?.exitCode ?? (result?.ok ? 0 : 1)),
    stdout: String(result?.stdout ?? ''),
    stderr: String(result?.stderr ?? ''),
    elapsedMs: Number(result?.elapsedMs ?? 0),
    writtenFiles,
  };
}
