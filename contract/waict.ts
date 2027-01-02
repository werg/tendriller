// WAICT (Web Application Integrity, Consistency and Transparency): the header and the manifest by which a
// browser checks the platform's scripts itself. Two dialects are about and one response speaks both:
//  - Firefox's prototype (dom/security/IntegrityPolicyWAICT.cpp): `blocked-destinations`, `mode`, `endpoints`,
//    and `hashes` in padded standard base64;
//  - the draft (github.com/waict-wg/waict-integrity-spec): a `mode-*` key per category, and `url_hashes` and
//    `wasm_hashes` in unpadded base64url.
// Each ignores the other's keys. Everything comes from the signed inventory (platform-manifest.ts).
//
// Only code is covered: scripts, Workers and WebAssembly. Images aren't, since what people upload is in no
// inventory. So the header belongs on documents whose scripts are all the platform's: the verified page's and
// the approval window's. On any other page every script of its author would be a violation.
import { platformDigest, type PlatformManifest } from './platform-manifest.ts';
import { hexToBase64, hexToBase64Url, sortedRecord } from './platform-hashes.ts';

export const WAICT_HEADER = 'Integrity-Policy-WAICT-v1';
export const WAICT_MANIFEST_TYPE = 'application/waict-integrity-manifest';
/** Where the manifest is served; the rest of its path is the beginning of its own hash. */
export const WAICT_MANIFEST_BASE = '/_tendril/waict/';
export const WAICT_MANIFEST_PATH = /^\/_tendril\/waict\/[A-Za-z0-9_-]{22}$/u;

// A query is part of the URL that a browser looks up. The verified page's Worker asks for this one file as
// `?own` (server/src/router.ts, `crossOriginModuleFetch`); its bytes are the same.
const ALSO_WITH_QUERY: Readonly<Record<string, readonly string[]>> = { '/_tendril/sdk/kit-page-worker.mjs': ['?own'] };

export type WaictMode = 'report' | 'enforce';

export interface WaictSettings {
  readonly mode: WaictMode;
  /**
   * Seconds for which a browser holds the host to this policy. Above 0 the draft also demands a transparency
   * proof, which this manifest doesn't have: its browsers then take the manifest for invalid, and with
   * `enforce` they run no script.
   */
  readonly maxAge: number;
}

export interface WaictManifest {
  /** Path on every origin that serves the platform's files; immutable. */
  readonly path: string;
  /** The whole response body: one line of JSON, then an empty line where the transparency proof would be. */
  readonly body: string;
}

/** Settings as a host's variables give them. Unset: only report, and remember nothing. */
export function waictSettings({ mode = 'report', maxAge = '0' }: { readonly mode?: string | undefined; readonly maxAge?: string | undefined } = {}): WaictSettings {
  if (mode !== 'report' && mode !== 'enforce') throw Error(`WAICT mode must be report or enforce, not ${mode}`);
  // A structured-field integer has at most 15 digits
  if (!/^\d{1,15}$/u.test(maxAge)) throw Error(`WAICT max-age must be a whole number of seconds, not ${maxAge}`);
  return { mode, maxAge: Number(maxAge) };
}

const isScript = (type: string): boolean => /^(?:text|application)\/javascript\b/u.test(type);
const isWasm = (type: string): boolean => /^application\/wasm\b/u.test(type);

/**
 * The manifest of a release, for the service and for pages at the root of their origin. `embeddedWasm`: hex
 * digests of the modules that scripts carry in their text (`embeddedWasmDigests`).
 */
export function buildWaictManifest(platform: PlatformManifest, { embeddedWasm = [] }: { readonly embeddedWasm?: Iterable<string> } = {}): WaictManifest {
  const scripts = new Map<string, string>();
  const wasm = new Set<string>(embeddedWasm);
  const add = (path: string, sha256: string): void => {
    scripts.set(path, sha256);
    for (const query of ALSO_WITH_QUERY[path] ?? []) scripts.set(path + query, sha256);
  };
  for (const [path, { sha256, type }] of [...Object.entries(platform.files), ...Object.entries(platform.optionalResources)]) {
    if (isWasm(type)) wasm.add(sha256);
    if (!isScript(type)) continue;
    add(path, sha256);
    for (const [from, to] of Object.entries(platform.aliases)) if (path.startsWith(to)) add(from + path.slice(to.length), sha256);
  }
  if (scripts.size === 0) throw Error('The platform inventory lists no scripts');
  const entries = [...scripts];
  const body = `${JSON.stringify({
    hashes: sortedRecord(entries.map(([path, hex]) => [path, hexToBase64(hex)] as const)),
    url_hashes: sortedRecord(entries.map(([path, hex]) => [path, hexToBase64Url(hex)] as const)),
    wasm_hashes: [...wasm].map(hexToBase64Url).sort(),
  })}\n\n`;
  return { path: WAICT_MANIFEST_BASE + hexToBase64Url(platformDigest(body)).slice(0, 22), body };
}

/** The value of `Integrity-Policy-WAICT-v1` for a document. */
export function waictHeader(manifestPath: string, { mode, maxAge }: WaictSettings = waictSettings()): string {
  if (!WAICT_MANIFEST_PATH.test(manifestPath)) throw Error(`Not the path of a WAICT manifest: ${manifestPath}`);
  return [
    `manifest="${manifestPath}"`, `max-age=${maxAge}`,
    // Firefox
    'blocked-destinations=(script)', `mode=${mode}`, 'endpoints=(default)',
    // The draft
    `mode-script=${mode}`, `mode-worker=${mode}`, `mode-wasm=${mode}`,
  ].join(', ');
}

/** The headers of the manifest's own response. */
export const WAICT_MANIFEST_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': WAICT_MANIFEST_TYPE,
  'Cache-Control': 'public, max-age=31536000, immutable',
  'Access-Control-Allow-Origin': '*',
  'X-Content-Type-Options': 'nosniff',
};
