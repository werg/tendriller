// Canonical inventory of every platform file served by a Tendriller host.
// Pure portable JS (zero node:* or @chronolog/* imports) so builds, hosts,
// the CLI, and future browser extensions / WAICT verifiers share one contract.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const PLATFORM_MANIFEST_FORMAT = 'tendriller-platform-files/v1';
export const PLATFORM_RELEASE_KEY = 'shell/tendriller-platform/files';

/**
 * @typedef {'both' | 'service' | 'page'} PlatformOriginScope
 * @typedef {{
 *   readonly sha256: string,
 *   readonly size: number,
 *   readonly type: string,
 *   readonly origins?: PlatformOriginScope,
 * }} PlatformFileRecord
 * @typedef {{
 *   readonly format: 'tendriller-platform-files/v1',
 *   readonly version: string,
 *   readonly contract: number,
 *   readonly sourceCommit: string,
 *   readonly runtimeId: string,
 *   readonly inlineScripts: Readonly<Record<string, string>>,
 *   readonly aliases: Readonly<Record<string, string>>,
 *   readonly files: Readonly<Record<string, PlatformFileRecord>>,
 *   readonly optionalResources: Readonly<Record<string, PlatformFileRecord>>,
 * }} PlatformManifest
 */

const SHA256_RE = /^[a-f0-9]{64}$/u;
const COMMIT_RE = /^[a-f0-9]{40}$/u;
const ORIGIN_SCOPES = new Set(['both', 'service', 'page']);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Lowercase 64-hex SHA-256 of bytes or UTF-8 text. @param {string | Uint8Array} value */
export const platformDigest = (value) =>
  bytesToHex(sha256(typeof value === 'string' ? encoder.encode(value) : value));

/** CSP `'sha256-<base64>'` token for UTF-8 script text. @param {string} code */
export function cspSha256(code) {
  const bytes = sha256(encoder.encode(code));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return `'sha256-${btoa(binary)}'`;
}

/** Validate an origin-relative served URL path (starts with `/`, no `..`, query, or fragment). @param {unknown} path */
export function isSafePlatformPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 512) return false;
  if (/[?#\\\x00-\x1f\x7f]/u.test(path)) return false;
  return !path.split('/').some((seg) => seg === '.' || seg === '..');
}

/** @param {Record<string, string>} scripts @returns {Record<string, string>} */
export function inlineScriptDigests(scripts) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of Object.keys(scripts).sort()) {
    if (typeof scripts[name] !== 'string') throw Error(`Invalid inline script ${name}`);
    out[name] = platformDigest(scripts[name]);
  }
  return out;
}

/** @param {unknown} raw @param {string} path @returns {PlatformFileRecord} */
function normalizeFileRecord(raw, path) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(`Invalid platform file record for ${path}`);
  const rec = /** @type {Record<string, unknown>} */ (raw);
  if (typeof rec.sha256 !== 'string' || !SHA256_RE.test(rec.sha256)) throw Error(`Invalid SHA-256 for ${path}`);
  if (typeof rec.size !== 'number' || !Number.isSafeInteger(rec.size) || rec.size < 0) throw Error(`Invalid size for ${path}`);
  if (typeof rec.type !== 'string' || !rec.type || rec.type.length > 128) throw Error(`Invalid content type for ${path}`);
  const origins = rec.origins === undefined ? 'both' : rec.origins;
  if (typeof origins !== 'string' || !ORIGIN_SCOPES.has(origins)) throw Error(`Invalid origin scope for ${path}`);
  return origins === 'both'
    ? { sha256: rec.sha256, size: rec.size, type: rec.type }
    : { sha256: rec.sha256, size: rec.size, type: rec.type, origins: /** @type {PlatformOriginScope} */ (origins) };
}

