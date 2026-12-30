// Pure, layer-neutral sandbox packaging & shared defaults (`contract/` layer).
// Usable from Cloudflare Workers (`server/src/`), browsers, Web Workers, and Node (`session/`, `tools/`).
import { SANDBOX_BUILD_PROTOCOL } from './sandbox-tools.ts';
import { buildSdkImportmap } from './sdk-importmap.ts';
import type { SandboxFile } from './sandbox-tools-types.d.mts';

export interface SandboxTool {
  name: string;
  description: string;
  replace?: boolean;
}

export interface PackagedFile {
  path: string;
  bytes: Uint8Array;
  type?: string;
}

export interface RuntimeImportmapOptions {
  baseUrl?: string;
  extraImports?: Record<string, string>;
  integrity?: Record<string, string> | null;
  sdkTreeRoot?: string | null;
}

export interface RuntimeImportmap {
  imports: Record<string, string>;
  integrity?: Record<string, string>;
  sdkTreeRoot?: string;
}

/** What an encrypted page's public shell shows. */
export interface PublicBranding {
  title?: string;
  themeColor?: string;
  icon?: string;
  appleTouchIcon?: string;
}

export interface EncryptedShellOptions {
  configuration?: Record<string, unknown>;
  baseUrl?: string;
  publicBranding?: boolean | PublicBranding;
  paranoid?: boolean;
  extraImports?: Record<string, string>;
  publicAssets?: readonly PackagedFile[];
}

/** The build an attestation or a package is made from (`runSandboxPageBuild`). */
export interface PackagedBuild {
  ok?: boolean;
  protocol?: string;
  topic?: string | null;
  treeRoot?: string | null;
  compilerRef?: string | null;
  files?: readonly { path: string; hash?: string }[];
  entries?: readonly (Omit<SandboxFile, 'type'> & { readonly type?: string })[];
}

export interface BuildAttestation {
  format: 'tendriller-build-attestation/v1';
  protocol: string;
  engine: 'tendril-build.wasm';
  branch: string;
  treeRoot: string | null;
  compilerRef: string | null;
  osTopic: string | null;
  sourceCommit: string | null;
  sourceTreeHash: string | null;
  builderKey: string | null;
  builtAtMs: number;
  /** Each file's SHA-256. */
  files: Record<string, string>;
}

export interface BuildAttestationOptions {
  branch?: string;
  sourceCommit?: string | null;
  sourceTreeHash?: string | null;
  compilerRef?: string | null;
  osTopic?: string | null;
  builderKey?: string | null;
  builtAtMs?: number;
}

export interface PackageSandboxBuildOptions {
  configuration?: Record<string, unknown>;
  params?: Record<string, unknown> | null;
  pageName?: string;
  publication?: { publicAssets?: readonly string[]; publicBranding?: boolean | PublicBranding } | null;
  /** The branch the release goes to. */
  branch?: string;
  paranoid?: boolean;
  baseUrl?: string;
  sourceDerivation?: string | null;
  buildAttestation?: BuildAttestation | null;
  rawHtml?: string | null;
  entry?: string;
  extraEncryptedFiles?: readonly PackagedFile[];
  externalBlobs?: PackagedFile[];
}

export interface BundleReceipt {
  format: 'tendriller/bundle-receipt/v1';
  authority: 'release-publisher';
  engine: 'tendril-build.wasm';
  protocol: string;
  source: string | null;
  buildAttestation?: BuildAttestation;
  outputs: { path: string; size: number; sha256: string }[];
}

export interface EncryptedSandboxPackage {
  receipt: BundleReceipt;
  buildAttestation?: BuildAttestation;
  publicFiles: Map<string, Uint8Array>;
  encryptedFiles: PackagedFile[];
  externalBlobs: PackagedFile[];
  entry: string;
  css: string[];
  encryptedParams: Record<string, unknown>;
}

const encoder = new TextEncoder();

