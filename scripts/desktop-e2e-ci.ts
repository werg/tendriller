#!/usr/bin/env node
// The Desktop browser e2e matrix in CI (.github/workflows/desktop-e2e.yml): which variants there
// are, how one runs, and how its result is judged and reported. A variant passes only with positive
// evidence: the test file's own exit and TAP summary agree that every test it declares passed, none
// skipped, todo or cancelled. A run that produced no summary, declared no test or ended with a
// different count fails, and so does a variant whose result is missing from the matrix's summary.
//
//   node scripts/desktop-e2e-ci.ts inputs --variant <name>          what the run needs is installed and built
//   node scripts/desktop-e2e-ci.ts run --variant <name> --out <dir> run it; logs, TAP, screenshots, result.json
//   node scripts/desktop-e2e-ci.ts report --variant <name> --out <dir>  (env STEPS: the job's `toJSON(steps)`) the job summary
//   node scripts/desktop-e2e-ci.ts summary --results <dir> --matrix-result <result>   one table for the matrix; fails on any gap
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WM = 'scripts/test/browser/desktop-wm-e2e.test.ts';
const CANVAS = 'scripts/test/browser/desktop-canvas-layout.test.ts';

export interface VariantSpec {
  file: string;
  env: Record<string, string>;
  build: boolean;
  scenario: string | null;
}

export interface TapSummary {
  tests: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
  passed: string[];
}

export interface VariantResult {
  variant: string;
  file?: string;
  ok: boolean;
  reason: string;
  exit?: number | null;
  signal?: NodeJS.Signals | null;
  tap?: TapSummary | null;
  stage?: { id: string; label: string; outcome: string } | null;
  step: string | null;
  message: string;
  seconds?: number;
}

/**
 * The matrix: one entry per job. `env` is the variant's flag (the e2e test reads one `DESKTOP_*`
 * variable; none is the default scenario). `scenario` is the name the test file gives that scenario
 * (`scenarioName` in desktop-wm-e2e.test.ts): the TAP must report a passing test of exactly that
 * name, so a flag that stops selecting its scenario cannot pass as the default one. `build`: the
 * variant unpacks the engine and kit from dist, so dist is built first; the canvas layout test only
 * needs Chromium and the page templates.
 */
export const VARIANTS: Readonly<Record<string, VariantSpec>> = Object.freeze({
  default: { file: WM, env: {}, build: true, scenario: 'Desktop WM E2E private shell, Shared Terminal, Game of Life, forks and promotion' },
  notebook: { file: WM, env: { DESKTOP_NOTEBOOK: '1' }, build: true, scenario: 'Desktop Notebook: merged cell edits, one shared kernel, and a forked kernel that diverges' },
  chess: { file: WM, env: { DESKTOP_CHESS: '1' }, build: true, scenario: 'Desktop Chess: shared moves, a refused concurrent move, a verified engine move and a fork' },
  moderation: { file: WM, env: { DESKTOP_MODERATION: '1' }, build: true, scenario: 'Desktop moderation: who can do what, terminals for members, kick, ban with undo, and unban' },
  stopped: { file: WM, env: { DESKTOP_STOPPED: '1' }, build: true, scenario: 'Desktop stopped at a command: who sees it, who may take it back, and everyone goes on' },
  anon: { file: WM, env: { DESKTOP_ANON: '1' }, build: true, scenario: 'Desktop anonymous collaboration, links, Invite and closing' },
  fork: { file: WM, env: { DESKTOP_FORK: '1' }, build: true, scenario: 'Desktop private fork: an earlier moment, private work, back to shared, on a desktop and a phone' },
  coop: { file: WM, env: { DESKTOP_COOP: '1' }, build: true, scenario: 'Desktop WM E2E co-op, admission, replay and disconnect' },
  a11y: { file: WM, env: { DESKTOP_A11Y: '1' }, build: true, scenario: 'Desktop keyboard only (windows, terminal, help, panes, minimise, close, theme), then axe-core, 200% zoom and forced colours' },
  mobile: { file: WM, env: { DESKTOP_MOBILE: '1' }, build: true, scenario: "Desktop on a phone: one window at a time, swipes, and the key bar's Ctrl-C stops a program" },
  direct: { file: WM, env: { DESKTOP_DIRECT: '1' }, build: true, scenario: 'Direct desktop previews, durable edits and reconnect' },
  shell: { file: WM, env: { DESKTOP_SHELL: '1' }, build: true, scenario: 'Shared shell across two browsers' },
  files: { file: WM, env: { DESKTOP_FILES: '1' }, build: true, scenario: 'Desktop programs: a long paste arrives, a silent program asks, and the files one writes are saved, watched, left or private' },
  chaos: { file: WM, env: { DESKTOP_CHAOS: '1' }, build: true, scenario: 'Desktop chaos: two people, lost networks, closed tabs and host restarts; what was confirmed is kept once' },
  freedoom: { file: WM, env: { DESKTOP_GAMES: 'freedoom' }, build: true, scenario: 'Freedoom at 35 steps a second, a process that kill ends and a reload keeps' },
  'life-process': { file: WM, env: { DESKTOP_GAMES: 'life' }, build: true, scenario: 'Life as a process, on two screens' },
  life: { file: WM, env: { DESKTOP_LIFE: '1' }, build: true, scenario: 'Life reconnect and writer handoff' },
  excalidraw: { file: WM, env: { DESKTOP_GUI_RECONCILE: '1' }, build: true, scenario: 'Desktop GUI reconciliation and durable conflict recovery' },
  nethack: { file: WM, env: { DESKTOP_DUNGEON: '1' }, build: true, scenario: 'Shared dungeon' },
  pi: { file: WM, env: { DESKTOP_PI: '1' }, build: true, scenario: 'Desktop agent connection and shared Pi terminal' },
  startup: { file: WM, env: { DESKTOP_STARTUP: '1' }, build: true, scenario: 'Desktop private startup, verified handoff and unavailable workspace' },
  'canvas-layout': { file: CANVAS, env: {}, build: false, scenario: null },
});

