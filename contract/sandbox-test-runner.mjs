// SPDX-License-Identifier: MIT
/**
 * Real In-Log Test & Typecheck Runner (`tendriller/test-receipt/v1`).
 *
 * Portable across browsers, Workers, and Node (zero `@chronolog/*` or `node:*` imports).
 * Runs deterministic JS (`node:test` + `node:assert/strict` QuickJS ESM shim), TypeScript/JSX
 * Oxc lint & type-strip checks (`tendril-build --lint`), Python (`pytest` / `unittest`), and
 * C/Wasm (`wcc` + `wasm-tools validate` / `make test`) inside an O(1) ephemeral Chronolog branch,
 * emitting a canonical `testReceipt` suitable for CI gates and SLSA build provenance.
 */

import { execOsCmd, execOsSandbox, findOsTopic, isChronologVirtualPath, readVfsTextAndStat, refusalReason, runSandboxPageBuild, shellQuote, toVfsPath } from './sandbox-tools.mjs';

/** @import { PrepareEntries, SandboxBranch, SandboxSession, SandboxUpdate } from './sandbox-tools-types.mjs' */
/** @typedef {{ path: string, text?: string }} SandboxTestFile a test file; without `text`, the one the page holds at `path` (relative to `pageDir`) */
/** @typedef {{ name: string, ok: boolean, ms: number, error?: string }} SandboxTestCase */
/**
 * One lane of a suite.
 * @typedef {object} SandboxTestLane
 * @property {'typecheck' | 'js' | 'python' | 'c' | 'files'} lane `files`: test files no lane runs
 * @property {boolean} ok
 * @property {number} ms
 * @property {Record<string, unknown>[]} [diagnostics]
 * @property {string | null} [error]
 * @property {string} [reason] why the lane failed without a failing test: `no_tests_run`, `test_file_unreadable`, `test_file_unsupported`, or the code of the refusal
 * @property {number} [passed]
 * @property {number} [failed]
 * @property {SandboxTestCase[]} [cases]
 * @property {number} [exitCode]
 * @property {string} [stdout]
 * @property {string} [stderr]
 */
/** @typedef {Awaited<ReturnType<typeof runSandboxTestSuite>>} SandboxTestReceipt */

/** For a build that is only checked: nothing is hashed or published. @type {PrepareEntries} */
export const prepareNothing = () => ({ files: [], assets: [], treeRoot: null, tree: { bytes: new Uint8Array(), links: [] }, blobs: [] });

export const TEST_RECEIPT_FORMAT = 'tendriller/test-receipt/v1';

/** Minimal, zero-dependency `node:assert/strict` compatible ESM shim for Chronolog OS QuickJS. */
export const NODE_ASSERT_SHIM_SOURCE = `
function deepEq(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEq(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || !deepEq(a[ka[i]], b[kb[i]])) return false;
  }
  return true;
}
function fail(msg) { throw new Error(msg || 'AssertionError'); }
export function ok(v, msg) { if (!v) fail(msg || ('Expected truthy, got ' + String(v))); }
export function equal(a, b, msg) { if (!Object.is(a, b)) fail(msg || ('Expected ' + JSON.stringify(a) + ' === ' + JSON.stringify(b))); }
export const strictEqual = equal;
export function notEqual(a, b, msg) { if (Object.is(a, b)) fail(msg || ('Expected ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b))); }
export const notStrictEqual = notEqual;
export function deepEqual(a, b, msg) { if (!deepEq(a, b)) fail(msg || ('Expected deepEqual: ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b))); }
export const deepStrictEqual = deepEqual;
export function match(s, re, msg) { if (!re.test(String(s))) fail(msg || ('Expected ' + JSON.stringify(s) + ' to match ' + String(re))); }
export function doesNotMatch(s, re, msg) { if (re.test(String(s))) fail(msg || ('Expected ' + JSON.stringify(s) + ' not to match ' + String(re))); }
export function throws(fn, pat, msg) {
  try { fn(); } catch (err) {
    if (pat instanceof RegExp && !pat.test(String(err?.message ?? err))) fail(msg || ('Error did not match ' + String(pat)));
    return;
  }
  fail(msg || 'Expected function to throw');
}
export async function rejects(p, pat, msg) {
  try { await (typeof p === 'function' ? p() : p); } catch (err) {
    if (pat instanceof RegExp && !pat.test(String(err?.message ?? err))) fail(msg || ('Rejection did not match ' + String(pat)));
    return;
  }
  fail(msg || 'Expected promise to reject');
}
const assert = Object.assign(ok, { ok, equal, strictEqual, notEqual, notStrictEqual, deepEqual, deepStrictEqual, match, doesNotMatch, throws, rejects, fail });
export default assert;
`;

