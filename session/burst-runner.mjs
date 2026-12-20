// SPDX-License-Identifier: MIT
/**
 * Native Daemon Burst Compute Executor (`session/burst-runner.mjs`).
 *
 * Subscribes to encrypted `tendril/burst/v1` signals on a Tendril page served by
 * `tendril agent run` / `tendril hub runner`, enforces strict sender authorization and
 * command allowlists, hydrates zero-copy CAS `inputTreeRef` workspaces into an isolated
 * temp directory, executes native toolchains (`cargo`, `docker`, `cmake`, `ffmpeg`, GPU/LLM),
 * streams live `burst.progress` updates, and returns output files back to Chronolog VFS.
 */

import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { spawn } from 'node:child_process';
import { BURST_JOB_FORMAT, BURST_SIGNAL_TOPIC } from '../contract/burst-compute.mjs';

const DEFAULT_ALLOWED_BINARIES = new Set([
  'cargo', 'rustc', 'rustup', 'cc', 'clang', 'gcc', 'cmake', 'ninja', 'make',
  'node', 'npm', 'pnpm', 'python3', 'pytest', 'go', 'zig', 'ffmpeg', 'ollama',
  'docker', 'podman', 'nix', 'playwright',
]);

function firstBinaryOf(cmd) {
  const tokens = String(cmd ?? '').trim().split(/\s+/u);
  for (const tok of tokens) {
    if (!tok) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue; // leading ENV=val
    return tok.split('/').pop()?.toLowerCase() ?? '';
  }
  return '';
}

async function isAuthorizedBurstSender(session, authorId) {
  if (!authorId) return false;
  try {
    if (typeof session.membership === 'function') {
      const m = await session.membership();
      const members = Array.isArray(m?.members) ? m.members : [];
      const found = members.find(x => x?.publicKey === authorId || x?.deviceKey === authorId || x?.id === authorId);
      if (found) return ['owner', 'administrator', 'admin', 'writer'].includes(String(found.role ?? '').toLowerCase());
    }
    if (typeof session.can === 'function') {
      return Boolean(await session.can('writer', authorId));
    }
  } catch {}
  return false;
}

async function hydrateInputTreeFromCas(session, treeRef, workDir) {
  if (!treeRef || typeof treeRef !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(treeRef)) return 0;
  const listHash = treeRef.slice('cas:sha256-'.length);
  const readBlob = async hash => {
    if (session?.cas) {
      const { readBlobDag } = await import('@chronolog/peer-session/kernel');
      const b = await readBlobDag(session.cas, hash, 'any').catch(() => null);
      if (b instanceof Uint8Array) return b;
    }
    if (typeof session?.content?.get === 'function') {
      return session.content.get(hash).catch(() => null);
    }
    return null;
  };
  const rawList = await readBlob(listHash);
  if (!rawList) return 0;
  const parsed = JSON.parse(new TextDecoder().decode(rawList));
  if (parsed?.format !== 'chronolog-file-list/v1' || !Array.isArray(parsed.files)) return 0;
  let count = 0;
  for (const [rel, ref] of parsed.files) {
    if (typeof rel !== 'string' || rel.includes('..') || rel.startsWith('/')) continue;
    if (typeof ref !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(ref)) continue;
    const bytes = await readBlob(ref.slice('cas:sha256-'.length));
    if (!bytes) continue;
    const full = join(workDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes);
    count++;
  }
  return count;
}

function collectModifiedFiles(workDir, vfsCwd, beforeMtimes, maxTotalBytes) {
  const out = [];
  let total = 0;
  const baseVfs = String(vfsCwd || '/shared').replace(/\/+$/u, '') || '/shared';
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'target') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const st = statSync(full);
        const rel = relative(workDir, full).replace(/\\/gu, '/');
        const prevMtime = beforeMtimes.get(rel);
        if (prevMtime !== undefined && st.mtimeMs <= prevMtime) continue;
        if (total + st.size > maxTotalBytes) continue;
        total += st.size;
        const buf = readFileSync(full);
        const isUtf8Text = /\.(?:mjs|js|ts|tsx|json|txt|md|css|html|rs|toml|py|c|h|wat)$/iu.test(rel);
        out.push(isUtf8Text
          ? { path: `${baseVfs}/${rel}`, text: buf.toString('utf8') }
          : { path: `${baseVfs}/${rel}`, bytes: new Uint8Array(buf) });
      }
    }
  };
  walk(workDir);
  return out;
}

/**
 * Attach a native burst compute executor to a served Chronolog page session.
 * Disabled by default unless `enabled: true` (opt-in for security!).
 */
