// SPDX-License-Identifier: MIT
/**
 * Multi-Agent Speculative Machine Forks & Side-by-Side Comparison ("Fork the Entire Machine").
 *
 * Portable across browsers, Workers, CLI, and MCP (zero `@chronolog/*` or `node:*` imports).
 *
 * Lets a human or multiple parallel agents (`@builder-a`, `@builder-b`, `@reviewer`) O(1) CoW-fork
 * the entire running Chronolog Dev Box (VFS + `/src` + `/db` + `os/dev` + `procs`), apply competing
 * edits, run tests/builds in isolated branches in parallel, compare structured diffs & outcomes,
 * and apply the winning candidate back to the main workspace cleanly.
 */

import { execOsSandbox, findOsTopic, refusalReason, runSandboxPageBuild } from './sandbox-tools.mjs';
import { prepareNothing, runSandboxTestSuite } from './sandbox-test-runner.mjs';

/** @import { PrepareEntries, SandboxSession } from './sandbox-tools-types.mjs' */
/** @import { SandboxTestFile } from './sandbox-test-runner.mjs' */
/**
 * One machine to try: edits, then a command, tests and a build.
 * @typedef {object} MachineForkCandidate
 * @property {string} [label]
 * @property {readonly { path: string, text?: string }[]} [edits]
 * @property {string} [cmd]
 * @property {string} [testKind]
 * @property {readonly (string | SandboxTestFile)[] | null} [testFiles]
 * @property {string} [buildPageDir]
 * @property {string} [pageDir]
 * @property {boolean} [lint]
 */
/**
 * How one candidate did; a refused edit ends it at `stage: 'edit'` with its `error`.
 * @typedef {object} MachineForkOutcome
 * @property {string} label
 * @property {boolean} ok
 * @property {'edit'} [stage]
 * @property {string} [error]
 * @property {string[]} editedPaths
 * @property {{ ok: boolean, exitCode: number, stdout: string, stderr: string } | null} [cmd]
 * @property {{ ok: boolean, passed: number, failed: number, total: number, reason?: string } | null} [tests]
 * @property {{ ok: boolean, treeRoot: string | null, buildMs: number } | null} [build]
 * @property {number} elapsedMs
 */

export const MACHINE_FORK_COMPARE_FORMAT = 'tendriller/machine-fork-compare/v1';

/**
 * Run `N` competing speculative machine forks in parallel over O(1) `session.branch()` forks.
 * Each candidate specifies `{ label, edits?: [{ path, text }], cmd?, testKind?, testFiles?, buildPageDir? }`.
 * Returns a ranked side-by-side comparison with per-branch diffs, build/test outcomes, and elapsed ms.
 * @param {SandboxSession} session
 * @param {{ domain?: string | null, topic?: string | null, drive?: string, candidates?: readonly MachineForkCandidate[] }} [options]
 * @param {{ prepareEntries?: PrepareEntries | null }} [hooks]
 * @returns {Promise<{ format: 'tendriller/machine-fork-compare/v1', ok: boolean, winner: string | null, elapsedMs: number, candidates: MachineForkOutcome[] }>}
 */
