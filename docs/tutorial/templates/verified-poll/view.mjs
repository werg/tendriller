// What the page reads through its definition session. A named query answers the envelope
// `{ applicationId, revision, value }`: the page shows `value`. Reads include this device's own
// writes before the host settles them (`provisional`): an app never waits for finality to show them.

/**
 * The page's definition session: a named query answers the envelope.
 * @typedef {object} PollSession
 * @property {(name: string, input: null, options: { provisional: boolean }) => Promise<unknown>} query
 * @property {{ canAuthor?: boolean }} [status]
 */
/** @typedef {{ question: string, options: string[] }} Poll */
/**
 * A followed tally connection's state (`session.observations.get`), as far as the page reads it.
 * @typedef {object} TallyState
 * @property {string} [status]
 * @property {string | null} [evidence]
 * @property {{ present?: boolean, value?: unknown } | null} [result]
 * @property {{ quorum?: number } | null} [consent]
 * @property {{ count?: number } | null} [coverage]
 */

/** The asked question and its answers, or null before anyone asked. @param {PollSession} session @returns {Promise<Poll | null>} */
export async function readPoll(session) {
  const { value } = /** @type {{ value?: Partial<Poll> | null }} */ (await session.query('poll', null, { provisional: true }));
  return value && typeof value === 'object' && typeof value.question === 'string' && value.question ? /** @type {Poll} */ (value) : null;
}

/** How many voter keys voted (only members of the ballots group fold the ballots). @param {PollSession} session */
export async function readBallotCount(session) {
  const { value } = /** @type {{ value?: unknown }} */ (await session.query('count', null, { provisional: true }));
  return typeof value === 'number' ? value : null;
}

// The states in which this device verified a tally (an older or a differently covering one is still
// verified), and what each adds to its line. Pending, conflicting or unknown states verified none.
const VERIFIED = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({ verified: '', behind: ', older than what this device has seen', incomparable: ', covering other ballots than others seen' }));

/**
 * The tally this device verified (`{ option: count }`), or null: only a verified state's result, by
 * evidence this page names. A conflicting or pending connection's result is no tally to show.
 * @param {TallyState | null | undefined} verified
 * @returns {Record<string, number> | null}
 */
export function verifiedCounts(verified) {
  if (!verified || !Object.hasOwn(VERIFIED, verified.status ?? '') || !verified.result?.present) return null;
  if (!['attested', 'replay', 'page-proof'].includes(verified.evidence ?? '')) return null;
  const value = verified.result.value;
  return value && typeof value === 'object' ? /** @type {Record<string, number>} */ (value) : null;
}

/**
 * The words under the tally: which evidence this device verified it by, or what it waits for.
 * `verified` is the connection's state (`session.observations.get`), `quorum` how many members the
 * log declares attest the tally (`TALLY_QUORUM`).
 * @param {TallyState | null | undefined} verified @param {number} quorum
 */
export function tallyLine(verified, quorum) {
  if (verified?.status === 'conflict') return 'Conflicting tallies: do not rely on any of them.';
  const counts = verifiedCounts(verified);
  if (!verified || !counts) return `No verified tally yet: ${quorum} members attest it once they hold the same ballots, or the owner's agent proves it (page_observation_prove).`;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const kind = verified.evidence === 'attested' ? `Attested by ${verified.consent?.quorum ?? quorum} members`
    : verified.evidence === 'replay' ? 'Replayed from the signed ballots' : 'Proved';
  return `${kind}${VERIFIED[verified.status ?? '']}: ${total} ballot${total === 1 ? '' : 's'} counted (${verified.coverage?.count ?? '?'} signed ballots covered)`;
}

/**
 * The ballot count this device can fold, or null when it cannot vote (yet): a device votes once it
 * can author and holds the ballots group's key, which an admitted device receives after the page
 * opened. Read it again whenever the session's status changes.
 * @param {PollSession} session
 */
export async function readVoterCount(session) {
  if (!session.status?.canAuthor) return null;
  return readBallotCount(session).catch(() => null);
}