/** Full starter WASI toolset shared by Desktop and every standard Tendril sandbox (0 bytes uploaded when host holds kit-content). */
export const STANDARD_SANDBOX_TOOLS: readonly SandboxTool[] = Object.freeze([
  { name: 'js', description: 'JavaScript (QuickJS)' },
  { name: 'jq', description: 'jaq JSON processor (wasm32-wasip1)' },
  { name: 'rg', description: 'ripgrep fast recursive search (wasm32-wasip1)' },
  { name: 'fd', description: 'fd fast file finder (wasm32-wasip1)' },
  { name: 'tree-sitter', description: 'tree-sitter AST parser CLI (wasm32-wasip1)' },
  { name: 'wasm-tools', description: 'WebAssembly binary inspector, WAT parser & validator (wasm32-wasip1)' },
  { name: 'wcc', description: 'Self-hosted C-to-Wasm compiler (XCC, 340 KiB, Nix-built) with libc/headers' },
  { name: 'chronolog-tools', description: 'Native WASI curl, wget, npm, npx, make, zip, unzip, and HTTPS git' },
  { name: 'sqlite3', replace: true, description: 'SQLite 3.55 with native writable /db/main.sqlite support (wasm32-wasip1)' },
]);

/** Default lazy full-featured Chronolog OS sandbox provisioned on every standard Tendril (unified `app` domain, full Desktop parity). */
export const STANDARD_SANDBOX_SPEC = Object.freeze({
  name: 'dev',
  domain: 'app',
  drive: 'vfs',
  topics: ['source', 'vfs', 'procs'],
  writes: ['source', 'db', 'procs'],
  installBuilder: true,
  installSdk: true,
  exceptions: 'wasm-eh-v1',
  tools: STANDARD_SANDBOX_TOOLS,
  apps: [{ name: 'pi', kind: 'tui' }],
  allowMinimalShell: true,
  optional: true,
});

/**
 * Default shared runtime importmap pointing bare Tendriller/Chronolog specifiers at Tendriller's
 * pre-bundled `/_tendril/sdk/*` runtime chunks so page builds only compile user code (~1–50 KB).
 */
export function defaultRuntimeImportmap({
  baseUrl = '/_tendril/sdk',
  extraImports = {},
  integrity = null,
  sdkTreeRoot = null,
}: RuntimeImportmapOptions = {}): RuntimeImportmap {
  const map: RuntimeImportmap = {
    imports: {
      ...buildSdkImportmap(baseUrl),
      ...extraImports,
    },
  };
  if (integrity && typeof integrity === 'object' && Object.keys(integrity).length > 0) {
    map.integrity = { ...integrity };
  }
  if (typeof sdkTreeRoot === 'string' && sdkTreeRoot.startsWith('cas:sha256-')) {
    map.sdkTreeRoot = sdkTreeRoot;
  }
  return map;
}

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtmlText(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/gu, ch => HTML_ESCAPES[ch] ?? ch);
}

/** Fill an HTML file's `{{name}}` places, escaped. */
export function interpolateHtml(text: string | null | undefined, params: Record<string, unknown> = {}, pageName = ''): string {
  return String(text ?? '').replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu, (_match, key: string) => {
    const value = key === 'pageName' ? pageName : params[key];
    if (value === undefined || value === null) return key === 'title' ? escapeHtmlText(pageName) : '';
    return escapeHtmlText(Array.isArray(value) ? value.join(', ') : value);
  });
}

/** A JSON value with its objects' keys sorted. */
export function sortJsonKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortJsonKeys) as T;
  if (!value || typeof value !== 'object') return value;
  const fields = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(fields).sort().map(k => [k, sortJsonKeys(fields[k])])) as T;
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', view as Uint8Array<ArrayBuffer>));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += (digest[i] ?? 0).toString(16).padStart(2, '0');
  return hex;
}

const PRIVATE_STATIC_SHELL_SOURCE = `import { bootPrivateShell } from '@tendriller/kit/helpers/private-shell';
bootPrivateShell({ baseUrl: import.meta.url });
`;

/**
 * Generate the zero-esbuild static public boot shell for an encrypted private page.
 * Contains ZERO app code, ZERO domain schemas, and ZERO private params — only the generic
 * 2-line shell + generic Worker pointing at `/_tendril/sdk/*`.
 */
