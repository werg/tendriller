// The test-result store: one content-addressed JSON entry per passing run of a test file.
//
//   <store>/entries/<digest>.json   { version, suite, file, key, keyDigest, inputs, commit, passedAt, durationMs, tests }
//   <store>/durations.json          last measured seconds per unit (any outcome), for shard planning
//
// `digest` hashes the key and the inputs together: the "inputs digest" a reuse report names.
// The key holds everything that is not a file: Node version, OS, lockfiles, the suite's runner
// flags and working directory, the allowed environment, and the tracer version.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TRACER_VERSION } from './tracer-version.ts';
import { inputCount, validateInputs, type InputContext, type InputSet } from './inputs.ts';
import type { SuiteSpec } from './suites.ts';

export const STORE_VERSION = 1;
const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** A stable JSON encoding (sorted object keys) for digests. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Environment variables a test may read, by exact name or prefix. Their values are part of the
// key; every other variable is assumed not to change a test's outcome (TMPDIR and HOME change per
// run; what tests read under them is traced as files). Add a name here when a test starts to
// depend on one.
export const ENV_EXACT = ['CI', 'GITHUB_ACTIONS', 'NO_MINIFY', 'TZ', 'LANG', 'LANGUAGE', 'NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'FORCE_COLOR', 'NO_COLOR'];
export const ENV_PREFIXES = ['TENDRIL', 'CHRONOLOG', 'E2E_', 'FIRST_APP_', 'PLAYWRIGHT_', 'LC_', 'VITEST'];
// Set by the runner itself or per run; never part of the key.
const ENV_IGNORED = /^(TENDRILLER_TEST_(TRACE|CACHE)|TENDRILLER_BUILD_CACHE)/;

export interface OsIdentity {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  distro: string;
  glibc: string;
}

export interface RunKey {
  store: number;
  tracer: number;
  node: string;
  os: OsIdentity;
  lockfiles: { root: string | null; tools: string | null };
  env: Record<string, string | undefined>;
}

export interface FileKey extends RunKey {
  suite: { name: string; cwd?: string; flags?: string[] };
  file: string;
}

export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
}

export interface StoreEntry {
  version: number;
  digest: string;
  suite: string;
  file: string;
  key: FileKey;
  keyDigest: string;
  inputs: InputSet;
  inputCount: number;
  commit: string | null;
  passedAt: string;
  durationMs: number;
  tests: TestCounts | null;
}

export type LookupResult =
  | { entry: StoreEntry; digest: string; why?: undefined }
  | { entry: null; why: string; digest?: undefined };

export function envForKey(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env)
    .filter(([name]) => !ENV_IGNORED.test(name) && (ENV_EXACT.includes(name) || ENV_PREFIXES.some(prefix => name.startsWith(prefix))))
    .sort(([a], [b]) => a < b ? -1 : 1));
}

function osIdentity(): OsIdentity {
  let distro = '';
  try {
    const text = readFileSync('/etc/os-release', 'utf8');
    distro = ['ID', 'VERSION_ID'].map(name => new RegExp(`^${name}="?([^"\\n]*)`, 'm').exec(text)?.[1] ?? '').join('-');
  } catch {}
  const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const glibc = report?.header?.glibcVersionRuntime ?? '';
  return { platform: process.platform, arch: process.arch, distro, glibc };
}

/** The run-wide part of every key. */
export function runKey(root: string, { nodeVersion = process.version, env = process.env }: { nodeVersion?: string; env?: NodeJS.ProcessEnv } = {}): RunKey {
  const lock = (path: string): string | null => existsSync(join(root, path)) ? sha256(readFileSync(join(root, path))) : null;
  return {
    store: STORE_VERSION, tracer: TRACER_VERSION, node: nodeVersion, os: osIdentity(),
    lockfiles: { root: lock('package-lock.json'), tools: lock('tools/package-lock.json') },
    env: envForKey(env),
  };
}

/** The key of one test file in one suite. */
export function fileKey(run: RunKey, suite: Pick<SuiteSpec, 'name' | 'cwd' | 'flags'>, file: string): { key: FileKey; keyDigest: string } {
  const key: FileKey = { ...run, suite: { name: suite.name, cwd: suite.cwd, flags: suite.flags }, file };
  return { key, keyDigest: sha256(canonical(key)) };
}

export const entryDigest = (keyDigest: string, inputs: InputSet): string => sha256(canonical({ keyDigest, inputs }));

export class ResultStore {
  dir: string;
  maxAgeMs: number;
  now: number;
  byKey: Map<string, StoreEntry[]> | null;

