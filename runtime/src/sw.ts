import { encodePublicationPath, validPublicationPath } from "./paths";
// A publication owns an immutable page/runtime asset graph. Live APIs are never
// cached. Client-to-publication bindings survive worker restarts, so a deferred
// reload cannot mix an old executing page with a new component or runtime.
import type { PublicationManifest, PublicationAsset } from "../../contract/index.ts";

const sw = self as unknown as ServiceWorkerGlobalScope;
const SCOPE = sw.registration.scope;
const META_CACHE = "tendril-metadata";
const META_KEY = SCOPE + "_tendril/publications";
const PREFIX = "tendril-publication:" + encodeURIComponent(SCOPE) + ":";
const SHARE_INBOX_CACHE = "tendril-share-inbox:" + encodeURIComponent(SCOPE);
const SHARE_TTL_MS = 5 * 60 * 1000;
const SHARE_MAX_FILES = 4;
const SHARE_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
// Saving a release runs beside an executing page. Bound its parallel downloads so it
// never competes with the page's own boot requests for every connection.
const SAVE_CONCURRENCY = 4;
interface Registry {
  latest?: string;
  latestByBranch?: Record<string, string>;
  publications: Record<string, PublicationManifest>;
  clients: Record<string, string>;
  complete: string[];
}
interface RuntimeResource { url: string; sha256: string; type: string }
let registry: Registry | null = null;
// Order canonical selection requests, not publication IDs or response completion.
// A later request can intentionally observe a rollback to a lower version. These
// counters are local to this worker lifetime; an old worker's requests cannot
// complete after that worker has been terminated and restarted.
let selectionRequest = 0, savedSelectionRequest = 0;
/** How long a refresh navigation waits for the network before opening the saved release. */
const REFRESH_NAVIGATION_DEADLINE_MS = 3_000;
const pendingRefreshClients = new Set<string>();
// Browsers without FetchEvent.replacesClientId (e.g. Firefox/Safari top-level reloads) arrive
// with empty clientId/replacesClientId on the reload navigation right after posting
// `publication_refresh`. A short window ensures that reload still bypasses stale-while-revalidate.
let pendingRefreshUntil = 0;
const staleClients = new Set<string>();
// Clients whose saved document opened while the host's sign-in session had expired. A
// client that has not yet listened is told again when it announces its publication.
const expiredClients = new Set<string>();
/** Navigations carrying this query parameter go to the host, which signs the device in again. */
const SIGN_IN_PARAM = "_tendril_signin";
let sequence: Promise<void> = Promise.resolve();
// Release saves download a whole asset graph and can run for seconds. A removal's forget
// aborts them (this signal), so it never waits behind a download, and from then on this
// worker adds no Cache Storage entry (`forgetLocalData`).
const saving = new AbortController();
let forgotten = false;
// In-memory decrypted virtual file mounts for two-layer encrypted private publications.
// Never persisted to Cache Storage; cleared immediately on `forgetLocalData()`. The browser stops an
// idle worker, and its mounts go with it: the page that holds the files mounts them again (`privateMount`).
const PRIVATE_MOUNT_RE = /\/_tendril\/private\/([a-f0-9]{64})\/(.+)$/;
type PrivateMount = Map<string, { bytes: Uint8Array; type: string }>;
const privateMounts = new Map<string, PrivateMount>();
const privateRemounts = new Map<string, Promise<PrivateMount | undefined>>();
const queued = (task: () => Promise<void>): Promise<void> => {
  const pending = sequence.then(task, task);
  sequence = pending.catch(() => {});
  return pending;
};
const absolute = (path: string, base = SCOPE) => new URL(path, base).href;
/** Answers a retry may outlast: a gateway or overload hiccup, never a refusal or a missing file. */
const TRANSIENT_STATUS = (status: number) => status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
/** Waits between attempts of a boot fetch (each jittered to 50–100 %): about 4 s at most in all. */
const FETCH_RETRY_DELAYS_MS = [300, 900, 2_500];
/**
 * A GET for an immutable asset or a page document, retried through transient answers
 * (408/429/502/503/504: a gateway or an overloaded host that is reachable) so a flaky network
 * never strands a page whose module graph or document is one request short. A fetch that fails
 * outright is not retried here: it cannot be told apart from an offline device, which must fall
 * through at once to the saved release, a peer copy or the retrying page (the page's own boot
 * recovery retries those). The last answer (or error) is returned as is.
 */
async function fetchRetrying(request: Request, delays = FETCH_RETRY_DELAYS_MS): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(request);
    if (!TRANSIENT_STATUS(response.status) || attempt >= delays.length || request.signal?.aborted) return response;
    await response.body?.cancel().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, Math.round(delays[attempt]! * (0.5 + Math.random() * 0.5))));
  }
}
const cacheName = (id: string) => PREFIX + id;
function runtimeBases(base: string): string[] {
  const suffix = /\/_tendril\/runtime\/[a-f0-9]{64}\/$/.exec(new URL(base, SCOPE).pathname)?.[0];
  return suffix ? [...new Set([absolute(base), absolute(suffix), absolute(suffix.slice(1))])] : [absolute(base)];
}

async function cachedRuntime(cache: Cache, bases: string[], path: string): Promise<Response | undefined> {
  for (const base of bases) {
    const saved = await cache.match(base + path);
    if (saved && !noStore(saved)) return saved;
  }
  return undefined;
}

const openCaches = new Map<string, Promise<Cache>>();
function openCache(name: string): Promise<Cache> {
  let handle = openCaches.get(name);
  if (!handle) {
    handle = caches.open(name).catch(err => { openCaches.delete(name); throw err; });
    openCaches.set(name, handle);
  }
  return handle;
}
function deleteCache(name: string): Promise<boolean> {
  openCaches.delete(name);
  return caches.delete(name);
}

async function readRegistry(): Promise<Registry> {
  if (registry) return registry;
  const response = await (await openCache(META_CACHE)).match(META_KEY);
  registry = response ? await response.json() : { publications: {}, clients: {}, complete: [] };
  return registry!;
}
async function writeRegistry(value: Registry) {
  if (forgotten) return;
  registry = value;
  await (await openCache(META_CACHE)).put(META_KEY, new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } }));
}
function noStore(response: Response): boolean {
  return (response.headers.get("Cache-Control") || "").split(",").some(value => value.trim().toLowerCase() === "no-store");
}
const safePath = validPublicationPath;

