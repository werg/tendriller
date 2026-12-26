// Someone signed in has Tendriller's own dock (Chat, voice, Page options) in the taskbar's tray, as
// on any page. A visitor without an account has no dock: Page options (Share & invite, Agents & MCP,
// Voice, Sync & connections, App & offline, Device & diagnostics) is a row in Settings that opens the
// same menu, and Chat is the taskbar's pin inside a Shared VM. When Page options wants a look (a new version, guests waiting, errors, a notice) the
// row and the Settings gear carry its dot, and their names say why.
//
//   pageOptionsLabel(status)   { gear, row } accessible names for a `hostUi.status()`
//   mountPageOptions({ ... })  wires the row and the gear's dot; returns a stop function
//   hostDock({ ... })          answers `show(signedIn)`: the dock, or the row and the pin

import type { RuntimeChat, RuntimeHostUi, RuntimePageOptionsStatus } from '@tendriller/core/contract';

export type Status = RuntimePageOptionsStatus;

/** What the gear and the row are called for `status` (`{ attention, tone, reason }`). */
export function pageOptionsLabel(status: Status | null | undefined) {
  const reason = status?.attention ? status.reason || 'Needs attention' : null;
  return {
    gear: reason ? `Settings, ${reason.toLowerCase()}` : 'Settings',
    row: reason ? `Page options: ${reason}` : 'Page options',
  };
}

export interface MountPageOptionsOptions {
  hostUi?: Pick<RuntimeHostUi, 'openPageOptions' | 'status' | 'onStatus'> | null;
  row?: HTMLElement | null;
  button?: HTMLElement | null;
  dot?: HTMLElement | null;
  gear?: HTMLElement | null;
  gearDot?: HTMLElement | null;
  closeSettings?: () => unknown;
}

export function mountPageOptions({ hostUi, row, button, dot, gear, gearDot, closeSettings = () => {} }: MountPageOptionsOptions) {
  if (!row || !button) return () => {};
  const show = (status: Status | null) => {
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
  row.hidden = !hostUi;
  if (!hostUi) { show(null); return () => {}; }
  button.onclick = () => {
    closeSettings();
    // Focus returns to the gear when the menu or its dialog closes
    gear?.focus();
    hostUi.openPageOptions();
  };
  show(hostUi.status());
  return hostUi.onStatus(show);
}

export interface HostDockParts {
  hostUi?: RuntimeHostUi | null;
  chat?: Pick<RuntimeChat, 'configure'> | null;
  root: { toggleAttribute(name: string, on: boolean): unknown };
  options: MountPageOptionsOptions;
}

export function hostDock({ hostUi, chat, root, options }: HostDockParts): (signedIn: boolean) => void {
  let shown: boolean | null = null;
  let undo = () => {}, stop = () => {};
  return signedIn => {
    if (signedIn === shown) return;
    shown = signedIn;
    undo(); stop();
    undo = hostUi?.configure({ pageOptions: signedIn ? 'floating' : 'page' }) ?? (() => {});
    stop = mountPageOptions({ ...options, hostUi: signedIn ? null : hostUi });
    chat?.configure({ hidden: !signedIn });
    root.toggleAttribute('data-host-dock', signedIn);
  };
}
