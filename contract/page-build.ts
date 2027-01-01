/**
 * Building a page from its source files alone: checked, compiled and ready to publish
 * (`contract/sandbox-publish.ts`), with no page log, OS topic or disk. It gives the bytes
 * `buildPageOnSandbox` gives, since it is the same compiler with the same arguments; the host's
 * hosted MCP builds this way, as a Worker cannot run a page's own OS.
 *
 * The compiler leaves what it cannot resolve in the output and names no file for a syntax error,
 * and an SDK import that does not exist only fails in the browser, as an empty page. So every
 * script is read first, and the output's imports are followed after.
 */
import { runPageCompiler } from './page-compiler.ts';
import { preparePublication, publicationType } from './publication.ts';
import { defaultRuntimeImportmap, interpolateHtml, sortJsonKeys } from './sandbox-package.ts';
import { DOMAIN_MODULES, generatedPageWorker, SANDBOX_BUILD_PROTOCOL } from './sandbox-tools.ts';
import type { SandboxBuildReport, SandboxBuildResult } from './sandbox-tools-types.d.mts';
import { kitImportProblem } from './sdk-importmap.ts';

/** One thing wrong with a page's source, where it is. */
export interface PageBuildProblem {
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly code: string;
  readonly message: string;
}

export interface PageBuild {
  readonly ok: boolean;
  /** Empty exactly when `ok`. */
  readonly problems: readonly PageBuildProblem[];
  /** What `publishSandboxBuild` takes; null unless `ok`. */
  readonly built: SandboxBuildResult | null;
}

export interface PageBuildOptions {
  readonly importmap?: ReturnType<typeof defaultRuntimeImportmap>;
  /** The release's `configuration.json`. */
  readonly configuration?: Readonly<Record<string, unknown>>;
  readonly pageName?: string;
  readonly params?: Record<string, unknown>;
}

interface SourceImport { readonly source: string; readonly line?: number; readonly typeOnly?: boolean }
interface AstReport {
  readonly ok?: boolean;
  readonly diagnostics?: readonly { readonly line?: number; readonly column?: number; readonly message?: string }[];
  readonly imports?: readonly SourceImport[];
}
interface LintFile {
  readonly path?: string;
  readonly violations?: readonly { readonly line?: number; readonly column?: number; readonly code?: string; readonly message?: string }[];
}

const PAGE = '/mnt/page', OUT = '/mnt/dist', IMPORTMAP = '/mnt/importmap.json', CONFIG = '/mnt/config.json';
const SCRIPT = /\.(?:m?[jt]s|[jt]sx)$/u;
const encoder = new TextEncoder(), decoder = new TextDecoder();

function parse<T>(text: string): T | null {
  try { return JSON.parse(text) as T; } catch { return null; }
}