/**
 * Normalize and canonically serialize a `tendriller-platform-files/v1` manifest.
 * @param {{
 *   version: string,
 *   contract: number,
 *   sourceCommit: string,
 *   runtimeId: string,
 *   inlineScripts?: Record<string, string>,
 *   aliases?: Record<string, string>,
 *   files: Record<string, PlatformFileRecord>,
 *   optionalResources?: Record<string, PlatformFileRecord>,
 * }} input
 * @returns {{ manifest: PlatformManifest, text: string, bytes: Uint8Array, sha256: string }}
 */
export function buildPlatformManifest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid platform manifest input');
  const { version, contract, sourceCommit, runtimeId } = input;
  if (typeof version !== 'string' || !version || version.length > 64) throw Error('Invalid platform version');
  if (typeof contract !== 'number' || !Number.isSafeInteger(contract) || contract < 1) throw Error('Invalid platform contract');
  if (typeof sourceCommit !== 'string' || !COMMIT_RE.test(sourceCommit)) throw Error('Invalid platform sourceCommit');
  if (typeof runtimeId !== 'string' || !SHA256_RE.test(runtimeId)) throw Error('Invalid platform runtimeId');

  /** @type {Record<string, string>} */
  const inlineScripts = {};
  const rawInline = input.inlineScripts ?? {};
  if (!rawInline || typeof rawInline !== 'object' || Array.isArray(rawInline)) throw Error('Invalid inlineScripts');
  for (const name of Object.keys(rawInline).sort()) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name) || typeof rawInline[name] !== 'string' || !SHA256_RE.test(rawInline[name])) {
      throw Error(`Invalid inlineScript digest for ${name}`);
    }
    inlineScripts[name] = rawInline[name];
  }

  /** @type {Record<string, string>} */
  const aliases = {};
  const rawAliases = input.aliases ?? {};
  if (!rawAliases || typeof rawAliases !== 'object' || Array.isArray(rawAliases)) throw Error('Invalid aliases');
  for (const from of Object.keys(rawAliases).sort()) {
    const to = rawAliases[from];
    if (!isSafePlatformPath(from) || !from.endsWith('/') || !isSafePlatformPath(to) || !to.endsWith('/')) {
      throw Error(`Invalid platform alias ${from} -> ${to}`);
    }
    aliases[from] = to;
  }

  /** @type {Record<string, PlatformFileRecord>} */
  const files = {};
  if (!input.files || typeof input.files !== 'object' || Array.isArray(input.files)) throw Error('Missing platform files');
  const filePaths = Object.keys(input.files).sort();
  if (filePaths.length === 0) throw Error('Platform manifest must list at least one file');
  for (const path of filePaths) {
    if (!isSafePlatformPath(path)) throw Error(`Invalid platform file path: ${path}`);
    files[path] = normalizeFileRecord(input.files[path], path);
  }

  /** @type {Record<string, PlatformFileRecord>} */
  const optionalResources = {};
  const rawResources = input.optionalResources ?? {};
  if (!rawResources || typeof rawResources !== 'object' || Array.isArray(rawResources)) throw Error('Invalid optionalResources');
  for (const path of Object.keys(rawResources).sort()) {
    if (!isSafePlatformPath(path)) throw Error(`Invalid optional resource path: ${path}`);
    optionalResources[path] = normalizeFileRecord(rawResources[path], path);
  }

  /** @type {PlatformManifest} */
  const manifest = {
    format: PLATFORM_MANIFEST_FORMAT,
    version,
    contract,
    sourceCommit,
    runtimeId,
    inlineScripts,
    aliases,
    files,
    optionalResources,
  };
  const text = JSON.stringify(manifest) + '\n';
  const bytes = encoder.encode(text);
  return { manifest, text, bytes, sha256: platformDigest(bytes) };
}

/**
 * Parse and validate a canonical `tendriller-platform-files/v1` manifest.
 * @param {string | Uint8Array} raw
 * @param {{ readonly expectedSha256?: string, readonly requireCanonical?: boolean }} [options]
 * @returns {{ manifest: PlatformManifest, text: string, bytes: Uint8Array, sha256: string }}
 */