/** The workflow steps a job's failure is attributed to, in order (their ids in desktop-e2e.yml). */
export const STAGES: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['checkout', 'check out the commit'], ['node', 'set up Node and the npm cache'], ['artifacts', 'fetch the pinned artifacts'], ['install', 'npm ci'],
  ['playwright', 'install Chromium'], ['build', 'build dist'], ['inputs', 'check the run\'s inputs'], ['run', 'run the scenario'],
]);

/**
 * What node:test's TAP reporter ended with: the summary counts and the names of the top-level tests
 * that passed (`ok N - name`). Null when the output holds no summary.
 */
export function parseTap(text: string): TapSummary | null {
  const counts = {} as Record<'tests' | 'pass' | 'fail' | 'cancelled' | 'skipped' | 'todo', number>;
  for (const name of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'] as const) {
    const match = new RegExp(`^# ${name} (\\d+)\\s*$`, 'mu').exec(text);
    if (!match) return null;
    counts[name] = Number(match[1]);
  }
  const passed = [...text.matchAll(/^ok \d+ - (.+?)(?: # .*)?$/gmu)].map(match => (match[1] ?? '').trim());
  return { ...counts, passed };
}

/** How many tests a test file declares at its top level (`test(` at the start of a line). */
export const declaredTests = (source: string): number => (source.match(/^test\(/gmu) ?? []).length;

/**
 * Whether a run is positive evidence: `{ ok, reason }`. Nothing but an exact, clean pass counts: the
 * summary exists, nothing failed, was cancelled, skipped or left todo, every test the file declares
 * passed, the one named `scenario` among them, and the process exited 0.
 */
export function verdict({ exit, signal = null, tap, declared, scenario = null }: {
  exit: number | null;
  signal?: NodeJS.Signals | null;
  tap: TapSummary | null;
  declared: number;
  scenario?: string | null;
}): { ok: boolean; reason: string } {
  if (signal) return { ok: false, reason: `the test process was killed by ${signal}` };
  if (!Number.isInteger(declared) || declared < 1) return { ok: false, reason: 'the test file declares no test, so a pass would be empty' };
  if (!tap) return { ok: false, reason: `the run produced no TAP summary (exit ${exit}): it did not finish` };
  const odd = (['fail', 'cancelled', 'skipped', 'todo'] as const).filter(name => tap[name] > 0).map(name => `${tap[name]} ${name}`);
  if (odd.length) return { ok: false, reason: odd.join(', ') };
  if (tap.pass !== declared) return { ok: false, reason: `${tap.pass} passed of ${declared} declared tests` };
  if (scenario && !tap.passed?.includes(scenario)) return { ok: false, reason: `no passing test named "${scenario}": the run was another scenario (${(tap.passed ?? []).join('; ') || 'none passed'})` };
  if (exit !== 0) return { ok: false, reason: `the tests passed but the process exited ${exit}` };
  return { ok: true, reason: `${tap.pass} of ${declared} declared tests passed` };
}

/**
 * Where a failed run stopped, from its log: the scenario's own `Failed at step "…": message` line,
 * else the last step that began and did not end (e2e-steps.ts prints `[label +N s] name…` when a
 * step begins and `[label +N s] name: done in N s` when it ends), else the first failed test (`✖ name`).
 */
export function failureOf(log: string): { step: string | null; message: string } {
  const test = /^\s*✖ (.+?)(?: \([\d.]+ms\))?$/mu.exec(log)?.[1];
  const failed = /^Failed at step "([^"\n]+)": ([^\n]*)/mu.exec(log);
  if (failed) return { step: failed[1] ?? null, message: (failed[2] ?? '').slice(0, 300) };
  const open: string[] = [];
  for (const [, began, ended] of log.matchAll(/^\[[\w-]+ \+[\d.]+ s\] (?:(.+?)…|(.+?): done in [\d.]+ s)$/gmu)) {
    if (ended) {
      const at = open.lastIndexOf(ended);
      if (at >= 0) open.splice(at, 1);
    } else if (began) open.push(began);
  }
  return { step: open.at(-1) ?? null, message: test ? `test failed: ${test}` : '' };
}

/** The first workflow stage that did not succeed, from the job's `steps` context, or null. */
export function failedStage(steps: Record<string, { outcome?: string }> | undefined): { id: string; label: string; outcome: string } | null {
  for (const [id, label] of STAGES) {
    const outcome = steps?.[id]?.outcome;
    if (outcome && outcome !== 'success') return { id, label, outcome };
  }
  return null;
}

const row = (cells: Array<string | null | undefined>): string =>
  `| ${cells.map(cell => String(cell ?? '').replace(/\|/gu, '\\|').replace(/\n/gu, ' ')).join(' | ')} |`;

/**
 * The matrix's table: one row per expected variant, from the results the jobs left. A variant with
 * no result, or a result that is not ok, fails the matrix.
 */
export function renderSummary(
  results: VariantResult[],
  expected: string[] = Object.keys(VARIANTS),
  matrixResult: string = 'success',
): { ok: boolean; markdown: string; failures: string[] } {
  const byVariant = new Map(results.map(result => [result.variant, result]));
  const lines = ['## Desktop e2e matrix', '', row(['Variant', 'Result', 'Failed at', 'Scenario step', 'Detail']), row(['---', '---', '---', '---', '---'])];
  let ok = matrixResult === 'success';
  const failures: string[] = [];
  if (!ok) failures.push(`the matrix job ended ${matrixResult}`);
  for (const variant of expected) {
    const result = byVariant.get(variant);
    if (!result) {
      ok = false;
      failures.push(`${variant}: no result (the job never reported)`);
      lines.push(row([variant, '❌ missing', 'the job never reported', '', 'no result.json: cancelled, or it failed before the report step']));
    } else if (result.ok) {
      lines.push(row([variant, '✅ passed', '', '', result.reason]));
    } else {
      ok = false;
      failures.push(`${variant}: ${result.stage?.label ?? 'the scenario'}${result.step ? ` at "${result.step}"` : ''}`);
      lines.push(row([variant, '❌ failed', result.stage?.label ?? 'run the scenario', result.step ?? '', result.reason + (result.message ? `: ${result.message}` : '')]));
    }
  }
  for (const variant of byVariant.keys()) if (!expected.includes(variant)) {
    ok = false;
    failures.push(`${variant}: not a variant of this matrix`);
    lines.push(row([variant, '❌ unknown', '', '', 'a result for a variant the matrix does not declare']));
  }
  lines.push('', ok ? `All ${expected.length} variants passed.` : `Failed: ${failures.join('; ')}.`, '');
  return { ok, markdown: lines.join('\n'), failures };
}

/** The environment a variant's run gets: no stray `DESKTOP_*` flag but its own (the test reads one), evidence under `out`. */
export function runEnvironment(variant: string, out: string, base: NodeJS.ProcessEnv = process.env, spec: VariantSpec | undefined = VARIANTS[variant]): NodeJS.ProcessEnv {
  if (!spec) throw new Error(`Unknown variant: ${variant}`);
  const env: NodeJS.ProcessEnv = { GOMAXPROCS: '4', ...base };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DESKTOP_') && !/^DESKTOP_(TEST_SESSION|E2E_PORT|CHAOS_(SEED|STEPS|ENTRIES))$/u.test(key)) delete env[key];
  }
  delete env.TENDRIL_SANDBOX_ROOT;
  delete env.TENDRIL_SANDBOX_WASM_DIR;
  delete env.TENDRIL_SCREENSHOTS;
  // A run started from inside a test runner would report to it instead of to its own TAP file
  delete env.NODE_TEST_CONTEXT;
  return { ...env, ...spec.env, DESKTOP_EVIDENCE: join(out, 'evidence'), TENDRIL_SCREENSHOTS: join(out, 'screenshots') };
}

const variantOf = (name: string | undefined): VariantSpec => {
  const spec = name && Object.hasOwn(VARIANTS, name) ? VARIANTS[name] : undefined;
  if (!spec) throw new Error(`Choose a variant from ${Object.keys(VARIANTS).join(', ')}, not ${name}`);
  return spec;
};

/**
 * Run one variant's test file with its environment, tee its output to `<variant>.log`, its TAP to
 * `<variant>.tap`, judge it and leave `result.json` in `out`. `spec` and `base` are for the module's
 * own tests (a fixture file, a controlled environment); the workflow never passes them.
 */
export async function runVariant(
  variant: string,
  out: string,
  { spec = variantOf(variant), base = process.env, echo = true }: { spec?: VariantSpec; base?: NodeJS.ProcessEnv; echo?: boolean } = {},
): Promise<VariantResult> {
  const { file } = spec;
  mkdirSync(join(out, 'evidence'), { recursive: true });
  mkdirSync(join(out, 'screenshots'), { recursive: true });
  const tapFile = join(out, `${variant}.tap`);
  const logFile = join(out, `${variant}.log`);
  const path = resolve(ROOT, file);
  const args = [
    'scripts/private-tmp.ts', process.execPath, '--test', `--test-timeout=${file === WM ? 2_400_000 : 600_000}`,
    '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', `--test-reporter-destination=${tapFile}`, path,
  ];
  const say = echo ? console.log : (): void => {};
  say(`Desktop e2e ${variant}: ${file}${Object.keys(spec.env).map(key => ` ${key}=1`).join('')}`);
  const started = Date.now();
  const log = createWriteStream(logFile);
  const child = spawn(process.execPath, args, { cwd: ROOT, env: runEnvironment(variant, out, base, spec), stdio: ['ignore', 'pipe', 'pipe'] });
  for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
    stream.on('data', (data: Buffer) => { if (echo) sink.write(data); log.write(data); });
  }
  const [exit, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolveExit, reject) => {
    child.on('error', reject).on('close', (code, sig) => resolveExit([code, sig]));
  });
  await new Promise<void>(resolveLog => { log.end(() => resolveLog()); });
  const tap = existsSync(tapFile) ? parseTap(readFileSync(tapFile, 'utf8')) : null;
  const judged = verdict({ exit, signal, tap, declared: declaredTests(readFileSync(path, 'utf8')), scenario: spec.scenario });
  const failure = judged.ok ? { step: null, message: '' } : failureOf(readFileSync(logFile, 'utf8'));
  const result: VariantResult = { variant, file, ok: judged.ok, reason: judged.reason, exit, signal, tap, step: failure.step, message: failure.message, seconds: Math.round((Date.now() - started) / 1000) };
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  say(`Desktop e2e ${variant}: ${judged.ok ? 'passed' : 'FAILED'} (${judged.reason}) in ${result.seconds} s`);
  return result;
}

