import type { JsonValue } from '@chronolog/peer-session';
import sqlProposalProgram from './programs/sql-proposals.source.ts';

export interface SqlDiff {
  tables?: readonly {
    table: string;
    inserted?: readonly unknown[];
    updated?: readonly unknown[];
    deleted?: readonly unknown[];
  }[];
  merkle?: { totalChangedPages?: number } | null;
}

export interface DiffSummary {
  totalChanges: number;
  inserted: number;
  updated: number;
  deleted: number;
  changedPages: number;
  tables: { table: string; inserted: number; updated: number; deleted: number }[];
}

export interface SqlProposal {
  statements: readonly unknown[];
  preconditions?: unknown;
  diff?: SqlDiff;
}

/** A speculative SQL branch (`session.forkSql`). */
export interface SqlBranch {
  toProposal: (options: { withRowGuards: boolean }) => Promise<SqlProposal>;
  close: () => unknown;
  sql?: unknown;
  exec: (sql: string, params?: readonly JsonValue[]) => unknown;
  query?: (sql: string, params?: readonly JsonValue[]) => Promise<unknown>;
}

/** A queued `sql-branch-proposal`. */
export interface ProposalItem {
  id?: string;
  title?: string;
  state?: string;
  payload?: {
    kind?: string;
    sqlTopic: string;
    statements?: readonly unknown[];
    summary?: DiffSummary;
    [field: string]: unknown;
  };
}

/** What the SQL program answers for `proposalOutcome`. */
export interface ProposalOutcome {
  id?: string;
  sqlTopic?: string;
  approved?: boolean;
  applied?: boolean;
  approvalPending?: boolean;
  conflictRecorded?: boolean;
}

export interface Approval extends ProposalOutcome {
  opId: string;
  reason: string | null;
}

export interface ProposalOperation {
  id: string;
  operationId?: string;
  materialized: () => Promise<{ outcome: 'accepted' | 'rejected'; rejectionCode: string | null }>;
}

/**
 * The part of a page session the proposal helpers use.
 */
export interface ProposalSession {
  forkSql: (topic: string) => Promise<SqlBranch>;
  write: (topic: string, command: string, input: unknown) => Promise<ProposalOperation>;
  query: (topic: string, input: unknown) => Promise<unknown>;
  readView: () => Promise<{ query: (topic: string, input: unknown) => unknown; release: () => unknown }>;
  submit: (submission: { operationId: string; updates: { topic: string; input: unknown }[] }) => Promise<ProposalOperation>;
}

export interface SqlProposalsOptions {
  sqlTopic?: string;
  workflowTopic?: string;
  module?: string;
  programModule?: string;
  sqlConfig?: object;
  workflowConfig?: object;
}

export interface ProposeSqlBranchOptions {
  /** Name of the chronolog/sql topic (e.g. 'db'). */
  sqlTopic: string;
  /** Name of the chronolog/workflow topic. */
  workflowTopic?: string;
  /** Plain-English summary shown to the human (e.g. "Reconcile Q4 inventory"). */
  title: string;
  /** Callback executing speculative SQL on the branch. */
  mutate: (branch: SqlBranch) => void | Promise<void>;
  /** Attach automatic based_on_row / row_matches preconditions. */
  withRowGuards?: boolean;
}

export type ProposeSqlBranchResult =
  | { empty: true; proposal: SqlProposal }
  | { empty: false; id: string; proposal: SqlProposal; outcome: 'accepted' | 'rejected'; opId: string };

export interface ApproveSqlProposalOptions {
  id: string;
  workflowTopic?: string;
  recordConflictOnRace?: boolean;
  note?: string;
  operationId?: string;
}

export interface DismissSqlProposalOptions {
  id: string;
  workflowTopic?: string;
  note?: string;
}

