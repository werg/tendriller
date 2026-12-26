#!/usr/bin/env node
/**
 * Real-world Agentic Dev Workflow Benchmark Suite for Chronolog OS & Tendriller.
 *
 * Measures end-to-end latency, phase breakdown, fuel, log operations, and RSS for:
 *   1. Code edit + test + speculative branch (`page_fs_read`/`page_fs_write`, `page_os_exec`, `page_fork_and_test`)
 *   2. In-VM C / Nix-style package -> Wasm compilation (`wcc` and full `cc`/Clang + `make`)
 *      + `wasm-tools validate` + `page_env_write` (`page:/…`) + running `/pkg/<tool>`
 *   3. Self-hosted OS Desktop Demo UI build (all ~60+ real Desktop `.mjs` files, `worker.mjs`,
 *      `sim/simulation-worker.mjs`, `domain.mjs` lint, dynamic imports, `/_tendril/sdk/*` importmap)
 *      100% INSIDE the VM — both cold full build and warm 1-file edit rebuild!
 *   4. Agentic codebase observation (`desktop_snapshot`, `page_fs_read`, `inspectPageAst`)
 *
 * Usage:
 *   node scripts/bench/agentic-dev-bench.ts [--json out.json] [--filter w1,w2,w3,w4] [--skip-clang]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

/** The parts of an ESTree node read while walking for imports. */
interface AstNode {
  type?: string;
  source?: AstNode;
  value?: unknown;
  [field: string]: unknown;
}

interface TimedResult<T> {
  label: string;
  ms: number;
  rssMiB: number;
  rssDeltaMiB: number;
  value: T;
  meta?: unknown;
}

const ROOT = resolve(import.meta.dirname, '../..');
const DESKTOP_DIR = join(ROOT, 'docs/tutorial/templates/desktop');

const args = process.argv.slice(2);
const flag = (name: string): string | null => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};
const hasFlag = (name: string): boolean => args.includes(name);
const jsonOut = flag('--json');
const filterSet = flag('--filter') ? new Set(flag('--filter')!.split(',').map((s) => s.trim())) : null;
const skipClang = hasFlag('--skip-clang');
const runSection = (id: string): boolean => !filterSet || filterSet.has(id);

const rssMiB = (): number => Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

async function timed<T>(label: string, fn: () => Promise<T>): Promise<TimedResult<T>> {
  const t0 = performance.now();
  const rss0 = rssMiB();
  const value = await fn();
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  const rss1 = rssMiB();
  return { label, ms, rssMiB: rss1, rssDeltaMiB: Math.round((rss1 - rss0) * 10) / 10, value };
}

function resolveWasmOsDir(): string {
  const local = resolve(ROOT, '../chronolog-os/packages/wasm-os');
  if (existsSync(join(local, 'artifacts/chronolog-shell.wasm'))) return local;
  return resolve(ROOT, 'node_modules/@chronolog/wasm-os');
}

const wasmOsDir = resolveWasmOsDir();
const wasmOsEntry = (stem: string) => existsSync(join(wasmOsDir, 'dist', `${stem}.js`)) ? join(wasmOsDir, 'dist', `${stem}.js`) : join(wasmOsDir, 'src', `${stem}.mjs`);
const osMod = await import(pathToFileURL(wasmOsEntry('os')).href);
const pkgMod = await import(pathToFileURL(wasmOsEntry('packages')).href);

const {
  LogApplicationSession,
  LogService,
  MemoryBytesStore,
  createLog,
  createLogIdentity,
  seedStandardModules,
} = await import('@chronolog/peer-session/log-service');

const {
  desktopSnapshot,
  execOsSandbox,
  forkAndTestSandbox,
  inspectPageAstOnSandbox,
  pageFsOp,
} = await import(pathToFileURL(join(ROOT, 'contract/sandbox-tools.ts')).href);
const { pageEnv } = await import(pathToFileURL(join(ROOT, 'contract/page-env.ts')).href);
const { localPageEnvKit } = await import(pathToFileURL(join(ROOT, 'tools/cli/lib/page-env-kit.ts')).href);

