// Recorded inputs and their validation, shared by the test-result cache and the build cache.
//
// An input set records what a run actually read, and validation recomputes each record now:
//   f  file contents        { path: sha256 }      (a missing file validates only as missing)
//   d  directory listing    { path: sha256 }      (sorted names and entry kinds, not contents)
//   p  existence probe      { path: kind }        (file | dir | other | missing)
//   r  whole tree           { path: sha256 }      (every name, kind and file content below it)
//   g  glob result          [{ pattern, cwd, sha256 }]
// Paths inside the repository are stored relative to it; others stay absolute.
//
// Build outputs stamp the source commit (and tree) into some files. When `normalize` names
// them, file contents are hashed with each occurrence of those IDs replaced by a placeholder,
// so a commit that changes only, say, documentation does not invalidate every input that carries
// the stamp. A run whose outcome depends on the stamped value itself must compare it to git,
// and git is a child process the tracer cannot follow, so such a run is never cached.
import { createHash } from 'node:crypto';
import { globSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface GlobInput {
  pattern: string;
  cwd: string;
}

export interface RecordedGlob extends GlobInput {
  sha256: string;
}

export interface InputSet {
  f: Record<string, string>;
  d: Record<string, string>;
  p: Record<string, string>;
  r: Record<string, string>;
  g: RecordedGlob[];
}

export interface InputContext {
  root: string;
  ids: Buffer[];
  files: Map<string, string>;
  dirs: Map<string, string>;
  trees: Map<string, string>;
}

export interface InputMismatch {
  kind: string;
  path: string;
  recorded: string;
  now: string;
}

export type ValidationResult =
  | { valid: true }
  | { valid: false; mismatch: InputMismatch };

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const MISSING = 'missing';

/** A stored path: repository-relative when inside `root`, else absolute. */
export function storedPath(root: string, path: string): string {
  const rel = relative(root, path);
  return rel === '' ? '.' : rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel) ? path : rel.split(sep).join('/');
}
export const absolutePath = (root: string, stored: string): string => isAbsolute(stored) ? stored : resolve(root, stored);

export function kindOf(path: string): string {
  try {
    const stat = statSync(path);
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other';
  } catch { return MISSING; }
}

/** A validation context: the repository, stamped IDs to normalize, and per-run memoized digests. */
export function inputContext(root: string, { normalize = [] }: { normalize?: Array<string | null | undefined> } = {}): InputContext {
  const ids = [...new Set(normalize.filter((id): id is string => /^[0-9a-f]{40,64}$/.test(id ?? '')))].map(id => Buffer.from(id));
  return { root, ids, files: new Map(), dirs: new Map(), trees: new Map() };
}

export function fileDigest(ctx: InputContext, path: string): string {
  let digest = ctx.files.get(path);
  if (digest !== undefined) return digest;
  try {
    let bytes = readFileSync(path);
    for (const id of ctx.ids) {
      if (bytes.indexOf(id) < 0) continue;
      bytes = Buffer.from(bytes.toString('latin1').replaceAll(id.toString('latin1'), '<source-id>'), 'latin1');
    }
    digest = sha256(bytes);
  } catch (error) {
    digest = (error as NodeJS.ErrnoException).code === 'EISDIR' ? 'dir' : MISSING;
  }
  ctx.files.set(path, digest);
  return digest;
}

/** Digest of a directory's sorted entry names and kinds. */
export function listingDigest(entries: Array<[string, string]>): string {
  return sha256(entries.map(([name, kind]) => `${kind}:${name}`).sort().join('\n'));
}

export function dirDigest(ctx: InputContext, path: string): string {
  let digest = ctx.dirs.get(path);
  if (digest !== undefined) return digest;
  try {
    digest = listingDigest(readdirSync(path, { withFileTypes: true }).map(entry => [entry.name, entryKind(entry)]));
  } catch { digest = MISSING; }
  ctx.dirs.set(path, digest);
  return digest;
}
const entryKind = (entry: Dirent): string => entry.isFile() ? 'file' : entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'link' : 'other';

export function treeDigest(ctx: InputContext, path: string): string {
  let digest = ctx.trees.get(path);
  if (digest !== undefined) return digest;
  const hash = createHash('sha256');
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const full = join(dir, entry.name);
      let kind = entryKind(entry);
      if (kind === 'link') kind = kindOf(full);
      hash.update(`${kind}:${prefix}${entry.name}\n`);
      if (kind === 'dir') walk(full, `${prefix}${entry.name}/`);
      else if (kind === 'file') hash.update(fileDigest(ctx, full) + '\n');
    }
  };
  try {
    const kind = kindOf(path);
    if (kind === 'file') hash.update('file:' + fileDigest(ctx, path));
    else if (kind === 'dir') walk(path, '');
    else hash.update(kind);
    digest = hash.digest('hex');
  } catch { digest = MISSING; }
  ctx.trees.set(path, digest);
  return digest;
}

