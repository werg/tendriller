// How the Desktop submits what runs a process in a private window, and the step a process is due.
import { procFailureReason } from './friendly-failures.ts';
import type { DesktopBranch } from './page.ts';

export type { DesktopBranch };
export type BranchSubmission = Parameters<DesktopBranch['submit']>[0];
/** The next step of a process, fenced to the one it resumes (`processWake`). */
export type WakeArguments = Readonly<Record<string, unknown>>;

/** Ends a process, in the tree it is in. */
export const stopUpdate = (topic: string, pid: string) => ({ topic, command: 'signal', input: { command: 'signal', arguments: { pid, signal: 'SIGKILL' } } });

export const stepUpdate = (topic: string, args: WakeArguments) => ({ topic, command: 'step', input: { command: 'step', arguments: args } });

/** Submit to the private workspace. */
export async function submitPrivate(
  branch: Pick<DesktopBranch, 'submit'>,
  updates: NonNullable<BranchSubmission['updates']>,
  { signal }: { signal?: AbortSignal } = {},
) {
  const result = await branch.submit({ updates, ...(signal ? { signal } : {}) });
  if (!result.accepted) throw Object.assign(new Error(procFailureReason(result.outcomes)), { outcome: 'rejected' });
  return result;
}