const {
  buildPageOnSandbox,
  defaultRuntimeImportmap,
  installSandboxBuilder,
  installTendrillerSdkPackage,
} = await import(pathToFileURL(join(ROOT, 'session/sandbox-build.ts')).href);

const { STARTER_BUILD_APPS } = await import(pathToFileURL(join(ROOT, 'docs/tutorial/shared/helpers/wasm-builder.ts')).href);
const { nativeJets } = await import(pathToFileURL(join(ROOT, 'docs/tutorial/shared/helpers/native-jets.ts')).href);
const { createOsBridge } = await import(pathToFileURL(join(ROOT, 'session/os-bridge.ts')).href);

// Collect real Desktop UI source files (all browser/worker .mjs, index.html, tendril.json, AGENTS.md, desktop-agent.json)
function loadDesktopUiSources(): Record<string, string> {
  const skipFiles = new Set(['setup.mjs', 'build.mjs', 'agent.mjs', 'os-image.json']);
  const sources: Record<string, string> = {};
  for (const name of readdirSync(DESKTOP_DIR).sort()) {
    if (skipFiles.has(name)) continue;
    if (name.endsWith('.mjs') || name === 'index.html' || name === 'AGENTS.md' || name === 'desktop-agent.json') {
      sources[name] = readFileSync(join(DESKTOP_DIR, name), 'utf8');
    }
  }
  const simDir = join(DESKTOP_DIR, 'sim');
  if (existsSync(simDir)) {
    for (const name of readdirSync(simDir).sort()) {
      if (name.endsWith('.mjs')) {
        sources[`sim/${name}`] = readFileSync(join(simDir, name), 'utf8');
      }
    }
  }
  // Declarative tendril.json with lightweight copy set (excludes multi-MB binary game JSONs to isolate compiler speed,
  // while keeping doom-engine.mjs, life-engine.mjs, AGENTS.md, desktop-agent.json and sim/ worker!)
  sources['tendril.json'] = JSON.stringify(
    {
      format: 'tendriller-page/v1',
      name: 'chronolog-desktop',
      title: 'Chronolog OS',
      entry: 'page.mjs',
      worker: 'worker.mjs',
      html: 'index.html',
      modules: ['sim'],
      copy: ['AGENTS.md', 'desktop-agent.json', 'life-engine.mjs'],
    },
    null,
    2,
  );
  return sources;
}