export function generateEncryptedPublicShell({
  configuration = {},
  baseUrl = '/_tendril/sdk',
  publicBranding = false,
  paranoid = false,
  extraImports = {},
  publicAssets = [],
}: EncryptedShellOptions = {}): Map<string, Uint8Array> {
  const b = String(baseUrl).replace(/\/+$/u, '');
  const importMap = defaultRuntimeImportmap({ baseUrl: b, extraImports: paranoid ? {} : extraImports }).imports;
  const branding: PublicBranding = !paranoid && publicBranding && typeof publicBranding === 'object' ? publicBranding : {};
  const title = typeof branding.title === 'string' && branding.title.trim() ? escapeHtmlText(branding.title.trim()) : 'Encrypted page';
  const themeTag = typeof branding.themeColor === 'string' && branding.themeColor.trim()
    ? `<meta name="theme-color" content="${escapeHtmlText(branding.themeColor.trim())}">`
    : '';
  const iconTag = typeof branding.icon === 'string' && branding.icon.trim()
    ? `<link rel="icon" href="${escapeHtmlText(branding.icon.trim())}">`
    : '';
  const appleIconTag = typeof branding.appleTouchIcon === 'string' && branding.appleTouchIcon.trim()
    ? `<link rel="apple-touch-icon" href="${escapeHtmlText(branding.appleTouchIcon.trim())}">`
    : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
${themeTag}${iconTag}${appleIconTag}<script type="importmap">${JSON.stringify({ imports: importMap })}</script><link rel="preload" href="./configuration.json" as="fetch"><link rel="modulepreload" href="./shell.mjs"><link rel="modulepreload" href="${b}/kit-private-shell.mjs">
<style id="tendril-shell-style">
  html,body{margin:0;padding:0;min-height:100%;font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e6e8ef}
  #tendril-private-shell{display:grid;place-items:center;min-height:100vh;padding:24px;text-align:center}
  .tendril-shell-card{max-width:380px;padding:24px;border-radius:14px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09)}
  .tendril-shell-card p{margin:8px 0 0;font-size:14px;opacity:.75}