async function run({ variant, out }: { variant: string; out: string }): Promise<number> {
  return (await runVariant(variant, out)).ok ? 0 : 1;
}

function writeSummary(markdown: string): void {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
  else console.log(markdown);
}

async function report({ variant, out }: { variant: string; out: string }): Promise<number> {
  variantOf(variant);
  const path = join(out, 'result.json');
  let result: VariantResult;
  if (existsSync(path)) {
    result = JSON.parse(readFileSync(path, 'utf8')) as VariantResult;
    if (!result.ok) result.stage = { id: 'run', label: 'run the scenario', outcome: 'failure' };
  } else {
    // The scenario never ran: the step that broke before it is the answer
    const stage = failedStage(JSON.parse(process.env.STEPS ?? '{}') as Record<string, { outcome?: string }>);
    result = { variant, ok: false, reason: `the scenario did not run${stage ? `: "${stage.label}" ${stage.outcome}` : ''}`, stage, step: null, message: '' };
    mkdirSync(out, { recursive: true });
    writeFileSync(path, JSON.stringify(result, null, 2) + '\n');
  }
  writeFileSync(path, JSON.stringify(result, null, 2) + '\n');
  const { markdown } = renderSummary([result], [variant]);
  writeSummary(markdown.replace('## Desktop e2e matrix', `## Desktop e2e: ${variant}`));
  if (!result.ok) console.log(`::error title=Desktop e2e ${variant}::${result.stage?.label ?? 'run the scenario'}${result.step ? ` at "${result.step}"` : ''}: ${result.reason}`);
  return 0;
}