// Multi-file POSIX C package (realistic mini UNIX tool similar to nixpkgs `cmark`/`xxd`/`wc`)
const MULTI_FILE_C_PKG: Record<string, string> = {
  '/shared/src/cstats/stats.h': [
    '#ifndef CSTATS_H',
    '#define CSTATS_H',
    '#include <stddef.h>',
    'typedef struct {',
    '  long rows;',
    '  long cols;',
    '  long numeric_cells;',
    '  double sum;',
    '} CsvStats;',
    'void compute_csv_stats(const char *buf, size_t len, CsvStats *out);',
    '#endif',
    '',
  ].join('\n'),
  '/shared/src/cstats/stats.c': [
    '#include "stats.h"',
    '#include <stdlib.h>',
    '#include <ctype.h>',
    'void compute_csv_stats(const char *buf, size_t len, CsvStats *out) {',
    '  out->rows = 0; out->cols = 0; out->numeric_cells = 0; out->sum = 0.0;',
    '  size_t i = 0;',
    '  int first_row = 1;',
    '  while (i < len) {',
    "    if (buf[i] == '\\n' || buf[i] == '\\r') { i++; continue; }",
    '    out->rows++;',
    '    long row_cols = 0;',
    "    while (i < len && buf[i] != '\\n') {",
    '      size_t start = i;',
    "      while (i < len && buf[i] != ',' && buf[i] != '\\n' && buf[i] != '\\r') i++;",
    '      size_t cell_len = i - start;',
    '      row_cols++;',
    '      if (!first_row && cell_len > 0 && cell_len < 64) {',
    '        char tmp[64];',
    '        for (size_t k = 0; k < cell_len; k++) tmp[k] = buf[start + k];',
    "        tmp[cell_len] = '\\0';",
    '        char *endp = NULL;',
    '        double v = strtod(tmp, &endp);',
    "        if (endp && *endp == '\\0') { out->numeric_cells++; out->sum += v; }",
    '      }',
    "      if (i < len && buf[i] == ',') i++;",
    "      else if (i < len && buf[i] == '\\r') i++;",
    '    }',
    '    if (first_row) { out->cols = row_cols; first_row = 0; }',
    "    if (i < len && buf[i] == '\\n') i++;",
    '  }',
    '}',
    '',
  ].join('\n'),
  '/shared/src/cstats/main.c': [
    '#include "stats.h"',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <unistd.h>',
    'int main(int argc, char **argv) {',
    '  int verbose = 0;',
    '  int opt;',
    '  while ((opt = getopt(argc, argv, "v")) != -1) {',
    "    if (opt == 'v') verbose = 1;",
    '  }',
    '  FILE *fp = (optind < argc) ? fopen(argv[optind], "rb") : stdin;',
    '  if (!fp) { perror("fopen"); return 1; }',
    '  size_t cap = 4096, len = 0;',
    '  char *buf = (char *)malloc(cap);',
    '  for (;;) {',
    '    size_t n = fread(buf + len, 1, cap - len, fp);',
    '    len += n;',
    '    if (n == 0) break;',
    '    if (len == cap) { cap *= 2; buf = (char *)realloc(buf, cap); }',
    '  }',
    '  if (fp != stdin) fclose(fp);',
    '  CsvStats st;',
    '  compute_csv_stats(buf, len, &st);',
    '  if (verbose) printf("{\\"rows\\":%ld,\\"cols\\":%ld,\\"numeric\\":%ld,\\"sum\\":%.2f}\\n", st.rows, st.cols, st.numeric_cells, st.sum);',
    '  else printf("rows=%ld cols=%ld numeric=%ld sum=%.2f\\n", st.rows, st.cols, st.numeric_cells, st.sum);',
    '  free(buf);',
    '  return 0;',
    '}',
    '',
  ].join('\n'),
  '/shared/src/cstats/Makefile': [
    'CC ?= cc',
    'CFLAGS ?= -O2',
    'OBJS = main.o stats.o',
    'all: cstats.wasm',
    '%.o: %.c stats.h',
    '\t$(CC) $(CFLAGS) -c $< -o $@',
    'cstats.wasm: $(OBJS)',
    '\t$(CC) $(CFLAGS) $(OBJS) -Wl,--strip-all -o cstats.wasm',
    'clean:',
    '\trm -f $(OBJS) cstats.wasm',
    '',
  ].join('\n'),
};

