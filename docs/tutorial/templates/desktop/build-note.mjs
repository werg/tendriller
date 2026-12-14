// The note under a terminal command that builds code: "Compiled in your browser in 2.4 s", and the
// sha256 of each file it made, so two people can see that the same source gave the same bytes.
//
// A compile (cc, gcc, clang, c++, g++, clang++) runs as an OS command that this tab submits, so
// this browser ran it: the time is how long the person waited here, from submitting to the result.
// The OS's own runs keep no wall clock (they are deterministic), so the time is the page's. The
// hash is of the output file as the drive now holds it, read back from the drive. `pip install`
// runs as a job; when pip built a wheel from source, the note gives the wheel's sha256 as pip
// printed it ("Created wheel for ..."), with no time, since a job also waits for approvals.
const COMPILERS = new Set(['cc', 'gcc', 'clang', 'c++', 'g++', 'clang++']);
const NO_OUTPUT = new Set(['-E', '-S', '-fsyntax-only', '-M', '-MM', '--version', '--help', '-###', '-v']);

const words = segment => segment.trim().split(/\s+/u).filter(Boolean);

/**
 * The compiles in a command line, each `{ output }`: the file it writes (`-o`, `x.o` for `-c x.c`,
 * else `a.out`), relative to where the line runs. Only plain segments count; a compile after a
 * `cd` in the same line is not one whose output this page can find.
 */
export function compilesOf(line) {
  const out = [];
  for (const segment of String(line ?? '').split(/&&|\|\||;/u)) {
    const argv = words(segment);
    if (argv[0] === 'cd') return out;
    if (!COMPILERS.has(argv[0]?.split('/').pop())) continue;
    if (argv.some(arg => NO_OUTPUT.has(arg))) continue;
    const at = argv.indexOf('-o');
    if (at >= 0) {
      if (argv[at + 1]) out.push({ output: argv[at + 1] });
      continue;
    }
    const sources = argv.slice(1).filter(arg => !arg.startsWith('-') && /\.(?:c|cc|cpp|cxx|s)$/iu.test(arg));
    if (argv.includes('-c')) for (const source of sources) out.push({ output: source.split('/').pop().replace(/\.[^.]+$/u, '.o') });
    else if (sources.length) out.push({ output: 'a.out' });
  }
  return out;
}

/** The environment a build line runs with: Clang's colours, which the terminal shows. */
export function buildEnv(line) {
  return compilesOf(line).length ? { CLICOLOR_FORCE: '1' } : {};
}

/** The wheels pip built from source, from its output: `[{ name, file, bytes, sha256 }]`. */
export function wheelsBuilt(text) {
  const out = [];
  for (const [, name, file, bytes, sha256] of String(text ?? '').matchAll(
    /Created wheel for ([^:\s]+): filename=(\S+\.whl) size=(\d+) sha256=([0-9a-f]{64})/gu)) {
    out.push({ name, file, bytes: Number(bytes), sha256 });
  }
  return out;
}

/** A drive path (`/shared/x`) for `path` relative to `cwd` (`/mnt/shared`), or null outside the drive. */
export function drivePath(cwd, path) {
  const parts = [];
  for (const part of `${path.startsWith('/') ? '' : `${cwd}/`}${path}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop(); else parts.push(part);
  }
  return parts[0] === 'mnt' && parts.length > 1 ? `/${parts.slice(1).join('/')}` : null;
}

/** A file's bytes in a private terminal's branch, or null. */
export async function readBranchBytes(branch, path) {
  const entry = await branch.query('vfs', { query: 'readRange', arguments: { path, encoding: 'base64' } });
  if (typeof entry?.base64 === 'string') return Uint8Array.from(atob(entry.base64), c => c.charCodeAt(0));
  return typeof entry?.text === 'string' ? new TextEncoder().encode(entry.text) : null;
}

const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
const seconds = ms => ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;

/** The note's lines, coloured for the terminal. */
export function buildNoteText({ ms = null, files = [], wheels = [] }) {
  const lines = [];
  if (ms !== null) lines.push(`\x1b[32m✓ Compiled in your browser in ${seconds(ms)}\x1b[0m`);
  for (const { path, sha256 } of files) lines.push(`  ${path}  sha256 ${sha256}`);
  for (const wheel of wheels) {
    lines.push(`\x1b[32m✓ Built ${wheel.name} from source in this OS\x1b[0m`);
    lines.push(`  ${wheel.file}  sha256 ${wheel.sha256}`);
  }
  return lines.join('\n');
}

/**
 * The note for a finished terminal line, or null. `result` is the OS run's ({ accepted, exitCode });
 * `readBytes(drivePath)` reads a file the run wrote (null when it is not there).
 */
export async function compileNote({ line, cwd, ms, result, readBytes }) {
  const compiles = compilesOf(line);
  if (!compiles.length || !result?.accepted || result.exitCode !== 0) return null;
  const files = [];
  for (const { output } of compiles) {
    const path = drivePath(cwd, output);
    const bytes = path ? await readBytes(path).catch(() => null) : null;
    if (bytes) files.push({ path: output, sha256: hex(await crypto.subtle.digest('SHA-256', bytes)) });
  }
  return buildNoteText({ ms, files });
}

/** The note for a pip job that ended, or null: the wheels it built from source. */
export function pipNote(argv, proc) {
  if (!['pip', 'pip3'].includes(String(argv?.[0] ?? '').split('/').pop()) || proc?.exitCode !== 0) return null;
  const wheels = wheelsBuilt(proc?.stdout);
  return wheels.length ? buildNoteText({ wheels }) : null;
}
