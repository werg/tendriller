// What a device that waits for approval says, and what an approver reads about it: one set of words
// for the connection line, Devices and access, Home and an encrypted page's first screen.

/** @typedef {import('@tendriller/core/log-admission').ApprovalNeeded} ApprovalNeeded */

const people = (/** @type {number} */ n) => (n === 1 ? 'One more approver of this page has' : `${n} more approvers of this page have`);

/**
 * The waiting device's own words; `approval` is `state.approval` (null: an administrator alone lets it in).
 * `code`: the page has a recovery code (`state.homeRecoveryEnabled`), which lets a device of its person in.
 * @param {ApprovalNeeded | null | undefined} approval
 * @param {{ code?: boolean }} [page]
 * @returns {{ title: string, detail: string }}
 */
export function waitingApprovalWords(approval, { code: recoverable = false } = {}) {
  if (!approval) return { title: 'Waiting for approval', detail: `This page lets each device in by hand. An administrator approves this one under Devices and access on a device that is already in.${recoverable ? ' If you saved a recovery code, it lets this device in too.' : ''}` };
  const { own, code, missing } = approval;
  if (own === 'confirmed') return { title: 'You confirmed this device', detail: `${people(missing)} to confirm it too. It opens by itself then.` };
  // One of the missing is this person
  const others = missing > 1 ? ` ${people(missing - 1)} to confirm it too.` : '';
  if (own === 'device') return { title: 'Confirm this on your other device', detail: `Open this page on a device of yours that is already in: the request is at the top of Devices and access.${code ? ' Without one, use your recovery code.' : ''}${others}` };
  if (code) return { title: 'Confirm this with your recovery code', detail: `None of your other devices is in this page.${others}` };
  return { title: 'Waiting for approval', detail: `${people(missing)} to confirm this device.` };
}

/**
 * What an approver reads beside a request: how far it is, and what is left.
 * @param {ApprovalNeeded} approval
 * @returns {string}
 */
export function confirmationsText({ missing, threshold, confirmed, ownerFirst }) {
  const done = threshold - missing;
  if (ownerFirst) return 'An owner confirms this device first, on a device of theirs or with a recovery code. Then you can.';
  if (confirmed) return `You confirmed. ${people(missing)} to confirm too.`;
  if (threshold === 1) return 'Your confirmation lets it in.';
  return `${done} of ${threshold} approvers confirmed.${missing === 1 ? ' Yours lets it in.' : ''}`;
}