function validManifest(input: unknown): input is PublicationManifest {
  const value = input as PublicationManifest | null; // unchecked: each member is tested below
  if (!value || !/^[A-Za-z0-9_-]{1,128}$/.test(value.id) || !Array.isArray(value.assets) || !value.runtime) return false;
  try {
    const base = new URL(value.base, SCOPE), runtime = new URL(value.runtime.base, SCOPE), origin = new URL(SCOPE).origin;
    if (base.origin !== origin || runtime.origin !== origin || base.search || runtime.search || base.hash || runtime.hash) return false;
    if (!base.pathname.endsWith(`/_publications/${value.id}/`) || !/\/_tendril\/runtime\/[a-f0-9]{64}\/$/.test(runtime.pathname)) return false;
    if (!safePath(value.entry) || !value.assets.some(asset => asset.path === value.entry && typeof asset.type === "string" && /^text\/html(?:;|$)/i.test(asset.type))) return false;
    return value.assets.every(asset => safePath(asset.path) && /^[a-f0-9]{64}$/.test(asset.sha256) && typeof asset.type === "string");
  } catch { return false; }
}
async function digest(response: Response): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer()))].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
function validResource(input: unknown): input is RuntimeResource {
  const value = input as RuntimeResource | null; // unchecked: each member is tested below
  if (!value || !/^[a-f0-9]{64}$/.test(value.sha256) || typeof value.type !== "string" || typeof value.url !== "string") return false;
  const base = SCOPE + "_tendril/assets/" + value.sha256 + "/";
  try {
    const url = absolute(value.url);
    return url.startsWith(base) && /^[A-Za-z0-9_.-]+$/.test(url.slice(base.length));
  } catch { return false; }
}
async function saveAsset(cache: Cache, url: string, asset: PublicationAsset, publication: PublicationManifest): Promise<void> {
  const saved = await cache.match(url);
  if (saved && !noStore(saved)) return;
  const html = asset.type.split(";", 1)[0] === "text/html";
  // Immutable files usually sit in the HTTP cache already (the executing page just
  // loaded them), so read through it instead of downloading the release again. Every
  // byte is still verified against the signed manifest; a mismatching cached copy is
  // re-read from the network once. HTML carries live host configuration and is
  // always read from the network.
  for (const mode of html ? ["no-store"] as const : ["default", "reload"] as const) {
    const response = await fetch(url, { cache: mode, signal: saving.signal });
    if (!response.ok || noStore(response)) throw new Error("Publication asset is unavailable: " + url);
    // HTML contains the page's generated config and runtime injection. Its manifest
    // identifies source content, while the response identifies the publication.
    if (html) {
      if (response.headers.get("X-Tendril-Publication") !== publication.id) throw new Error("Publication response mismatch");
    } else if (await digest(response) !== asset.sha256) {
      if (mode === "default") continue;
      throw new Error("Publication asset integrity mismatch");
    }
    await cache.put(url, response);
    return;
  }
}

async function bounded<T>(tasks: (() => Promise<T>)[], limit = SAVE_CONCURRENCY): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const lane = async () => { while (next < tasks.length) { const index = next++; const task = tasks[index]; if (task) results[index] = await task(); } };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, lane));
  return results;
}

/** The build's boot hints of a publication (server/src/boot-hints.ts, `tendriller-boot/v1`). */
const BOOT_HINTS_PATH = 'tendriller-boot.json';
const CORE_JSON_ASSETS = new Set(['configuration.json', 'manifest.json', 'importmap.json', 'tendril-boot.json', BOOT_HINTS_PATH]);

/**
 * The publication's own files its boot opens, by the module graphs its build computed (its boot
 * hints): the entry document, its configuration and first modules, the page Worker with its static
 * module graph, and the WASM it compiles at start. Heavy builtins the Worker loads on first use stay
 * lazy. Only files of the publication count; a release without hints boots from its entry alone.
 */
function publicationBootPaths(publication: PublicationManifest, hints: unknown): Set<string> {
  const files = new Set(publication.assets.map(asset => asset.path));
  const paths = new Set<string>([publication.entry]);
  const value = hints && typeof hints === 'object' && !Array.isArray(hints) ? hints as Record<string, unknown> : {};
  const lazy = new Set(value.builtins && typeof value.builtins === 'object' ? Object.values(value.builtins as Record<string, unknown>) : []);
  const add = (path: unknown) => { if (typeof path === 'string' && files.has(path) && !lazy.has(path)) paths.add(path); };
  for (const key of ['document', 'configuration', 'worker']) add(value[key]);
  for (const key of ['modules', 'workerModules', 'wasm']) if (Array.isArray(value[key])) (value[key] as unknown[]).forEach(add);
  return paths;
}

/**
 * Large or optional app data payloads (such as CAD/Qt/puzzle JSON shards or assets
 * marked `lazy: true`) are cached on first demand instead of eagerly during Service Worker
 * publication precache so they never starve critical cold-boot network traffic.
 */
function isLazyPublicationAsset(asset: PublicationAsset & { lazy?: boolean; bytes?: number }): boolean {
  if (asset.lazy === true) return true;
  const baseName = asset.path.split('/').pop() ?? asset.path;
  // Match the build's on-demand SQLite provider. Precaching it here would
  // undo the worker's choice and compete with the first room sync.
  if (/^(?:sqlite-cas|sequence-verifier)-[^.]+\.wasm$/u.test(baseName)) return true;
  if (asset.path.endsWith('.json') && !CORE_JSON_ASSETS.has(baseName)) return true;
  if (typeof asset.bytes === 'number' && asset.bytes > 256 * 1024 && !/\.(?:html?|m?js|css|wasm)$/iu.test(asset.path)) return true;
  return false;
}

async function savePublication(publication: PublicationManifest, selection?: number, branch?: string | null, updateDefaultLatest = true): Promise<void> {
  if (!validManifest(publication)) throw new Error("Invalid publication manifest");
  const meta = await readRegistry();
  meta.publications[publication.id] = publication;
  await writeRegistry(meta);
  const cache = await openCache(cacheName(publication.id));
  const runtimeURL = absolute("manifest.json", absolute(publication.runtime.base));
  const cachedManifest = await cache.match(runtimeURL);
  const runtimeResponse = cachedManifest || await fetch(runtimeURL, { cache: "no-store", signal: saving.signal });
  if (!runtimeResponse.ok || noStore(runtimeResponse)) throw new Error("Runtime manifest is unavailable");
  const runtime = await runtimeResponse.clone().json();
  const runtimeId = new URL(publication.runtime.base, SCOPE).pathname.split("/").filter(Boolean).at(-1);
  if (runtime.id !== runtimeId || runtime.version !== publication.runtime.version || !Array.isArray(runtime.assets)) throw new Error("Runtime identity mismatch");
  if (!runtime.assets.every((asset: { path: string; sha256: string }) => safePath(asset.path) && /^[a-f0-9]{64}$/.test(asset.sha256))) throw new Error("Invalid runtime asset manifest");
  if (!Array.isArray(runtime.resources) || !runtime.resources.every(validResource)) throw new Error("Invalid runtime resource manifest");
  await cache.put(runtimeURL, runtimeResponse);
  // Saved means the release's whole boot closure is on this device: what its build's module graph
  // says its boot opens (its boot hints), and the runtime files its document loads (`preload`, the
  // runtime build's own graph); a reload into it then never needs the network.
  const publicationURL = (asset: PublicationAsset) => absolute(encodePublicationPath(asset.path), absolute(publication.base));
  const runtimeAssetURL = (asset: PublicationAsset) => absolute(encodePublicationPath(asset.path), absolute(publication.runtime.base));
  const hintsAsset = publication.assets.find(asset => asset.path === BOOT_HINTS_PATH);
  let hints: unknown = null;
  if (hintsAsset) {
    await saveAsset(cache, publicationURL(hintsAsset), hintsAsset, publication);
    hints = await (await cache.match(publicationURL(hintsAsset)))?.json().catch(() => null) ?? null;
  }
  const bootPaths = publicationBootPaths(publication, hints);
  const runtimeBoot = runtime.assets.filter((asset: PublicationAsset & { preload?: boolean }) => asset.preload === true) as PublicationAsset[];
  await bounded([
    ...publication.assets
      .filter(asset => bootPaths.has(asset.path) || !isLazyPublicationAsset(asset as PublicationAsset & { lazy?: boolean; bytes?: number }))
      .map(asset => () => saveAsset(cache, publicationURL(asset), asset, publication)),
    ...runtimeBoot.map(asset => () => saveAsset(cache, runtimeAssetURL(asset), asset, publication)),
  ]);
  const boot = [...publication.assets.filter(asset => bootPaths.has(asset.path)).map(publicationURL), ...runtimeBoot.map(runtimeAssetURL)];
  const missing: string[] = [];
  for (const url of boot) { const saved = await cache.match(url); if (!saved || noStore(saved)) missing.push(url); }
  if (missing.length) throw new Error("Release boot files are not saved: " + missing.slice(0, 5).join(", "));
  if (!meta.complete.includes(publication.id)) meta.complete.push(publication.id);
  if (branch) {
    meta.latestByBranch = { ...(meta.latestByBranch ?? {}), [branch]: publication.id };
  }
  if (updateDefaultLatest && selection !== undefined && selection >= savedSelectionRequest) {
    savedSelectionRequest = selection; meta.latest = publication.id;
  }
  await writeRegistry(meta);
}