/** `spec` as a file of the page, seen from `from` (both without a leading slash); null when it leaves the page. */
function relativeTo(from: string, spec: string): string | null {
  const parts = from.split('/').slice(0, -1);
  for (const part of spec.replace(/[?#].*$/u, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join('/');
}

/**
 * Compile the page whose source is `files` (paths relative to its folder, upstreams already
 * composed) with `compiler`, the `tendril-build` module. `importmap`: where the page finds
 * Tendriller's own modules. `configuration` and the `{{places}}` of its document (`pageName`, `params`) are what a
 * release says of the page itself; a check needs none. Never throws for a page that is wrong.
 */
export async function buildPageFiles(
  compiler: WebAssembly.Module,
  files: ReadonlyMap<string, Uint8Array>,
  { importmap = defaultRuntimeImportmap(), configuration, pageName = '', params = {} }: PageBuildOptions = {},
): Promise<PageBuild> {
  const started = Date.now();
  const failed = (problems: readonly PageBuildProblem[]): PageBuild => ({ ok: false, problems, built: null });
  const manifestBytes = files.get('tendril.json');
  if (!manifestBytes) return failed([{ path: 'tendril.json', code: 'manifest_missing', message: 'A page needs a tendril.json: { "format": "tendriller-page/v1", "name": "…", "entry": "page.ts", "html": "index.html" }.' }]);
  let manifest: { readonly worker?: unknown } | null;
  try { manifest = JSON.parse(decoder.decode(manifestBytes)) as { readonly worker?: unknown } | null; } catch (error) {
    return failed([{ path: 'tendril.json', code: 'manifest_invalid', message: error instanceof Error ? error.message : String(error) }]);
  }

  const staged = new Map<string, Uint8Array>();
  for (const [path, bytes] of files) staged.set(`${PAGE}/${path}`, bytes);
  const worker = generatedPageWorker(path => files.has(path), manifest?.worker);
  if (worker !== null) staged.set(`${PAGE}/worker.mjs`, encoder.encode(worker));
  staged.set(IMPORTMAP, encoder.encode(JSON.stringify(importmap)));
  if (configuration) staged.set(CONFIG, encoder.encode(JSON.stringify(sortJsonKeys(configuration))));

  // Read every script first: a syntax error is named by file and line
  const problems: PageBuildProblem[] = [];
  for (const path of files.keys()) {
    if (!SCRIPT.test(path) || path.endsWith('.d.ts') || path.endsWith('.d.mts')) continue;
    const run = await runPageCompiler(compiler, { argv: ['tendril-build', 'ast', `${PAGE}/${path}`], files: staged });
    for (const found of parse<AstReport>(run.stdout)?.diagnostics ?? []) {
      problems.push({ path, ...(found.line === undefined ? {} : { line: found.line }), ...(found.column === undefined ? {} : { column: found.column }), code: 'syntax_error', message: found.message ?? 'Syntax error' });
    }
  }
  if (problems.length) return failed(problems);

  const domain = DOMAIN_MODULES.find(name => files.has(name));
  const run = await runPageCompiler(compiler, {
    argv: ['tendril-build', 'page', PAGE, '--out', OUT, '--minify', ...(domain ? ['--lint', `${PAGE}/${domain}`] : []), ...(configuration ? ['--config', CONFIG] : []), '--importmap', IMPORTMAP],
    files: staged,
  });
  const report = parse<SandboxBuildReport & { readonly lint?: { readonly files?: readonly LintFile[] } }>(run.stdout);
  for (const file of report?.lint?.files ?? []) {
    for (const v of file.violations ?? []) {
      problems.push({ path: String(file.path ?? '').replace(`${PAGE}/`, ''), ...(v.line === undefined ? {} : { line: v.line }), ...(v.column === undefined ? {} : { column: v.column }), code: v.code ?? 'lint', message: v.message ?? 'Not allowed in a page program' });
    }
  }
  if (run.exitCode !== 0 || report?.ok === false || !report?.files) {
    if (!problems.length) problems.push({ path: 'tendril.json', code: 'build_failed', message: run.stderr.trim().slice(0, 2_000) || 'The compiler refused the page.' });
    return failed(problems);
  }

  const entries: { path: string; bytes: Uint8Array; type: string }[] = [];
  for (const path of Object.keys(report.files).sort()) {
    const bytes = run.files.get(`${OUT}/${path}`);
    if (bytes) entries.push({ path, bytes: configuration && path === (report.html ?? 'index.html') ? encoder.encode(interpolateHtml(decoder.decode(bytes), params, pageName)) : bytes, type: publicationType(path) });
    else problems.push({ path, code: 'build_failed', message: 'The compiler reported this file and did not write it.' });
  }
  const written = new Set(entries.map(entry => entry.path));
  for (const { path, bytes } of entries) {
    if (!/\.m?js$/u.test(path)) continue;
    const kit = await kitImportProblem(path, decoder.decode(bytes));
    if (kit) problems.push({ path, code: 'import_missing', message: kit });
    const ast = parse<AstReport>((await runPageCompiler(compiler, { argv: ['tendril-build', 'ast', `${OUT}/${path}`], files: run.files })).stdout);
    for (const { source, typeOnly } of ast?.imports ?? []) {
      // `chronolog:sqlite` and its kind: what the log gives a domain's code
      if (typeOnly || Object.hasOwn(importmap.imports, source) || /^(?:https:|\/|chronolog[:/])/u.test(source)) continue;
      const local = /^\.{1,2}\//u.test(source) ? relativeTo(path, source) : null;
      if (local !== null && written.has(local)) continue;
      problems.push({ path, code: 'import_missing', message: local === null
        ? `Imports "${source}", which no page has. Use Tendriller's own modules, or put the code in a file of the page.`
        : `Imports ${source}, which is not one of the page's files.` });
    }
  }
  if (problems.length) return failed(problems);

  const publication = await preparePublication(entries);
  return {
    ok: true,
    problems,
    built: {
      ok: true,
      protocol: SANDBOX_BUILD_PROTOCOL,
      topic: '',
      pageDir: PAGE,
      outDir: OUT,
      preview: true,
      buildMs: Date.now() - started,
      ...(report.totalBytes === undefined ? {} : { totalBytes: report.totalBytes }),
      entry: report.entry ?? 'index.html',
      html: report.html ?? 'index.html',
      treeRoot: publication.treeRoot,
      files: publication.files,
      assets: publication.assets,
      entries,
      report,
    },
  };
}
