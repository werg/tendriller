import programSource from './sql-program.source.mjs';
import { checklist as checklistProgram, intake as intakeProgram } from './sql-program.mjs';

// The same schemas describe the interface and validate arguments inside pinned execution.
const source = `
import { sqlDatabaseComponent as sql } from 'chronolog/sql';
import { defineReducer } from 'chronolog/reducer';
${programSource}
function reducer(ctx) {
  const kind = ctx.config.kind;
  const spec = kind === 'intake' ? Program.intake(ctx.config.respondent) : Program.checklist();
  return defineReducer({
    initialState: null,
    commands: Object.fromEntries(Object.entries(spec.commands).map(([name, entry]) => [name, {
      description: entry.description, input: entry.input,
      run(state, arguments_, tx, context) {
        const updates = entry.plan(arguments_);
        if (updates.length !== 1 || updates[0].topic !== kind) context.reject('SPECIMEN_OWNER_MISMATCH');
        return sql.reduce(state, { ...tx, payload: updates[0].input }, context);
      },
    }])),
    queries: Object.fromEntries(Object.entries(spec.queries).map(([name, entry]) => [name, {
      description: entry.description, input: entry.input,
      run(state, arguments_, context) {
        return entry.query({ query(topic, input) {
          if (topic !== kind) context.reject('SPECIMEN_OWNER_MISMATCH');
          return sql.query(state, input, context);
        } }, arguments_);
      },
    }])),
  });
}
export default {
  reduce(state, tx, ctx) { return reducer(ctx).reduce(state, tx, ctx); },
  query(state, input, ctx) { return reducer(ctx).query(state, input, ctx); },
  describe(_state, _input, ctx) { return reducer(ctx).describe(); },
};
`;

export const SQL_SPECIMEN_IMPORTS = Object.freeze({ 'app/sql-specimens': source });
export const CHECKLIST_TOPICS = Object.freeze({
  checklist: Object.freeze({ module: 'app/sql-specimens', config: Object.freeze({ kind: 'checklist' }) }),
});
export function intakeTopics(respondent) {
  intakeProgram(respondent); // Validate the identity before pinning it into the genesis definition.
  return { intake: { module: 'app/sql-specimens', config: { kind: 'intake', respondent } } };
}

function definition(log, spec, topic) {
  return log.defineApplication({
    id: spec.id, version: spec.version,
    commands: Object.fromEntries(Object.entries(spec.commands).map(([name, entry]) => [name,
      log.defineCommand({ description: entry.description, input: entry.input, topic, command: name })])),
    queries: Object.fromEntries(Object.entries(spec.queries).map(([name, entry]) => [name,
      log.defineQuery({ description: entry.description, input: entry.input, topic, query: name })])),
  });
}
export const checklist = log => definition(log, checklistProgram(), 'checklist');
export const intake = (log, respondent) => definition(log, intakeProgram(respondent), 'intake');