/** An import of another module by its path, as a publication's build writes it. */
const SDK_IMPORT_RE = /(?:\bfrom|\bimport)\s*(?:\(\s*)?["']((?:\.{1,2}\/|\/_tendril\/sdk\/)[A-Za-z0-9_./-]+\.mjs)(?:\?own)?["']/g;

/** The SDK module `reference` names, on whichever origin, by its path under `sdk/`. */
function sdkName(reference: string, from = SCOPE): string | undefined {
  return SDK_PATH_RE.exec(new URL(reference, from).pathname)?.[1];
}

/** The SDK's imports as its build read them (scripts/lib/sdk-graph.ts). */
type SdkGraph = { modules: Record<string, [imports: string[], onFirstUse: string[]] | undefined>; optional: string[] };

/**
 * Saves the SDK modules `roots` name with all they import, on first use too, but for the
 * graph's optional ones. A root that is not the SDK's is left out. Every host that serves the
 * SDK serves its directory, the graph with it.
 */
async function saveSdk(roots: string[]): Promise<void> {
  if (!roots.length) return; // a release that takes nothing from the SDK asks a host for none of it
  const graphResponse = await fetch(absolute("/_tendril/sdk/graph.json"), { cache: "no-cache", signal: saving.signal });
  if (!graphResponse.ok) throw new Error("Platform files are not saved: their list is unavailable");
  const graph = await graphResponse.json() as SdkGraph, optional = new Set(graph.optional);
  const cache = await openCache(SDK_CACHE), missing: string[] = [];
  // Modules of an earlier platform release, which nothing of this one imports. The entry modules kept
  // with them may still import them, so those are brought up to this release before they go.
  const kept = (await cache.keys()).flatMap(request => sdkName(request.url) ?? []).filter(name => name.endsWith(".mjs"));
  const stale = kept.filter(name => !Object.hasOwn(graph.modules, name));
  const wanted = new Set<string>(), left = stale.length ? [...roots, ...kept.filter(name => !name.startsWith("chunks/"))] : [...roots];
  for (let name = left.pop(); name !== undefined; name = left.pop()) {
    const imports = Object.hasOwn(graph.modules, name) ? graph.modules[name] : undefined;
    if (!imports || wanted.has(name)) continue;
    wanted.add(name);
    left.push(...imports[0], ...imports[1].filter(target => !optional.has(target)));
  }
  await bounded([...wanted].map(name => async () => {
    const url = absolute("/_tendril/sdk/" + name);
    // A chunk is named by its content; an entry module changes with the platform release
    const immutable = name.startsWith("chunks/");
    if (immutable && await cache.match(url)) return;
    const response = await fetch(url, { cache: immutable ? "default" : "no-cache", signal: saving.signal });
    if (!response.ok || noStore(response)) missing.push(url);
    else await cache.put(url, response);
  }));
  if (missing.length) throw new Error("Platform files are not saved: " + missing.slice(0, 5).join(", "));
  for (const name of stale) await cache.delete(absolute("/_tendril/sdk/" + name));
}

/** The interpreter and the store: an offline write needs them, and the page Worker may have fetched them unseen. */
const OFFLINE_ENGINES = ["wasm/quickjs-ng.wasm", "wasm/sqlite-cas.wasm"];

/**
 * What saving for offline adds to a saved release: the SDK modules and runtime files its boot takes
 * from the platform. The first load of a page takes them from the shared static origin, before this
 * worker controls it, so nothing else puts them on this device under the URLs an offline boot asks.
 * `loaded` is what the asking document has loaded of them.
 */
async function savePlatform(publication: PublicationManifest, loaded: string[]): Promise<void> {
  const cache = await openCache(cacheName(publication.id));
  const runtimeBase = absolute(publication.runtime.base);
  const runtime = await (await cache.match(absolute("manifest.json", runtimeBase)))!.json() as { assets: PublicationAsset[] };
  const used = new Set([...OFFLINE_ENGINES, ...loaded.map(url => SHARED_RUNTIME_PATH_RE.exec(new URL(url, SCOPE).pathname))
    .flatMap(match => match && match[1] === publication.runtime.id ? [match[2]] : [])]);
  await bounded(runtime.assets.filter(asset => used.has(asset.path))
    .map(asset => () => saveAsset(cache, absolute(encodePublicationPath(asset.path), runtimeBase), asset, publication)));
  const roots = loaded.flatMap(url => sdkName(url) ?? []);
  // The page Worker's imports are in no document's list: take them from the release's own modules
  for (const asset of publication.assets) {
    if (!/javascript/i.test(asset.type)) continue;
    const url = absolute(encodePublicationPath(asset.path), absolute(publication.base));
    const saved = await cache.match(url);
    if (!saved) continue;
    for (const [, reference] of (await saved.text()).matchAll(SDK_IMPORT_RE)) {
      const name = sdkName(reference!, url);
      if (name) roots.push(name);
    }
  }
  await saveSdk(roots);
}

/** Saves the selected release (and other visited branches'); false when the host did not answer with one. */
async function update(): Promise<boolean> {
  const selection = ++selectionRequest;
  const response = await fetch(SCOPE + "_tendril/info", { cache: "no-store", signal: saving.signal });
  if (!response.ok) return false;
  const info = await response.json();
  const activeBranch = typeof info?.branch === "string" ? info.branch : null;
  await savePublication(info.publication, selection, activeBranch, true);
  // Refresh any other branches this device has already visited offline.
  const meta = await readRegistry();
  const branches = info?.branches && typeof info.branches === "object" ? info.branches as Record<string, { publication?: PublicationManifest }> : null;
  if (branches && meta.latestByBranch) {
    for (const branch of Object.keys(meta.latestByBranch)) {
      if (branch === activeBranch) continue;
      const pub = branches[branch]?.publication;
      if (pub && validManifest(pub) && meta.latestByBranch[branch] !== pub.id) {
        await savePublication(pub, undefined, branch, false).catch(() => {});
      }
    }
  }
  await cleanup();
  return true;
}

async function cleanup(): Promise<void> {
  const meta = await readRegistry();
  const clients = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
  const live = clients.filter(client => client.url.startsWith(SCOPE));
  const ids = new Set(live.map(client => client.id));
  for (const id of Object.keys(meta.clients)) if (!ids.has(id)) delete meta.clients[id];
  for (const id of staleClients) if (!ids.has(id)) staleClients.delete(id);
  // A newly claimed tab may not yet have announced its executing publication.
  // Ask it, and retain all versions until its answer is persisted.
  let unknown = false;
  for (const client of live) if (!meta.clients[client.id]) { unknown = true; client.postMessage({ t: "publication_request" }); }
  if (!unknown) {
    const retain = new Set([meta.latest, ...Object.values(meta.latestByBranch ?? {}), ...Object.values(meta.clients)].filter(Boolean));
    // Sweep actual cache keys too. A prior interrupted metadata commit may leave
    // a complete but orphaned publication cache absent from meta.publications.
    // An unannounced live client pauses this sweep above, so offline drafts remain safe.
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && !retain.has(key.slice(PREFIX.length))) await deleteCache(key);
    }
    for (const id of Object.keys(meta.publications)) if (!retain.has(id)) {
      delete meta.publications[id];
      meta.complete = meta.complete.filter(value => value !== id);
    }
  }
  await writeRegistry(meta);
}

