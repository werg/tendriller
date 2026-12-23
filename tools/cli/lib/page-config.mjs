// Lightweight, zero-esbuild page configuration, boot hints, startup diagnostics, and output writers.
import { createHash } from 'node:crypto';
import { dirname, join, posix } from 'node:path';

const decoder = new TextDecoder('utf-8', { fatal: true });
const failure = (/** @type {string} */ code, /** @type {string} */ message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

export const BOOT_HINTS_FILE = 'tendriller-boot.json';
export const BUNDLE_RECEIPT_PATH = 'tendriller-build.json';

/** @param {{ path: string, bytes: Uint8Array }[]} files @param {{ engine: unknown, version: unknown, source?: unknown }} about */
export async function bundleReceipt(files, { engine, version, source = null }) {
  const seen = new Set([BUNDLE_RECEIPT_PATH]);
  const outputs = files.map(({ path, bytes }) => {
    if (seen.has(path)) throw Error('Duplicate or reserved bundle path ' + path);
    seen.add(path);
    return { path, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
  }).sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    format: 'tendriller/bundle-receipt/v1',
    authority: 'release-publisher',
    engine,
    version,
    source: typeof source === 'string' ? source : null,
    outputs,
  };
}

// The host and the browser consume the same publication-relative boot graph.
// Keep key order stable for pinned builds. Lazy imports stay out of both lists.
/**
 * @param {string[]} modules
 * @param {{ wasm?: string[], builtins?: Record<string, string>, modules?: string[] }} [options]
 */
export function pageBootHints(modules, { wasm = [], builtins = {}, modules: workerModules = ['worker.mjs'] } = {}) {
  return {
    format: 'tendriller-boot/v1', document: 'index.html', configuration: 'configuration.json', modules,
    worker: 'worker.mjs', wasm, builtins, workerModules,
  };
}

/** A keyed page link's `/s/<key>/` segment: the link is the owner's or a guest's, never public. */
const KEYED_PAGE_LINK = /\/s\/[A-Za-z0-9_-]{8,}(?:\/|$)/u;

/**
 * Refuse a public artifact that names a keyed page link (`/s/<key>/`) or the page's own link key:
 * the published release is readable by anyone the page serves, so only the page's bare address
 * may appear. `secrets` are further strings (the page key) that may never appear anywhere.
 *
 * @template T
 * @param {T} value
 * @param {{ secrets?: unknown[], where?: string }} [options]
 * @returns {T}
 */
export function assertNoOwnerLinks(value, { secrets = [], where = 'configuration.json' } = {}) {
  const keys = secrets.filter(secret => typeof secret === 'string').filter(secret => secret.length >= 8);
  const visit = (/** @type {unknown} */ item, /** @type {string} */ path) => {
    if (typeof item === 'string') {
      if (KEYED_PAGE_LINK.test(item) || keys.some(key => item.includes(key))) {
        throw failure('public_owner_link', `${where} ${path || 'value'} names a keyed page link; a public artifact may name only the page's bare address.`);
      }
    } else if (Array.isArray(item)) item.forEach((entry, index) => visit(entry, `${path}[${index}]`));
    else if (item && typeof item === 'object') for (const [name, entry] of Object.entries(item)) { visit(name, path); visit(entry, path ? `${path}.${name}` : name); }
  };
  visit(value, '');
  return value;
}

/** The page's public address: its origin, without the `/s/<key>/` link the agent holds. */
function barePageAddress(/** @type {string | null | undefined} */ pageUrl) {
  return typeof pageUrl === 'string' && pageUrl ? `${new URL(pageUrl).origin}/` : pageUrl;
}

/** The page link key in `pageUrl`, if it is a keyed link. */
function pageLinkKey(/** @type {string | null | undefined} */ pageUrl) {
  try { return /^\/s\/([A-Za-z0-9_-]+)\//u.exec(new URL(/** @type {string} no URL throws into the catch */ (pageUrl)).pathname)?.[1] ?? null; } catch { return null; }
}

const SOURCE_FIELDS = new Set(['space', 'rights', 'why']);

/**
 * The other places a page works with, by the page's own names for them (docs/NAMLU.md). Namlu checks the same.
 * @param {unknown} sources
 * @param {unknown} namlu The service that has the Spaces: `configuration.namlu`.
 * @returns {import('@tendriller/core/source').PageSources}
 */
export function pageSources(sources, namlu) {
  const invalid = (/** @type {string} */ message) => { throw failure('page_sources_invalid', `tendril.json "sources": ${message}`); };
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) invalid('write an object, with a name of yours for each source.');
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (sources));
  if (entries.length < 1 || entries.length > 20) invalid('name 1 to 20 sources, or leave the field out.');
  let service;
  try { service = new URL(String(namlu)); } catch {}
  if (!service || service.origin !== namlu || !/^https?:$/u.test(service.protocol)) invalid('"configuration" needs "namlu", the address of the Namlu service that has the Spaces, e.g. "https://namlu.example".');
  return Object.freeze(Object.fromEntries(entries.map(([name, value]) => {
    if (!/^[a-z][A-Za-z0-9_]{0,31}$/u.test(name)) invalid(`"${name}" is no name for a source. Start with a small letter, then letters, digits and _ (at most 32).`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`"${name}" must be an object with "space", "rights" and "why".`);
    const source = /** @type {Record<string, unknown>} */ (value);
    const unknown = Object.keys(source).find(field => !SOURCE_FIELDS.has(field));
    if (unknown !== undefined) invalid(`"${name}" has a field "${unknown}". There are "space", "rights" and "why".`);
    const { space, rights = 'read', why } = source;
    if (typeof space !== 'string' || !(space === '*' || /^[a-z0-9][a-z0-9-]{0,62}$/u.test(space))) invalid(`"${name}" needs "space": the app its Space has, the Space's id, or "*" for any Space.`);
    if (rights !== 'read' && rights !== 'write') invalid(`"${name}" has "rights" that are neither "read" nor "write".`);
    if (typeof why !== 'string' || why.trim() !== why || !why || why.length > 200 || /[\p{C}\p{Zl}\p{Zp}]/u.test(why)) invalid(`"${name}" needs "why": one line for the person who is asked, at most 200 characters.`);
    return [name, Object.freeze(/** @type {import('@tendriller/core/source').PageSources[string]} checked above */ ({ space, rights, why }))];
  })));
}

