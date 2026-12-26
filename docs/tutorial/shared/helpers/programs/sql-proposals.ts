// Ordinary pure source compiled into the pinned SQL proposal module.
export const applySqlProposalContract = {
  description: 'Apply the exact reviewed SQL proposal only after its approval in this same atomic operation.',
  input: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 128 },
      reviewedPayload: true,
      recordConflictOnRace: { type: 'boolean' },
    },
    required: ['id', 'reviewedPayload'],
  },
};

const canonical = (value: unknown): string => value === null || typeof value !== 'object'
  ? JSON.stringify(value)
  : Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
    : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}';

/** The topic state these programs share: the database root beside whatever else a program keeps. */
export interface ProgramState {
  dbRoot?: string | null;
  [field: string]: unknown;
}

export interface TxUpdate {
  topic: string;
  input?: {
    command?: string;
    arguments?: { id?: string; transition?: string };
  };
}

export interface Tx {
  opId: string;
  factId?: string;
  operationId?: string;
  author: string;
  updates?: TxUpdate[];
  payload?: { command?: string };
}

export interface ProposalPayload {
  kind?: string;
  sqlTopic?: string;
  statements?: unknown;
  preconditions?: unknown;
}

export interface WorkflowItem {
  id?: string;
  state?: string;
  payload?: ProposalPayload;
  approvals?: { approve?: string[] };
  history?: { opId?: string; transition?: string; actor?: string }[];
}

export interface ProposalRoute {
  sqlTopic?: string;
  workflowTopic?: string;
}

export interface ReducerContext {
  config?: { sqlProposals?: ProposalRoute };
  reject: (code: string) => never;
  query: (topic: string, request: { query: string; arguments: { id?: string } }) => WorkflowItem | null | undefined;
}

export interface Reduced {
  ok?: boolean;
  state?: ProgramState;
  events?: unknown[];
}

export interface ReducerProgram {
  reduce: (state: ProgramState | null, tx: Tx, ctx: ReducerContext) => Reduced;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each query answers its own shape
  query: (state: ProgramState | null, request: { query?: string; arguments?: unknown } | null | undefined, ctx: ReducerContext) => any;
  describe: () => { commands: { name: string }[]; queries: { name: string }[] };
}

export interface ProgramDb {
  exec: (sql: string, params: unknown[], options: { mode: 'admin' }) => unknown;
  query: (sql: string, params?: unknown[]) => { rows: string[][] };
  commit: () => string;
  close: () => void;
}

