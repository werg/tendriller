// WEBCAT (github.com/freedomofpress/webcat-spec): a browser extension holds an enrolled host to a manifest that its
// owners signed into a transparency log. This makes the manifest and the enrollment, both unsigned, and refuses a
// policy that the extension would. Every hash comes from the signed platform inventory (platform-manifest.ts).
//
// Enrollment is for one exact hostname, and everything such a host answers has to be listed, with one and the same
// Content-Security-Policy. So only a host of fixed platform files can be enrolled (server/src/webcat-host.ts).
// Signing is the owner's alone (scripts/webcat-site.ts says how).
import { canonicalizeBroadcastPayload } from './broadcast-codec.ts';
import { hexToBase64Url, sortedRecord } from './platform-hashes.ts';
import { platformDigest, type PlatformManifest } from './platform-manifest.ts';

export const WEBCAT_BASE = '/.well-known/webcat/';

/** Schema 1 (webcat-spec manifest.md). */
export interface WebcatManifest {
  readonly manifest_schema: 1;
  readonly version: string;
  readonly default_csp: string;
  /** Served path -> unpadded base64url SHA-256. */
  readonly files: Readonly<Record<string, string>>;
  /** Unpadded base64url SHA-256 of every WebAssembly module that may be compiled. */
  readonly wasm: readonly string[];
  /** Policies for some paths: none. It is here because the signing tool adds it, and it would change what is signed. */
  readonly extra_csp: Readonly<Record<string, never>>;
  /** A cosigned tree head of the Sigsum log, which says how old the manifest is. */
  readonly timestamp?: string;
}

/** What a host needs to serve an enrolled site. */
export interface WebcatSite {
  readonly manifest: WebcatManifest;
  readonly runtimeId: string;
  /** Served path -> the inventory's path of the same bytes, and their type. */
  readonly files: Readonly<Record<string, { readonly path: string; readonly type: string }>>;
}

export interface WebcatSiteInput {
  readonly platform: PlatformManifest;
  /** Inventory paths that the host serves under the same path. */
  readonly paths: Iterable<string>;
  /** Further served paths, each with the inventory path whose bytes it gives. `/` has to be among the two. */
  readonly also?: Readonly<Record<string, string>>;
  readonly csp: string;
  /** Hex digests of modules that scripts carry in their text (`embeddedWasmDigests`). */
  readonly embeddedWasm?: Iterable<string>;
}

// What the extension can put in order, for its protection against older versions
const VERSION = /^v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

