// The runtime's Page options (Share & invite, Agents & MCP, Voice, Sync & connections, App &
// offline, Device & diagnostics) live in the Desktop's Settings popover, not in a floating corner
// button: page.mjs configures `tendril.hostUi` with `pageOptions: 'page'`, and this row opens the
// same menu. When Page options wants a look (a new version, guests waiting, errors, a notice) the
// row and the Settings gear carry its dot, and their names say why.
//
//   pageOptionsLabel(status)   { gear, row } accessible names for a `hostUi.status()`
//   mountPageOptions({ ... })  wires the row and the gear's dot; returns a stop function

/** @typedef {import('@tendriller/core/contract').RuntimePageOptionsStatus} Status */

/** What the gear and the row are called for `status` (`{ attention, tone, reason }`). */
export function pageOptionsLabel(/** @type {Status | null | undefined} */ status) {
  const reason = status?.attention ? status.reason || 'Needs attention' : null;
  return {
    gear: reason ? `Settings, ${reason.toLowerCase()}` : 'Settings',
    row: reason ? `Page options: ${reason}` : 'Page options',
  };
}

/**
 * @param {{ hostUi?: Pick<import('@tendriller/core/contract').RuntimeHostUi, 'openPageOptions' | 'status' | 'onStatus'> | null, row?: HTMLElement | null, button?: HTMLElement | null, dot?: HTMLElement | null, gear?: HTMLElement | null, gearDot?: HTMLElement | null, closeSettings?: () => unknown }} options
 */
export function mountPageOptions({ hostUi, row, button, dot, gear, gearDot, closeSettings = () => {} }) {
  if (!row || !button) return () => {};
  if (!hostUi) { row.hidden = true; return () => {}; }
  row.hidden = false;
  button.onclick = () => {
    closeSettings();
    // Focus returns to the gear when the menu or its dialog closes
    gear?.focus();
    hostUi.openPageOptions();
  };
  const show = (/** @type {Status} */ status) => {
    const { gear: gearName, row: rowName } = pageOptionsLabel(status);
    for (const node of [dot, gearDot]) {
      if (!node) continue;
      node.hidden = !status?.attention;
      if (status?.tone) node.dataset.tone = status.tone; else delete node.dataset.tone;
    }
    button.setAttribute('aria-label', rowName);
    if (gear) {
      gear.setAttribute('aria-label', gearName);
      gear.title = status?.attention ? `Settings & customize · ${status.reason || 'Page options needs a look'}` : 'Settings & customize';
    }
  };
  show(hostUi.status());
  return hostUi.onStatus(show);
}