export const SQL_PROPOSALS_MODULE = 'tendriller/sql-proposals';
export const SQL_PROPOSALS_IMPORTS: Readonly<Record<string, string>> = Object.freeze({ [SQL_PROPOSALS_MODULE]: `
import sqlProgram, { sqlDatabaseComponent } from 'chronolog/sql';
import { defineReducer } from 'chronolog/reducer';
import { openDb } from 'chronolog:sqlite';
${sqlProposalProgram}
export const withSqlProposals = (program, options) => Program.withSqlProposals(program, sqlProgram, sqlDatabaseComponent, defineReducer, openDb, options);
` });

/**
 * Bind a SQL program and its approval queue with one pinned, atomic review protocol.
 */
export function sqlProposals({
  sqlTopic = 'db',
  workflowTopic = 'proposals',
  module = `app/${sqlTopic}/reviewed-sql`,
  programModule = 'chronolog/sql',
  sqlConfig = {},
  workflowConfig = {},
}: SqlProposalsOptions = {}): Readonly<{
  imports: Readonly<Record<string, string>>;
  topics: Readonly<Record<string, Readonly<{ module: string; export?: string; config: object }>>>;
}> {
  for (const value of [sqlTopic, workflowTopic, module, programModule]) {
    if (typeof value !== 'string' || value.length === 0) throw Error('SQL_PROPOSAL_BINDING_INVALID');
  }
  return Object.freeze({
    imports: Object.freeze({ ...SQL_PROPOSALS_IMPORTS, [module]: `
import program from ${JSON.stringify(programModule)};
import { withSqlProposals } from '${SQL_PROPOSALS_MODULE}';
export default withSqlProposals(program, ${JSON.stringify({ sqlTopic, workflowTopic })});
` }),
    topics: Object.freeze({
      [sqlTopic]: Object.freeze({ module, config: sqlConfig }),
      [workflowTopic]: Object.freeze({ module: 'chronolog/workflow', export: 'stateMachine', config: workflowConfig }),
    }),
  });
}

/**
 * Run speculative SQL mutations inside an isolated zero-copy branch, compute the exact row diff
 * and automatic row-version preconditions, and submit a reviewable proposal into a workflow topic.
 *
 * @param session - Open Chronolog session with both a chronolog/sql topic and a chronolog/workflow topic
 */
export async function proposeSqlBranch(
  session: ProposalSession,
  {
    sqlTopic,
    workflowTopic = 'proposals',
    title,
    mutate,
    withRowGuards = true,
  }: ProposeSqlBranchOptions,
): Promise<ProposeSqlBranchResult> {
  const branch = await session.forkSql(sqlTopic);
  try {
    await mutate(branch);
    const proposal = await branch.toProposal({ withRowGuards });
    if (proposal.statements.length === 0) {
      return { empty: true, proposal };
    }
    const id = crypto.randomUUID();
    const op = await session.write(workflowTopic, 'create', { command: 'create', arguments: {
      id,
      title,
      payload: {
        kind: 'sql-branch-proposal',
        sqlTopic,
        statements: proposal.statements,
        preconditions: proposal.preconditions,
        summary: summarizeDiff(proposal.diff),
        diff: proposal.diff,
      },
    } });
    const mat = await op.materialized();
    return { empty: false, id, proposal, outcome: mat.outcome, opId: op.id };
  } finally {
    await branch.close();
  }
}

/**
 * Produce a compact human-friendly summary of a SqlBranchDiff for review cards.
 */
export function summarizeDiff(diff: SqlDiff | null | undefined): DiffSummary {
  const tables: NonNullable<SqlDiff['tables']> = Array.isArray(diff?.tables) ? diff.tables : [];
  let inserted = 0;
  let updated = 0;
  let deleted = 0;
  const tableSummaries = tables.map(t => {
    const ins = t.inserted?.length ?? 0;
    const upd = t.updated?.length ?? 0;
    const del = t.deleted?.length ?? 0;
    inserted += ins;
    updated += upd;
    deleted += del;
    return { table: t.table, inserted: ins, updated: upd, deleted: del };
  });
  return {
    totalChanges: inserted + updated + deleted,
    inserted,
    updated,
    deleted,
    changedPages: diff?.merkle?.totalChangedPages ?? 0,
    tables: tableSummaries,
  };
}

