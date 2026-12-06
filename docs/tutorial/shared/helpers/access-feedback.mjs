/** Human-facing recovery instructions. Raw protocol errors belong in diagnostic details. */
export function accessFeedback(error, fallback = 'We could not confirm that change. Try again to check the same request.') {
  const code = String(error?.code ?? error?.message ?? error ?? '');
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