/**
 * What a navigation revalidation says about access. `expired`: the host answers a page
 * navigation with a sign-in redirect (a manual-mode navigation sees it as an opaque
 * redirect) or 401, so only the sign-in session lapsed; the saved release and local data
 * stay usable. `gone`: 403 (page unavailable), 404 or 410; the saved copy must not be
 * reused. Anything else leaves the saved copy as it is.
 */
function navigationAccess(response: Response): "expired" | "gone" | null {
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400) || response.status === 401) return "expired";
  return [403, 404, 410].includes(response.status) ? "gone" : null;
}
/**
 * Whether a saved document was made for a visitor without an account (`signedOut`; a document from
 * before that field, for any guest). That visitor may have signed in since, which only a navigation
 * through the host finds out, so the network comes first; the copy still opens offline.
 */
async function savedForVisitor(saved: Response): Promise<boolean> {
  const config = /window\.__TENDRIL__\s*=\s*(\{[\s\S]*?\})\s*;/.exec(await saved.clone().text());
  if (!config || config[1] === undefined) return false;
  try {
    const { signedOut, viewerRole } = JSON.parse(config[1]);
    return signedOut ?? viewerRole === "guest";
  } catch { return false; }
}
/**
 * The document for a page this device has not saved yet while the host cannot be reached (or
 * keeps answering 502/503/504): a status line that retries by itself with backoff (1 s doubling
 * to 30 s, carried across its reloads), at once when the device comes back online, and reloads
 * into the page as soon as the document answers.
 */
