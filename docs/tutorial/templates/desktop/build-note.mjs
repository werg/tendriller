// The note under a terminal command that builds code: "Compiled in your browser in 2.4 s", and the
// sha256 of each file it made, so two people can see that the same source gave the same bytes.
//
// A compile (cc, gcc, clang, c++, g++, clang++) runs as an OS command that this tab submits, so
// this browser ran it: the time is how long the person waited here, from submitting to the result.
// The OS's own runs keep no wall clock (they are deterministic), so the time is the page's. The
// hash is of the output file as the drive now holds it, read back from the drive. `pip install`
// runs as a job; when pip built a wheel from source, the note gives the wheel's sha256 as pip
// printed it ("Created wheel for ..."), with no time, since a job also waits for approvals.
//
// A compile is also a Chronolog build (`@chronolog/wasm-os/build-claims`, format
// chronolog-build/cc/v1): with `claims`, the note looks up what others claimed for the same
// inputs, records this device's own build (the session claims it when this device attests on a
// public domain, and reports a claim it contradicts), and says whether the bytes match, naming who
// claimed it (`onBuild`'s `claimers`). A build needs the run's whole drive read set
// (`result.reads`), and the line must be the compile alone, since the read set covers the whole
// line; otherwise nothing is claimed. A run that read more than 64 paths keeps no read set.
const COMPILERS = new Set(['cc', 'gcc', 'clang', 'c++', 'g++', 'clang++']);
const NO_OUTPUT = new Set(['-E', '-S', '-fsyntax-only', '-M', '-MM', '--version', '--help', '-###', '-v']);

const words = (/** @type {string} */ segment) => segment.trim().split(/\s+/u).filter(Boolean);

/**
 * The compiles in a command line, each `{ output }`: the file it writes (`-o`, `x.o` for `-c x.c`,
 * else `a.out`), relative to where the line runs. Only plain segments count; a compile after a
 * `cd` in the same line is not one whose output this page can find.
 */
export function compilesOf(/** @type {unknown} */ line) {
  /** @type {{ output: string }[]} */
  const out = [];
  for (const segment of String(line ?? '').split(/&&|\|\||;/u)) {
    const argv = words(segment);
    if (argv[0] === 'cd') return out;
    if (!COMPILERS.has(argv[0]?.split('/').pop() ?? '')) continue;
    if (argv.some(arg => NO_OUTPUT.has(arg))) continue;
    const at = argv.indexOf('-o');
    if (at >= 0) {
      if (argv[at + 1]) out.push({ output: argv[at + 1] });
      continue;
    }
    const sources = argv.slice(1).filter(arg => !arg.startsWith('-') && /\.(?:c|cc|cpp|cxx|s)$/iu.test(arg));
    if (argv.includes('-c')) for (const source of sources) out.push({ output: /** @type {string} split answers at least one */ (source.split('/').pop()).replace(/\.[^.]+$/u, '.o') });
    else if (sources.length) out.push({ output: 'a.out' });
  }
  return out;
}

/** The environment a build line runs with: Clang's colours, which the terminal shows. */
export function buildEnv(/** @type {unknown} */ line) {
  return compilesOf(line).length ? { CLICOLOR_FORCE: '1' } : {};
}

/** @typedef {{ name: string, file: string, bytes: number, sha256: string }} Wheel */

/** The wheels pip built from source, from its output: `[{ name, file, bytes, sha256 }]`. */
export function wheelsBuilt(/** @type {unknown} */ text) {
  /** @type {Wheel[]} */
  const out = [];
  for (const [, name, file, bytes, sha256] of String(text ?? '').matchAll(
    /Created wheel for ([^:\s]+): filename=(\S+\.whl) size=(\d+) sha256=([0-9a-f]{64})/gu)) {
    out.push({ name, file, bytes: Number(bytes), sha256 });
  }
  return out;
}

