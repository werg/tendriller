#!/usr/bin/env node
// Verdict cache for the heavy CI gates (`sea`, `self-host`, `browser-*`, `first-app-*`,
// `native-owner`, `sql-starter`, `performance`).
//
// A gate's digest covers every git-tracked file except the few paths the gate cannot read
// (`GATES`), plus the Node version and platform. So a new directory is an input from its first
// commit, workflow pins (container image, Caddy) count through the tracked workflow files, and
// what a job builds or fetches (untracked) never changes the digest between `check` and `write`.
// A stored pass with the exact digest, no older than MAX_AGE_DAYS (7), stands in for a run. Set
// `TENDRILLER_TEST_CACHE_FULL=1` (weekly full run or manual `full: true`) to bypass reuse.
//
//   node scripts/ci-gate-cache.ts key <gate>
//   node scripts/ci-gate-cache.ts check <gate> <verdict.json> [--summary <md>]
//   node scripts/ci-gate-cache.ts write <gate> <verdict.json> [--commit SHA]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
export const GATE_CACHE_VERSION = 'ci-gate-v2';
export const DEFAULT_MAX_AGE_DAYS = 7;

/** Tracked paths no gate reads: agent configuration and the live review scripts. */
const NEVER_READ = ['.agents/', '.claude/', '.codex/', 'scripts/review/'] as const;
const NOT_BENCH = [...NEVER_READ, 'scripts/bench/'] as const;

/**
 * Per gate, the tracked path prefixes it does not depend on. Everything else is an input: add a
 * prefix here only when nothing the gate builds or runs reads it.
 */
export const GATES: Readonly<Record<string, readonly string[]>> = {
  // The executable embeds the SDK, kit and tools, never the service.
  sea: [...NOT_BENCH, 'server/'],
  'self-host': NOT_BENCH,
  'browser-1': NOT_BENCH,
  'browser-2': NOT_BENCH,
  'first-app-1': NOT_BENCH,
  'first-app-2': NOT_BENCH,
  'native-owner': NOT_BENCH,
  'sql-starter': NOT_BENCH,
  performance: NEVER_READ,
};

export interface GateVerdict {
  format: 'tendriller-ci-gate/v1';
  gate: string;
  digest: string;
  commit: string;
  recordedAt: string;
}

export function hashGateInputs(
  gate: string,
  { base = root, nodeVersion = process.version }: { base?: string; nodeVersion?: string } = {},
): { digest: string; key: string; fileCount: number } {
  const ignored = GATES[gate];
  if (!ignored) throw Error(`Unknown CI gate "${gate}". Expected one of: ${Object.keys(GATES).join(', ')}`);
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: base, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(path => path && !ignored.some(prefix => path.startsWith(prefix)))
    .sort();
  if (!tracked.length) throw Error(`No tracked files under ${base}: nothing to key "${gate}" on`);
  const hash = createHash('sha256');
  hash.update(`${GATE_CACHE_VERSION}\0gate:${gate}\0node:${nodeVersion}\0${process.platform}-${process.arch}\0`);
  for (const path of tracked) {
    const full = join(base, path);
    let stat;
    try { stat = lstatSync(full); } catch { hash.update(`missing:${path}\0`); continue; }
    if (stat.isSymbolicLink()) hash.update(`link:${path}->${readlinkSync(full)}\0`);
    else if (stat.isDirectory()) hash.update(`dir:${path}\0`);
    else hash.update(`file:${path}:${stat.mode & 0o111 ? '+x' : ''}:${createHash('sha256').update(readFileSync(full)).digest('hex')}\0`);
  }
  const digest = hash.digest('hex');
  return { digest, key: `${GATE_CACHE_VERSION}-${gate}-${digest}`, fileCount: tracked.length };
}

