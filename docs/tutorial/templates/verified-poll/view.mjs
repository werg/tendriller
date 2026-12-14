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