/**
 * List pending AI/collaborator proposals from the workflow topic.
 */
export async function listPendingProposals(
  session: Pick<ProposalSession, 'query'>,
  workflowTopic = 'proposals',
): Promise<ProposalItem[]> {
  const res = (await session.query(workflowTopic, { query: 'list', arguments: { state: 'proposed' } })) as
    | { items?: ProposalItem[] }
    | null
    | undefined;
  const items = Array.isArray(res?.items) ? res.items : [];
  return items.filter(item => item?.payload?.kind === 'sql-branch-proposal');
}

/**
 * Approve the exact reviewed proposal and apply its SQL in one signed operation. The pinned
 * coordinator checks the resulting workflow state: a partial vote leaves SQL untouched;
 * the final vote applies guarded SQL or records an explicit conflict alternative.
 */
export async function approveSqlProposal(
  session: ProposalSession,
  {
    id,
    workflowTopic = 'proposals',
    recordConflictOnRace = true,
    note = '',
    operationId = crypto.randomUUID(),
  }: ApproveSqlProposalOptions,
): Promise<Approval> {
  const view = await session.readView();
  let item: ProposalItem | null | undefined;
  try {
    item = (await view.query(workflowTopic, { query: 'item', arguments: { id } })) as ProposalItem | null | undefined;
  } finally { await view.release(); }
  if (!item || !item.payload || item.payload.kind !== 'sql-branch-proposal') {
    throw Object.assign(Error('This proposal is no longer available. Refresh the review queue.'), { code: 'PROPOSAL_NOT_FOUND' });
  }
  const { sqlTopic } = item.payload;
  const operation = await session.submit({
    operationId,
    // No assumption on the queue: the programs check this item (the payload reviewed here, the
    // approval in this same write, the SQL's guarded rows), so another proposal arriving meanwhile
    // never refuses it
    updates: [
      { topic: workflowTopic, input: { command: 'transition', arguments: { id, transition: 'approve', ...(note ? { note } : {}) } } },
      { topic: sqlTopic, input: { command: 'applyProposal', arguments: { id, reviewedPayload: item.payload, recordConflictOnRace } } },
    ],
  });
  const materialized = await operation.materialized();
  if (materialized.outcome !== 'accepted') return {
    opId: operation.id, approved: false, applied: false, approvalPending: false, conflictRecorded: false,
    reason: materialized.rejectionCode,
  };
  const result = (await session.query(sqlTopic, { query: 'proposalOutcome', arguments: { operationId: operation.operationId } })) as
    | ProposalOutcome
    | null
    | undefined;
  if (!result || result.id !== id || result.sqlTopic !== sqlTopic) {
    throw Object.assign(Error('The proposal changed while its approval was settling. Refresh the queue to review its current result.'), { code: 'PROPOSAL_OUTCOME_NOT_CURRENT' });
  }
  // `opId`: the write as its programs name it (workflow history, conflicts)
  return {
    opId: operation.id,
    ...result,
    reason: result.conflictRecorded ? 'sql:precondition_failed' : result.approvalPending ? 'approval_pending' : null,
  };
}

/**
 * Human dismisses/rejects a pending proposal.
 */
export async function dismissSqlProposal(
  session: Pick<ProposalSession, 'write'>,
  { id, workflowTopic = 'proposals', note = '' }: DismissSqlProposalOptions,
): Promise<{ dismissed: boolean; reason: string | null }> {
  const op = await session.write(workflowTopic, 'transition', { command: 'transition', arguments: {
    id,
    transition: 'reject',
    ...(note ? { note } : {}),
  } });
  const mat = await op.materialized();
  return { dismissed: mat.outcome === 'accepted', reason: mat.rejectionCode };
}
