import sqlProposalProgram from './programs/sql-proposals.source.mjs';

export const SQL_PROPOSALS_MODULE = 'tendriller/sql-proposals';
export const SQL_PROPOSALS_IMPORTS = Object.freeze({ [SQL_PROPOSALS_MODULE]: `
import sqlProgram, { sqlDatabaseComponent } from 'chronolog/sql';
import { defineReducer } from 'chronolog/reducer';
import { openDb } from 'chronolog:sqlite';
${sqlProposalProgram}
export const withSqlProposals = (program, options) => Program.withSqlProposals(program, sqlProgram, sqlDatabaseComponent, defineReducer, openDb, options);
` });

/** Bind a SQL program and its approval queue with one pinned, atomic review protocol. */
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
 * @param {object} session - Open Chronolog session with both a chronolog/sql topic and a chronolog/workflow topic
 * @param {object} options
 * @param {string} options.sqlTopic - Name of the chronolog/sql topic (e.g. 'db')
 * @param {string} [options.workflowTopic='proposals'] - Name of the chronolog/workflow topic
 * @param {string} options.title - Plain-English summary shown to the human (e.g. "Reconcile Q4 inventory")
 * @param {(branch: any) => void | Promise<void>} options.mutate - Callback executing speculative SQL on the branch
 * @param {boolean} [options.withRowGuards=true] - Attach automatic based_on_row / row_matches preconditions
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

/** Produce a compact human-friendly summary of a SqlBranchDiff for review cards. */
export function summarizeDiff(diff) {
  const tables = Array.isArray(diff?.tables) ? diff.tables : [];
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

/** List pending AI/collaborator proposals from the workflow topic. */
export async function listPendingProposals(session, workflowTopic = 'proposals') {
  const res = await session.query(workflowTopic, { query: 'list', arguments: { state: 'proposed' } });
  const items = Array.isArray(res?.items) ? res.items : [];
  return items.filter(item => item?.payload?.kind === 'sql-branch-proposal');
}

/**
 * Approve the exact reviewed proposal and apply its SQL in one signed operation. The pinned
 * coordinator checks the resulting workflow state: a partial vote leaves SQL untouched;
 * the final vote applies guarded SQL or records an explicit conflict alternative.
 */
export async function approveSqlProposal(session, {
  id, workflowTopic = 'proposals', recordConflictOnRace = true, note = '',
  operationId = crypto.randomUUID(),
}) {
  const view = await session.readView({ provisional: false });
  let item, lastOpId;
  try {
    if (typeof view.topicLastOpId !== 'function') throw Object.assign(Error('Wait for a verified view before approving this proposal.'), { code: 'PROPOSAL_VERIFIED_VIEW_REQUIRED' });
    item = await view.query(workflowTopic, { query: 'item', arguments: { id } });
    lastOpId = view.topicLastOpId(workflowTopic);
  } finally { await view.release(); }
  if (!item || item.payload?.kind !== 'sql-branch-proposal') throw Object.assign(Error('This proposal is no longer available. Refresh the review queue.'), { code: 'PROPOSAL_NOT_FOUND' });
  const { sqlTopic } = item.payload;
  const operation = await session.submit({
    operationId,
    // Refused whole if the review queue moved since this view (`ASSUMPTION_FAILED:<topic>`)
    assumes: [{ topic: workflowTopic, lastOpId }],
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
  const result = await session.query(sqlTopic, { query: 'proposalOutcome', arguments: { operationId: operation.operationId } });
  if (!result || result.id !== id || result.sqlTopic !== sqlTopic) throw Object.assign(Error('The proposal changed while its approval was settling. Refresh the queue to review its current result.'), { code: 'PROPOSAL_OUTCOME_NOT_CURRENT' });
  // `opId`: the write as its programs name it (workflow history, conflicts)
  return { opId: operation.id, ...result,
    reason: result.conflictRecorded ? 'sql:precondition_failed' : result.approvalPending ? 'approval_pending' : null,
  };
}

/** Human dismisses/rejects a pending proposal. */
export async function dismissSqlProposal(session, { id, workflowTopic = 'proposals', note = '' }) {
  const op = await session.write(workflowTopic, 'transition', { command: 'transition', arguments: {
    id,
    transition: 'reject',
    ...(note ? { note } : {}),
  } });
  const mat = await op.materialized();
  return { dismissed: mat.outcome === 'accepted', reason: mat.rejectionCode };
}