</style>
</head>
<body>
<div id="app"><div id="tendril-private-shell"><div class="tendril-shell-card"><strong>Unlocking encrypted page…</strong><p>Loading the secure page reader…</p></div></div></div>
<script type="module" src="./shell.mjs"></script>
</body>
</html>
`;
  const publicConfig: Record<string, unknown> = { ...configuration, privateApp: true };
  delete publicConfig.params;
  if (paranoid) delete publicConfig.starter;
  const publicFiles = new Map<string, Uint8Array>();
  publicFiles.set('configuration.json', encoder.encode(JSON.stringify(sortJsonKeys(publicConfig), null, 2) + '\n'));
  publicFiles.set('index.html', encoder.encode(html));
  publicFiles.set('shell.mjs', encoder.encode(PRIVATE_STATIC_SHELL_SOURCE));
  publicFiles.set('worker.mjs', encoder.encode(`import { servePageWorker } from '${b}/kit-page-worker.mjs';\nservePageWorker();\n`));
  publicFiles.set('tendriller-boot.json', encoder.encode(JSON.stringify({
    format: 'tendriller-boot/v1',
    document: 'index.html',
    configuration: 'configuration.json',
    modules: ['shell.mjs'],
    worker: 'worker.mjs',
    wasm: [],
    builtins: {},
    workerModules: ['worker.mjs'],
  }, null, 2) + '\n'));
  for (const asset of Array.isArray(publicAssets) ? publicAssets : []) {
    if (asset && typeof asset.path === 'string' && asset.bytes instanceof Uint8Array) {
      publicFiles.set(asset.path, asset.bytes);
    }
  }
  return new Map([...publicFiles].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

export const BUILD_ATTESTATION_FORMAT = 'tendriller-build-attestation/v1' as const;

/**
 * Create a deterministic build attestation binding a compiled sandbox build (`treeRoot` + per-file
 * SHA-256s) to its signed `chronolog/source` commit and `tendril-build.wasm` compiler reference so
 * any participant or Paranoid verifier can independently reproduce and verify the exact UI bytes.
 */
export function createBuildAttestation(
  built: PackagedBuild | null | undefined,
  {
    branch = 'main',
    sourceCommit = null,
    sourceTreeHash = null,
    compilerRef = null,
    osTopic = null,
    builderKey = null,
    builtAtMs = Date.now(),
  }: BuildAttestationOptions = {},
): BuildAttestation {
  const fileHashes: Record<string, string> = {};
  for (const file of [...(Array.isArray(built?.files) ? built.files : [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (typeof file?.path === 'string' && typeof file?.hash === 'string') {
      fileHashes[file.path] = file.hash;
    }
  }
  const rawTree = typeof built?.treeRoot === 'string' ? built.treeRoot : null;
  // Use `build:sha256-` instead of `cas:sha256-` so private encrypted releases never embed
  // an unstored plaintext CAS reference that Chronolog's content-declaration check rejects.
  const attestedTreeRoot = rawTree
    ? (rawTree.startsWith('cas:sha256-') ? `build:sha256-${rawTree.slice('cas:sha256-'.length)}` : rawTree)
    : null;
  const rawCompiler = compilerRef ?? built?.compilerRef ?? null;
  const attestedCompiler = typeof rawCompiler === 'string' && rawCompiler.startsWith('cas:sha256-')
    ? rawCompiler.slice('cas:sha256-'.length)
    : rawCompiler;
  return sortJsonKeys({
    format: BUILD_ATTESTATION_FORMAT,
    protocol: built?.protocol ?? SANDBOX_BUILD_PROTOCOL,
    engine: 'tendril-build.wasm',
    branch: typeof branch === 'string' && branch ? branch : 'main',
    treeRoot: attestedTreeRoot,
    compilerRef: attestedCompiler,
    osTopic: osTopic ?? built?.topic ?? null,
    sourceCommit: typeof sourceCommit === 'string' && /^[0-9a-f]{40}$/u.test(sourceCommit) ? sourceCommit : null,
    sourceTreeHash: typeof sourceTreeHash === 'string' && sourceTreeHash ? sourceTreeHash : null,
    builderKey: typeof builderKey === 'string' && builderKey ? builderKey : null,
    builtAtMs: Number.isFinite(builtAtMs) ? Math.floor(builtAtMs) : Date.now(),
    files: fileHashes,
  });
}

/**
 * Package an in-log `buildPageOnSandbox` result into a two-layer encrypted release:
 * - `publicFiles`: tiny static zero-esbuild boot shell pointing at `/_tendril/sdk/*`
 * - `encryptedFiles`: compiled ESM modules, interpolated `app.html`, `app.mjs` wrapper
 *   (auto-registering `domain.definition` + `domain.observations`), CSS, assets, and receipt.
 */
