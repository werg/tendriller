// How the Desktop submits what runs a process in a private window, and the step a process is due.
import { preparedProcessWrites } from '@tendriller/core/process-writes';
import { procFailureReason } from './friendly-failures.mjs';

/** @typedef {import('./page.mjs').DesktopBranch} DesktopBranch */
/** @typedef {Parameters<DesktopBranch['submit']>[0]} BranchSubmission */
/** The next step of a process, fenced to the one it resumes (`processWake`). @typedef {Readonly<Record<string, unknown>>} WakeArguments */

export const stepUpdate = (/** @type {string} */ topic, /** @type {WakeArguments} */ args) => ({ topic, command: 'step', input: { command: 'step', arguments: args } });

/**
 * Submit to the private workspace, with the files its programs write in the same operation.
 * `prepared`: a planner simulated the updates and applies those files already.
 * @param {Pick<DesktopBranch, 'submit' | 'simulate'>} branch
 * @param {NonNullable<BranchSubmission['updates']>} updates
 * @param {{ authorTimeMs?: number, signal?: AbortSignal, prepared?: boolean }} [options]
 */
export async function submitPrivate(branch, updates, { authorTimeMs, signal, prepared = false } = {}) {
  const submission = { updates, ...(authorTimeMs !== undefined ? { authorTimeMs } : {}), ...(signal ? { signal } : {}) };
  const result = await branch.submit(prepared ? submission : await preparedProcessWrites(submission, branch));
  if (!result.accepted) throw Object.assign(new Error(procFailureReason(result.outcomes)), { outcome: 'rejected' });
  return result;
}
