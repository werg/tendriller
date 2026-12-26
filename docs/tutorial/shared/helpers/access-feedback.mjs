/**
 * Human-facing recovery instructions. Raw protocol errors belong in diagnostic details.
 * @param {unknown} error An Error, a code or a message.
 * @param {string} [fallback]
 * @returns {string}
 */
export function accessFeedback(error, fallback = 'We could not confirm that change. Try again to check the same request.') {
  const thrown = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (error);
  const code = String(thrown?.code ?? thrown?.message ?? error ?? '');
  // Thrown with the reason in plain words (session/log-governance.mjs, log-removal.mjs, log-home-removal.mjs, log-approval.mjs)
  if (/^(?:AUTHORITY_QUORUM_LOCKOUT|AUTHORITY_DEVICE_RETURNED|HOME_REMOVAL_|QUORUM_|APPROVAL_)/.test(code) && typeof thrown?.message === 'string' && !thrown.message.startsWith(code)) return thrown.message;
  if (/cancel|not approved|declin/i.test(code)) return 'Request closed. Any approvals already saved are kept. You can try again when you are ready.';
  if (/window.*closed|HOME_WINDOW_CLOSED/i.test(code)) return 'The Home window was closed before approval finished. Choose Open Home to try again.';
  if (/popup|Allow a Home window|HOME_POPUP_BLOCKED/i.test(code)) return 'Your browser blocked the Home window. Allow pop-ups for this page, then choose Open Home again.';
  if (/timed? ?out|TIMEOUT|AbortError|fetch|network|offline|unreachable/i.test(code)) return 'We could not finish connecting. Check your connection, then try again. If Home is open, finish the request there first.';
  if (/DEVICE_GROUP_RETIRED/.test(code)) return 'This browser group was removed. Use another connected browser to approve a new browser identity, then reconnect your pages.';
  if (/HOME_MANAGER_REMOVAL/.test(code)) return 'This device is a manager. In Change who can approve access, remove it from the manager list and approve that change first. Then remove the device here.';
  if (/ADMISSION_SELF_REMOVAL/.test(code)) return 'Use another device that manages this Home to remove this device.';
  if (/CONTROLLER_CHANGED/i.test(code)) return 'Access settings changed while you were reviewing. Check the latest details and review the request again.';
  if (/CONTROLLER|controller device|administrator|NOT_AUTHORIZED|permission/i.test(code)) return 'This device cannot approve this change. Open Home on a device you already use to manage access, or ask a manager to approve it.';
  if (/OBSERVATION_INPUTS_REQUIRED/.test(code)) return 'Your Home or linked page needs more history to confirm access. Open it on a connected device, let it sync, then request access again.';
  if (/HISTORY|DEPENDENC|pending|incomplete/i.test(code)) return 'This device is still checking recent changes. Keep it online, then try again. Your saved work is still here.';
  if (/ROOT|root|MISMATCH|INVALID|digest|verification|verify|SEALED|POLICY/i.test(code)) return 'This request could not be verified. Ask for a new invitation or reopen the page from your Home.';
  return fallback;
}

/**
 * What a new invite link lets whoever holds it do, plainly (the devices view's share control). A link
 * that carries the page key (`carriesKeys`) reads the page with nobody else online; a public one
 * does so for anyone who has it.
 * @param {{ carriesKeys?: boolean } | null | undefined} invite
 * @param {{ kind?: string, email?: string, max?: number | null } | null | undefined} binding Whom the link is bound to.
 * @returns {string}
 */
export function inviteLinkHint(invite, binding) {
  const again = ' This page won’t show it again.';
  if (!invite?.carriesKeys) return binding?.kind === 'public' ? `Anyone with this link can join until it expires or you revoke it.${again}` : `Send it only to them: the link is the key.${again}`;
  if (binding?.kind === 'public') return `Anyone with this link can read this page, even when nobody else is online, until it expires or you revoke it.${again}`;
  if (binding?.kind === 'email') return `Only ${binding.email}, signed in, can use it. It opens the page even when nobody else is online.${again}`;
  return `Whoever opens this link first can read this page, even when nobody else is online. Send it only to them.${again}`;
}

/**
 * Whether this device is the only way into the page: no other device, no recovery code, passkey or
 * trusted contacts, and no key the host keeps. `without`: members about to leave.
 * @param {import('@tendriller/core/log-admission').AdmissionState | null | undefined} state
 * @param {readonly string[]} [without]
 */
export const onlyWayIn = (state, without = []) => state?.phase === 'admitted' && state.administrator && !state.recovery
  && !state.members.some(m => !m.self && !m.visiting && !without.includes(m.principalId ?? m.publicKey) && !m.scopes?.some(scope => scope.startsWith('keyring:invite')));

/**
 * Translate reducer/SQL rejection codes (`rls_denied:<table>:<op>`, `admin_required`,
 * `writer_required`, `STALE`, `not_found`, etc.) into consistent plain-language feedback.
 * Accepts either a raw rejection code string or a materialized result object (`{ rejectionCode }`).
 * @param {string | { readonly rejectionCode?: string | null } | null | undefined} rejectionOrResult
 * @param {Readonly<Record<string, string>>} [customMap]
 * @param {string} [fallback]
 * @returns {string}
 */
export function rejectionFeedback(rejectionOrResult, customMap = {}, fallback = customMap.fallback ?? 'That change was not accepted.') {
  const raw = typeof rejectionOrResult === 'object' && rejectionOrResult !== null
    ? rejectionOrResult.rejectionCode
    : rejectionOrResult;
  const code = String(raw ?? '').trim();
  if (!code) return fallback;
  if (Object.hasOwn(customMap, code) && code !== 'fallback') return customMap[code];
  const lower = code.toLowerCase();
  if (lower.startsWith('rls_denied') || lower.includes('rls')) {
    return 'You do not have permission to change that record. Ask its owner or an administrator for access.';
  }
  if (lower === 'admin_required' || lower === 'administrator_required') {
    return 'Only a page administrator can make that change.';
  }
  if (lower === 'writer_required') {
    return 'Only writers and administrators can edit this page.';
  }
  if (lower === 'stale' || lower === 'conflict') {
    return 'Someone else changed this item first. Review the latest version and try again.';
  }
  if (lower === 'not_found') {
    return 'That item no longer exists.';
  }
  return fallback;
}