export async function packageEncryptedSandboxBuild(
  built: PackagedBuild,
  {
    configuration = {},
    params = {},
    pageName = '',
    publication: said = {},
    branch = 'main',
    paranoid = false,
    baseUrl = '/_tendril/sdk',
    sourceDerivation = null,
    buildAttestation = null,
    rawHtml = null,
    entry = 'page.mjs',
    extraEncryptedFiles = [],
    externalBlobs = [],
  }: PackageSandboxBuildOptions = {},
): Promise<EncryptedSandboxPackage> {
  if (!built?.ok || !Array.isArray(built.entries)) {
    throw Object.assign(new Error('packageEncryptedSandboxBuild requires a successful buildPageOnSandbox result.'), { code: 'invalid_sandbox_build' });
  }
  const dec = new TextDecoder();
  // Only main's publication puts something in front of everybody: another branch's files are its release's
  const publication = branch === 'main' ? said : null;
  const publicAssetSet = new Set(Array.isArray(publication?.publicAssets) ? publication.publicAssets : []);
  const publicAssetEntries: PackagedFile[] = [];
  const encryptedFiles: PackagedFile[] = [];
  const seenEncrypted = new Set<string>();
  const css: string[] = [];
  const addEncrypted = (path: string, bytes: Uint8Array, type?: string) => {
    if (seenEncrypted.has(path)) return;
    seenEncrypted.add(path);
    encryptedFiles.push({ path, bytes, type });
    if (path.endsWith('.css')) css.push(path);
  };

  let htmlText = typeof rawHtml === 'string' ? rawHtml : null;
  let hasDomain = false;
  const compiledEntry = entry.replace(/^\.\//u, '').replace(/\.(?:tsx?|jsx)$/u, '.mjs');
  const SKIP_ENCRYPTED = new Set(['index.html', 'configuration.json', 'worker.mjs', 'importmap.json', '.tendril-build-cache.json']);

  for (const item of built.entries) {
    if (item.path === 'index.html') {
      if (htmlText === null) htmlText = dec.decode(item.bytes);
      continue;
    }
    if (publicAssetSet.has(item.path)) {
      publicAssetEntries.push({ path: item.path, bytes: item.bytes });
      continue;
    }
    if (SKIP_ENCRYPTED.has(item.path)) continue;
    if (item.path === 'domain.mjs') hasDomain = true;
    addEncrypted(item.path, item.bytes, item.type);
  }
  for (const extra of extraEncryptedFiles) {
    if (!extra || typeof extra.path !== 'string' || !(extra.bytes instanceof Uint8Array)) continue;
    if (publicAssetSet.has(extra.path)) {
      publicAssetEntries.push({ path: extra.path, bytes: extra.bytes });
      continue;
    }
    addEncrypted(extra.path, extra.bytes, extra.type);
  }

  if (htmlText !== null) {
    const filled = interpolateHtml(htmlText, params ?? {}, pageName || '');
    addEncrypted('app.html', encoder.encode(filled), 'text/html; charset=utf-8');
  }

  const entryFile = seenEncrypted.has(compiledEntry)
    ? compiledEntry
    : (seenEncrypted.has('page.mjs') ? 'page.mjs' : (seenEncrypted.has('app.mjs') ? 'app.mjs' : null));
  if (!entryFile) {
    throw Object.assign(new Error(`Compiled entry "${compiledEntry}" was not emitted by the sandbox build.`), { code: 'invalid_sandbox_build' });
  }

  let finalEntry = entryFile;
  if (entryFile !== 'app.mjs') {
    const wrapperLines: string[] = [];
    if (hasDomain) {
      wrapperLines.push(
        `import * as __domain from './domain.mjs';`,
        `if (__domain.definition && globalThis.__TENDRIL_PRIVATE__?.registerDefinition) globalThis.__TENDRIL_PRIVATE__.registerDefinition(__domain.definition);`,
        `if (__domain.observations && globalThis.__TENDRIL_PRIVATE__?.registerObservations) globalThis.__TENDRIL_PRIVATE__.registerObservations(__domain.observations);`,
      );
    }
    wrapperLines.push(
      `const __app = await import(${JSON.stringify('./' + entryFile)});`,
      `export const mount = __app.mount;`,
      `export default __app.default;`,
    );
    addEncrypted('app.mjs', encoder.encode(wrapperLines.join('\n') + '\n'), 'text/javascript');
    finalEntry = 'app.mjs';
  }

  const outputs = await Promise.all(
    encryptedFiles.map(async f => ({ path: f.path, size: f.bytes.byteLength, sha256: await sha256HexBytes(f.bytes) })),
  );
  outputs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const receipt: BundleReceipt = {
    format: 'tendriller/bundle-receipt/v1',
    authority: 'release-publisher',
    engine: 'tendril-build.wasm',
    protocol: SANDBOX_BUILD_PROTOCOL,
    source: typeof sourceDerivation === 'string' ? sourceDerivation : (buildAttestation?.sourceCommit ?? null),
    ...(buildAttestation && typeof buildAttestation === 'object' ? { buildAttestation } : {}),
    outputs,
  };
  addEncrypted('tendriller-build.json', encoder.encode(JSON.stringify(receipt) + '\n'), 'application/json');

  const publicFiles = generateEncryptedPublicShell({
    configuration,
    baseUrl,
    publicBranding: publication?.publicBranding ?? false,
    paranoid,
    publicAssets: publicAssetEntries,
  });

  return {
    receipt,
    ...(buildAttestation && typeof buildAttestation === 'object' ? { buildAttestation } : {}),
    publicFiles,
    encryptedFiles,
    externalBlobs,
    entry: finalEntry,
    css,
    encryptedParams: sortJsonKeys(params ?? {}),
  };
}
