import sqlProposalProgram from './programs/sql-proposals.source.mjs';

/** @typedef {{ tables?: readonly { table: string, inserted?: readonly unknown[], updated?: readonly unknown[], deleted?: readonly unknown[] }[], merkle?: { totalChangedPages?: number } | null }} SqlDiff */
/** @typedef {{ totalChanges: number, inserted: number, updated: number, deleted: number, changedPages: number, tables: { table: string, inserted: number, updated: number, deleted: number }[] }} DiffSummary */
/** @typedef {{ statements: readonly unknown[], preconditions?: unknown, diff?: SqlDiff }} SqlProposal */
/** A speculative SQL branch (`session.forkSql`). @typedef {{ toProposal: (options: { withRowGuards: boolean }) => Promise<SqlProposal>, close: () => unknown, sql?: unknown, exec: (sql: string, params?: readonly import('@chronolog/peer-session').JsonValue[]) => unknown, query?: (sql: string, params?: readonly import('@chronolog/peer-session').JsonValue[]) => Promise<unknown> }} SqlBranch */
/** A queued `sql-branch-proposal`. @typedef {{ id?: string, title?: string, state?: string, payload?: { kind?: string, sqlTopic: string, statements?: readonly unknown[], summary?: DiffSummary, [field: string]: unknown } }} ProposalItem */
/** What the SQL program answers for `proposalOutcome`. @typedef {{ id?: string, sqlTopic?: string, approved?: boolean, applied?: boolean, approvalPending?: boolean, conflictRecorded?: boolean }} ProposalOutcome */
/** @typedef {ProposalOutcome & { opId: string, reason: string | null }} Approval */
/** @typedef {{ id: string, operationId?: string, materialized: () => Promise<{ outcome: 'accepted' | 'rejected', rejectionCode: string | null }> }} ProposalOperation */
/**
 * The part of a page session the proposal helpers use.
 * @typedef {object} ProposalSession
 * @property {(topic: string) => Promise<SqlBranch>} forkSql
 * @property {(topic: string, command: string, input: unknown) => Promise<ProposalOperation>} write
 * @property {(topic: string, input: unknown) => Promise<unknown>} query
 * @property {() => Promise<{ query: (topic: string, input: unknown) => unknown, release: () => unknown }>} readView
 * @property {(submission: { operationId: string, updates: { topic: string, input: unknown }[] }) => Promise<ProposalOperation>} submit
 */

export const SQL_PROPOSALS_MODULE = 'tendriller/sql-proposals';
export const SQL_PROPOSALS_IMPORTS = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({ [SQL_PROPOSALS_MODULE]: `
import sqlProgram, { sqlDatabaseComponent } from 'chronolog/sql';
import { defineReducer } from 'chronolog/reducer';
import { openDb } from 'chronolog:sqlite';
${sqlProposalProgram}
export const withSqlProposals = (program, options) => Program.withSqlProposals(program, sqlProgram, sqlDatabaseComponent, defineReducer, openDb, options);
` }));

/**
 * Bind a SQL program and its approval queue with one pinned, atomic review protocol.
 * @param {{ sqlTopic?: string, workflowTopic?: string, module?: string, programModule?: string, sqlConfig?: object, workflowConfig?: object }} [options]
 * @returns {Readonly<{ imports: Readonly<Record<string, string>>, topics: Readonly<Record<string, Readonly<{ module: string, export?: string, config: object }>>> }>}
 */