export function parsePlatformManifest(raw, { expectedSha256, requireCanonical = true } = {}) {
  const bytes = typeof raw === 'string' ? encoder.encode(raw) : raw;
  const text = typeof raw === 'string' ? raw : decoder.decode(raw);
  const actualSha256 = platformDigest(bytes);
  if (expectedSha256 !== undefined) {
    if (!SHA256_RE.test(expectedSha256)) throw Error('Invalid expected platform manifest SHA-256');
    if (actualSha256 !== expectedSha256) {
      throw Error(`Platform manifest SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
    }
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.format !== PLATFORM_MANIFEST_FORMAT) {
    throw Error('Unsupported or malformed platform manifest format');
  }
  const canonical = buildPlatformManifest(parsed);
  if (requireCanonical && text !== canonical.text) {
    throw Error('Platform manifest is not canonically serialized');
  }
  return { ...canonical, text, bytes, sha256: actualSha256 };
}

/**
 * Look up the expected SHA-256 record for an origin-relative URL path.
 * Resolves exact `files`, prefix `aliases`, page-scoped `<pageBase>_tendril/*`,
 * and `optionalResources`.
 * @param {PlatformManifest} manifest
 * @param {string} pathname
 * @param {{ readonly pageBase?: string }} [options]
 * @returns {(PlatformFileRecord & { readonly canonicalPath: string, readonly optional: boolean }) | null}
 */
export function expectedPlatformFile(manifest, pathname, { pageBase = '/' } = {}) {
  if (!isSafePlatformPath(pathname)) return null;
  let candidate = pathname;
  if (pageBase && pageBase !== '/' && candidate.startsWith(pageBase + '_tendril/')) {
    candidate = '/' + candidate.slice(pageBase.length);
  }
  if (Object.hasOwn(manifest.files, candidate)) {
    return { ...manifest.files[candidate], canonicalPath: candidate, optional: false };
  }
  for (const [from, to] of Object.entries(manifest.aliases ?? {})) {
    if (candidate.startsWith(from)) {
      const mapped = to + candidate.slice(from.length);
      if (Object.hasOwn(manifest.files, mapped)) {
        return { ...manifest.files[mapped], canonicalPath: mapped, optional: false };
      }
    }
  }
  if (Object.hasOwn(manifest.optionalResources ?? {}, candidate)) {
    return { ...manifest.optionalResources[candidate], canonicalPath: candidate, optional: true };
  }
  return null;
}

/**
 * Return the list of origin-relative paths served on a `'service'` or `'page'` origin.
 * @param {PlatformManifest} manifest
 * @param {'service' | 'page'} originKind
 * @param {{ readonly pageBase?: string, readonly includeAliases?: boolean }} [options]
 * @returns {{ requestPath: string, canonicalPath: string, record: PlatformFileRecord }[]}
 */
export function platformPathsForOrigin(manifest, originKind, { pageBase = '/', includeAliases = false } = {}) {
  const base = pageBase.endsWith('/') ? pageBase : pageBase + '/';
  /** @type {{ requestPath: string, canonicalPath: string, record: PlatformFileRecord }[]} */
  const out = [];
  for (const [path, record] of Object.entries(manifest.files)) {
    const scope = record.origins ?? 'both';
    if (originKind === 'service' && scope === 'page') continue;
    if (originKind === 'page' && scope === 'service') continue;
    const requestPath =
      originKind === 'page' && scope === 'page' && path.startsWith('/_tendril/')
        ? base + path.slice(1)
        : path;
    out.push({ requestPath, canonicalPath: path, record });
    if (includeAliases) {
      for (const [from, to] of Object.entries(manifest.aliases ?? {})) {
        if (path.startsWith(to)) {
          out.push({ requestPath: from + path.slice(to.length), canonicalPath: path, record });
        }
      }
    }
  }
  return out;
}

/**
 * Compare two platform manifests (for example, the signed release-log manifest vs a local build).
 * @param {PlatformManifest} expected
 * @param {PlatformManifest} actual
 * @returns {{ ok: boolean, differences: string[] }}
 */
export function comparePlatformManifests(expected, actual) {
  /** @type {string[]} */
  const differences = [];
  for (const field of /** @type {const} */ (['version', 'contract', 'sourceCommit', 'runtimeId'])) {
    if (expected[field] !== actual[field]) {
      differences.push(`${field}: expected ${expected[field]}, got ${actual[field]}`);
    }
  }
  for (const [section, left, right] of /** @type {const} */ ([
    ['inlineScript', expected.inlineScripts, actual.inlineScripts],
    ['alias', expected.aliases, actual.aliases],
  ])) {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (!(key in left)) differences.push(`extra ${section}: ${key}`);
      else if (!(key in right)) differences.push(`missing ${section}: ${key}`);
      else if (left[key] !== right[key]) differences.push(`changed ${section}: ${key}`);
    }
  }
  for (const [section, left, right] of /** @type {const} */ ([
    ['file', expected.files, actual.files],
    ['optionalResource', expected.optionalResources, actual.optionalResources],
  ])) {
    for (const path of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (!(path in left)) differences.push(`extra ${section}: ${path}`);
      else if (!(path in right)) differences.push(`missing ${section}: ${path}`);
      else if (
        left[path].sha256 !== right[path].sha256 ||
        left[path].size !== right[path].size ||
        left[path].type !== right[path].type ||
        (left[path].origins ?? 'both') !== (right[path].origins ?? 'both')
      ) {
        differences.push(
          `changed ${section}: ${path} (expected ${left[path].sha256.slice(0, 12)}, got ${right[path].sha256.slice(0, 12)})`
        );
      }
    }
  }
  return { ok: differences.length === 0, differences };
}

/**
 * Parse a Content-Security-Policy header into directive -> token list.
 * @param {string} header
 * @returns {Map<string, string[]>}
 */
function parseCsp(header) {
  /** @type {Map<string, string[]>} */
  const map = new Map();
  for (const part of String(header || '').split(';')) {
    const tokens = part.trim().split(/\s+/u).filter(Boolean);
    if (!tokens.length) continue;
    const name = tokens[0].toLowerCase();
    if (!map.has(name)) map.set(name, tokens.slice(1));
  }
  return map;
}

/**
 * Strictly verify a served verified-page HTML document and its CSP against the
 * signed platform manifest. Rejects any unexpected external script, any inline
 * script that is neither the pure-JSON `window.__TENDRIL__=...;` config nor a
 * pinned platform inline script, any inline event handler, or any loosened CSP.
 * @param {string} html
 * @param {string | null | undefined} cspHeader
 * @param {string} origin
 * @param {string} pageBase
 * @param {PlatformManifest} manifest
 * @returns {{
 *   ok: boolean,
 *   verifiedPage: boolean,
 *   externalScripts: string[],
 *   inlineScripts: string[],
 *   problems: string[],
 * }}
 */
export function verifyVerifiedDocument(html, cspHeader, origin, pageBase, manifest) {
  const base = pageBase.endsWith('/') ? pageBase : pageBase + '/';
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const externalScripts = [];
  /** @type {string[]} */
  const inlineScripts = [];
  /** @type {Set<string>} */
  const expectedCspInlineHashes = new Set();

  const knownInlineByDigest = new Map(Object.entries(manifest.inlineScripts).map(([name, hash]) => [hash, name]));
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu;
  const expectedVerifiedScripts = new Set([
    `/_tendril/runtime/${manifest.runtimeId}/tendril.js`,
    '/_tendril/sdk/kit-verified-page.mjs',
  ]);

  let match;
  let configScriptCount = 0;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(attrs);
    if (srcMatch) {
      const src = srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '';
      if (body.trim() !== '') problems.push(`External script ${src} must have an empty body.`);
      let pathname = src;
      if (/^https?:\/\//iu.test(src)) {
        try {
          const parsed = new URL(src);
          if (parsed.origin !== origin) {
            problems.push(`External script points outside origin: ${src}`);
            continue;
          }
          pathname = parsed.pathname + parsed.search + parsed.hash;
        } catch {
          problems.push(`Invalid external script URL: ${src}`);
          continue;
        }
      }
      externalScripts.push(pathname);
      if (!expectedVerifiedScripts.has(pathname) || !expectedPlatformFile(manifest, pathname, { pageBase: base })) {
        problems.push(`Unexpected external script in verified document: ${src}`);
      }
      continue;
    }
    const configMatch = /^window\.__TENDRIL__=([\s\S]+);$/u.exec(body);
    if (configMatch) {
      configScriptCount++;
      try {
        const parsed = JSON.parse(configMatch[1]);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          problems.push('window.__TENDRIL__ configuration is not a JSON object.');
        }
      } catch {
        problems.push('window.__TENDRIL__ inline script is not pure JSON.');
      }
      inlineScripts.push('window.__TENDRIL__');
      expectedCspInlineHashes.add(cspSha256(body));
      continue;
    }
    const hash = platformDigest(body);
    const knownName = knownInlineByDigest.get(hash);
    if (!knownName) {
      problems.push(`Unrecognized inline script in verified document (sha256=${hash}).`);
    } else {
      inlineScripts.push(knownName);
      expectedCspInlineHashes.add(cspSha256(body));
    }
  }

  const verifiedPage = externalScripts.includes('/_tendril/sdk/kit-verified-page.mjs');
  if (!verifiedPage) problems.push('Document does not load /_tendril/sdk/kit-verified-page.mjs.');
  if (!externalScripts.includes(`/_tendril/runtime/${manifest.runtimeId}/tendril.js`)) {
    problems.push(`Document does not load /_tendril/runtime/${manifest.runtimeId}/tendril.js.`);
  }
  if (configScriptCount !== 1) problems.push(`Expected 1 window.__TENDRIL__ script, found ${configScriptCount}.`);

  // Strip verified <script> bodies and check remaining markup for inline event handlers or unclosed script tags.
  const markupOnly = html.replace(scriptRe, '');
  if (/<script\b/iu.test(markupOnly)) problems.push('Unclosed or malformed <script> tag in verified document.');
  if (/\son[a-z]+\s*=/iu.test(markupOnly)) problems.push('Inline event handler attribute found in verified document.');
  if (/\bjavascript:/iu.test(markupOnly)) problems.push('javascript: URI found in verified document.');

  if (!cspHeader) {
    problems.push('Missing Content-Security-Policy header on verified document.');
  } else {
    const csp = parseCsp(cspHeader);
    const eqSet = (/** @type {string[] | undefined} */ actual, /** @type {string[]} */ expected) => {
      if (!actual) return false;
      const a = [...new Set(actual)].sort();
      const b = [...new Set(expected)].sort();
      return a.length === b.length && a.every((v, i) => v === b[i]);
    };
    if (!eqSet(csp.get('default-src'), ["'none'"])) problems.push('CSP default-src must be \'none\'.');
    if (!eqSet(csp.get('frame-ancestors'), ["'none'"])) problems.push('CSP frame-ancestors must be \'none\'.');
    if (!eqSet(csp.get('base-uri'), ["'self'"])) problems.push('CSP base-uri must be \'self\'.');
    const expectedScriptSrc = [
      `${origin}/_tendril/sdk/`,
      `${origin}/_tendril/runtime/`,
      "'wasm-unsafe-eval'",
      ...expectedCspInlineHashes,
    ];
    if (!eqSet(csp.get('script-src'), expectedScriptSrc)) {
      problems.push('CSP script-src does not match the exact platform origins and verified inline script digests.');
    }
    const expectedWorkerSrc = [
      `${origin}/_tendril/sdk/`,
      `${origin}/_tendril/runtime/`,
      `${origin}${base}_tendril/sw.js`,
    ];
    if (!eqSet(csp.get('worker-src'), expectedWorkerSrc)) {
      problems.push('CSP worker-src does not match the exact platform origins and page service worker.');
    }
  }

  return { ok: problems.length === 0, verifiedPage, externalScripts, inlineScripts, problems };
}