function retryingPage(): Response {
  const script = `(function(){var K="tendril:boot-retry",n=0;try{var s=JSON.parse(sessionStorage.getItem(K)||"null");if(s&&s.path===location.pathname&&Date.now()-s.at<6e5)n=s.attempt}catch(e){}` +
    `n++;try{sessionStorage.setItem(K,JSON.stringify({path:location.pathname,attempt:n,at:Date.now()}))}catch(e){}` +
    `var d=Math.round(Math.min(3e4,1e3*Math.pow(2,n-1))*(.5+Math.random()*.5)),due=Date.now()+d,el=document.getElementById("retry"),t,c;` +
    `function tick(){el.textContent="Opening retries in "+Math.max(1,Math.ceil((due-Date.now())/1e3))+" s\u2026"}` +
    `function now(){clearTimeout(t);clearInterval(c);el.textContent="Opening again\u2026";location.reload()}` +
    `tick();c=setInterval(tick,1e3);t=setTimeout(now,d);addEventListener("online",now)})()`;
  return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Opening…</title>' +
    '<main style="font:1.2rem system-ui;padding:2rem"><h1>Opening this page</h1><p>The connection to this page is not working right now. This page has not been saved on this device yet, so it opens as soon as the connection answers.</p>' +
    `<p id="retry" role="status">Opening retries shortly…</p></main><script>${script}</script>`,
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function navigate(event: FetchEvent): Promise<Response> {
  const meta = await readRegistry();
  const requested = new URL(event.request.url);
  let relative: string | undefined;
  try { relative = decodeURIComponent(requested.pathname.slice(new URL(SCOPE).pathname.length)); }
  catch { /* Malformed paths cannot select a saved file. */ }
  const explicitBranch = relative === undefined ? null : /^~([a-z0-9][a-z0-9_-]{0,47})\/(.*)$/.exec(relative);
  const pinned = !explicitBranch && relative !== undefined ? /^_publications\/([A-Za-z0-9_-]+)\/(.*)$/.exec(relative) : null;
  const branchName = explicitBranch?.[1] ?? null;
  const pin = pinned?.[1];
  const replaced = (event as FetchEvent & { replacesClientId?: string }).replacesClientId;
  // The page URL opens the latest complete release, also offline; explicit `~<branch>/`
  // opens that branch's saved release; explicit `/_publications/ID/` pins.
  const prior = pin
    || (branchName
      ? (meta.latestByBranch?.[branchName] && meta.complete.includes(meta.latestByBranch[branchName]!) ? meta.latestByBranch[branchName] : undefined)
      : [meta.latest, meta.clients[replaced || event.clientId]].find(id => id && meta.complete.includes(id)));
  const publication = prior && meta.complete.includes(prior) ? meta.publications[prior] : undefined;
  const path = explicitBranch ? explicitBranch[2] : pinned ? pinned[2] : relative;
  const filename = path === "" ? publication?.entry : path?.endsWith("/") ? path + "index.html" : path;
  const declared = safePath(filename) ? publication?.assets.find(asset => asset.path === filename && asset.type.split(";", 1)[0] === "text/html") : undefined;
  // Ordinary file routing: an offline nested URL must never show another entry page.
  const savedURL = publication && declared ? absolute(encodePublicationPath(declared.path), absolute(publication.base)) : undefined;
  const saved = publication && savedURL ? await (await openCache(cacheName(publication.id))).match(savedURL) : undefined;
  let networkPublicationId: string | undefined;
  const selection = pin || branchName ? undefined : ++selectionRequest;
  const savedEtag = saved?.headers.get("ETag");
  const conditionalRequest = savedEtag && event.request.cache !== "reload" && !requested.searchParams.has(SIGN_IN_PARAM)
    ? (() => {
      const headers = new Headers(event.request.headers);
      if (!headers.has("If-None-Match")) headers.set("If-None-Match", savedEtag);
      return new Request(event.request, { headers });
    })()
    : event.request;
  const network = fetchRetrying(conditionalRequest).then(async response => {
    if (response.status === 304 && saved) return saved.clone();
    if (response.ok && !noStore(response)) {
      const text = await response.clone().text();
      const config = /window\.__TENDRIL__\s*=\s*(\{[\s\S]*?\})\s*;/.exec(text);
      if (config && config[1] !== undefined) {
        try {
          const { publication: current, documentPath, branch: docBranch } = JSON.parse(config[1]);
          const resolvedBranch = branchName ?? (typeof docBranch?.id === "string" ? docBranch.id : null);
          if (validManifest(current)) {
            networkPublicationId = current.id;
            const document = safePath(documentPath) && current.assets.find(asset =>
              asset.path === documentPath && asset.type.split(";", 1)[0] === "text/html");
            // The source graph is immutable, but a fetched document carries
            // current host configuration. Retain this exact response for the
            // next offline launch without re-fetching its unchanged assets.
            const refreshed = document && response.headers.get("X-Tendril-Publication") === current.id
              ? { url: absolute(encodePublicationPath(document.path), absolute(current.base)), response: response.clone() } : null;
            event.waitUntil(queued(async () => {
              const next = await readRegistry();
              next.publications[current.id] = current;
              await writeRegistry(next);
              if (refreshed) await (await openCache(cacheName(current.id))).put(refreshed.url, refreshed.response);
              await savePublication(current, selection, resolvedBranch, !branchName);
            }).catch(() => {}));
          }
        } catch { /* A non-page navigation has no runtime configuration. */ }
      }
    }
    return response;
  });
  const selectNetwork = (response: Response): Response => {
    // A response that arrives after the offline deadline may refresh caches,
    // but only the document delivered to this client can change its binding.
    const id = networkPublicationId;
    if (event.resultingClientId && id) event.waitUntil(queued(async () => {
      const next = await readRegistry();
      next.clients[event.resultingClientId] = id;
      await writeRegistry(next);
    }).catch(() => {}));
    return response;
  };
  const hasPendingRefresh =
    (replaced ? pendingRefreshClients.delete(replaced) : false) ||
    (event.clientId ? pendingRefreshClients.delete(event.clientId) : false) ||
    (!replaced && !event.clientId && Date.now() <= pendingRefreshUntil);
  if (hasPendingRefresh) pendingRefreshUntil = 0;
  const refreshRequested = event.request.cache === "reload" || hasPendingRefresh;
  // An explicit sign-in navigation always reaches the host, which redirects to sign-in
  // (or serves the page when the session is already valid again).
  const signIn = requested.searchParams.has(SIGN_IN_PARAM);
  if (!saved || signIn) {
    if (event.resultingClientId) { staleClients.delete(event.resultingClientId); expiredClients.delete(event.resultingClientId); }
    try {
      const response = await network;
      // Still a gateway failure after the retries: a page that retries by itself, never a dead error page.
      if (response.status === 502 || response.status === 503 || response.status === 504) { await response.body?.cancel().catch(() => {}); return retryingPage(); }
      return selectNetwork(response);
    }
    catch { return retryingPage(); }
  }
  const visitor = await savedForVisitor(saved);
  if (refreshRequested || visitor) {
    // An explicit refresh (or a visitor's copy) prefers the network, but a saved copy exists: never
    // hang the navigation on a stalled connection. After the deadline the saved
    // release opens and the late response only refreshes caches.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), REFRESH_NAVIGATION_DEADLINE_MS); });
    try {
      const response = await Promise.race([network, deadline]);
      // A visitor's page opens from its copy while the host is failing; an explicit refresh shows the failure
      if (response && (refreshRequested || response.status < 500)) return selectNetwork(response);
    } catch { /* Offline: fall back to the saved release below. */ }
    finally { clearTimeout(timer); }
  }
  // Stale-while-revalidate: a saved, complete release opens immediately (online or
  // offline) and the network response only refreshes caches for the NEXT launch.
  // Staleness window: one launch. The delivered document carries the host
  // configuration of the previous successful navigation (peer bootstrap, role,
  // broadcast sequence), and a newer release is picked up by the page's publication
  // watch (automatic switch or update prompt) or by the next launch. Host APIs still
  // authenticate every request. If this revalidation shows only that the sign-in session
  // expired, the saved release keeps working and the page is told so (it shows "Sign in
  // to sync"). If the page is unavailable or gone, the saved document is dropped and the
  // page is told to reload, so the next navigation goes to the network.
  const bound = event.resultingClientId, savedId = publication!.id;
  event.waitUntil(network.then(async response => {
    const access = navigationAccess(response);
    if (access === "expired") {
      if (visitor) return; // Nobody was signed in: no session expired
      if (bound) expiredClients.add(bound);
      const client = bound ? await sw.clients.get(bound) : undefined;
      client?.postMessage({ t: "session_expired" });
      return;
    }
    if (access !== "gone" || !savedURL) return;
    await queued(async () => {
      await (await openCache(cacheName(savedId))).delete(savedURL);
      const next = await readRegistry();
      next.complete = next.complete.filter(id => id !== savedId);
      await writeRegistry(next);
    });
    if (bound) staleClients.add(bound);
    const client = bound ? await sw.clients.get(bound) : undefined;
    client?.postMessage({ t: "navigation_stale" });
  }).catch(() => {}));
  if (bound) await queued(async () => {
    const next = await readRegistry();
    next.clients[bound] = savedId;
    await writeRegistry(next);
  });
  return saved;
}

/**
 * This page's data was removed from the device: abort every release save in flight, make
 * Cache Storage writes no-ops for the rest of this worker's life (a fetch still in progress
 * or a save queued behind the forget cannot recreate a cache; serving still works), then
 * drop the scope's caches. It runs at once and again after the save queue drains, so it
 * never waits behind a download and nothing a save had already started survives it.
 */
function forgetLocalData(): Promise<void> {
  privateMounts.clear();
  if (!forgotten) {
    forgotten = true;
    saving.abort();
    const proto = (self as unknown as { Cache?: { prototype: Cache } }).Cache?.prototype;
    if (proto) for (const name of ["put", "add", "addAll"] as const) {
      try { Object.defineProperty(proto, name, { value: async () => {}, configurable: true, writable: true }); } catch { /* Not replaceable. */ }
    }
  }
  return Promise.all([forgetScope(), queued(forgetScope)]).then(() => {});
}

async function forgetScope(): Promise<void> {
  for (const key of await caches.keys()) if (key.startsWith(PREFIX) || key === SHARE_INBOX_CACHE) await deleteCache(key);
  await (await openCache(META_CACHE)).delete(META_KEY);
  registry = null;
  staleClients.clear(); expiredClients.clear(); pendingRefreshClients.clear(); pendingRefreshUntil = 0;
}

/** The files of private release `releaseId`; a worker that started again asks the open pages for them. */
async function privateMount(releaseId: string): Promise<PrivateMount | undefined> {
  const mount = privateMounts.get(releaseId);
  if (mount || forgotten) return mount;
  let asking = privateRemounts.get(releaseId);
  if (!asking) {
    asking = (async () => {
      const pages = (await sw.clients.matchAll({ type: "window", includeUncontrolled: false })).filter(client => client.url.startsWith(SCOPE));
      if (pages.length) await new Promise<void>(resolve => {
        // A page that does not run this release stays silent
        const timer = setTimeout(resolve, 4000);
        for (const page of pages) {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => { clearTimeout(timer); channel.port1.close(); resolve(); };
          try { page.postMessage({ t: "private_remount", releaseId }, [channel.port2]); } catch { /* That page is going. */ }
        }
      });
      return privateMounts.get(releaseId);
    })().finally(() => { privateRemounts.delete(releaseId); });
    privateRemounts.set(releaseId, asking);
  }
  return asking;
}

function safeDecode(value: string): string | undefined {
  try { return decodeURIComponent(value); } catch { return undefined; }
}

async function recoverAssetFromClients(
  url: string,
  expected: { sha256: string; type?: string; path?: string; publicationId?: string },
): Promise<Response | null> {
  try {
    const clients = await sw.clients.matchAll({ type: "window", includeUncontrolled: false });
    for (const client of clients) {
      if (!client.url.startsWith(SCOPE)) continue;
      const result = await new Promise<{ ok?: boolean; bytes?: ArrayBuffer; type?: string } | null>(resolve => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => { channel.port1.close(); resolve(null); }, 4000);
        channel.port1.onmessage = ev => {
          clearTimeout(timer);
          channel.port1.close();
          resolve(ev.data && typeof ev.data === "object" ? ev.data : null);
        };
        try {
          client.postMessage({ t: "p2p_asset_request", url, ...expected }, [channel.port2]);
        } catch {
          clearTimeout(timer);
          channel.port1.close();
          resolve(null);
        }
      });
      if (!result?.ok || !(result.bytes instanceof ArrayBuffer)) continue;
      const res = new Response(result.bytes, {
        status: 200,
        headers: {
          "Content-Type": result.type || expected.type || "application/octet-stream",
          "X-Tendril-Source": "p2p",
        },
      });
      if (await digest(res) !== expected.sha256) continue;
      return res;
    }
  } catch { /* best-effort P2P fallback */ }
  return null;
}

/**
 * Whether the host no longer serves retained publication `id`: it answers for its current
 * publication, which is another one, and the release's own entry document is 404/410 there too.
 * Any other answer (offline, a server error, the entry still served) keeps the release.
 */
async function publicationPruned(id: string): Promise<boolean> {
  const publication = (await readRegistry()).publications[id];
  if (!publication) return false;
  try {
    const info = await fetch(SCOPE + "_tendril/info", { cache: "no-store" });
    if (!info.ok) return false;
    const current = (await info.json())?.publication?.id;
    if (typeof current !== "string" || current === id) return false;
    const entry = await fetch(absolute(encodePublicationPath(publication.entry), absolute(publication.base)), { cache: "no-store", credentials: "same-origin" });
    return entry.status === 404 || entry.status === 410;
  } catch {
    return false;
  }
}