export async function runSpeculativeMachineForks(session, {
  domain = null,
  topic = undefined,
  drive = 'vfs',
  candidates = [],
} = {}, { prepareEntries = null } = {}) {
  const started = Date.now();
  const targetDomain = domain
    ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain
    ?? session?.genesis?.domains?.[0]?.domain;
  if (typeof session?.branch !== 'function') {
    throw Object.assign(new Error('Speculative machine forks require a session supporting session.branch().'), { code: 'machine_fork_unsupported' });
  }
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { format: MACHINE_FORK_COMPARE_FORMAT, ok: true, elapsedMs: 0, candidates: [], winner: null };
  }

  // Found here: a branch does not name its page's topics
  const osTopic = topic ?? await findOsTopic(session);

  /** @param {MachineForkCandidate} cand @param {number} idx @returns {Promise<MachineForkOutcome>} */
  const evaluate = async (cand, idx) => {
    const label = String(cand?.label || `fork-${idx + 1}`);
    const t0 = Date.now();
    const branch = await session.branch({ domain: targetDomain });
    try {
      /** @type {NonNullable<MachineForkCandidate['edits']>} */
      const edits = Array.isArray(cand?.edits) ? cand.edits : [];
      if (edits.length > 0) {
        const updates = edits.map(e => ({
          topic: drive,
          command: 'writeFile',
          input: { command: 'writeFile', arguments: { path: e.path, text: String(e.text ?? '') } },
        }));
        const res = await branch.submit({ operationId: `mfork.edit.${idx}.${globalThis.crypto.randomUUID()}`, updates });
        if (!res?.accepted) {
          return {
            label,
            ok: false,
            stage: 'edit',
            error: refusalReason(res?.outcomes) ?? 'edit_refused',
            editedPaths: edits.map(e => e.path),
            elapsedMs: Date.now() - t0,
          };
        }
      }

      let cmdResult = null;
      if (typeof cand?.cmd === 'string' && cand.cmd.trim()) {
        cmdResult = await execOsSandbox(branch, {
          topic: osTopic,
          domain: targetDomain,
          cmd: cand.cmd.trim(),
          ephemeral: 'always',
        });
      }

      let testReceipt = null;
      if (cand?.testKind || (Array.isArray(cand?.testFiles) && cand.testFiles.length > 0)) {
        testReceipt = await runSandboxTestSuite(branch, {
          topic: osTopic,
          domain: targetDomain,
          drive,
          pageDir: cand.pageDir ?? '/mnt/shared',
          kind: cand.testKind ?? 'auto',
          testFiles: cand.testFiles ?? null,
          preview: true,
        }, { prepareEntries });
      }

      let buildResult = null;
      if (cand?.buildPageDir) {
        buildResult = await runSandboxPageBuild(branch, {
          topic: osTopic,
          domain: targetDomain,
          drive,
          pageDir: cand.buildPageDir,
          preview: true,
          lint: cand.lint !== false,
        }, { prepareEntries: prepareEntries ?? prepareNothing });
      }

      const cmdOk = cmdResult ? Boolean(cmdResult.ok && cmdResult.exitCode === 0) : true;
      const testOk = testReceipt ? Boolean(testReceipt.ok) : true;
      const buildOk = buildResult ? Boolean(buildResult.ok) : true;
      const ok = cmdOk && testOk && buildOk;

      return {
        label,
        ok,
        editedPaths: edits.map(e => e.path),
        cmd: cmdResult ? { ok: cmdOk, exitCode: cmdResult.exitCode, stdout: String(cmdResult.stdout ?? '').slice(0, 1000), stderr: String(cmdResult.stderr ?? '').slice(0, 1000) } : null,
        tests: testReceipt ? { ok: testOk, passed: testReceipt.passed, failed: testReceipt.failed, total: testReceipt.total, ...(testReceipt.reason ? { reason: testReceipt.reason } : {}) } : null,
        build: buildResult ? { ok: buildOk, treeRoot: buildResult.treeRoot ?? null, buildMs: buildResult.buildMs } : null,
        elapsedMs: Date.now() - t0,
      };
    } finally {
      await branch.close?.();
    }
  };
  const evaluated = await Promise.all(candidates.map(evaluate));

  // Pick the first fully-passing candidate with highest passed test count (breaking ties by fastest ms).
  const passing = evaluated.filter(c => c.ok);
  passing.sort((a, b) => ((b.tests?.passed ?? 0) - (a.tests?.passed ?? 0)) || (a.elapsedMs - b.elapsedMs));
  const winner = passing[0]?.label ?? null;

  return {
    format: MACHINE_FORK_COMPARE_FORMAT,
    ok: passing.length > 0,
    winner,
    elapsedMs: Date.now() - started,
    candidates: evaluated,
  };
}
