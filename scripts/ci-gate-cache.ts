#!/usr/bin/env node
// Cryptographic input-hash verdict cache for heavy CI deploy gates (`sea`, `self-host`,
// `browser-*`, `first-app-*`, `native-owner`, `sql-starter`, `performance`, and deploy substeps
// such as `shell-deploy` and `shared-images`).
//
// Each gate hashes the exact content of every tracked source/config/test input it depends on
// (plus runtime/container pins via `--extra KEY=VAL`). If a stored pass from an earlier run
// matches the exact digest and is within MAX_AGE_DAYS (7), the gate reuses that pass instead of
// rebuilding or re-running untouched suites. Set `TENDRILLER_TEST_CACHE_FULL=1` (weekly full run
// or manual `workflow_dispatch` `full: true`) to bypass reuse everywhere.
//
//   node scripts/ci-gate-cache.ts key <gate> [--extra K=V ...]
//   node scripts/ci-gate-cache.ts check <gate> <verdict.json> [--extra K=V ...] [--summary <md>]
//   node scripts/ci-gate-cache.ts write <gate> <verdict.json> [--commit SHA] [--extra K=V ...]
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
export const GATE_CACHE_VERSION = 'ci-gate-v1';
export const DEFAULT_MAX_AGE_DAYS = 7;

const IGNORED_DIRS = new Set(['node_modules', '.git', '.cache', '.results', 'test-results', 'dist', 'server/public']);

const CORE_BUILD_INPUTS = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'contract',
  'sdk',
  'kit',
  'plugin',
  'server',
  'tools',
  'docs/tutorial',
  'scripts/archive-metadata.ts',
  'scripts/build-output.ts',
  'scripts/deployment-bundle.ts',
  'scripts/lib',
  'scripts/onboarding.ts',
  'scripts/release-composition.ts',
  'scripts/runtime-manifest.ts',
  'scripts/session-pin.ts',
  'test/artifacts',
] as const;

export interface GateSpec {
  readonly inputs: readonly string[];
  readonly allowDistPaths?: readonly string[];
}