export function withSqlProposals(
  program: ReducerProgram,
  sqlProgram: ReducerProgram,
  sqlComponent: { reduce(state: ProgramState | null, tx: unknown, ctx: ReducerContext): Reduced },
  defineReducer: (definition: object) => ReducerProgram,
  openDb: (root: string | null) => ProgramDb,
  options: ProposalRoute | null | undefined,
): ReducerProgram {
  const description = program.describe();
  if (description.commands.some(entry => entry.name === 'applyProposal')) throw Error('SQL_PROPOSAL_ROUTE_COLLISION');
  const sqlDescription = sqlProgram.describe();
  const extraCommands = sqlDescription.commands.filter(entry => entry.name === 'resolveConflict'
    && !description.commands.some(existing => existing.name === entry.name));
  const extraQueries = sqlDescription.queries.filter(entry => entry.name === 'conflicts'
    && !description.queries.some(existing => existing.name === entry.name));
  // An approval's outcome, kept by the request that made it (`tx.operationId`, the id its author
  // chose) and naming the write as programs see it (`opId`), as workflow history and conflicts do
  const recordOutcome = (
    state: ProgramState | null,
    tx: Tx,
    decided: { id?: string; opId?: string; [field: string]: unknown },
    events: unknown[] = [],
  ) => {
    const result = { opId: tx.opId, ...decided };
    const db = openDb(state?.dbRoot ?? null);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS _chronolog_sql_proposals (operation_id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, result TEXT NOT NULL)', [], { mode: 'admin' });
      db.exec('INSERT INTO _chronolog_sql_proposals VALUES (?, ?, ?)', [tx.operationId ?? tx.opId, result.id, JSON.stringify(result)], { mode: 'admin' });
      return {
        state: { ...(state ?? {}), dbRoot: db.commit() },
        events: [...events, { topic: 'sql_proposal.reviewed', payload: result }],
      };
    } finally { db.close(); }
  };
  const extension = defineReducer({
    initialState: null,
    commands: {
      applyProposal: {
        ...applySqlProposalContract,
        run(
          state: ProgramState | null,
          input: { id?: string; reviewedPayload?: unknown; recordConflictOnRace?: boolean },
          tx: Tx,
          ctx: ReducerContext,
        ) {
          const config = options ?? ctx.config?.sqlProposals;
          if (!config || typeof config.sqlTopic !== 'string' || typeof config.workflowTopic !== 'string') {
            ctx.reject('proposal:unconfigured');
          }
          const { sqlTopic, workflowTopic } = config;
          const updates = Array.isArray(tx.updates) ? tx.updates : [];
          const approvals = updates.map((update, index) => ({ update, index })).filter(({ update }) =>
            update.topic === workflowTopic && update.input?.command === 'transition'
            && update.input.arguments?.id === input.id && update.input.arguments?.transition === 'approve');
          const applications = updates.map((update, index) => ({ update, index })).filter(({ update }) =>
            update.topic === sqlTopic && update.input?.command === 'applyProposal');
          if (approvals.length !== 1 || applications.length !== 1 || (approvals[0]?.index ?? Infinity) >= (applications[0]?.index ?? -Infinity)) {
            ctx.reject('proposal:atomic_approval_required');
          }
          const item = ctx.query(workflowTopic, { query: 'item', arguments: { id: input.id } });
          if (!item || item.id !== input.id || item.payload?.kind !== 'sql-branch-proposal'
              || item.payload.sqlTopic !== sqlTopic) ctx.reject('proposal:invalid_binding');
          if (canonical(item.payload) !== canonical(input.reviewedPayload)) ctx.reject('proposal:review_changed');
          if (item.state === 'proposed') {
            if (!item.approvals?.approve?.includes(tx.author)) ctx.reject('proposal:approval_missing');
            return recordOutcome(state, tx, {
              id: input.id, sqlTopic, approved: false, applied: false, approvalPending: true, conflictRecorded: false,
            });
          }
          const approvedEntry = item.history?.at(-1);
          if (item.state !== 'approved' || approvedEntry?.transition !== 'approve' || approvedEntry?.actor !== tx.author
              || typeof approvedEntry?.opId !== 'string' || (tx.factId === undefined && approvedEntry.opId !== tx.opId)) {
            ctx.reject('proposal:approval_missing');
          }
          const approvalOpId = approvedEntry.opId;
          const result = sqlComponent.reduce(state, {
            ...tx,
            opId: approvalOpId,
            payload: {
              action: 'exec',
              statements: item.payload.statements,
              preconditions: item.payload.preconditions,
              ...(input.recordConflictOnRace === false ? {} : { onPreconditionFailed: 'record_conflict' }),
            },
          }, ctx);
          if (!result.ok) return result;
          const nextState = { ...(state ?? {}), ...result.state };
          const conflicts = sqlProgram.query(nextState, {
            query: 'conflicts', arguments: { opId: approvalOpId, unresolvedOnly: false },
          }, ctx);
          const conflictRecorded = Array.isArray(conflicts?.conflicts) && conflicts.conflicts.length > 0;
          return recordOutcome(nextState, tx, {
            opId: approvalOpId, id: input.id, sqlTopic, approved: true, applied: !conflictRecorded, approvalPending: false, conflictRecorded,
          }, result.events ?? []);
        },
      },
    },
    queries: {
      proposalOutcome: {
        description: 'Read the pinned outcome of one atomic SQL proposal approval.',
        input: { type: 'object', properties: { operationId: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['operationId'] },
        run(state: ProgramState | null, input: { operationId?: string }) {
          if (!state?.dbRoot) return null;
          const db = openDb(state.dbRoot);
          try {
            if (!db.query("SELECT name FROM sqlite_master WHERE name='_chronolog_sql_proposals'").rows.length) return null;
            const row = db.query('SELECT result FROM _chronolog_sql_proposals WHERE operation_id = ?', [input.operationId]).rows[0];
            return row && typeof row[0] === 'string' ? JSON.parse(row[0]) : null;
          } finally { db.close(); }
        },
      },
    },
  });
  return {
    ...program,
    reduce(state: ProgramState | null, tx: Tx, ctx: ReducerContext): Reduced {
      if (tx.payload?.command === 'applyProposal') return extension.reduce(state, tx, ctx);
      if (extraCommands.some(entry => entry.name === tx.payload?.command)) {
        const result = sqlProgram.reduce(state, tx, ctx);
        return result.ok ? { ...result, state: { ...(state ?? {}), ...result.state } } : result;
      }
      return program.reduce(state, tx, ctx);
    },
    query(state: ProgramState | null, request: { query?: string; arguments?: unknown } | null | undefined, ctx: ReducerContext) {
      if (request?.query === 'proposalOutcome') return extension.query(state, request, ctx);
      return extraQueries.some(entry => entry.name === request?.query)
        ? sqlProgram.query(state, request, ctx)
        : program.query(state, request, ctx);
    },
    describe() {
      return {
        commands: [...description.commands, ...extraCommands, ...extension.describe().commands],
        queries: [...description.queries, ...extraQueries, ...extension.describe().queries],
      };
    },
  };
}