async function createBenchSession() {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
    creatorAccountId: 'bench-admin',
    domains: [
      { domain: 'os', isDefaultDomain: true, topics: ['os/desktop', 'vfs', 'wm', 'os/journals'] },
    ],
  });
  const jetRegistry = await nativeJets().catch(() => undefined);
  const session = await LogApplicationSession.open({
    genesis,
    identity,
    host,
    store: new MemoryBytesStore(),
    ...(jetRegistry ? { jetRegistry } : {}),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  });
  await session.sync();
  const imports = await seedStandardModules(session.cas);
  const vfsBind = await session.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports });
  if (!vfsBind.ok) throw new Error('Failed to bind vfs');
  await session.sync();

  // Bind os/desktop with the real OS image (including preinstalled nixpkgs tools + Clang 23 + starter tools!)
  const boot = await timed('boot:createOs(desktop)', async () => {
    await osMod.createOs(session, { name: 'desktop', domain: 'os', exceptions: 'wasm-eh-v1' });
    // Ensure latest built tendril-build.wasm is installed (directly from chronolog-os/packages/wasm-os-tools/artifacts!)
    const tbBytes = pkgMod.readStarterPackageBytes('tendril-build');
    await installSandboxBuilder(session, { topic: 'os/desktop', domain: 'os', wasmBytes: tbBytes, force: true });
    await installTendrillerSdkPackage(session, { topic: 'os/desktop', domain: 'os' });
  });

  // Seed starter app + wordstats-c + sales.csv
  const wordstats = (STARTER_BUILD_APPS as Array<{ id: string; sourcePath: string; source: string }>).find((a) => a.id === 'wordstats-c')!;
  const seedUpdates = [
    { path: '/shared/app/index.html', text: '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>\n' },
    { path: '/shared/app/tendril.json', text: JSON.stringify({ format: 'tendriller-page/v1', name: 'demo-app', entry: 'page.tsx', html: 'index.html' }, null, 2) },
    { path: '/shared/app/page.tsx', text: 'const title: string = "Hello Chronolog";\nlet clicks: number = 0;\nexport function render(): string { return `${title}: ${clicks}`; }\n' },
    { path: '/shared/sales.csv', text: 'region,product,revenue,units\nNA,Wasm Edge,4200,35\nEU,Wasm Edge,3600,30\nAPAC,Sync Log,5100,51\n' },
    { path: wordstats.sourcePath, text: wordstats.source },
    ...Object.entries(MULTI_FILE_C_PKG).map(([path, text]) => ({ path, text })),
  ];
  const dirs = new Set(['/shared', '/shared/app', '/shared/apps', '/shared/apps/wordstats-c', '/shared/builds', '/shared/src', '/shared/src/cstats']);
  const op = await session.submit({
    operationId: `bench-seed.${crypto.randomUUID()}`,
    attest: true,
    updates: [
      ...[...dirs].map((path) => ({ topic: 'vfs', command: 'mkdir', input: { command: 'mkdir', arguments: { path, parents: true } } })),
      ...seedUpdates.map(({ path, text }) => ({ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path, text } } })),
    ],
  });
  await op.materialized();
  await session.sync();

  return { session, boot };
}

interface ScorecardRow {
  label: string;
  ms: number;
  rssMiB: number;
  rssDeltaMiB: number;
  meta: unknown;
}

const results: ScorecardRow[] = [];
const record = (r: { label: string; ms: number; rssMiB: number; rssDeltaMiB: number; meta?: unknown }): void => {
  results.push({ label: r.label, ms: r.ms, rssMiB: r.rssMiB, rssDeltaMiB: r.rssDeltaMiB, meta: r.meta ?? null });
  console.log(`  [${String(r.ms).padStart(7)} ms | RSS ${String(r.rssMiB).padStart(6)} MiB]  ${r.label}${r.meta ? '  ' + JSON.stringify(r.meta) : ''}`);
};

console.log('=== Chronolog OS Agentic Dev Workflow Benchmark ===');
console.log(`Node ${process.version} | wasm-os: ${wasmOsDir} | CHRONOLOG_JETS=${process.env.CHRONOLOG_JETS ?? 'default(on)'}`);

const { session, boot } = await createBenchSession();
record(boot);