export const GATES: Readonly<Record<string, GateSpec>> = {
  sea: {
    inputs: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'contract',
      'sdk',
      'kit',
      'tools',
      'docs/tutorial',
      'scripts/archive-metadata.ts',
      'scripts/build-output.ts',
      'scripts/lib',
      'scripts/onboarding.ts',
      'scripts/release-composition.ts',
      'scripts/sea.ts',
      'scripts/sea-codesign.ts',
      'scripts/sea-node-pin.ts',
      'scripts/build-sea.ts',
      'scripts/test-sea.ts',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
      'test/artifacts',
    ],
  },
  'self-host': {
    inputs: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'contract',
      'sdk',
      'kit',
      'server',
      'tools',
      'docs/tutorial/shared',
      'scripts/archive-metadata.ts',
      'scripts/deployment-bundle.ts',
      'scripts/harness',
      'scripts/lib',
      'scripts/release-composition.ts',
      'scripts/runtime-manifest.ts',
      'scripts/test-dev-host.ts',
      'scripts/test-self-host.ts',
      'scripts/test-self-host-proxy.ts',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
      'test/artifacts',
    ],
  },
  'browser-1': {
    inputs: [
      ...CORE_BUILD_INPUTS,
      'scripts/harness',
      'scripts/start-ci-audio.sh',
      'scripts/test-browser.ts',
      'scripts/test/browser',
      'test/e2e',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
    ],
  },
  'browser-2': {
    inputs: [
      ...CORE_BUILD_INPUTS,
      'scripts/harness',
      'scripts/test-browser.ts',
      'scripts/test/browser',
      'test/e2e',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
    ],
  },
  'first-app-1': {
    inputs: [
      ...CORE_BUILD_INPUTS,
      'scripts/first-app-websocket-host.ts',
      'scripts/harness',
      'scripts/test-first-app.ts',
      'scripts/test-first-app-feedback.ts',
      'test/e2e',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
    ],
  },
  'first-app-2': {
    inputs: [
      ...CORE_BUILD_INPUTS,
      'scripts/first-app-websocket-host.ts',
      'scripts/harness',
      'scripts/test-first-app.ts',
      'scripts/test/collaboration-browser.ts',
      'scripts/test/collaboration.ts',
      'test/e2e',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
    ],
  },
  'native-owner': {
    inputs: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'contract',
      'sdk',
      'kit',
      'server',
      'tools',
      'scripts/archive-metadata.ts',
      'scripts/deployment-bundle.ts',
      'scripts/harness',
      'scripts/lib',
      'scripts/release-composition.ts',
      'scripts/runtime-manifest.ts',
      'scripts/test/collaboration.ts',
      'scripts/test/collaboration-native.ts',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
      'test/artifacts',
    ],
  },
  'sql-starter': {
    inputs: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'contract',
      'sdk',
      'kit',
      'server',
      'tools',
      'docs/tutorial/shared',
      'docs/tutorial/templates/notes',
      'docs/tutorial/templates/sql',
      'scripts/archive-metadata.ts',
      'scripts/deployment-bundle.ts',
      'scripts/harness',
      'scripts/lib',
      'scripts/onboarding.ts',
      'scripts/release-composition.ts',
      'scripts/runtime-manifest.ts',
      'scripts/session-pin.ts',
      'test/e2e/browser-sql-opening.playwright.config.ts',
      'test/e2e/sql-tutorial.spec.ts',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/agent-onboarding.yml',
      '.github/workflows/service.yml',
      'test/artifacts',
    ],
  },
  performance: {
    inputs: [
      ...CORE_BUILD_INPUTS,
      'scripts/bench',
      'scripts/harness',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/service.yml',
    ],
  },
  'shell-deploy': {
    inputs: ['server/wrangler.shell.jsonc', 'scripts/ci-gate-cache.ts'],
    allowDistPaths: ['dist/shell'],
  },
  'shared-images': {
    inputs: ['package.json', 'package-lock.json', 'scripts/fill-shared-images.ts', 'scripts/ci-gate-cache.ts'],
  },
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
  { base = root, extra = {} }: { base?: string; extra?: Record<string, string> } = {},
): { digest: string; key: string; fileCount: number } {
  const spec = GATES[gate];
  if (!spec) throw Error(`Unknown CI gate "${gate}". Expected one of: ${Object.keys(GATES).join(', ')}`);
  const hash = createHash('sha256');
  hash.update(`${GATE_CACHE_VERSION}\0gate:${gate}\0`);
  for (const k of Object.keys(extra).sort()) {
    hash.update(`extra:${k}=${extra[k]}\0`);
  }
  const seen = new Set<string>();
  let fileCount = 0;

  const walk = (absPath: string, allowDist: boolean): void => {
    const rel = relative(base, absPath).split('\\').join('/');
    if (!allowDist && (IGNORED_DIRS.has(rel) || IGNORED_DIRS.has(rel.split('/')[0] ?? ''))) return;
    if (seen.has(rel)) return;
    seen.add(rel);
    if (!existsSync(absPath)) {
      hash.update(`missing:${rel}\0`);
      return;
    }
    const stat = lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      hash.update(`link:${rel}->${readlinkSync(absPath)}\0`);
      fileCount += 1;
      return;
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(absPath).sort()) {
        if (!allowDist && IGNORED_DIRS.has(name)) continue;
        walk(join(absPath, name), allowDist);
      }
      return;
    }
    const bytes = readFileSync(absPath);
    const fileDigest = createHash('sha256').update(bytes).digest('hex');
    const execFlag = stat.mode & 0o111 ? '+x' : '';
    hash.update(`file:${rel}:${execFlag}:${fileDigest}\0`);
    fileCount += 1;
  };

  for (const rel of [...spec.inputs].sort()) walk(join(base, rel), false);
  for (const rel of [...(spec.allowDistPaths ?? [])].sort()) walk(join(base, rel), true);

  const digest = hash.digest('hex');
  return { digest, key: `${GATE_CACHE_VERSION}-${gate}-${digest}`, fileCount };
}