/**
 * The page's public `configuration.json`: its identity (the bare address, never the agent's keyed
 * link), passkey offer, template and params (after `prepared.json` proves this agent prepared this
 * exact page). Refuses a configuration that names a keyed page link.
 * @param {import('./workspace.mjs').PageContext} context
 * @param {{ configuration?: Record<string, unknown>, template?: { name: string, version: unknown }, params?: Record<string, unknown> }} [options]
 */
export async function pageConfiguration(context, { configuration = {}, template, params = {} } = {}) {
  // The machine that made the page prepared it; one that joined it later has the join's record instead
  const joined = /** @type {{ joined?: boolean, applicationId?: string, publicKey?: string } | null} */ (await context.readPrivate('initialized.json', true));
  const prepared = /** @type {{ applicationId?: string, publisherKey?: string } | null} */ (await context.readPrivate('prepared.json', true))
    ?? (joined?.joined === true ? { applicationId: joined.applicationId, publisherKey: joined.publicKey } : null);
  if (!prepared || prepared.applicationId !== context.page.applicationId || prepared.publisherKey !== context.signer.publicKey) {
    throw failure('page_not_prepared', `This machine has neither made nor joined this page. Join it with \`tendril connect ${context.page.id}\`, or finish creating it with \`tendril page init\`.`);
  }
  const passkey = /** @type {{ scope?: string } | null} */ (await context.readPrivate('passkey.json', true).catch(() => null))?.scope;
  return assertNoOwnerLinks({
    applicationId: context.page.applicationId,
    page_url: barePageAddress(context.page.pageUrl),
    serviceOrigin: context.service,
    pageId: context.page.id,
    ...(['page', 'off'].includes(/** @type {string} */ (passkey)) ? { passkey } : {}),
    ...configuration,
    ...(configuration.sources !== undefined ? { sources: pageSources(configuration.sources, configuration.namlu) } : {}),
    ...(template ? { template: { name: template.name, version: template.version } } : {}),
    ...(Object.keys(params).length ? { params } : {}),
  }, { secrets: [pageLinkKey(context.page.pageUrl)] });
}

// Diagnostic only. Do not write measurements into a reproducible publication.
// Count each local path once, even if the document and Worker both import it.
export function pageStartupReport(/** @type {Map<string, Uint8Array>} */ files) {
  const hints = files.get(BOOT_HINTS_FILE);
  if (!hints) return files.has('worker.mjs') ? { warnings: ['No boot hints. Check worker startup in a cold browser.'] } : undefined;
  let boot;
  try { boot = JSON.parse(decoder.decode(hints)); } catch {}
  if (boot?.format !== 'tendriller-boot/v1') return { warnings: ['Invalid boot hints. The runtime cannot start the worker early.'] };
  const list = (/** @type {unknown} */ value) => Array.isArray(value) ? value : [];
  const portable = boot.protocol === 'tendriller-page-build/v3-wasm';
  const configuration = boot.configuration ?? (portable ? 'configuration.json' : undefined);
  const paths = new Set([boot.document ?? 'index.html', configuration, portable ? boot.entry : undefined,
    ...list(boot.modules), boot.worker, ...list(boot.workerModules), ...list(boot.wasm)].filter(path => typeof path === 'string'));
  const missing = [...paths].filter(path => !files.has(path));
  const assets = [...paths].filter(path => files.has(path)).map(path => ({ path, bytes: /** @type {Uint8Array} */ (files.get(path)).byteLength }));
  assets.sort((a, b) => b.bytes - a.bytes);
  /** @type {string[]} */
  const warnings = [];
  if (missing.length) warnings.push('Missing startup files: ' + missing.join(', '));
  if (!boot.worker && files.has('worker.mjs')) warnings.push('The worker can only start after the page opens it.');
  if (!configuration && files.has('configuration.json')) warnings.push('The host cannot preload configuration from these hints.');
  if (list(boot.modules).length > 16) warnings.push('Only the first 16 page modules receive host preload hints.');
  return {
    hintedFiles: assets.length, hintedBytes: assets.reduce((sum, item) => sum + item.bytes, 0),
    largest: assets.slice(0, 3), ...(warnings.length ? { warnings } : {}),
  };
}

/** Write built files to `output` (replacing it). */
export async function writePageOutput(/** @type {string} */ output, /** @type {Map<string, Uint8Array>} */ files) {
  const { mkdir, rm, writeFile } = await import('node:fs/promises');
  await rm(output, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(output, path)), { recursive: true });
    await writeFile(join(output, path), bytes);
  }
}

export function guessAssetType(/** @type {string} */ path) {
  const ext = posix.extname(path).toLowerCase();
  return /** @type {Record<string, string>} */ ({
    '.mjs': 'text/javascript; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.woff2': 'font/woff2',
    '.wasm': 'application/wasm',
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
  })[ext] ?? 'application/octet-stream';
}
