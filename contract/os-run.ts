// Runs of a page's OS (`os/<name>`) that install packages, as `pkg add` in a terminal does. The log names no
// package that nobody can get, so the write of such a run brings them. Which ones nobody knows before it ran:
// a run whose write lacks some changes nothing and answers their refs (`brings`), and is written again with
// them (@chronolog/wasm-os, run-write.ts). Everything here that runs a command goes through `bringPackages`.
import type { RunRecord } from '@chronolog/wasm-os/shapes';
import type { LogSubmission } from '@chronolog/peer-session/log-service';
import type { SandboxCommandResult, SandboxReader, SandboxUpdate } from './sandbox-tools-types.d.mts';

/** A run as a write: its first update is the run's. */
export interface RunWrite {
  readonly updates: readonly SandboxUpdate[];
  readonly operationId?: string;
  /** The packages it brings, by hash. */
  readonly content?: readonly string[];
}
type Outcome = { readonly result?: unknown; readonly applies?: readonly unknown[] } | null | undefined;

/** The packages a run would install and its write lacks. */
const lacks = (record: unknown): readonly string[] => (record as Partial<RunRecord> | null | undefined)?.brings ?? [];

/** Whether an accepted run changed anything that others see: it wrote, installed or removed something, or ran as root. */
export const runChanges = (outcome: Outcome): boolean => {
  const record = outcome?.result as Partial<RunRecord> | null | undefined;
  return (outcome?.applies?.length ?? 0) > 0 || record?.packages !== undefined || typeof record?.sudo === 'string';
};

/**
 * Run `write` by `attempt`, and again with the packages it installs until none is lacking. `record` reads the
 * run's record from an answer. The write that the answer is of comes back too: it has an operation ID of its own
 * once it brings something. `prepare: false` is for a trial or a branch, where nothing is installed yet.
 */
export async function bringPackages<W extends RunWrite, R>(
  app: Pick<SandboxReader, 'query'>,
  write: W,
  attempt: (write: W) => Promise<R>,
  record: (answer: R) => unknown,
  { prepare = true }: { readonly prepare?: boolean } = {},
): Promise<{ answer: R; write: W }> {
  for (let next = write, round = 0; ; round++) {
    const answer = await attempt(next), refs = lacks(record(answer));
    if (refs.length === 0) return { answer, write: next };
    const { BRING_ROUNDS, bringing, preparePackages } = await import('./os-packages.ts');
    if (round === BRING_ROUNDS) throw Object.assign(new Error('os:lacks_packages'), { code: 'os:lacks_packages' });
    const topic = next.updates[0]?.topic;
    // It refuses a package that needs a newer page version. The log's host holds the catalogue
    if (prepare && topic) await preparePackages(app as Parameters<typeof preparePackages>[0], topic, refs);
    next = bringing(next as unknown as Parameters<typeof bringing>[0], refs) as unknown as W;
  }
}

/** A run as a write to the log. */
export type RunSubmission = LogSubmission & { readonly operationId: string; readonly domain?: string };
/** A session that a run is written with. */
export interface RunSession extends Pick<SandboxReader, 'query'> {
  submit(submission: RunSubmission): Promise<{ materialized(): Promise<unknown> }>;
  sync?(): Promise<unknown>;
  scopeOperationId?(operationId: string): string;
}
export interface WrittenRun {
  readonly operationId: string;
  readonly outcome: string;
  readonly rejectionCode: string | null;
  /** Null for one that was refused. */
  readonly record: (Omit<Partial<RunRecord>, 'result'> & { readonly result?: SandboxCommandResult | null }) | null;
}
/** Write a run to the log and wait for what it came to here, with the packages it installs. */
export async function writeRun(session: RunSession, submission: RunSubmission): Promise<WrittenRun> {
  const { answer, write } = await bringPackages(session, submission, async next => {
    const op = await session.submit(next);
    const settled = async () => await op.materialized() as { readonly outcome: string; readonly rejectionCode?: string | null };
    let done = await settled();
    if (done.outcome === 'accepted' && next.content?.length && session.sync) {
      // Only this device took it so far. Whether the packages are there the log's host says, now or when it can be reached
      await session.sync().catch(() => {});
      done = await settled();
    }
    // An attachment's store names a write by the attachment too
    const receipt = session.scopeOperationId?.(next.operationId) ?? next.operationId;
    return { done, record: done.outcome === 'accepted' ? await session.query(next.updates[0]!.topic, { query: 'result', operationId: receipt }) as WrittenRun['record'] : null };
  }, answer => answer.record);
  return { operationId: write.operationId, outcome: answer.done.outcome, rejectionCode: answer.done.rejectionCode ?? null, record: answer.record };
}