async function staticAsset(event: FetchEvent): Promise<Response> {
  const url = event.request.url;
  const meta = await readRegistry();
  const ids = [meta.clients[event.clientId], meta.latest, ...Object.keys(meta.publications)].filter((id): id is string => !!id);
  const resources: { cache: Cache; asset: RuntimeResource }[] = [];
  let matchedPubAsset: { cache: Cache; publicationId: string; asset: PublicationAsset } | null = null;
  for (const id of new Set(ids)) {
    const publication = meta.publications[id];
    if (!publication) continue;
    const pageBase = absolute(publication.base), bases = runtimeBases(publication.runtime.base);
    const cache = await openCache(cacheName(id));
    if (url.startsWith(pageBase)) {
      const hit = await cache.match(url);
      if (hit && !noStore(hit)) return hit;
      if (!matchedPubAsset) {
        const asset = publication.assets.find(a => absolute(encodePublicationPath(a.path), pageBase) === url);
        if (asset) matchedPubAsset = { cache, publicationId: id, asset };
      }
    }
    const runtimeBase = bases.find(base => url.startsWith(base));
    if (runtimeBase) {
      const hit = await cachedRuntime(cache, bases, url.slice(runtimeBase.length));
      if (hit) return hit;
    }
    const manifest = await cachedRuntime(cache, bases, "manifest.json");
    if (manifest) {
      const declared = await manifest.json();
      const optional = runtimeBase && declared.assets.find((asset: PublicationAsset) => absolute(encodePublicationPath(asset.path), runtimeBase) === url);
      const asset = optional ? { url, sha256: optional.sha256, type: optional.type }
        : declared.resources.find((resource: RuntimeResource) => absolute(resource.url) === url);
      if (asset) resources.push({ cache, asset });
    }
  }
  if (resources.length) {
    let response: Response | undefined;
    for (const { cache } of resources) {
      const hit = await cache.match(url);
      if (hit && !noStore(hit)) { response = hit; break; }
    }
    if (!response) {
      response = await fetchRetrying(event.request);
      if (!response.ok) return response;
      if (await digest(response) !== resources[0]?.asset.sha256) throw new Error("Runtime resource integrity mismatch");
      if (noStore(response)) return response;
    }
    // Shared immutable resources belong to each retained graph that declares
    // them. Closing one publication cannot evict another publication's download.
    await Promise.all(resources.map(({ cache }) => cache.put(url, response!.clone())));
    return response;
  }
  // Try host first; on 404/410 (pruned historical publication asset) or offline failure,
  // attempt SHA-256-verified P2P recovery from active page clients before failing.
  let networkResponse: Response | null = null;
  let networkError: unknown = null;
  try {
    networkResponse = await fetchRetrying(event.request);
    if (networkResponse.ok || (networkResponse.status !== 404 && networkResponse.status !== 410 && !TRANSIENT_STATUS(networkResponse.status))) {
      // Lazily verify & retain on-demand publication assets in Cache Storage after first fetch.
      if (networkResponse.ok && !noStore(networkResponse) && matchedPubAsset && typeof matchedPubAsset.asset.sha256 === "string" && matchedPubAsset.asset.sha256) {
        const expectedSha = matchedPubAsset.asset.sha256;
        const targetCache = matchedPubAsset.cache;
        const copy = networkResponse.clone();
        event.waitUntil((async () => {
          try {
            if (await digest(copy) === expectedSha) await targetCache.put(url, copy);
          } catch { /* best-effort lazy retention */ }
        })());
      }
      return networkResponse;
    }
  } catch (err) { networkError = err; }
  // P2P recovery serves only bytes whose SHA-256 a retained manifest declares.
  // A path alone (or an unknown publication) never authorizes peer-supplied bytes.
  if (!matchedPubAsset) {
    const pubMatch = /\/_publications\/([A-Za-z0-9_-]+)\/(.*)$/.exec(new URL(url).pathname);
    const pinnedPublication = pubMatch ? meta.publications[pubMatch[1]!] : undefined;
    const pinnedPath = pubMatch ? safeDecode(pubMatch[2]!) : undefined;
    const asset = pinnedPublication && pinnedPath !== undefined ? pinnedPublication.assets.find(a => a.path === pinnedPath) : undefined;
    if (pinnedPublication && asset) {
      matchedPubAsset = { cache: await openCache(cacheName(pinnedPublication.id)), publicationId: pinnedPublication.id, asset };
    }
  }
  if (matchedPubAsset && typeof matchedPubAsset.asset.sha256 === "string" && matchedPubAsset.asset.sha256) {
    const recovered = await recoverAssetFromClients(url, {
      sha256: matchedPubAsset.asset.sha256,
      type: matchedPubAsset.asset.type,
      path: matchedPubAsset.asset.path,
      publicationId: matchedPubAsset.publicationId,
    });
    if (recovered) {
      await matchedPubAsset.cache.put(url, recovered.clone()).catch(() => {});
      return recovered;
    }
  }
  if (networkResponse) {
    // A declared asset of a retained publication is missing locally and 404/410 on the host, and
    // no peer had it. One such answer can be transient (a host restoring, an edge cache miss): the
    // release is dropped only once the host says it is gone, so the next navigation then fetches
    // the current publication instead of looping on broken scripts. Otherwise it stays retained
    // and the next request asks again.
    if (matchedPubAsset && (networkResponse.status === 404 || networkResponse.status === 410)) {
      const brokenId = matchedPubAsset.publicationId;
      event.waitUntil(publicationPruned(brokenId).then(pruned => !pruned ? undefined : queued(async () => {
        const next = await readRegistry();
        if (next.complete.includes(brokenId)) {
          next.complete = next.complete.filter(id => id !== brokenId);
          await writeRegistry(next);
        }
      })).catch(() => {}));
    }
    return networkResponse;
  }
  throw networkError;
}

async function sweepShareInbox(): Promise<void> {
  try {
    const cache = await openCache(SHARE_INBOX_CACHE);
    const keys = await cache.keys();
    const now = Date.now();
    for (const req of keys) {
      if (!req.url.endsWith("/meta.json")) continue;
      const res = await cache.match(req);
      if (!res) continue;
      try {
        const meta = await res.json() as { expiresAt?: number; files?: Array<{ index: number }> };
        if (typeof meta.expiresAt === "number" && meta.expiresAt < now) {
          const base = req.url.slice(0, -"/meta.json".length);
          await cache.delete(req);
          for (const f of meta.files ?? []) await cache.delete(`${base}/file-${f.index}`);
        }
      } catch {
        await cache.delete(req);
      }
    }
  } catch { /* ignore */ }
}

async function handleShareTarget(request: Request): Promise<Response> {
  try {
    const form = await request.formData();
    const title = String(form.get("title") ?? "").slice(0, 500);
    const text = String(form.get("text") ?? "").slice(0, 8000);
    const sharedUrl = String(form.get("url") ?? "").slice(0, 2048);
    const rawFiles = form.getAll("files").filter((v): v is File => typeof File !== "undefined" && v instanceof File && v.size > 0);
    const idBytes = crypto.getRandomValues(new Uint8Array(12));
    const shareId = [...idBytes].map(b => b.toString(16).padStart(2, "0")).join("");
    const base = `${SCOPE}_tendril/share-inbox/${shareId}`;
    const cache = await openCache(SHARE_INBOX_CACHE);
    const savedFiles: Array<{ name: string; type: string; index: number }> = [];
    let totalBytes = 0;
    for (const file of rawFiles) {
      if (savedFiles.length >= SHARE_MAX_FILES) break;
      if (totalBytes + file.size > SHARE_MAX_TOTAL_BYTES) continue;
      totalBytes += file.size;
      const idx = savedFiles.length;
      savedFiles.push({ name: file.name || `shared-${idx}`, type: file.type || "application/octet-stream", index: idx });
      await cache.put(`${base}/file-${idx}`, new Response(file, { headers: { "Content-Type": file.type || "application/octet-stream" } }));
    }
    await cache.put(`${base}/meta.json`, new Response(JSON.stringify({
      title, text, url: sharedUrl, files: savedFiles, expiresAt: Date.now() + SHARE_TTL_MS,
    }), { headers: { "Content-Type": "application/json" } }));
    const dest = new URL(SCOPE);
    dest.searchParams.set("_shared", shareId);
    return Response.redirect(dest.href, 303);
  } catch {
    return Response.redirect(SCOPE, 303);
  }
}