try {
  // Check installed compilers in /pkg (both OS image packages and dynamically installed packages)
  const pkgList = (await execOsSandbox(session, { topic: 'os/desktop', cmd: 'ls /pkg', ephemeral: 'always' })) as { stdout: string };
  const pkgs = pkgList.stdout.trim().split(/\s+/u).filter(Boolean);
  const hasClang = pkgs.includes('cc') && pkgs.includes('llvm');
  const hasWcc = pkgs.includes('wcc');
  console.log(`Installed /pkg commands: ${pkgs.length} total (wcc=${hasWcc}, cc/clang=${hasClang}, tendril-build=${pkgs.includes('tendril-build')}, make=${pkgs.includes('make') || pkgs.includes('chronolog-tools')})`);

  // ---------------------------------------------------------------------------
  // WORKFLOW 1: Classic Code Edit + Search + Transpile + Speculative Fork/Test
  // ---------------------------------------------------------------------------
  if (runSection('w1')) {
    console.log('\n--- Workflow 1: Code Edit + Build + Speculative Fork/Test ---');
    const r1a = await timed('w1:page_fs_write/read edit + symbols', async () => {
      await pageFsOp(session, { op: 'edit', path: '/shared/app/page.tsx', oldText: 'Hello Chronolog', newText: 'Hello Chronolog v2' });
      const syms = (await pageFsOp(session, { op: 'symbols', path: '/shared/app/page.tsx' })) as { symbols?: unknown[] };
      return { symbols: syms.symbols?.length ?? 0 };
    });
    record({ ...r1a, meta: r1a.value });

    const r1b = await timed('w1:page_os_exec read-only (rg search, ephemeral)', async () => {
      const out = (await execOsSandbox(session, { topic: 'os/desktop', cmd: 'rg "Hello Chronolog" /mnt/shared/app', ephemeral: 'auto' })) as {
        ok: boolean;
        stderr: string;
        stdout: string;
        ephemeral: unknown;
      };
      if (!out.ok) throw new Error(`rg failed: ${out.stderr}`);
      return { ephemeral: out.ephemeral, lines: out.stdout.trim().split('\n').length };
    });
    record({ ...r1b, meta: r1b.value });

    const r1c = await timed('w1:page_os_exec mutating (tendril-build transpile, ephemeral:auto)', async () => {
      const out = (await execOsSandbox(session, {
        topic: 'os/desktop',
        cmd: 'tendril-build transpile /mnt/shared/app/page.tsx --out /mnt/shared/app/page.mjs --minify',
        ephemeral: 'auto',
      })) as { ok: boolean; stderr: string; ephemeral: unknown; modified: unknown };
      if (!out.ok) throw new Error(`transpile failed: ${out.stderr}`);
      return { ephemeral: out.ephemeral, modified: out.modified };
    });
    record({ ...r1c, meta: r1c.value });

    const r1d = await timed('w1:page_fork_and_test (speculative edit + build + publish)', async () => {
      const out = (await forkAndTestSandbox(session, {
        topic: 'os/desktop',
        edits: [{ path: '/shared/app/page.tsx', oldText: 'Hello Chronolog v2', newText: 'Hello Chronolog v3' }],
        cmd: 'tendril-build transpile /mnt/shared/app/page.tsx --out /mnt/shared/app/page.mjs --minify && js -e "console.log(42)"',
        publishOnPass: true,
      })) as { ok: boolean; published: boolean; diff: unknown[] };
      if (!out.ok || !out.published) throw new Error(`forkAndTest failed: ${JSON.stringify(out)}`);
      return { diffFiles: out.diff.length, published: out.published };
    });
    record({ ...r1d, meta: r1d.value });
  }

  // ---------------------------------------------------------------------------
  // WORKFLOW 2: Converting C / Nix-Style Packages to Wasm INSIDE the VM + Hot-Install
  // ---------------------------------------------------------------------------
  if (runSection('w2')) {
    console.log('\n--- Workflow 2: In-VM C / Nix-Style Package -> Wasm + Hot-Install ---');
    if (hasWcc) {
      const r2a = await timed('w2a:wcc compile wordstats-c + wasm-tools validate (in-VM)', async () => {
        const out = (await execOsSandbox(session, {
          topic: 'os/desktop',
          cmd: 'wcc /mnt/shared/apps/wordstats-c/main.c -o /mnt/shared/builds/wordstats.wasm && wasm-tools validate /mnt/shared/builds/wordstats.wasm',
          ephemeral: 'auto',
        })) as { ok: boolean; stderr: string; stdout: string; exitCode: number };
        if (!out.ok) throw new Error(`wcc failed: ${out.stderr || out.stdout}`);
        return { exitCode: out.exitCode };
      });
      record({ ...r2a, meta: r2a.value });

      const r2b = await timed('w2b:page_env_write(page:) -> /pkg/wordstats + execute', async () => {
        const inst = await pageEnv(session, await localPageEnvKit(session, { app: session }), {
          add: ['page:/shared/builds/wordstats.wasm'],
          topic: 'os/desktop',
        });
        if (!('changed' in inst) || !inst.changed) throw new Error('wordstats install failed');
        const run = (await execOsSandbox(session, {
          topic: 'os/desktop',
          cmd: 'cat /mnt/shared/sales.csv | /pkg/wordstats',
          ephemeral: 'always',
        })) as { ok: boolean; stdout: string; stderr: string };
        if (!run.ok || !run.stdout.includes('lines=4')) throw new Error(`wordstats run failed: ${run.stdout} ${run.stderr}`);
        return { out: run.stdout.trim() };
      });
      record({ ...r2b, meta: r2b.value });
    }

    if (hasClang && !skipClang) {
      const r2c = await timed('w2c:Clang 23 + make multi-file POSIX C (cstats, cold)', async () => {
        const out = (await execOsSandbox(session, {
          topic: 'os/desktop',
          cmd: 'cd /mnt/shared/src/cstats && make CC=cc && wasm-tools validate /mnt/shared/src/cstats/cstats.wasm',
          ephemeral: 'auto',
        })) as { ok: boolean; stderr: string; stdout: string; exitCode: number };
        if (!out.ok) throw new Error(`clang make failed: ${out.stderr || out.stdout}`);
        return { exitCode: out.exitCode };
      });
      record({ ...r2c, meta: r2c.value });

      const r2d = await timed('w2d:page_env_write(page:) -> /pkg/cstats + execute', async () => {
        const inst = await pageEnv(session, await localPageEnvKit(session, { app: session }), {
          add: ['page:/shared/src/cstats/cstats.wasm'],
          topic: 'os/desktop',
        });
        if (!('changed' in inst) || !inst.changed) throw new Error('cstats install failed');
        const run = (await execOsSandbox(session, {
          topic: 'os/desktop',
          cmd: '/pkg/cstats -v /mnt/shared/sales.csv',
          ephemeral: 'always',
        })) as { ok: boolean; stdout: string; stderr: string };
        if (!run.ok || !run.stdout.includes('"rows":4')) throw new Error(`cstats run failed: ${run.stdout} ${run.stderr}`);
        return { out: run.stdout.trim() };
      });
      record({ ...r2d, meta: r2d.value });

      const r2e = await timed('w2e:Clang 23 + make incremental 1-file edit (warm)', async () => {
        await pageFsOp(session, {
          op: 'edit',
          path: '/shared/src/cstats/main.c',
          oldText: '\\"rows\\":%ld',
          newText: '\\"rowCount\\":%ld',
        });
        const out = (await execOsSandbox(session, {
          topic: 'os/desktop',
          cmd: 'cd /mnt/shared/src/cstats && make CC=cc && wasm-tools validate /mnt/shared/src/cstats/cstats.wasm',
          ephemeral: 'auto',
        })) as { ok: boolean; stderr: string; stdout: string; exitCode: number };
        if (!out.ok) throw new Error(`clang incremental make failed: ${out.stderr || out.stdout}`);
        return { exitCode: out.exitCode };
      });
      record({ ...r2e, meta: r2e.value });
    } else if (!hasClang) {
      console.log('  [skipped w2c-e: cc/llvm not present in OS image]');
    }
  }

  // ---------------------------------------------------------------------------
  // WORKFLOW 3: Real OS Desktop Demo UI Build 100% INSIDE the VM
  // ---------------------------------------------------------------------------
  if (runSection('w3')) {
    console.log('\n--- Workflow 3: Real Desktop Demo UI Self-Hosted In-VM Build ---');
    const desktopSources = loadDesktopUiSources();
    const fileCount = Object.keys(desktopSources).length;
    const totalSrcBytes = Object.values(desktopSources).reduce((s, v) => s + Buffer.byteLength(v), 0);
    console.log(`  Desktop UI source corpus: ${fileCount} files (${Math.round(totalSrcBytes / 1024)} KiB)`);

    // Stage Desktop UI once into /shared/desktop-ui (as an agent checkout from `source`)
    const r3stage = await timed('w3:stage Desktop UI sources into /shared/desktop-ui', async () => {
      const osBridge = createOsBridge(session, { domain: 'os', osTopic: 'os/desktop', vfsTopic: 'vfs' });
      await osBridge.writeFiles(
        Object.entries(desktopSources).map(([rel, text]) => ({ path: `/shared/desktop-ui/${rel}`, text })),
        { push: true },
      );
      return { files: fileCount };
    });
    record({ ...r3stage, meta: r3stage.value });

    // Cold full build via buildPageOnSandbox (preview: false so incremental cache persists in /shared/desktop-dist)
    const r3a = await timed('w3a:Desktop UI COLD full in-VM build (buildPageOnSandbox)', async () => {
      const built = (await buildPageOnSandbox(session, {
        topic: 'os/desktop',
        pageDir: '/mnt/shared/desktop-ui',
        outDir: '/mnt/shared/desktop-dist',
        minify: true,
        lint: true,
        preview: false,
      })) as {
        ok: boolean;
        stage?: string;
        stderr?: string;
        lint?: unknown;
        files: Array<{ path: string }>;
        totalBytes: number;
        treeRoot: string;
        report?: { rebuiltFiles?: number; reusedFiles?: number };
      };
      if (!built.ok) throw new Error(`Desktop in-VM build failed (${built.stage}): ${built.stderr || JSON.stringify(built.lint)}`);
      const hasSim = built.files.some((f) => f.path === 'sim/simulation-worker.mjs');
      const hasWorkspace = built.files.some((f) => f.path === 'workspace-apps.mjs');
      if (!hasSim || !hasWorkspace) {
        throw new Error(`Missing expected modules in Desktop build (sim=${hasSim}, workspace=${hasWorkspace})`);
      }
      return {
        files: built.files.length,
        totalKiB: Math.round(built.totalBytes / 1024),
        treeRoot: built.treeRoot.slice(0, 22),
        rebuilt: built.report?.rebuiltFiles,
        reused: built.report?.reusedFiles,
      };
    });
    record({ ...r3a, meta: r3a.value });

    // Agent edits 1 Desktop UI file (dock.mjs) and rebuilds inside VM!
    const r3b = await timed('w3b:Desktop UI WARM 1-file edit rebuild (buildPageOnSandbox)', async () => {
      await pageFsOp(session, {
        op: 'edit',
        path: '/shared/desktop-ui/desktop-shell.mjs',
        oldText: 'chronolog.desktop.welcome-dismissed:',
        newText: 'chronolog.desktop.welcome-dismissed-v2:',
      });
      const built = (await buildPageOnSandbox(session, {
        topic: 'os/desktop',
        pageDir: '/mnt/shared/desktop-ui',
        outDir: '/mnt/shared/desktop-dist',
        minify: true,
        lint: true,
        preview: false,
      })) as {
        ok: boolean;
        files: Array<{ path: string }>;
        treeRoot: string;
        report?: { rebuiltFiles?: number; reusedFiles?: number };
      };
      if (!built.ok) throw new Error(`Desktop warm build failed: ${JSON.stringify(built).slice(0, 800)}`);
      return {
        files: built.files.length,
        treeRoot: built.treeRoot.slice(0, 22),
        rebuilt: built.report?.rebuiltFiles,
        reused: built.report?.reusedFiles,
      };
    });
    record({ ...r3b, meta: r3b.value });

    // Preview-mode (ephemeral branch, the drive left as it was, zero VFS readback RPCs!)
    const r3d = await timed('w3d:Desktop UI PREVIEW in-VM build (zero-VFS-apply branch)', async () => {
      const built = (await buildPageOnSandbox(session, {
        topic: 'os/desktop',
        pageDir: '/mnt/shared/desktop-ui',
        outDir: '/mnt/shared/desktop-preview-dist',
        minify: true,
        lint: true,
        preview: true,
      })) as { ok: boolean; files: Array<{ path: string }>; treeRoot: string };
      if (!built.ok) throw new Error(`Desktop preview build failed: ${JSON.stringify(built).slice(0, 600)}`);
      return {
        files: built.files.length,
        treeRoot: built.treeRoot.slice(0, 22),
      };
    });
    record({ ...r3d, meta: r3d.value });

    // Verify all emitted Desktop modules resolve cleanly against defaultRuntimeImportmap!
    const r3c = await timed('w3c:Verify emitted Desktop UI module graph (zero unresolved imports)', async () => {
      const { parse } = await import('acorn');
      const im = (defaultRuntimeImportmap() as { imports: Record<string, string> }).imports;
      const servedUrls = new Set(Object.values(im));
      const { posix } = await import('node:path');
      // Read built file list from tendriller-boot.json
      const bootJson = (await pageFsOp(session, { op: 'read', path: '/shared/desktop-dist/tendriller-boot.json' })) as { content: string };
      const bootData = JSON.parse(bootJson.content) as { files: string[] };
      const builtSet = new Set(bootData.files);
      let checkedModules = 0;
      const unresolved: string[] = [];
      for (const rel of bootData.files) {
        if (!rel.endsWith('.mjs') || rel === 'life-engine.mjs' || rel === 'doom-engine.mjs') continue;
        const { content } = (await pageFsOp(session, { op: 'read', path: `/shared/desktop-dist/${rel}` })) as { content: string };
        const dir = posix.dirname(rel);
        const stack: unknown[] = [parse(content, { ecmaVersion: 'latest', sourceType: 'module' })];
        checkedModules++;
        while (stack.length) {
          const n = stack.pop() as AstNode | undefined;
          if (!n || typeof n !== 'object') continue;
          if (
            (n.type === 'ImportDeclaration' ||
              n.type === 'ExportAllDeclaration' ||
              (n.type === 'ExportNamedDeclaration' && n.source) ||
              n.type === 'ImportExpression') &&
            n.source?.type === 'Literal' &&
            typeof n.source.value === 'string'
          ) {
            const spec = n.source.value;
            if (servedUrls.has(spec)) continue;
            if (spec.startsWith('./') || spec.startsWith('../')) {
              const target = posix.normalize(posix.join(dir === '.' ? '' : dir, spec));
              if (!builtSet.has(target)) unresolved.push(`${rel} -> ${spec} (${target})`);
              continue;
            }
            unresolved.push(`${rel} -> ${spec}`);
          }
          for (const v of Object.values(n)) {
            if (v && typeof v === 'object') stack.push(v);
          }
        }
      }
      if (unresolved.length) throw new Error(`Unresolved imports in Desktop in-VM build:\n${unresolved.slice(0, 15).join('\n')}`);
      return { checkedModules, unresolved: 0 };
    });
    record({ ...r3c, meta: r3c.value });
  }

  // ---------------------------------------------------------------------------
  // WORKFLOW 4: Agentic Codebase Observation (AST + Snapshot)
  // ---------------------------------------------------------------------------
  if (runSection('w4')) {
    console.log('\n--- Workflow 4: Agentic Observation & AST Intelligence ---');
    const r4a = await timed('w4a:inspectPageAstOnSandbox (Oxc AST symbols on page.mjs)', async () => {
      const ast = (await inspectPageAstOnSandbox(session, { topic: 'os/desktop', path: '/mnt/shared/desktop-ui/domain.mjs' })) as {
        ok: boolean;
        stderr?: string;
        ast?: { symbols?: unknown[]; imports?: unknown[] };
      };
      if (!ast.ok) throw new Error(`AST failed: ${ast.stderr}`);
      return { symbols: ast.ast?.symbols?.length ?? 0, imports: ast.ast?.imports?.length ?? 0 };
    });
    record({ ...r4a, meta: r4a.value });

    const r4b = await timed('w4b:desktopSnapshot (single-call VM overview)', async () => {
      const snap = (await desktopSnapshot(session, { vfsPath: '/shared' })) as { files: unknown[] };
      return { files: snap.files.length };
    });
    record({ ...r4b, meta: r4b.value });
  }
} finally {
  await session.close();
}

const totalMs = Math.round(results.reduce((s, r) => s + r.ms, 0) * 10) / 10;
console.log(`\nTotal elapsed across measured phases: ${totalMs} ms | Final RSS: ${rssMiB()} MiB`);
if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({ timestamp: new Date().toISOString(), node: process.version, totalMs, results }, null, 2) + '\n');
  console.log(`Saved JSON scorecard -> ${jsonOut}`);
}