/** A drive path (`/shared/x`) for `path` relative to `cwd` (`/mnt/shared`), or null outside the drive. */
export function drivePath(/** @type {string} */ cwd, /** @type {string} */ path) {
  /** @type {string[]} */
  const parts = [];
  for (const part of `${path.startsWith('/') ? '' : `${cwd}/`}${path}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop(); else parts.push(part);
  }
  return parts[0] === 'mnt' && parts.length > 1 ? `/${parts.slice(1).join('/')}` : null;
}

/** A file's bytes in a private terminal's branch, or null. */
export async function readBranchBytes(/** @type {Pick<import('@chronolog/peer-session').LogBranch, 'query'>} */ branch, /** @type {string} */ path) {
  const entry = /** @type {{ base64?: unknown, text?: unknown } | null | undefined} */ (await branch.query('vfs', { query: 'readRange', arguments: { path, encoding: 'base64' } }));
  if (typeof entry?.base64 === 'string') return Uint8Array.from(atob(entry.base64), c => c.charCodeAt(0));
  return typeof entry?.text === 'string' ? new TextEncoder().encode(entry.text) : null;
}

const hex = (/** @type {ArrayBuffer} */ bytes) => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
const seconds = (/** @type {number} */ ms) => ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;

/** The note's lines, coloured for the terminal. */
export function buildNoteText(/** @type {{ ms?: number | null, files?: { path: string, sha256: string }[], wheels?: Wheel[] }} */ { ms = null, files = [], wheels = [] }) {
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
 * The session's ProgramBuilds, as far as a note uses them.
 * @typedef {object} Builds
 * @property {(spec: BuildSpec) => string | null | undefined | Promise<string | null | undefined>} key
 * @property {(key: string) => unknown} find
 * @property {(key: string, ref: string, format: string) => unknown} built
 * @property {(key: string) => unknown} [claims]
 */
/** build-claims' ccBuildSpec. @typedef {NonNullable<Awaited<ReturnType<typeof import('@chronolog/wasm-os/build-claims').ccBuildSpec>>>} BuildSpec */
/** @typedef {{ key: string | null, sha256: string, claimed: unknown, matches: boolean | null, claimers?: string[], untrusted?: string[], path?: string }} Claim */

/**
 * Record this device's build of `spec` (its one output has `sha256`) with `builds` (Chronolog's
 * ProgramBuilds through the session: `key(spec)`, `find(key)`, `built(key, ref, format)`), after
 * looking up what was claimed for it. `matches` is null when nobody's claim was taken.
 * @param {{ builds: Builds, spec: BuildSpec, sha256: string }} options
 * @returns {Promise<Claim>}
 */
export async function claimCompile({ builds, spec, sha256 }) {
  const key = await builds.key(spec);
  if (!key) return { key: null, sha256, claimed: null, matches: null }; // a session without builds: nothing is taken or claimed
  // `find` answers this device's own build first: one made on this page is no one else's claim.
  const found = builtHere.has(key) ? null : (await builds.find(key)) ?? null;
  await builds.built(key, `cas:sha256-${sha256}`, spec.format);
  builtHere.add(key);
  return { key, sha256, claimed: found, matches: found === null ? null : found === sha256 };
}
/** @type {Set<string>} */
const builtHere = new Set();

/**
 * Who claimed a build of `claim.key` (`builds.claims(key)`, earliest first, trusted or not), as
 * `claim` with `claimers` (signer keys). `find` takes a build only from enough trusted signers, so
 * the build it found, when someone claimed it, is compared either way. Without one (nothing found,
 * or only this device's own earlier build), a match with anyone's claim still counts, but another
 * signer's different bytes are no evidence against this build: no comparison, and `untrusted`
 * names who differs. As it was when the session cannot say.
 */
export async function withClaimers(/** @type {Partial<Builds>} */ builds, /** @type {Claim} */ claim) {
  if (!claim?.key || typeof builds?.claims !== 'function') return claim;
  const listed = await Promise.resolve(builds.claims(claim.key)).catch(() => null);
  if (!Array.isArray(listed)) return claim;
  const valid = /** @type {{ signerHex?: unknown, outputRoot?: unknown }[]} */ (listed).filter(c => typeof c?.signerHex === 'string' && typeof c.outputRoot === 'string');
  const signers = (/** @type {(c: { outputRoot?: unknown }) => boolean} */ test) => [...new Set(valid.filter(test).map(c => /** @type {string} filtered above */ (c.signerHex)))];
  if (claim.claimed !== null) {
    const found = `cas:sha256-${claim.claimed}`;
    const claimers = signers(c => c.outputRoot === found);
    if (claimers.length) return { ...claim, claimers };
  }
  const mine = `cas:sha256-${claim.sha256}`;
  const same = signers(c => c.outputRoot === mine);
  if (same.length) return { ...claim, claimed: claim.sha256, matches: true, claimers: same };
  const differ = signers(c => c.outputRoot !== mine);
  return { ...claim, claimed: null, matches: null, ...(differ.length ? { untrusted: differ } : {}) };
}

/**
 * Whether a terminal line is one compile and nothing else, its words as the compiler gets them: a
 * run's read set covers its whole line, and a key names the words as typed, so no operators,
 * redirections, variables, quotes, escapes or patterns the shell would change.
 */
export function compileAlone(/** @type {unknown} */ line) {
  const text = String(line ?? '');
  return !/[|&;<>`$'"\\*?[\]{}()~\n]/u.test(text) && compilesOf(text).length === 1 && COMPILERS.has(words(text)[0]?.split('/').pop() ?? '');
}

/** @typedef {{ builds: Builds, image: unknown, buildSpec: (args: Parameters<typeof import('@chronolog/wasm-os/build-claims').ccBuildSpec>[0]) => Promise<BuildSpec | null | undefined> }} Claims */

/**
 * The `claims` of a Desktop terminal: `builds` (builds-session.mjs `sessionBuilds`), the OS image
 * digest, read when a build needs it (`image()`), and build-claims' ccBuildSpec, loaded then too.
 */
export function desktopBuildClaims(/** @type {{ builds: Builds, image: Claims['image'] }} */ { builds, image }) {
  return { builds, image, buildSpec: async (/** @type {Parameters<typeof import('@chronolog/wasm-os/build-claims').ccBuildSpec>[0]} */ args) => (await import('@chronolog/wasm-os/build-claims')).ccBuildSpec(args) };
}

const claimLine = (/** @type {Claim} */ { matches, untrusted = [] }) => {
  if (matches === true) return '  Same bytes as the build claimed for these inputs.';
  if (matches === false) return "  \x1b[33mNot the bytes claimed for these inputs: your browser recorded the difference.\x1b[0m";
  // Bytes from signers no trust rule names: said, but not held against this build.
  if (!untrusted.length) return null;
  return untrusted.length === 1
    ? "  Another builder's build differs; only trusted builders' results count."
    : `  ${untrusted.length} other builders' builds differ; only trusted builders' results count.`;
};

/**
 * The note for a finished terminal line, or null. `result` is the OS run's ({ accepted, exitCode,
 * reads }); `readBytes(drivePath)` reads a file the run wrote (null when it is not there). With
 * `claims` ({ builds, image, buildSpec }: `buildSpec` is build-claims' ccBuildSpec, `image` the OS
 * image digest or a function that reads it; desktopBuildClaims), a single-output compile is also
 * recorded as a build; `onBuild` hears about it.
 * @param {object} options
 * @param {string} options.line
 * @param {string} options.cwd
 * @param {number | null} [options.ms]
 * @param {{ accepted?: boolean, exitCode?: number, reads?: unknown } | null | undefined} options.result
 * @param {(path: string) => Promise<Uint8Array<ArrayBuffer> | null>} options.readBytes
 * @param {Claims | null} [options.claims]
 * @param {((claim: Claim) => unknown) | null} [options.onBuild]
 */
export async function compileNote({ line, cwd, ms, result, readBytes, claims = null, onBuild = null }) {
  const compiles = compilesOf(line);
  if (!compiles.length || !result?.accepted || result.exitCode !== 0) return null;
  /** @type {{ path: string, sha256: string }[]} */
  const files = [];
  for (const { output } of compiles) {
    const path = drivePath(cwd, output);
    const bytes = path ? await readBytes(path).catch(() => null) : null;
    if (bytes) files.push({ path: output, sha256: hex(await crypto.subtle.digest('SHA-256', bytes)) });
  }
  /** @type {Claim | null} */
  let claim = null;
  // Only a line that is the compile alone: its read set (`/mnt/…` paths) is the compile's own.
  if (claims && compileAlone(line) && files.length === 1 && result.reads && typeof result.reads === 'object') {
    const image = typeof claims.image === 'function' ? await claims.image() : claims.image;
    const spec = await claims.buildSpec({ argv: words(String(line)), cwd, image, reads: /** @type {Record<string, unknown>} */ (result.reads), output: `/mnt${drivePath(cwd, files[0].path)}` });
    if (spec) claim = await claimCompile({ builds: claims.builds, spec, sha256: files[0].sha256 });
    if (claim?.key) {
      claim = await withClaimers(claims.builds, claim);
      onBuild?.({ ...claim, path: files[0].path });
    } else claim = null;
  }
  const text = buildNoteText({ ms, files });
  const extra = claim && claimLine(claim);
  return extra ? `${text}\n${extra}` : text;
}

/** The note for a pip job that ended, or null: the wheels it built from source. */
export function pipNote(/** @type {readonly unknown[] | null | undefined} */ argv, /** @type {{ exitCode?: number | null, stdout?: string } | null | undefined} */ proc) {
  if (!['pip', 'pip3'].includes(String(argv?.[0] ?? '').split('/').pop() ?? '') || proc?.exitCode !== 0) return null;
  const wheels = wheelsBuilt(proc?.stdout);
  return wheels.length ? buildNoteText({ wheels }) : null;
}