export const globDigest = (pattern: string, cwd: string): string => {
  try { return sha256(globSync(pattern, { cwd }).map(String).sort().join('\n')); } catch { return MISSING; }
};

export const emptyInputs = (): InputSet => ({ f: {}, d: {}, p: {}, r: {}, g: [] });

/** Fill the digest of every recorded path (as it is now) into an input set. */
export function digestInputs(ctx: InputContext, { files = [], dirs = [], probes = [], trees = [], globs = [] }: {
  files?: string[];
  dirs?: string[];
  probes?: string[];
  trees?: string[];
  globs?: GlobInput[];
}): InputSet {
  const inputs = emptyInputs();
  for (const path of files) inputs.f[storedPath(ctx.root, path)] = fileDigest(ctx, path);
  for (const path of dirs) inputs.d[storedPath(ctx.root, path)] = dirDigest(ctx, path);
  for (const path of probes) inputs.p[storedPath(ctx.root, path)] = kindOf(path);
  for (const path of trees) inputs.r[storedPath(ctx.root, path)] = treeDigest(ctx, path);
  for (const { pattern, cwd } of globs) inputs.g.push({ pattern, cwd: storedPath(ctx.root, cwd), sha256: globDigest(pattern, cwd) });
  inputs.g.sort((a, b) => (a.cwd + a.pattern).localeCompare(b.cwd + b.pattern));
  return sortInputs(inputs);
}

export function sortInputs(inputs: InputSet): InputSet {
  const sorted = (object: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { f: sorted(inputs.f), d: sorted(inputs.d), p: sorted(inputs.p), r: sorted(inputs.r), g: inputs.g };
}

/**
 * Whether every recorded input still has its recorded digest. Returns `{ valid: true }` or
 * `{ valid: false, mismatch: { kind, path, recorded, now } }` for the first input that differs.
 */
export function validateInputs(ctx: InputContext, inputs: InputSet): ValidationResult {
  const checks: Array<[string, Record<string, string>, (path: string) => string]> = [
    ['file', inputs.f, path => fileDigest(ctx, absolutePath(ctx.root, path))],
    ['listing', inputs.d, path => dirDigest(ctx, absolutePath(ctx.root, path))],
    ['probe', inputs.p, path => kindOf(absolutePath(ctx.root, path))],
    ['tree', inputs.r, path => treeDigest(ctx, absolutePath(ctx.root, path))],
  ];
  for (const [kind, recorded, now] of checks) {
    for (const [path, digest] of Object.entries(recorded ?? {})) {
      const current = now(path);
      if (current !== digest) return { valid: false, mismatch: { kind, path, recorded: digest, now: current } };
    }
  }
  for (const { pattern, cwd, sha256: digest } of inputs.g ?? []) {
    const current = globDigest(pattern, absolutePath(ctx.root, cwd));
    if (current !== digest) return { valid: false, mismatch: { kind: 'glob', path: `${cwd}:${pattern}`, recorded: digest, now: current } };
  }
  return { valid: true };
}

/**
 * Paths whose existence or contents could change how a bundler or Node resolves and interprets
 * the given files: for each file, the listing of its directory (outside node_modules: a new
 * sibling can shadow an extension-less import) and every package.json, tsconfig.json and
 * jsconfig.json from its directory up to the repository root (existence, and contents if present).
 */
export function resolutionContext(root: string, files: string[]): { dirs: string[]; probes: string[]; files: string[] } {
  const dirs = new Set<string>(), probes = new Set<string>(), contents = new Set<string>();
  const seen = new Set<string>();
  for (const file of files) {
    let dir = resolve(file, '..');
    if (!dir.split(sep).includes('node_modules')) dirs.add(dir);
    while (!seen.has(dir)) {
      seen.add(dir);
      for (const name of ['package.json', 'tsconfig.json', 'jsconfig.json']) {
        const path = join(dir, name);
        if (kindOf(path) === 'file') contents.add(path); else probes.add(path);
      }
      const parent = resolve(dir, '..');
      if (parent === dir || relative(root, dir) === '' || relative(root, dir).startsWith('..')) break;
      dir = parent;
    }
  }
  return { dirs: [...dirs], probes: [...probes], files: [...contents] };
}

export const inputCount = (inputs: InputSet): number => Object.keys(inputs.f).length + Object.keys(inputs.d).length +
  Object.keys(inputs.p).length + Object.keys(inputs.r).length + inputs.g.length;
export { sha256 };
