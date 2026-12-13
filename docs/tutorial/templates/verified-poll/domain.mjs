// Verified poll: one signed ballot per voter on a public page log, a tally anyone can verify.
//
// The tally is an export (`observations`): the page's Worker shares it as a packet of the signed
// ballots, the genesis and this program, and any device re-folds them to check the result
// (Chronolog's replay evidence). The page delivers it to other pages through its own log's outbox,
// and those pages follow it and verify it on their own devices (docs/INFORMATION_SHARING.md).
//
// Ballots are public: replay evidence discloses the facts it covers. A secret ballot needs a
// sequence proof over page facts, which Chronolog does not build yet (docs/PAGE_OBSERVATIONS.md).
import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

const MAX_OPTIONS = 8;

const pollProgramSource = `
const MAX_OPTIONS = ${MAX_OPTIONS};
function voterOf(tx) {
  // A signed-in visitor votes once per account, a member once per device key
  return tx.guest && typeof tx.guest.account === 'string' ? 'account:' + tx.guest.account : 'key:' + tx.author;
}
const applicationProgram = {
  reduce(state, tx) {
    const poll = state && typeof state === 'object' ? state : { question: '', options: [], ballots: {} };
    // The pinned interface checked the envelope: \`{ command, arguments }\`
    const action = tx.payload.command, request = tx.payload.arguments;
    if (action === 'ask') {
      if (tx.guest) return { ok: false, code: 'poll:members_only' };
      const options = [...new Set(request.options.map(o => String(o).trim()).filter(Boolean))];
      if (options.length < 2 || options.length > MAX_OPTIONS) return { ok: false, code: 'poll:options' };
      // A new question starts a new count
      return { ok: true, state: { question: String(request.question).trim(), options, ballots: {} } };
    }
    if (action === 'vote') {
      if (!poll.options.includes(request.choice)) return { ok: false, code: 'poll:unknown_choice' };
      return { ok: true, state: { ...poll, ballots: { ...poll.ballots, [voterOf(tx)]: request.choice } } };
    }
    return { ok: false, code: 'poll:unknown' };
  },
  query(state, request) {
    const poll = state && typeof state === 'object' ? state : { question: '', options: [], ballots: {} };
    if (request === null || request.query === 'tally') {
      const counts = Object.fromEntries(poll.options.map(o => [o, 0]));
      for (const choice of Object.values(poll.ballots)) if (Object.hasOwn(counts, choice)) counts[choice] += 1;
      return { question: poll.question, options: poll.options, counts, ballots: Object.keys(poll.ballots).length };
    }
    if (request.query === 'ballot') return poll.ballots[request.arguments.voter] ?? null;
    return null;
  },
};
`;

const choice = { type: 'string', minLength: 1, maxLength: 80 };

export const definition = defineApplication({
  id: 'verified-poll',
  version: '1',
  commands: {
    ask: defineCommand({
      description: 'Ask a question with 2 to 8 answers; it starts a new count (members only).',
      input: { type: 'object', properties: { question: { type: 'string', minLength: 1, maxLength: 300 }, options: { type: 'array', minItems: 2, maxItems: MAX_OPTIONS, items: choice } }, required: ['question', 'options'], additionalProperties: false },
      topic: 'poll', command: 'ask',
    }),
    vote: defineCommand({
      description: 'Cast or change this voter\'s ballot.',
      input: { type: 'object', properties: { choice }, required: ['choice'], additionalProperties: false },
      topic: 'poll', command: 'vote',
    }),
  },
  queries: {
    tally: defineQuery({ description: 'The question, its answers and the count per answer.', input: { type: 'null' }, topic: 'poll', query: 'tally' }),
    ballot: defineQuery({ description: 'The answer a voter chose, or null.', input: { type: 'object', properties: { voter: { type: 'string', maxLength: 200 } }, required: ['voter'], additionalProperties: false }, topic: 'poll', query: 'ballot' }),
  },
});

export const POLL_REDUCER_SOURCE = pinApplicationInterface(pollProgramSource, { topic: 'poll', ...definition, diagnosticQuery: true });
export const imports = Object.freeze({ 'app/poll': POLL_REDUCER_SOURCE });
export const topics = Object.freeze({ poll: Object.freeze({ module: 'app/poll', initialState: { question: '', options: [], ballots: {} } }) });

/** The tally's projection: what the export certifies and what a following page expects. */
export const TALLY_PROJECTION = Object.freeze({ kind: 'query', topic: 'poll', input: Object.freeze({ query: 'tally', arguments: null }) });

/**
 * The page's verified observations (session/log-observations.mjs): the tally as an export on every
 * device that opens the page, and an outbox its administrator installs in the page's public domain.
 */
export const observations = Object.freeze({
  exports: Object.freeze([Object.freeze({ name: 'tally', topic: 'poll', projection: TALLY_PROJECTION })]),
  outbox: true,
});