export function buildWebcatSite({ platform, paths, also = {}, csp, embeddedWasm = [] }: WebcatSiteInput): WebcatSite {
  assertWebcatCsp(csp);
  if (!VERSION.test(platform.version)) throw Error(`WEBCAT cannot order the version ${platform.version}`);
  const hashes = new Map<string, string>(), files = new Map<string, { path: string; type: string }>();
  const wasm = new Set<string>(embeddedWasm);
  for (const [served, path] of [...[...paths].map(path => [path, path] as const), ...Object.entries(also)]) {
    const record = Object.hasOwn(platform.files, path) ? platform.files[path] : undefined;
    if (!record) throw Error(`Not in the platform inventory: ${path}`);
    if (!served.startsWith('/') || served.startsWith(WEBCAT_BASE) || /[?#]/u.test(served)) throw Error(`Not a path that WEBCAT can list: ${served}`);
    hashes.set(served, hexToBase64Url(record.sha256));
    files.set(served, { path, type: record.type });
    if (/^application\/wasm\b/u.test(record.type)) wasm.add(record.sha256);
  }
  if (!hashes.has('/')) throw Error('A WEBCAT site has to serve /');
  return {
    manifest: {
      manifest_schema: 1,
      version: platform.version,
      default_csp: csp,
      files: sortedRecord(hashes),
      wasm: [...wasm].map(hexToBase64Url).sort(),
      extra_csp: {},
    },
    runtimeId: platform.runtimeId,
    files: sortedRecord(files),
  };
}

/** The same manifest with the tree head that the log gave (`timestamp`), ready to be signed. */
export function withWebcatTimestamp(manifest: WebcatManifest, timestamp: string): WebcatManifest {
  if (!timestamp.trim()) throw Error('The timestamp is empty');
  return { ...manifest, timestamp };
}

/** The SDK modules that the entries load, at once or on first use, as paths of the inventory. `graph` is the release's `sdk/graph.json`. */
export function sdkClosure(graph: { readonly modules: Readonly<Record<string, readonly [readonly string[], readonly string[]]>> }, entries: Iterable<string>): string[] {
  const seen = new Set<string>(), open = [...entries];
  for (let name = open.pop(); name !== undefined; name = open.pop()) {
    if (seen.has(name)) continue;
    const node = Object.hasOwn(graph.modules, name) ? graph.modules[name] : undefined;
    if (!node) throw Error(`Not a module of the SDK: ${name}`);
    seen.add(name);
    open.push(...node[0], ...node[1]);
  }
  return [...seen].sort().map(name => `/_tendril/sdk/${name}`);
}

/** Schema 1, signed through Sigsum (webcat-spec server.md, 1.2). */
export interface WebcatEnrollment {
  readonly type: 'sigsum';
  readonly enrollment_schema: 1;
  readonly signers: readonly string[];
  readonly threshold: number;
  readonly policy: string;
  readonly max_age: number;
  readonly logs: Readonly<Record<string, string>>;
}

const KEY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

/** From public keys and a compiled Sigsum policy. It takes no private key and has no use for one. */
export function buildWebcatEnrollment({ signers, threshold, policy, maxAge, logs }: {
  /** Ed25519 public keys, unpadded base64url. Keys that sign WEBCAT manifests and nothing else. */
  readonly signers: readonly string[];
  readonly threshold: number;
  /** The compiled Sigsum policy, base64url. */
  readonly policy: string;
  /** Seconds for which a signed manifest stays valid. */
  readonly maxAge: number;
  /** Public key of each log in the policy -> its URL. */
  readonly logs: Readonly<Record<string, string>>;
}): WebcatEnrollment {
  if (!signers.length || !signers.every(key => KEY.test(key)) || new Set(signers).size !== signers.length) throw Error('Signers must be different Ed25519 public keys in base64url');
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > signers.length) throw Error(`The threshold must be from 1 to ${signers.length}`);
  if (!/^[A-Za-z0-9_-]+$/u.test(policy) || policy.length > 8192) throw Error('The policy must be a compiled Sigsum policy in base64url');
  if (!Number.isSafeInteger(maxAge) || maxAge < 1) throw Error('The maximum age must be a positive number of seconds');
  const urls = Object.entries(logs);
  if (!urls.length || !urls.every(([key, url]) => KEY.test(key) && URL.canParse(url))) throw Error('Logs must give the URL of each log by its public key');
  return { type: 'sigsum', enrollment_schema: 1, signers: [...signers], threshold, policy, max_age: maxAge, logs: sortedRecord(urls) };
}

/** RFC 8785, which for the texts, whole numbers, lists and records of these formats is JSON with sorted keys. */
export const webcatCanonical = (value: WebcatManifest | WebcatEnrollment): string => canonicalizeBroadcastPayload(value);

/** Hex SHA-256, as the enrollment chain records it and `enrollment.<hash>.json` is named. */
export const webcatHash = (value: WebcatManifest | WebcatEnrollment): string => platformDigest(webcatCanonical(value));

/**
 * Whether a bundle, as the owner signed it, is for this release: null, or what differs. It doesn't check the
 * signatures; `webcat manifest verify` does, with the extension's own code.
 */
export function webcatBundleProblem(bundle: unknown, site: WebcatSite): string | null {
  const { enrollment, manifest, signatures } = (bundle ?? {}) as { enrollment?: unknown; manifest?: WebcatManifest; signatures?: unknown };
  if (!enrollment || !manifest || typeof manifest !== 'object' || !signatures) return 'The bundle needs an enrollment, a manifest and signatures';
  const { timestamp: _, ...signed } = manifest;
  if (webcatCanonical(signed as WebcatManifest) === webcatCanonical(site.manifest)) return null;
  for (const field of ['version', 'default_csp'] as const) if (signed[field] !== site.manifest[field]) return `The signed ${field} is ${signed[field]}, this release's is ${site.manifest[field]}`;
  const theirs = signed.files ?? {}, ours = site.manifest.files;
  const path = [...new Set([...Object.keys(ours), ...Object.keys(theirs)])].sort().find(name => theirs[name] !== ours[name]);
  return path ? `The signed manifest has another ${path} than this release` : 'The signed manifest differs from this release';
}

// As the extension splits a policy: names in lower case, and the first of two directives counts
function directivesOf(policy: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/u);
    if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), sources);
  }
  return out;
}