export function checkVerdict(
  gate: string,
  verdictPath: string,
  {
    base = root,
    extra = {},
    full = process.env.TENDRILLER_TEST_CACHE_FULL === '1' || process.env.TENDRILLER_TEST_CACHE_FULL === 'true',
    maxAgeDays = Number(process.env.TENDRILLER_TEST_CACHE_MAX_AGE_DAYS || DEFAULT_MAX_AGE_DAYS),
    nowMs = Date.now(),
  }: { base?: string; extra?: Record<string, string>; full?: boolean; maxAgeDays?: number; nowMs?: number } = {},
): { hit: boolean; digest: string; key: string; fileCount: number; reason: string; verdict?: GateVerdict } {
  const { digest, key, fileCount } = hashGateInputs(gate, { base, extra });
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
  { base = root, extra = {}, commit = process.env.GITHUB_SHA || 'local', now = new Date() }: {
    base?: string;
    extra?: Record<string, string>;
    commit?: string;
    now?: Date;
  } = {},
): GateVerdict {
  const { digest } = hashGateInputs(gate, { base, extra });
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

function parseFlags(args: string[]): { positionals: string[]; extra: Record<string, string>; commit?: string; summary?: string; githubOutput?: string } {
  const positionals: string[] = [];
  const extra: Record<string, string> = {};
  let commit: string | undefined;
  let summary: string | undefined;
  let githubOutput: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--extra') {
      const pair = args[++i];
      if (!pair || !pair.includes('=')) throw Error('--extra requires KEY=VALUE');
      const eq = pair.indexOf('=');
      extra[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg === '--commit') commit = args[++i];
    else if (arg === '--summary') summary = args[++i];
    else if (arg === '--github-output') githubOutput = args[++i];
    else if (arg.startsWith('--')) throw Error(`Unknown flag ${arg}`);
    else positionals.push(arg);
  }
  return { positionals, extra, commit, summary, githubOutput };
}

function emitOutput(pairs: Record<string, string>, outPath?: string): void {
  const lines = Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join('');
  if (outPath) appendFileSync(outPath, lines);
  else process.stdout.write(lines);
}

function main(argv: string[]): number {
  const { positionals, extra, commit, summary, githubOutput } = parseFlags(argv);
  const [command, gate, verdictPath] = positionals;
  if (command === 'key' && gate) {
    const { key, digest, fileCount } = hashGateInputs(gate, { extra });
    emitOutput({ key, digest, files: String(fileCount) }, githubOutput ?? process.env.GITHUB_OUTPUT);
    console.log(`[ci-gate-cache] ${gate}: ${key} (${fileCount} inputs)`);
    return 0;
  }
  if (command === 'check' && gate && verdictPath) {
    const result = checkVerdict(gate, resolve(verdictPath), { extra });
    emitOutput({ hit: String(result.hit), digest: result.digest, key: result.key }, githubOutput ?? process.env.GITHUB_OUTPUT);
    const line = `[ci-gate-cache] ${gate}: ${result.hit ? 'HIT' : 'MISS'} — ${result.reason}`;
    console.log(line);
    const summaryFile = summary ?? process.env.GITHUB_STEP_SUMMARY;
    if (summaryFile) appendFileSync(summaryFile, `- **${gate}**: ${result.hit ? 'reused cached pass' : 'running fresh'} (${result.reason})\n`);
    return 0;
  }
  if (command === 'write' && gate && verdictPath) {
    const verdict = writeVerdict(gate, resolve(verdictPath), { extra, commit });
    console.log(`[ci-gate-cache] wrote ${gate} verdict (${verdict.digest.slice(0, 12)}) to ${verdictPath}`);
    return 0;
  }
  throw Error('usage: node scripts/ci-gate-cache.ts key|check|write <gate> [<verdict.json>] [--extra K=V] [--commit SHA]');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