export function attachNativeBurstRunner(session, {
  enabled = false,
  runnerId = `native-${process.platform}-${process.arch}`,
  allowBinaries = null,
  maxOutputBytes = 4 * 1024 * 1024,
  report = () => {},
  verifySender = null,
  signal = null,
} = {}) {
  if (!enabled || !session?.signals?.subscribe || !session?.signals?.send) {
    return { close() {}, enabled: false };
  }
  const allowed = allowBinaries instanceof Set
    ? allowBinaries
    : (Array.isArray(allowBinaries) ? new Set(allowBinaries.map(s => String(s).toLowerCase())) : DEFAULT_ALLOWED_BINARIES);
  const ac = new AbortController();
  const combined = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

  const sendSignal = payload => session.signals.send({ topic: BURST_SIGNAL_TOPIC, payload }).catch(() => {});

  const handleJob = async (job, authorId) => {
    const started = Date.now();
    if (!job || job.format !== BURST_JOB_FORMAT || typeof job.jobId !== 'string' || typeof job.cmd !== 'string') return;
    const okSender = typeof verifySender === 'function'
      ? await verifySender(authorId, job)
      : await isAuthorizedBurstSender(session, authorId);
    if (!okSender) {
      await sendSignal({ type: 'burst.result', jobId: job.jobId, runnerId, ok: false, exitCode: 126, stdout: '', stderr: 'Burst execution refused: sender is not an authorized writer.' });
      return;
    }
    const bin = firstBinaryOf(job.cmd);
    if (!allowed.has(bin)) {
      await sendSignal({ type: 'burst.result', jobId: job.jobId, runnerId, ok: false, exitCode: 126, stdout: '', stderr: `Burst execution refused: binary "${bin}" is not in the runner allowlist.` });
      return;
    }

    await sendSignal({ type: 'burst.ack', jobId: job.jobId, runnerId });
    report({ event: 'burst_start', jobId: job.jobId, cmd: job.cmd, authorId });

    const workDir = mkdtempSync(join(tmpdir(), 'tendril-burst-'));
    try {
      await hydrateInputTreeFromCas(session, job.inputTreeRef, workDir);
      const beforeMtimes = new Map();
      const snapshotMtimes = dir => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) snapshotMtimes(full);
          else if (entry.isFile()) beforeMtimes.set(relative(workDir, full).replace(/\\/gu, '/'), statSync(full).mtimeMs);
        }
      };
      snapshotMtimes(workDir);

      const timeoutMs = Math.max(5_000, Math.min(600_000, Number(job.timeoutMs) || 120_000));
      const { exitCode, stdout, stderr } = await new Promise(resolve => {
        const child = spawn('/bin/sh', ['-lc', job.cmd], {
          cwd: workDir,
          env: { ...process.env, ...(job.env && typeof job.env === 'object' ? job.env : {}) },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let outStr = '';
        let errStr = '';
        let lastProgress = 0;
        const cap = 256 * 1024;
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
        child.stdout.on('data', chunk => {
          const text = chunk.toString('utf8');
          if (outStr.length < cap) outStr += text.slice(0, cap - outStr.length);
          const now = Date.now();
          if (now - lastProgress >= 500) {
            lastProgress = now;
            void sendSignal({ type: 'burst.progress', jobId: job.jobId, runnerId, message: text.trim().split('\n').at(-1)?.slice(0, 160) ?? '' });
          }
        });
        child.stderr.on('data', chunk => {
          const text = chunk.toString('utf8');
          if (errStr.length < cap) errStr += text.slice(0, cap - errStr.length);
        });
        child.on('close', code => {
          clearTimeout(timer);
          resolve({ exitCode: code ?? 1, stdout: outStr, stderr: errStr });
        });
        child.on('error', err => {
          clearTimeout(timer);
          resolve({ exitCode: 127, stdout: outStr, stderr: String(err?.message ?? err) });
        });
      });

      const outputFiles = job.capabilities?.writeBack !== false
        ? collectModifiedFiles(workDir, job.cwd, beforeMtimes, maxOutputBytes)
        : [];
      const elapsedMs = Date.now() - started;
      await sendSignal({
        type: 'burst.result',
        jobId: job.jobId,
        runnerId,
        ok: exitCode === 0,
        exitCode,
        stdout,
        stderr,
        elapsedMs,
        outputFiles,
      });
      report({ event: 'burst_done', jobId: job.jobId, exitCode, elapsedMs, outputFiles: outputFiles.length });
    } finally {
      try { rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  };

  void (async () => {
    try {
      const stream = session.signals.subscribe({ topics: [BURST_SIGNAL_TOPIC], signal: combined });
      for await (const msg of stream) {
        if (combined.aborted) break;
        if (msg?.payload?.type === 'burst.exec' && msg.payload.job) {
          void handleJob(msg.payload.job, msg.authorId ?? msg.author ?? null);
        }
      }
    } catch {}
  })();

  return {
    enabled: true,
    runnerId,
    close() { ac.abort(); },
  };
}
