// What the page reads through its definition session. A named query answers the envelope
// `{ applicationId, revision, value }`: the page shows `value`. Reads include this device's own
// writes before the host settles them (`provisional`): an app never waits for finality to show them.

/** The asked question and its answers, or null before anyone asked. */
export async function readPoll(session) {
  const { value } = await session.query('poll', null, { provisional: true });
  return value && typeof value === 'object' && typeof value.question === 'string' && value.question ? value : null;
}

/** How many voter keys voted (only members of the ballots group fold the ballots). */
export async function readBallotCount(session) {
  const { value } = await session.query('count', null, { provisional: true });
  return typeof value === 'number' ? value : null;
}

/**
 * The ballot count this device can fold, or null when it cannot vote (yet): a device votes once it
 * can author and holds the ballots group's key, which an admitted device receives after the page
 * opened. Read it again whenever the session's status changes.
 */
export async function readVoterCount(session) {
  if (!session.status?.canAuthor) return null;
  return readBallotCount(session).catch(() => null);
}