/** Minimal, zero-dependency `node:test` compatible ESM shim emitting structured JSON results. */
export const NODE_TEST_SHIM_SOURCE = `
const queue = [];
export function test(name, fn) { queue.push({ name: String(name), fn }); }
export const it = test;
export function describe(suite, fn) {
  const prevLen = queue.length;
  fn();
  for (let i = prevLen; i < queue.length; i++) queue[i].name = suite + ' > ' + queue[i].name;
}
export async function __runAllTests() {
  const cases = [];
  let passed = 0, failed = 0;
  for (const item of queue) {
    const t0 = Date.now();
    try {
      await item.fn();
      passed++;
      cases.push({ name: item.name, ok: true, ms: Date.now() - t0 });
    } catch (err) {
      failed++;
      cases.push({ name: item.name, ok: false, ms: Date.now() - t0, error: String(err?.message ?? err) });
    }
  }
  console.log('__CHRONOLOG_TEST_JSON__' + JSON.stringify({ passed, failed, total: cases.length, cases }));
  if (failed > 0) throw new Error('TEST_SUITE_FAILED:' + failed);
}
export default test;
`;

export const NO_TESTS_RUN = 'no_tests_run';

/** Rewrite `node:test` and `node:assert(/strict)` imports to the in-branch QuickJS shim paths. @param {string} source @param {string} [shimDir] */
export function rewriteNodeTestImports(source, shimDir = '/mnt/tmp/__cl_test_shim') {
  return String(source ?? '')
    .replace(/(['"])node:test\1/gu, `'${shimDir}/test.mjs'`)
    .replace(/(['"])node:assert(?:\/strict)?\1/gu, `'${shimDir}/assert.mjs'`);
}

/** Point a module's relative imports at the folder it came from, for a copy that runs elsewhere. @param {string} source @param {string} dir */
function rebaseRelativeImports(source, dir) {
  return source.replace(/(\b(?:from|import)\s*\(?\s*)(['"])(\.\.?\/[^'"\n]*)\2/gu, (_all, lead, quote, rel) => {
    const parts = dir.split('/').filter(Boolean);
    for (const part of rel.split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    return `${lead}${quote}/${parts.join('/')}${quote}`;
  });
}

/** How many tests the `python3 -m unittest` runs of one command ran; skipped ones did not run. @param {string} stderr */
function unittestCount(stderr) {
  const sum = (/** @type {RegExp} */ pattern) => [...stderr.matchAll(pattern)].reduce((total, [, count]) => total + Number(count), 0);
  return sum(/^Ran (\d+) tests?\b/gmu) - sum(/^OK \(.*?\bskipped=(\d+)/gmu);
}

/** The lane that runs a test file, by its extension. @param {string} path @returns {'js' | 'python' | 'c' | null} */
function laneOf(path) {
  if (/\.(?:mjs|js)$/iu.test(path)) return 'js';
  if (/\.py$/iu.test(path)) return 'python';
  return /\.c$/iu.test(path) ? 'c' : null;
}

/** Run the given test files with unittest: those below `pageDir` from there, as `discover` does, any other from its own folder. @param {readonly string[]} paths @param {string} pageDir */
function unittestCommand(paths, pageDir) {
  /** Folder to the files run from it. @type {Map<string, string[]>} */
  const byDir = new Map();
  for (const path of paths) {
    const dir = path.startsWith(`${pageDir}/`) ? pageDir : path.slice(0, path.lastIndexOf('/')) || '/';
    const names = byDir.get(dir) ?? [];
    names.push(path.slice(dir === '/' ? 1 : dir.length + 1));
    byDir.set(dir, names);
  }
  return [...byDir].map(([dir, names]) => `cd ${shellQuote(dir)} && python3 -m unittest ${names.map(shellQuote).join(' ')}`).join(' && ');
}

/** @param {string} stdout @returns {{ passed: number, failed: number, total: number, cases: SandboxTestCase[] } | null} */
function parseStructuredTestJson(stdout) {
  const marker = '__CHRONOLOG_TEST_JSON__';
  const lines = String(stdout ?? '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = lines[i].indexOf(marker);
    if (idx >= 0) {
      try { return JSON.parse(lines[i].slice(idx + marker.length)); } catch {}
    }
  }
  return null;
}

/**
 * Execute an in-log test & typecheck suite inside Chronolog OS (`preview: true` runs on an
 * ephemeral branch with zero log churn) and emit a canonical `tendriller/test-receipt/v1`.
 * `kind: 'auto'` typechecks a page and runs each test file in the lane of its extension; a file
 * no requested lane runs fails the suite.
 * @param {SandboxSession | SandboxBranch} session a branch runs previews only
 * @param {{ topic?: string | null, domain?: string | null, drive?: string, pageDir?: string, kind?: string, testFiles?: readonly (string | SandboxTestFile)[] | null, preview?: boolean }} [options]
 * @param {{ prepareEntries?: PrepareEntries | null }} [hooks]
 */
export async function runSandboxTestSuite(session, {
  topic = undefined,
  domain = null,
  drive = 'vfs',
  pageDir = '/mnt/shared',
  kind = 'auto',
  testFiles = null,
  preview = true,
} = {}, { prepareEntries = null } = {}) {
  const started = Date.now();
  const cleanDir = String(pageDir || '/mnt/shared').replace(/\/+$/u, '');
  /** @type {SandboxTestLane[]} */
  const results = [];
  const testPath = (/** @type {string | SandboxTestFile} */ file) => String(typeof file === 'string' ? file : file?.path);
  const inlineText = (/** @type {string | SandboxTestFile} */ file) => (typeof file === 'object' && typeof file.text === 'string' ? file.text : null);
  /** Where the OS finds a test file. @param {string | SandboxTestFile} file */
  const guestPath = file => {
    const path = testPath(file), full = path.startsWith('/') ? path : `${cleanDir}/${path}`;
    return inlineText(file) === null && isChronologVirtualPath(full) ? full : `/mnt${toVfsPath(full)}`;
  };
  const filesOf = (/** @type {'js' | 'python' | 'c'} */ lane) => (testFiles ?? []).filter(file => laneOf(testPath(file)) === lane);
  const runs = (/** @type {'js' | 'python' | 'c'} */ lane) => kind === lane || (kind === 'auto' && filesOf(lane).length > 0);

  /**
   * Run a lane's command. Files given as text are written to a branch first, where the command then runs.
   * @param {string} cmd @param {readonly (string | SandboxTestFile)[]} files
   * @returns {Promise<{ accepted: boolean, rejectionCode: string | null, exitCode: number, stdout: string, stderr: string }>}
   */
  const runCommand = async (cmd, files) => {
    const inline = files.filter(file => inlineText(file) !== null);
    if (inline.length === 0) return execOsSandbox(session, { topic, domain, cmd, ephemeral: preview ? 'always' : 'auto' });
    const { branch, osTopic, resolvedDomain, close } = await openBranch();
    try {
      const staged = await branch.submit({ operationId: `test.stage.${globalThis.crypto.randomUUID()}`, updates: inline.map(file => ({
        topic: drive, command: 'writeFile',
        input: { command: 'writeFile', arguments: { path: toVfsPath(guestPath(file)), text: inlineText(file), parents: true } },
      })) });
      const run = staged?.accepted
        ? await execOsCmd(branch, { topic: osTopic, domain: resolvedDomain, drive, cmd, isBranch: true, applyDrive: false })
        : { accepted: false, rejectionCode: refusalReason(staged?.outcomes) ?? 'refused', result: null };
      return { accepted: Boolean(run.accepted), rejectionCode: run.rejectionCode ?? null, exitCode: run.result?.exitCode ?? 1,
        stdout: run.result?.stdout ?? '', stderr: run.result?.stderr ?? '' };
    } finally { await close(); }
  };
  /** The branch a lane stages its files on; a session that is a branch already is used as it is. */
  const openBranch = async () => {
    const resolvedDomain = domain
      ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain
      ?? session?.genesis?.domains?.[0]?.domain;
    const osTopic = topic ?? await findOsTopic(session) ?? 'os/dev';
    if (!('branch' in session)) return { branch: /** @type {SandboxBranch} */ (session), osTopic, resolvedDomain, close: async () => {} };
    const branch = await session.branch({ domain: resolvedDomain });
    return { branch, osTopic, resolvedDomain, close: async () => { await branch.close?.(); } };
  };

  const unsupported = kind === 'typecheck' ? [] : (testFiles ?? []).map(testPath).filter(path => { const lane = laneOf(path); return lane === null || !runs(lane); });
  if (unsupported.length > 0) {
    results.push({ lane: 'files', ok: false, ms: 0, reason: 'test_file_unsupported', error: `No ${kind === 'auto' ? '' : `${kind} `}test lane runs ${unsupported.join(', ')}.` });
  }

  // 1. TypeScript/JSX/ESM syntax + reducer determinism lint via `tendril-build`
  if (kind === 'typecheck' || kind === 'auto') {
    const hasTendrilJson = await session.query(drive, {
      query: 'stat',
      arguments: { path: toVfsPath(`${cleanDir}/tendril.json`) },
    }).catch(() => null);
    if (hasTendrilJson || kind === 'typecheck') {
      const lintBuild = await runSandboxPageBuild(session, {
        topic,
        domain,
        drive,
        pageDir: cleanDir,
        preview: true,
        lint: true,
        lintOnly: !hasTendrilJson,
        minify: false,
      }, { prepareEntries: prepareEntries ?? prepareNothing });
      const unchecked = lintBuild?.ok && lintBuild.stage === 'lint' && lintBuild.lint?.skipped !== undefined;
      results.push({
        lane: 'typecheck',
        ok: Boolean(lintBuild?.ok) && !unchecked,
        ms: lintBuild?.buildMs ?? 0,
        diagnostics: lintBuild?.lint?.diagnostics ?? [],
        error: unchecked ? `Nothing to check in ${cleanDir}: it has no tendril.json and no domain.mjs.`
          : lintBuild?.ok ? null : (lintBuild?.stderr || lintBuild?.rejectionCode || 'Typecheck/lint failed'),
        ...(unchecked ? { reason: NO_TESTS_RUN } : {}),
      });
    }
  }

  // 2. JS/MJS `node:test` + `node:assert/strict` suite inside QuickJS Wasm
  if (runs('js')) {
    const jsTargets = filesOf('js');
    if (jsTargets.length === 0) {
      results.push({ lane: 'js', ok: false, ms: 0, passed: 0, failed: 0, cases: [], reason: NO_TESTS_RUN, error: 'No .mjs or .js test file was given (testFiles).' });
    } else {
      const { branch, osTopic, resolvedDomain, close } = await openBranch();
      const t0 = Date.now();
      const refuseLane = (/** @type {string} */ reason, /** @type {string} */ error) => {
        results.push({ lane: 'js', ok: false, ms: Date.now() - t0, passed: 0, failed: 1, cases: [], reason, error });
      };
      /** A test file the page holds, with its relative imports still naming the files beside it. @param {string} path */
      const readTestFile = async path => {
        const osPath = path.startsWith('/') ? path : `${cleanDir}/${path}`;
        if (isChronologVirtualPath(osPath)) {
          const read = await execOsCmd(branch, { topic: osTopic, domain: resolvedDomain, drive, cmd: `cat ${shellQuote(osPath)}`, isBranch: true, applyDrive: false });
          const text = read.accepted && read.result?.exitCode === 0 ? read.result.stdout ?? '' : null;
          return text === null ? null : rebaseRelativeImports(text, osPath.slice(0, osPath.lastIndexOf('/')));
        }
        const vfsPath = toVfsPath(osPath);
        const { text } = await readVfsTextAndStat(branch, drive, vfsPath);
        return text === null ? null : rebaseRelativeImports(text, `/mnt${vfsPath.slice(0, vfsPath.lastIndexOf('/'))}`);
      };
      const runLane = async () => {
        const shimVfsDir = '/tmp/__cl_test_shim';
        const shimOsDir = `/mnt${shimVfsDir}`;
        /** @type {SandboxUpdate[]} */
        const updates = [
          { topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: shimVfsDir, parents: true } } },
          { topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/assert.mjs`, text: NODE_ASSERT_SHIM_SOURCE } } },
          { topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/test.mjs`, text: NODE_TEST_SHIM_SOURCE } } },
        ];
        const runnerImports = [];
        let idx = 0;
        for (const item of jsTargets) {
          const text = inlineText(item) ?? await readTestFile(testPath(item));
          if (text === null) return refuseLane('test_file_unreadable', `The test file ${testPath(item)} could not be read.`);
          const relName = `case_${idx++}.mjs`;
          updates.push({
            topic: drive,
            command: 'writeFile',
            input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/${relName}`, text: rewriteNodeTestImports(text, shimOsDir) } },
          });
          runnerImports.push(`await import('${shimOsDir}/${relName}');`);
        }
        const runnerCode = `${runnerImports.join('\n')}\nimport { __runAllTests } from '${shimOsDir}/test.mjs';\nawait __runAllTests();\n`;
        updates.push({
          topic: drive,
          command: 'writeFile',
          input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/run.mjs`, text: runnerCode } },
        });
        const staged = await branch.submit({ operationId: `test.stage.${globalThis.crypto.randomUUID()}`, updates });
        if (!staged?.accepted) {
          const reason = refusalReason(staged?.outcomes) ?? 'refused';
          return refuseLane(reason, `The test files could not be written to the page drive (${reason}).`);
        }
        const run = await execOsCmd(branch, {
          topic: osTopic,
          domain: resolvedDomain,
          drive,
          cmd: `js ${shellQuote(`${shimOsDir}/run.mjs`)}`,
          isBranch: true,
          applyDrive: false,
        });
        if (!run.accepted) return refuseLane(run.rejectionCode ?? 'refused', `The tests could not run (${run.rejectionCode ?? 'refused'}).`);
        const stdout = run.result?.stdout ?? '';
        const stderr = run.result?.stderr ?? '';
        const exitCode = run.result?.exitCode ?? 1;
        const parsed = parseStructuredTestJson(stdout);
        // The runner always reports its count: a clean exit without one never reached the tests
        const noneRan = exitCode === 0 && !parsed?.total;
        results.push({
          lane: 'js',
          ok: Boolean(exitCode === 0 && parsed?.failed === 0 && !noneRan),
          ms: Date.now() - t0,
          passed: parsed?.passed ?? 0,
          failed: parsed?.failed ?? (exitCode === 0 ? 0 : 1),
          cases: parsed?.cases ?? [],
          stderr,
          ...(noneRan ? { reason: NO_TESTS_RUN, error: 'The test files registered no test.' } : {}),
        });
      };
      try {
        await runLane();
      } finally {
        await close();
      }
    }
  }

  // 3. Python (`pytest` / `unittest`) lane
  if (runs('python')) {
    const t0 = Date.now();
    const pyFiles = filesOf('python');
    const run = await runCommand(pyFiles.length > 0 ? unittestCommand(pyFiles.map(guestPath), cleanDir)
      : `python3 -m unittest discover -s ${shellQuote(cleanDir)} -p 'test_*.py'`, pyFiles);
    const refused = !run.accepted ? run.rejectionCode ?? 'refused' : null;
    // Newer Pythons exit 5 when nothing was found, older ones 0
    const noneRan = refused === null && (run.exitCode === 0 || run.exitCode === 5) && unittestCount(String(run.stderr ?? '')) === 0;
    results.push({
      lane: 'python',
      ok: run.accepted && run.exitCode === 0 && !noneRan,
      ms: Date.now() - t0,
      exitCode: run.exitCode ?? 1,
      stdout: String(run.stdout ?? '').slice(0, 2000),
      stderr: String(run.stderr ?? '').slice(0, 2000),
      ...(noneRan ? { reason: NO_TESTS_RUN, error: pyFiles.length > 0 ? 'The test files hold no test.' : `unittest ran no test_*.py test in ${cleanDir}.` } : {}),
      ...(refused !== null ? { reason: refused, error: `The tests could not run (${refused}).` } : {}),
    });
  }

  // 4. C / Wasm (`wcc` + `wasm-tools validate` / `make test`) lane
  if (runs('c')) {
    const t0 = Date.now();
    const cFiles = filesOf('c');
    const cmd = cFiles.length > 0
      ? cFiles.map((file, i) => `wcc -o /mnt/tmp/test_${i}.wasm ${shellQuote(guestPath(file))} && wasm-tools validate /mnt/tmp/test_${i}.wasm`).join(' && ')
      : `cd ${shellQuote(cleanDir)} && make test`;
    const run = await runCommand(cmd, cFiles);
    const refused = !run.accepted ? run.rejectionCode ?? 'refused' : null;
    const noneRan = refused === null && cFiles.length === 0 && run.exitCode === 0
      && /Nothing to be done for|is up to date/u.test(String(run.stdout ?? ''));
    results.push({
      lane: 'c',
      ok: run.accepted && run.exitCode === 0 && !noneRan,
      ms: Date.now() - t0,
      exitCode: run.exitCode ?? 1,
      stdout: String(run.stdout ?? '').slice(0, 2000),
      stderr: String(run.stderr ?? '').slice(0, 2000),
      ...(noneRan ? { reason: NO_TESTS_RUN, error: '`make test` had nothing to do.' } : {}),
      ...(refused !== null ? { reason: refused, error: `The tests could not run (${refused}).` } : {}),
    });
  }

  const passed = results.reduce((sum, r) => sum + (r.passed ?? (r.ok ? 1 : 0)), 0);
  const failed = results.reduce((sum, r) => sum + (r.failed ?? (r.ok || r.reason === NO_TESTS_RUN ? 0 : 1)), 0);
  const allOk = results.length > 0 && results.every(r => r.ok);
  // Why it failed when no test did: a suite that ran nothing proves nothing
  const reason = allOk ? null : results.length === 0 ? NO_TESTS_RUN : results.find(r => r.reason)?.reason ?? null;

  return {
    format: TEST_RECEIPT_FORMAT,
    ok: allOk,
    ...(reason !== null ? { reason } : {}),
    pageDir: cleanDir,
    kind,
    passed,
    failed,
    total: passed + failed,
    elapsedMs: Date.now() - started,
    lanes: results,
  };
}