export function sqlProposals({ sqlTopic = 'db', workflowTopic = 'proposals',
  module = `app/${sqlTopic}/reviewed-sql`, programModule = 'chronolog/sql',
  sqlConfig = {}, workflowConfig = {},
} = {}) {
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
 * @param {ProposalSession} session - Open Chronolog session with both a chronolog/sql topic and a chronolog/workflow topic
 * @param {object} options
 * @param {string} options.sqlTopic - Name of the chronolog/sql topic (e.g. 'db')
 * @param {string} [options.workflowTopic='proposals'] - Name of the chronolog/workflow topic
 * @param {string} options.title - Plain-English summary shown to the human (e.g. "Reconcile Q4 inventory")
 * @param {(branch: SqlBranch) => void | Promise<void>} options.mutate - Callback executing speculative SQL on the branch
 * @param {boolean} [options.withRowGuards=true] - Attach automatic based_on_row / row_matches preconditions
 * @returns {Promise<{ empty: true, proposal: SqlProposal } | { empty: false, id: string, proposal: SqlProposal, outcome: 'accepted' | 'rejected', opId: string }>}
 */
export async function proposeSqlBranch(session, {
  sqlTopic,
  workflowTopic = 'proposals',
  title,
  mutate,
  withRowGuards = true,
}) {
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
 * @param {SqlDiff | null | undefined} diff
 * @returns {DiffSummary}
 */
export function summarizeDiff(diff) {
  const tables = /** @type {NonNullable<SqlDiff['tables']>} */ (Array.isArray(diff?.tables) ? diff.tables : []);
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
 * @param {Pick<ProposalSession, 'query'>} session
 * @param {string} [workflowTopic]
 * @returns {Promise<ProposalItem[]>}
 */
export async function listPendingProposals(session, workflowTopic = 'proposals') {
  const res = /** @type {{ items?: ProposalItem[] } | null | undefined} */ (await session.query(workflowTopic, { query: 'list', arguments: { state: 'proposed' } }));
  const items = Array.isArray(res?.items) ? res.items : [];
  return items.filter(item => item?.payload?.kind === 'sql-branch-proposal');
}

/**
 * Approve the exact reviewed proposal and apply its SQL in one signed operation. The pinned
 * coordinator checks the resulting workflow state: a partial vote leaves SQL untouched;
 * the final vote applies guarded SQL or records an explicit conflict alternative.
 * @param {ProposalSession} session
 * @param {{ id: string, workflowTopic?: string, recordConflictOnRace?: boolean, note?: string, operationId?: string }} options
 * @returns {Promise<Approval>}
 */
export async function approveSqlProposal(session, {
  id, workflowTopic = 'proposals', recordConflictOnRace = true, note = '',
  operationId = crypto.randomUUID(),
}) {
  const view = await session.readView();
  let item;
  try {
    item = /** @type {ProposalItem | null | undefined} */ (await view.query(workflowTopic, { query: 'item', arguments: { id } }));
  } finally { await view.release(); }
  if (!item || item.payload?.kind !== 'sql-branch-proposal') throw Object.assign(Error('This proposal is no longer available. Refresh the review queue.'), { code: 'PROPOSAL_NOT_FOUND' });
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
  const result = /** @type {ProposalOutcome | null | undefined} */ (await session.query(sqlTopic, { query: 'proposalOutcome', arguments: { operationId: operation.operationId } }));
  if (!result || result.id !== id || result.sqlTopic !== sqlTopic) throw Object.assign(Error('The proposal changed while its approval was settling. Refresh the queue to review its current result.'), { code: 'PROPOSAL_OUTCOME_NOT_CURRENT' });
  // `opId`: the write as its programs name it (workflow history, conflicts)
  return { opId: operation.id, ...result,
    reason: result.conflictRecorded ? 'sql:precondition_failed' : result.approvalPending ? 'approval_pending' : null,
  };
}

/**
 * Human dismisses/rejects a pending proposal.
 * @param {Pick<ProposalSession, 'write'>} session
 * @param {{ id: string, workflowTopic?: string, note?: string }} options
 */
export async function dismissSqlProposal(session, { id, workflowTopic = 'proposals', note = '' }) {
  const op = await session.write(workflowTopic, 'transition', { command: 'transition', arguments: {
    id,
    transition: 'reject',
    ...(note ? { note } : {}),
  } });
  const mat = await op.materialized();
  return { dismissed: mat.outcome === 'accepted', reason: mat.rejectionCode };
}