  constructor(dir: string, { maxAgeDays = 7, now = Date.now() }: { maxAgeDays?: number; now?: number } = {}) {
    this.dir = dir;
    this.maxAgeMs = maxAgeDays * 86_400_000;
    this.now = now;
    this.byKey = null;
  }

  get entriesDir(): string { return join(this.dir, 'entries'); }

  /** Within the maximum age. An unreadable `passedAt` or a non-numeric maximum is stale, never fresh: the test just runs again. */
  fresh(entry: StoreEntry): boolean { return this.now - Date.parse(entry.passedAt) <= this.maxAgeMs; }

  load(): this {
    this.byKey = new Map();
    let names: string[] = [];
    try { names = readdirSync(this.entriesDir).filter(name => name.endsWith('.json')); } catch {}
    for (const name of names) {
      let entry: StoreEntry;
      try { entry = JSON.parse(readFileSync(join(this.entriesDir, name), 'utf8')) as StoreEntry; } catch { continue; }
      if (entry?.version !== STORE_VERSION || `${entry.digest}.json` !== name) continue;
      const list = this.byKey.get(entry.keyDigest) ?? [];
      list.push(entry);
      this.byKey.set(entry.keyDigest, list);
    }
    for (const list of this.byKey.values()) list.sort((a, b) => b.passedAt.localeCompare(a.passedAt));
    return this;
  }

  /**
   * The newest entry for this key whose inputs all still match, or why none does:
   * `{ entry, digest }` or `{ entry: null, why }`.
   */
  lookup(keyDigest: string, ctx: InputContext): LookupResult {
    const candidates = this.byKey?.get(keyDigest) ?? [];
    if (candidates.length === 0) return { entry: null, why: 'no passing result with this key' };
    let why: string | null = null;
    for (const entry of candidates.slice(0, 5)) {
      if (!this.fresh(entry)) { why ??= `the newest passing result is older than ${this.maxAgeMs / 86_400_000} days`; continue; }
      const check = validateInputs(ctx, entry.inputs);
      if (check.valid) return { entry, digest: entry.digest };
      why ??= `${check.mismatch.kind} ${check.mismatch.path} changed since ${(entry.commit ?? 'unknown').slice(0, 12)}`;
    }
    return { entry: null, why: why ?? 'no matching passing result' };
  }

  /** Store a passing result; returns the entry. */
  add({ suite, file, key, keyDigest, inputs, commit, durationMs, tests, passedAt = new Date(this.now).toISOString() }: {
    suite: Pick<SuiteSpec, 'name'>;
    file: string;
    key: FileKey;
    keyDigest: string;
    inputs: InputSet;
    commit: string | null;
    durationMs: number;
    tests: TestCounts | null;
    passedAt?: string;
  }): StoreEntry {
    const digest = entryDigest(keyDigest, inputs);
    const entry: StoreEntry = { version: STORE_VERSION, digest, suite: suite.name, file, key, keyDigest, inputs, inputCount: inputCount(inputs), commit, passedAt, durationMs, tests };
    writeEntry(this.entriesDir, entry);
    this.markUpdated();
    const list = this.byKey?.get(keyDigest) ?? [];
    list.unshift(entry);
    this.byKey?.set(keyDigest, list);
    return entry;
  }

  /** Keep the newest `keep` entries per key that are younger than the maximum age. */
  prune({ keep = 3 }: { keep?: number } = {}): number {
    let removed = 0;
    const byKey = this.byKey ?? this.load().byKey ?? new Map<string, StoreEntry[]>();
    for (const list of byKey.values()) {
      list.forEach((entry, index) => {
        if (index < keep && this.fresh(entry)) return;
        rmSync(join(this.entriesDir, `${entry.digest}.json`), { force: true });
        removed += 1;
      });
    }
    this.load();
    return removed;
  }

  /** CI saves the store only when this marker says it gained an entry. */
  markUpdated(): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, '.updated'), new Date(this.now).toISOString() + '\n');
  }

  readDurations(): Record<string, number> {
    try { return JSON.parse(readFileSync(join(this.dir, 'durations.json'), 'utf8')) as Record<string, number>; } catch { return {}; }
  }

  writeDurations(update: Record<string, number>): void {
    const durations = { ...this.readDurations(), ...update };
    mkdirSync(this.dir, { recursive: true });
    atomicWrite(join(this.dir, 'durations.json'), JSON.stringify(Object.fromEntries(Object.entries(durations).sort()), null, 1) + '\n');
  }
}

export function writeEntry(dir: string, entry: StoreEntry): void {
  mkdirSync(dir, { recursive: true });
  atomicWrite(join(dir, `${entry.digest}.json`), JSON.stringify(entry) + '\n');
}

function atomicWrite(path: string, text: string): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}