sw.addEventListener("install", event => { void sw.skipWaiting(); event.waitUntil(queued(async () => { await update(); }).catch(() => {})); });
sw.addEventListener("activate", event => { event.waitUntil(sw.clients.claim().then(() => Promise.all([queued(async () => { await update(); }), sweepShareInbox()])).catch(() => {})); });
sw.addEventListener("message", event => {
  const data = event.data, client = event.source as Client | null;
  if (data?.t === "publication_refresh") {
    if (client?.id) pendingRefreshClients.add(client.id);
    pendingRefreshUntil = Date.now() + 10_000;
    event.ports[0]?.postMessage({ t: "publication_refresh", status: "ok" });
    return;
  }
  // A page about to switch to a newer release: save it (its eagerly cached assets) first, so the
  // reload opens it from this device instead of downloading every chunk while the page is blank
  if (data?.t === "publication_prepare") {
    const port = event.ports[0];
    let saved = false;
    event.waitUntil(queued(async () => { saved = await update(); }).then(
      () => port?.postMessage({ t: "publication_prepare", status: saved ? "ready" : "error" }),
      () => port?.postMessage({ t: "publication_prepare", status: "error" })));
    return;
  }
  if (data?.t === "private_mount") {
    const releaseId = typeof data.releaseId === "string" && /^[a-f0-9]{64}$/.test(data.releaseId) ? data.releaseId : null;
    if (!forgotten && releaseId && Array.isArray(data.files)) {
      const files = new Map<string, { bytes: Uint8Array; type: string }>();
      for (const item of data.files) {
        if (!item || typeof item.path !== "string" || !safePath(item.path)) continue;
        const bytes = item.bytes instanceof Uint8Array ? item.bytes : item.bytes instanceof ArrayBuffer ? new Uint8Array(item.bytes) : null;
        if (!bytes) continue;
        files.set(item.path, { bytes, type: typeof item.type === "string" && item.type ? item.type : "application/octet-stream" });
      }
      if (privateMounts.size >= 16 && !privateMounts.has(releaseId)) {
        const oldest = privateMounts.keys().next().value;
        if (oldest) privateMounts.delete(oldest);
      }
      privateMounts.set(releaseId, files);
      event.ports[0]?.postMessage({ t: "private_mount", releaseId, status: "ready", count: files.size });
    } else {
      event.ports[0]?.postMessage({ t: "private_mount", releaseId, status: "error" });
    }
    return;
  }
  if (data?.t === "private_unmount") {
    if (typeof data.releaseId === "string") privateMounts.delete(data.releaseId);
    else privateMounts.clear();
    return;
  }
  if (data?.t === "forget") {
    // This page's data was removed from the device (removal or "Sign out and remove"):
    // drop every saved release of this scope, the registry and the share inbox.
    event.waitUntil(forgetLocalData().then(
      () => event.ports[0]?.postMessage({ t: "forget", status: "done" }),
      () => event.ports[0]?.postMessage({ t: "forget", status: "error" })));
    return;
  }
  if (data?.t !== "publication") return;
  if (client?.id && staleClients.delete(client.id)) {
    event.waitUntil((async () => {
      const target = typeof (client as Client).postMessage === "function" ? client : await sw.clients.get(client.id);
      target?.postMessage({ t: "navigation_stale" });
    })());
    return;
  }
  // The expiry notice may have been posted before this client listened. Repeat it once;
  // the client keeps running its saved release, so its announcement is handled normally.
  if (client?.id && expiredClients.delete(client.id)) {
    const target = client;
    event.waitUntil((async () => {
      const resolved = typeof (target as Client).postMessage === "function" ? target : await sw.clients.get(target.id);
      resolved?.postMessage({ t: "session_expired" });
    })());
  }
  const id = typeof data.publication?.id === "string" ? data.publication.id : null;
  const reply = (status: "ready" | "error", error?: { code: string; message: string }) =>
    event.ports[0]?.postMessage({ t: "publication", id, status, ...(error ? { error } : {}) });
  if (!client?.id || !validManifest(data.publication)) {
    reply("error", { code: "invalid_publication", message: "A client and valid publication manifest are required." });
    return;
  }
  const loaded = Array.isArray(data.offline?.loaded) ? (data.offline.loaded as unknown[]).filter((url): url is string => typeof url === "string") : null;
  event.waitUntil(queued(async () => {
    const meta = await readRegistry();
    meta.clients[client.id] = data.publication.id;
    await writeRegistry(meta);
    let clientBranch: string | null = typeof data.branch === "string" && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(data.branch) ? data.branch : null;
    if (!clientBranch && typeof client.url === "string" && client.url.startsWith(SCOPE)) {
      const m = /^~([a-z0-9][a-z0-9_-]{0,47})(?:\/|$)/.exec(client.url.slice(SCOPE.length).split(/[?#]/, 1)[0] ?? "");
      if (m?.[1]) clientBranch = m[1];
    }
    await savePublication(data.publication, undefined, clientBranch, false);
    await cleanup();
    // Outside the queue: a navigation never waits behind these downloads
  }).then(() => loaded ? savePlatform(data.publication, loaded) : undefined).then(() => {
    // Cache entries can become visible before their complete-graph metadata is
    // committed. Only this acknowledgement establishes offline readiness.
    reply("ready");
  }).catch(error => reply("error", {
    code: "publication_save_failed", message: error instanceof Error ? error.message : String(error),
  })));
});
const SDK_CACHE = "tendril-sdk-v1";
const SDK_PATH_RE = /^\/_tendril\/sdk\/([A-Za-z0-9_./-]+)$/;

/**
 * The platform's shared static origin (server/src/urls.ts `staticOrigin`): `static` beside this
 * page's own host. Only that name, and only once a page of this origin asked it for the runtime:
 * whatever else a document may ask is never taken for the platform's.
 */
const STATIC_ORIGIN = (() => {
  const url = new URL(SCOPE), parent = url.hostname.split(".").slice(1);
  if (parent.length < 2) return null;
  url.hostname = ["static", ...parent].join(".");
  return url.origin;
})();
let sharedOriginUsed = false;

/**
 * An SDK chunk, named by its content, as the browser's HTTP cache or the shared origin has it; null: ask this page's host.
 * A response of its own, without the shared origin's address: a module's relative imports go by its response's address,
 * so they would leave this page's origin, past this worker's cache, and a chunk would run once for each origin.
 */
async function fromSharedOrigin(sdkPath: string): Promise<Response | null> {
  if (!sharedOriginUsed || !STATIC_ORIGIN) return null;
  try {
    const response = await fetch(`${STATIC_ORIGIN}/_tendril/sdk/${sdkPath}`, { cache: "force-cache", credentials: "same-origin" });
    if (response.ok && !response.redirected && /javascript/i.test(response.headers.get("Content-Type") ?? "")) {
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    await response.body?.cancel();
  } catch { /* This page's own host has it too. */ }
  return null;
}

async function sdkAsset(request: Request, sdkPath: string): Promise<Response> {
  const cache = await openCache(SDK_CACHE), key = absolute("/_tendril/sdk/" + sdkPath);
  const immutable = sdkPath.startsWith("chunks/");
  if (immutable) {
    const hit = await cache.match(key);
    if (hit && !noStore(hit)) return hit;
  }
  try {
    // The page's first load took its modules from the shared static origin: the browser still has them
    const fetched = (immutable ? await fromSharedOrigin(sdkPath) : null) ?? await fetchRetrying(request);
    if (!fetched.ok) return fetched;
    const response = fetched.redirected
      ? new Response(fetched.body, { status: fetched.status, statusText: fetched.statusText, headers: fetched.headers })
      : fetched;
    if (!noStore(response)) await cache.put(key, response.clone()).catch(() => {});
    return response;
  } catch (error) {
    const hit = await cache.match(key);
    if (hit && !noStore(hit)) return hit;
    throw error;
  }
}

const SHARED_RUNTIME_PATH_RE = /^\/_tendril\/runtime\/([a-f0-9]{64})\/(.+)$/;

/**
 * A runtime file asked of the shared static origin. A release is named by what it holds, so the
 * page's own copy of it answers as well: offline, and when the browser's HTTP cache dropped it.
 */
async function sharedRuntime(request: Request, release: string, path: string): Promise<Response> {
  for (const publication of Object.values((await readRegistry()).publications)) {
    if (publication.runtime.id !== release) continue;
    const saved = await cachedRuntime(await openCache(cacheName(publication.id)), runtimeBases(publication.runtime.base), path);
    // A copy with no URL of its own: the module's imports resolve beside what was asked for
    if (saved) return new Response(saved.body, saved);
  }
  return fetch(request);
}

sw.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== new URL(SCOPE).origin) {
    const shared = request.method === "GET" && !url.search && !url.hash && !request.headers.has("range") ? SHARED_RUNTIME_PATH_RE.exec(url.pathname) : null;
    if (shared && url.origin === STATIC_ORIGIN) sharedOriginUsed = true;
    if (shared) event.respondWith(sharedRuntime(request, shared[1]!, shared[2]!));
    return;
  }
  if (request.method === "POST" && url.href === `${SCOPE}_tendril/share-target`) {
    event.respondWith(handleShareTarget(request));
    return;
  }
  if (request.method !== "GET" || request.headers.has("range")) return;
  // `?own` asks the host for this origin's copy of a shared module (router.ts): the same file
  const sdkMatch = (!url.search || url.search === "?own") && !url.hash ? SDK_PATH_RE.exec(url.pathname) : null;
  if (sdkMatch && sdkMatch[1] && !sdkMatch[1].split("/").some(part => !part || part === "." || part === "..")) {
    event.respondWith(sdkAsset(request, sdkMatch[1]));
    return;
  }
  const privMatch = !url.search && !url.hash && url.href.startsWith(SCOPE) ? PRIVATE_MOUNT_RE.exec(url.pathname) : null;
  if (privMatch) {
    const releaseId = privMatch[1]!;
    const relPath = safeDecode(privMatch[2]!);
    event.respondWith((async () => {
      const notFound = () => new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      const mount = await privateMount(releaseId);
      const file = relPath !== undefined ? mount?.get(relPath) : undefined;
      if (file) {
        return new Response(file.bytes.slice().buffer, {
          status: 200,
          headers: {
            "Content-Type": file.type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        });
      }
      // Fall back to the active public shell publication for shared public assets
      // (worker.mjs, kit.mjs, chunks/*, assets/*.wasm, explicitly allowlisted publicAssets).
      if (!mount || !relPath || !safePath(relPath)) return notFound();
      const meta = await readRegistry();
      const pubId = meta.clients[event.clientId] || meta.latest;
      const pub = pubId ? meta.publications[pubId] : undefined;
      if (!pub) return notFound();
      const fallbackUrl = absolute(encodePublicationPath(relPath), absolute(pub.base));
      return staticAsset({
        ...event,
        // A native event's methods are not its own properties: spreading leaves them out
        waitUntil: (work: Promise<unknown>) => event.waitUntil(work),
        clientId: event.clientId,
        request: new Request(fallbackUrl, { method: "GET", credentials: "same-origin" }),
      } as FetchEvent);
    })());
    return;
  }
  if (request.mode === "navigate" && url.href.startsWith(SCOPE)) event.respondWith(navigate(event));
  else if (!url.search && !url.hash && (/\/_publications\/[A-Za-z0-9_-]+\//.test(url.pathname) || /\/_tendril\/(runtime|assets)\/[a-f0-9]{64}\//.test(url.pathname))) event.respondWith(staticAsset(event));
});

interface PushEventLike extends ExtendableEvent {
  data?: { json(): unknown; text(): string } | null;
}
interface NotificationEventLike extends ExtendableEvent {
  notification: Notification & { data?: { url?: string } };
}
sw.addEventListener("push", rawEvent => {
  const event = rawEvent as PushEventLike;
  let payload: { title?: string; body?: string; tag?: string; url?: string; badge?: number } = {};
  try {
    if (event.data) payload = event.data.json() as typeof payload;
  } catch {
    try { payload = { body: event.data?.text() }; } catch { /* ignore */ }
  }
  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim().slice(0, 120) : "New activity";
  const body = typeof payload.body === "string" ? payload.body.slice(0, 500) : "";
  const tag = typeof payload.tag === "string" && payload.tag.trim() ? payload.tag.trim().slice(0, 64) : undefined;
  let targetUrl = SCOPE;
  if (typeof payload.url === "string" && payload.url) {
    try {
      const resolved = new URL(payload.url, SCOPE);
      if (resolved.origin === new URL(SCOPE).origin && resolved.href.startsWith(SCOPE)) targetUrl = resolved.href;
    } catch { /* fallback to SCOPE */ }
  }
  const nav = sw.navigator as Navigator & { setAppBadge?: (count?: number) => Promise<void> };
  const tasks: Promise<unknown>[] = [
    sw.registration.showNotification(title, {
      body,
      icon: `${SCOPE}_tendril/icon.svg`,
      ...(tag ? { tag } : {}),
      data: { url: targetUrl },
    }),
  ];
  if (typeof payload.badge === "number" && Number.isFinite(payload.badge) && payload.badge > 0 && typeof nav?.setAppBadge === "function") {
    tasks.push(nav.setAppBadge(Math.min(999, Math.floor(payload.badge))).catch(() => {}));
  }
  event.waitUntil(Promise.all(tasks));
});

sw.addEventListener("notificationclick", rawEvent => {
  const event = rawEvent as NotificationEventLike;
  event.notification.close();
  let targetUrl = SCOPE;
  const rawUrl = event.notification.data?.url;
  if (typeof rawUrl === "string" && rawUrl) {
    try {
      const resolved = new URL(rawUrl, SCOPE);
      if (resolved.origin === new URL(SCOPE).origin && resolved.href.startsWith(SCOPE)) targetUrl = resolved.href;
    } catch { /* fallback to SCOPE */ }
  }
  const nav = sw.navigator as Navigator & { clearAppBadge?: () => Promise<void> };
  event.waitUntil((async () => {
    try { await nav?.clearAppBadge?.(); } catch { /* ignore */ }
    const clients = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) {
      if (client.url.startsWith(SCOPE)) {
        if ("navigate" in client && client.url !== targetUrl) {
          try { await (client as WindowClient).navigate(targetUrl); } catch { /* ignore */ }
        }
        return (client as WindowClient).focus();
      }
    }
    return sw.clients.openWindow(targetUrl);
  })());
});