export function checkVerdict(
  gate: string,
  verdictPath: string,
  {
    base = root,
    full = process.env.TENDRILLER_TEST_CACHE_FULL === '1' || process.env.TENDRILLER_TEST_CACHE_FULL === 'true',
    maxAgeDays = Number(process.env.TENDRILLER_TEST_CACHE_MAX_AGE_DAYS || DEFAULT_MAX_AGE_DAYS),
    nowMs = Date.now(),
  }: { base?: string; full?: boolean; maxAgeDays?: number; nowMs?: number } = {},
): { hit: boolean; digest: string; key: string; fileCount: number; reason: string; verdict?: GateVerdict } {
  const { digest, key, fileCount } = hashGateInputs(gate, { base });
  if (full) return { hit: false, digest, key, fileCount, reason: 'full run requested (TENDRILLER_TEST_CACHE_FULL=1)' };
  if (!existsSync(verdictPath)) return { hit: false, digest, key, fileCount, reason: 'no cached verdict for current inputs' };
  let parsed: GateVerdict;
  try {
    parsed = JSON.parse(readFileSync(verdictPath, 'utf8')) as GateVerdict;
  } catch {
    return { hit: false, digest, key, fileCount, reason: 'unreadable cached verdict' };
  }
  if (parsed.format !== 'tendriller-ci-gate/v1' || parsed.gate !== gate || parsed.digest !== digest) {
    return { hit: false, digest, key, fileCount, reason: 'cached verdict digest mismatch' };
  }
  const ageMs = nowMs - Date.parse(parsed.recordedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > maxAgeDays * 86_400_000) {
    return { hit: false, digest, key, fileCount, reason: `cached verdict older than ${maxAgeDays} days` };
  }
  return {
    hit: true,
    digest,
    key,
    fileCount,
    verdict: parsed,
    reason: `reused pass from ${parsed.commit.slice(0, 12)} (${parsed.recordedAt}, ${fileCount} inputs, sha256:${digest.slice(0, 12)})`,
  };
}

export function writeVerdict(
  gate: string,
  verdictPath: string,
  { base = root, commit = process.env.GITHUB_SHA || 'local', now = new Date() }: {
    base?: string;
    commit?: string;
    now?: Date;
  } = {},
): GateVerdict {
  const { digest } = hashGateInputs(gate, { base });
  const verdict: GateVerdict = {
    format: 'tendriller-ci-gate/v1',
    gate,
    digest,
    commit,
    recordedAt: now.toISOString(),
  };
  mkdirSync(dirname(verdictPath), { recursive: true });
  writeFileSync(verdictPath, JSON.stringify(verdict, null, 2) + '\n');
  return verdict;
}

function parseFlags(args: string[]): { positionals: string[]; commit?: string; summary?: string; githubOutput?: string } {
  const positionals: string[] = [];
  let commit: string | undefined;
  let summary: string | undefined;
  let githubOutput: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--commit') commit = args[++i];
    else if (arg === '--summary') summary = args[++i];
    else if (arg === '--github-output') githubOutput = args[++i];
    else if (arg.startsWith('--')) throw Error(`Unknown flag ${arg}`);
    else positionals.push(arg);
  }
  return { positionals, commit, summary, githubOutput };
}

function emitOutput(pairs: Record<string, string>, outPath?: string): void {
  const lines = Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join('');
  if (outPath) appendFileSync(outPath, lines);
  else process.stdout.write(lines);
}

function main(argv: string[]): number {
  const { positionals, commit, summary, githubOutput } = parseFlags(argv);
  const [command, gate, verdictPath] = positionals;
  if (command === 'key' && gate) {
    const { key, digest, fileCount } = hashGateInputs(gate);
    emitOutput({ key, digest, files: String(fileCount) }, githubOutput ?? process.env.GITHUB_OUTPUT);
    console.log(`[ci-gate-cache] ${gate}: ${key} (${fileCount} inputs)`);
    return 0;
  }
  if (command === 'check' && gate && verdictPath) {
    const result = checkVerdict(gate, resolve(verdictPath));
    emitOutput({ hit: String(result.hit), digest: result.digest, key: result.key }, githubOutput ?? process.env.GITHUB_OUTPUT);
    const line = `[ci-gate-cache] ${gate}: ${result.hit ? 'HIT' : 'MISS'} — ${result.reason}`;
    console.log(line);
    const summaryFile = summary ?? process.env.GITHUB_STEP_SUMMARY;
    if (summaryFile) appendFileSync(summaryFile, `- **${gate}**: ${result.hit ? 'reused cached pass' : 'running fresh'} (${result.reason})\n`);
    return 0;
  }
  if (command === 'write' && gate && verdictPath) {
    const verdict = writeVerdict(gate, resolve(verdictPath), { commit });
    console.log(`[ci-gate-cache] wrote ${gate} verdict (${verdict.digest.slice(0, 12)}) to ${verdictPath}`);
    return 0;
  }
  throw Error('usage: node scripts/ci-gate-cache.ts key|check|write <gate> [<verdict.json>] [--commit SHA]');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