const HASH_SOURCE = /^'sha(?:256|384|512)-[A-Za-z0-9+/_-]+={0,2}'$/iu;
const SANDBOX_FLAGS = ['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-popups', 'allow-modals', 'allow-downloads', 'allow-pointer-lock',
  'allow-orientation-lock', 'allow-presentation', 'allow-storage-access-by-user-activation'];

/** Everything for which the extension would refuse this policy (webcat-spec csp.md, and its `cspErrors`, which also asks for `sandbox`). */
export function webcatCspProblems(policy: string): string[] {
  // The header has to equal the manifest's text, so nothing that a server or a browser would trim or change
  if (!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/u.test(policy)) return ['The policy must be printable ASCII without space around it'];
  if (policy.includes(',')) return ['A comma makes several policies of one'];
  const directives = directivesOf(policy), problems: string[] = [];
  const fallback = directives.get('default-src') ?? [];
  const nothingElse = fallback.length === 1 && fallback[0]?.toLowerCase() === "'none'";
  const check = (name: string, allowed: readonly string[], { hashes = false, required = false } = {}): void => {
    const sources = directives.get(name);
    if (required && !sources?.length) problems.push(`${name} is missing`);
    for (const source of sources ?? []) if (!allowed.includes(source.toLowerCase()) && !(hashes && HASH_SOURCE.test(source))) problems.push(`${name} can't have ${source}`);
  };
  const scripts = ["'none'", "'self'", "'wasm-unsafe-eval'"], styles = ["'none'", "'self'", "'unsafe-inline'", "'unsafe-hashes'"];
  check('default-src', ["'none'", "'self'"]);
  check('object-src', ["'none'"], { required: !nothingElse });
  check('script-src', scripts, { hashes: true, required: !nothingElse });
  check('script-src-elem', scripts, { hashes: true });
  check('script-src-attr', ["'none'"]);
  check('style-src', styles, { hashes: true, required: !nothingElse });
  check('style-src-elem', styles, { hashes: true });
  check('style-src-attr', styles, { hashes: true });
  check('worker-src', ["'none'", "'self'"], { required: !nothingElse || directives.has('child-src') });
  check('sandbox', SANDBOX_FLAGS);
  const frames = directives.get('frame-src') ?? directives.get('child-src') ?? directives.get('default-src') ?? ['*'];
  if (!directives.has('sandbox') && frames.some(source => !["'none'", "'self'"].includes(source.toLowerCase()))) problems.push('sandbox is missing, and frames may come from elsewhere');
  return problems;
}

/** Fails a build whose policy the extension would refuse. */
export function assertWebcatCsp(policy: string): void {
  const problems = webcatCspProblems(policy);
  if (problems.length) throw Error(`WEBCAT would refuse this Content-Security-Policy: ${problems.join('; ')}`);
}