function summary({ results, matrixResult }: { results: string; matrixResult?: string }): number {
  const found: VariantResult[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === 'result.json') found.push(JSON.parse(readFileSync(path, 'utf8')) as VariantResult);
    }
  };
  if (existsSync(results)) walk(results);
  const { ok, markdown, failures } = renderSummary(found, Object.keys(VARIANTS), matrixResult);
  writeSummary(markdown);
  if (!ok) console.log(`::error title=Desktop e2e matrix::${failures.join('; ')}`);
  return ok ? 0 : 1;
}

async function inputs({ variant }: { variant: string }): Promise<number> {
  const { build } = variantOf(variant);
  const problems: string[] = [];
  // The runtime comes from the pinned archives, never from a checkout a developer's shell points at
  for (const name of ['TENDRIL_SANDBOX_ROOT', 'TENDRIL_SANDBOX_WASM_DIR']) if (process.env[name]) problems.push(`${name} is set (${process.env[name]}): CI runs the pinned archives`);
  const { chromium } = await import('@playwright/test');
  if (!existsSync(chromium.executablePath())) problems.push(`Playwright's Chromium is not installed (${chromium.executablePath()})`);
  if (build) {
    const { staleDist } = (await import(pathToFileURL(join(ROOT, 'scripts/test/browser/dist-provenance.ts')).href)) as { staleDist: (root: string) => string | null };
    const stale = staleDist(ROOT);
    if (stale) problems.push(`dist is not built from this checkout: ${stale}`);
    // The OS packages are the pinned archives installed in node_modules, never a sibling chronolog-os checkout
    const { resolveWasmOsDir } = (await import(pathToFileURL(join(ROOT, 'tools/cli/lib/wasm-os-runtime.ts')).href)) as { resolveWasmOsDir: () => string };
    try {
      const wasmOs = resolveWasmOsDir();
      if (relative(join(ROOT, 'node_modules'), wasmOs).startsWith('..')) problems.push(`@chronolog/wasm-os resolves to ${wasmOs}, not to the pinned archive in node_modules`);
    } catch (error) {
      problems.push(`@chronolog/wasm-os is not installed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The Desktop's external app bundles (Chess, NetHack, puzzles) the e2e host seeds: declared by the build, present and verified
    const { declaredDesktopAssets } = (await import(pathToFileURL(join(ROOT, 'scripts/publish-runtime.ts')).href)) as { declaredDesktopAssets: () => Promise<unknown[]> };
    try {
      const assets = await declaredDesktopAssets();
      if (assets.length === 0) problems.push('the built kit declares no external Desktop assets, so Chess and NetHack would not open');
      else console.log(`Desktop assets: ${assets.length} declared, each matching its digest`);
    } catch (error) {
      problems.push(`Desktop assets: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (problems.length) {
    for (const problem of problems) console.log(`::error title=Desktop e2e inputs::${problem}`);
    return 1;
  }
  console.log(`Desktop e2e inputs for ${variant}: present`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const options: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag !== undefined && value !== undefined) {
      options[flag.replace(/^--/u, '').replace(/-(\w)/gu, (_, c: string) => c.toUpperCase())] = value;
    }
  }
  if (options.out) options.out = resolve(options.out);
  if (options.results) options.results = resolve(options.results);
  const commands: Record<string, () => Promise<number>> = {
    inputs: () => inputs({ variant: options.variant ?? '' }),
    run: () => run({ variant: options.variant ?? '', out: options.out ?? '' }),
    report: () => report({ variant: options.variant ?? '', out: options.out ?? '' }),
    summary: async () => summary({ results: options.results ?? '', matrixResult: options.matrixResult }),
  };
  const handler = command ? commands[command] : undefined;
  if (!handler) throw new Error('Usage: desktop-e2e-ci.ts inputs|run|report|summary …');
  return handler();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, (error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; });
}
