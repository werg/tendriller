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
export const BURST_SIGNAL_TOPIC = 'tendril/burst/v1';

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

/**
 * Create a browser/client burst runner adapter backed by `session.signals` (`tendril/burst/v1`).
 * Sends signed `burst.exec` requests to any connected native `tendril` daemon running
 * `attachNativeBurstRunner`, streams `burst.progress` updates, and fails closed if no daemon
 * acknowledges within `ackTimeoutMs`.
 */
export function createSignalBurstClient(session, {
  ackTimeoutMs = 2500,
  timeoutMs = 120_000,
} = {}) {
  if (!session?.signals?.send || !session?.signals?.subscribe) return null;
  return {
    async execute(job, { onProgress = () => {} } = {}) {
      const ac = new AbortController();
      const jobTimeout = Math.max(5_000, Number(job?.timeoutMs ?? timeoutMs));
      let acked = false;
      let done = false;

      return new Promise((resolve) => {
        const finish = (res) => {
          if (done) return;
          done = true;
          clearTimeout(ackTimer);
          clearTimeout(hardTimer);
          ac.abort();
          resolve(res);
        };

        const ackTimer = setTimeout(() => {
          if (!acked) {
            finish({
              ok: false,
              code: 'BURST_RUNNER_UNAVAILABLE',
              exitCode: 127,
              stdout: '',
              stderr: 'No native burst compute runner acknowledged within 2.5s. Start `tendril agent run` with TENDRIL_ALLOW_BURST=1 (or `--allow-burst`) on a connected machine.',
            });
          }
        }, ackTimeoutMs);

        const hardTimer = setTimeout(() => {
          finish({
            ok: false,
            code: 'BURST_JOB_TIMEOUT',
            exitCode: 124,
            stdout: '',
            stderr: `Burst job "${job.cmd}" timed out after ${Math.round(jobTimeout / 1000)}s.`,
          });
        }, jobTimeout);

        (async () => {
          try {
            const stream = session.signals.subscribe({ topics: [BURST_SIGNAL_TOPIC], signal: ac.signal });
            await session.signals.send({
              topic: BURST_SIGNAL_TOPIC,
              payload: { type: 'burst.exec', job },
            });
            for await (const msg of stream) {
              if (ac.signal.aborted) break;
              const p = msg?.payload;
              if (!p || p.jobId !== job.jobId) continue;
              if (p.type === 'burst.ack') {
                acked = true;
                onProgress(`Burst runner ${p.runnerId ?? 'native'} accepted "${job.cmd}"…`);
              } else if (p.type === 'burst.progress') {
                acked = true;
                if (typeof p.message === 'string' && p.message) onProgress(p.message);
              } else if (p.type === 'burst.result') {
                acked = true;
                finish({
                  ok: Boolean(p.ok),
                  runnerId: p.runnerId ?? null,
                  exitCode: Number(p.exitCode ?? (p.ok ? 0 : 1)),
                  stdout: String(p.stdout ?? ''),
                  stderr: String(p.stderr ?? ''),
                  elapsedMs: Number(p.elapsedMs ?? 0),
                  outputFiles: Array.isArray(p.outputFiles) ? p.outputFiles : [],
                });
                break;
              }
            }
          } catch (err) {
            finish({
              ok: false,
              code: 'BURST_TRANSPORT_ERROR',
              exitCode: 1,
              stdout: '',
              stderr: String(err?.message ?? err),
            });
          }
        })();
      });
    },
  };
}
