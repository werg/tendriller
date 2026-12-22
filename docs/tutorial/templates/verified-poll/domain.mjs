// Verified poll: private ballots, a public tally anyone can verify without seeing a ballot.
//
// The question is public (the `poll` topic, in the page's public `app` domain). Ballots are in the
// `ballots` key group (`groups` below): only the poll's members hold its key, so the page's log
// service, visitors and other pages never read a ballot. Members of the group can read each
// other's ballots: they are private to the group, not secret among voters.
//
// The tally is a proved export (`observations`): a page program (Chronolog's page-fact guests,
// docs/PAGE_OBSERVATIONS.md) that counts each voter key's last ballot per choice. It is shared two
// ways, both through the page's own outbox to the page itself, with the log's signed consent to
// share it with anyone:
// - at once, attested by members: every member device evaluates the program over the ballots it
//   holds and signs the result; once `TALLY_QUORUM` (2) members signed the same result, a member
//   device delivers the attested certificate. Receivers check the signatures and that the signers
//   may read the ballots, and trust that quorum. It is never a replay (that would hand over the
//   ballots);
// - when it is ready, proved: the owner's agent proves it over the signed ballots (MCP
//   `page_observation_prove`: native proving, minutes) and delivers the proof certificate, which
//   trusts no member.
// Nothing waits for the proof. Every visitor's device verifies what it receives with the pinned
// verifiers, as does any page that follows this one and the static verifier at /verify/.
import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

const MAX_OPTIONS = 8;

const pollProgramSource = `
const MAX_OPTIONS = ${MAX_OPTIONS};
const applicationProgram = {
  reduce(state, tx) {
    const poll = state && typeof state === 'object' ? state : { question: '', options: [] };
    // The pinned interface checked the envelope: \`{ command, arguments }\`
    const action = tx.payload.command, request = tx.payload.arguments;
    if (action !== 'ask') return { ok: false, code: 'poll:unknown' };
    if (tx.guest) return { ok: false, code: 'poll:members_only' };
    // One question per poll: the proved tally counts every ballot on the page
    if (poll.question) return { ok: false, code: 'poll:asked' };
    const options = [...new Set(request.options.map(o => String(o).trim()).filter(Boolean))];
    if (options.length < 2 || options.length > MAX_OPTIONS) return { ok: false, code: 'poll:options' };
    return { ok: true, state: { question: String(request.question).trim(), options } };
  },
  query(state) {
    const poll = state && typeof state === 'object' ? state : { question: '', options: [] };
    return { question: poll.question, options: poll.options };
  },
};
`;

const ballotsProgramSource = `
const applicationProgram = {
  reduce(state, tx) {
    const votes = state && typeof state === 'object' && state.votes ? state.votes : {};
    if (tx.payload.command !== 'vote') return { ok: false, code: 'ballots:unknown' };
    // One ballot per voter key: the last one counts (as the proved tally counts them)
    return { ok: true, state: { votes: { ...votes, [tx.author]: tx.payload.arguments.choice } } };
  },
  query(state, request) {
    const votes = state && typeof state === 'object' && state.votes ? state.votes : {};
    if (request === null || request.query === 'count') return Object.keys(votes).length;
    if (request.query === 'mine') return votes[request.arguments.voter] ?? null;
    return null;
  },
};
`;

const choice = /** @type {const} */ ({ type: 'string', minLength: 1, maxLength: 80 });

export const definition = defineApplication({
  id: 'verified-poll',
  version: '2',
  commands: {
    ask: defineCommand({
      description: 'Ask the poll\'s question with 2 to 8 answers (members only, once).',
      input: { type: 'object', properties: { question: { type: 'string', minLength: 1, maxLength: 300 }, options: { type: 'array', minItems: 2, maxItems: MAX_OPTIONS, items: choice } }, required: ['question', 'options'], additionalProperties: false },
      topic: 'poll', command: 'ask',
    }),
    vote: defineCommand({
      description: 'Cast or change this device\'s private ballot (members of the ballots group).',
      input: { type: 'object', properties: { choice }, required: ['choice'], additionalProperties: false },
      topic: 'ballots', command: 'vote',
    }),
  },
  queries: {
    poll: defineQuery({ description: 'The question and its answers.', input: { type: 'null' }, topic: 'poll', query: 'poll' }),
    count: defineQuery({ description: 'How many voter keys voted (members of the ballots group).', input: { type: 'null' }, topic: 'ballots', query: 'count' }),
    mine: defineQuery({ description: 'The answer a voter key chose, or null (members of the ballots group).', input: { type: 'object', properties: { voter: { type: 'string', maxLength: 4000 } }, required: ['voter'], additionalProperties: false }, topic: 'ballots', query: 'mine' }),
  },
});

export const POLL_REDUCER_SOURCE = pinApplicationInterface(pollProgramSource, { topic: 'poll', ...definition, diagnosticQuery: true });
export const BALLOTS_REDUCER_SOURCE = pinApplicationInterface(ballotsProgramSource, { topic: 'ballots', ...definition, diagnosticQuery: true });
export const imports = Object.freeze({ 'app/poll': POLL_REDUCER_SOURCE, 'app/ballots': BALLOTS_REDUCER_SOURCE });
export const topics = Object.freeze({
  poll: Object.freeze({ module: 'app/poll', initialState: { question: '', options: [] } }),
  ballots: Object.freeze({ module: 'app/ballots', initialState: { votes: {} } }),
});

/** The ballots key group: the page's writers (and stronger roles) vote; nobody else reads a ballot. */
export const groups = Object.freeze({ ballots: Object.freeze({ members: ['role:writer'], topics: ['ballots'] }) });

/**
 * The proved tally (Chronolog's `PageSequenceProgram`): of the signed `vote` commands on `ballots`,
 * each voter key's last, counted per choice. The receipts prove exactly this program over exactly
 * the covered ballots; the certificate shows their ids' commitment and count, never a ballot.
 */
export const TALLY_PROGRAM = Object.freeze(/** @type {const} */ ({
  profile: { kind: 'signed-updates' },
  filter: { op: 'and', args: [
    { op: 'eq', left: { op: 'field', path: ['topic'] }, right: { op: 'literal', value: 'ballots' } },
    { op: 'eq', left: { op: 'field', path: ['command'] }, right: { op: 'literal', value: 'vote' } },
  ] },
  distinct: { op: 'field', path: ['author'] },
  output: { kind: 'tally', key: { op: 'field', path: ['input', 'arguments', 'choice'] } },
}));
export const TALLY_PROJECTION = Object.freeze({ kind: /** @type {const} */ ('page-sequence'), program: TALLY_PROGRAM });

/** How many members of the ballots group attest a tally before it is delivered (declared in the log's signed consent). */
export const TALLY_QUORUM = 2;

/**
 * The page's verified observations (session/log-observations.mjs): the tally as a proved export of
 * the ballots domain, consented on the log to anyone (`to: '*'`) with a quorum of `TALLY_QUORUM`
 * attesting members, the attested result delivered to the page itself (`deliver: 'self'`), and an
 * outbox in the public domain.
 */
export const observations = Object.freeze({
  // evidence: 'proof': shared with its proof (or members' attestations) only, never by a replay
  // (which would hand over the ballots)
  exports: Object.freeze([Object.freeze({ name: 'tally', topic: 'ballots', projection: TALLY_PROJECTION, evidence: 'proof', to: '*', quorum: TALLY_QUORUM, deliver: 'self' })]),
  outbox: true,
});
