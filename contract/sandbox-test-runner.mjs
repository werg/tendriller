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

import { execOsCmd, execOsSandbox, runSandboxPageBuild, shellQuote, toVfsPath } from './sandbox-tools.mjs';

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

/** Rewrite `node:test` and `node:assert(/strict)` imports to the in-branch QuickJS shim paths. */
export function rewriteNodeTestImports(source, shimDir = '/mnt/tmp/__cl_test_shim') {
  return String(source ?? '')
    .replace(/(['"])node:test\1/gu, `'${shimDir}/test.mjs'`)
    .replace(/(['"])node:assert(?:\/strict)?\1/gu, `'${shimDir}/assert.mjs'`);
}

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
  const results = [];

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
      }, { prepareEntries: prepareEntries ?? (async entries => ({ files: {}, assets: {}, treeRoot: null, entries })) });
      results.push({
        lane: 'typecheck',
        ok: Boolean(lintBuild?.ok),
        ms: lintBuild?.buildMs ?? 0,
        diagnostics: lintBuild?.lint?.diagnostics ?? [],
        error: lintBuild?.ok ? null : (lintBuild?.stderr || lintBuild?.rejectionCode || 'Typecheck/lint failed'),
      });
    }
  }

  // 2. JS/MJS `node:test` + `node:assert/strict` suite inside QuickJS Wasm
  if (kind === 'js' || (kind === 'auto' && Array.isArray(testFiles) && testFiles.some(f => /\.(?:mjs|js)$/iu.test(f.path ?? f)))) {
    const jsTargets = (testFiles ?? []).filter(f => /\.(?:mjs|js)$/iu.test(typeof f === 'string' ? f : f?.path));
    if (jsTargets.length > 0 && (typeof session.branch === 'function' || typeof session.submit === 'function')) {
      const resolvedDomain = domain
        ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain
        ?? session?.genesis?.domains?.[0]?.domain;
      const ownsBranch = typeof session.branch === 'function';
      const branch = ownsBranch ? await session.branch({ domain: resolvedDomain }) : session;
      try {
        const shimVfsDir = '/tmp/__cl_test_shim';
        const shimOsDir = `/mnt${shimVfsDir}`;
        const updates = [
          { topic: drive, command: 'mkdir', input: { command: 'mkdir', arguments: { path: shimVfsDir, parents: true } } },
          { topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/assert.mjs`, text: NODE_ASSERT_SHIM_SOURCE } } },
          { topic: drive, command: 'writeFile', input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/test.mjs`, text: NODE_TEST_SHIM_SOURCE } } },
        ];
        const runnerImports = [];
        let idx = 0;
        for (const item of jsTargets) {
          const text = typeof item === 'object' && typeof item.text === 'string' ? item.text : null;
          const relName = `case_${idx++}.mjs`;
          if (text !== null) {
            updates.push({
              topic: drive,
              command: 'writeFile',
              input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/${relName}`, text: rewriteNodeTestImports(text, shimOsDir) } },
            });
            runnerImports.push(`await import('${shimOsDir}/${relName}');`);
          }
        }
        const runnerCode = `${runnerImports.join('\n')}\nimport { __runAllTests } from '${shimOsDir}/test.mjs';\nawait __runAllTests();\n`;
        updates.push({
          topic: drive,
          command: 'writeFile',
          input: { command: 'writeFile', arguments: { path: `${shimVfsDir}/run.mjs`, text: runnerCode } },
        });
        await branch.submit({ operationId: `test.stage.${globalThis.crypto.randomUUID()}`, updates });
        const t0 = Date.now();
        const run = await execOsCmd(branch, {
          topic: topic ?? 'os/dev',
          domain: resolvedDomain,
          drive,
          cmd: `js ${shellQuote(`${shimOsDir}/run.mjs`)}`,
          isBranch: true,
          applyDrive: false,
        });
        const stdout = run.result?.stdout ?? '';
        const stderr = run.result?.stderr ?? '';
        const exitCode = run.result?.exitCode ?? 1;
        const parsed = parseStructuredTestJson(stdout);
        results.push({
          lane: 'js',
          ok: Boolean(run.accepted && exitCode === 0 && (parsed ? parsed.failed === 0 : true)),
          ms: Date.now() - t0,
          passed: parsed?.passed ?? (exitCode === 0 ? jsTargets.length : 0),
          failed: parsed?.failed ?? (exitCode === 0 ? 0 : 1),
          cases: parsed?.cases ?? [],
          stderr,
        });
      } finally {
        if (ownsBranch) await branch.close?.();
      }
    }
  }

  // 3. Python (`pytest` / `unittest`) lane
  if (kind === 'python') {
    const t0 = Date.now();
    const run = await execOsSandbox(session, {
      topic,
      domain,
      cmd: `python3 -m unittest discover -s ${shellQuote(cleanDir)} -p 'test_*.py'`,
      ephemeral: preview ? 'always' : 'auto',
    });
    results.push({
      lane: 'python',
      ok: Boolean(run.ok && run.exitCode === 0),
      ms: Date.now() - t0,
      exitCode: run.exitCode ?? 1,
      stdout: String(run.stdout ?? '').slice(0, 2000),
      stderr: String(run.stderr ?? '').slice(0, 2000),
    });
  }

  // 4. C / Wasm (`wcc` + `wasm-tools validate` / `make test`) lane
  if (kind === 'c') {
    const t0 = Date.now();
    const cFiles = (testFiles ?? []).map(f => (typeof f === 'string' ? f : f?.path)).filter(p => /\.c$/iu.test(String(p)));
    const cmd = cFiles.length > 0
      ? cFiles.map((f, i) => `wcc -o /mnt/tmp/test_${i}.wasm ${shellQuote(f)} && wasm-tools validate /mnt/tmp/test_${i}.wasm`).join(' && ')
      : `cd ${shellQuote(cleanDir)} && make test`;
    const run = await execOsSandbox(session, {
      topic,
      domain,
      cmd,
      ephemeral: preview ? 'always' : 'auto',
    });
    results.push({
      lane: 'c',
      ok: Boolean(run.ok && run.exitCode === 0),
      ms: Date.now() - t0,
      exitCode: run.exitCode ?? 1,
      stdout: String(run.stdout ?? '').slice(0, 2000),
      stderr: String(run.stderr ?? '').slice(0, 2000),
    });
  }

  const allOk = results.length > 0 ? results.every(r => r.ok) : true;
  const passed = results.reduce((sum, r) => sum + (r.passed ?? (r.ok ? 1 : 0)), 0);
  const failed = results.reduce((sum, r) => sum + (r.failed ?? (r.ok ? 0 : 1)), 0);

  return {
    format: TEST_RECEIPT_FORMAT,
    ok: allOk,
    pageDir: cleanDir,
    kind,
    passed,
    failed,
    total: passed + failed,
    elapsedMs: Date.now() - started,
    lanes: results,
  };
}
