// SPDX-License-Identifier: MIT
// Where the caret goes when a terminal command ends. A command can end long after Enter (a shell
// job, a write the page saves): by then the person may have moved on, to the taskbar, a dialog,
// the palette or another window. The terminal takes the caret back only if it still has it, or if
// nothing has it (focus fell to <body> while the command ran). Never from what the person chose.

/**
 * Whether a terminal (`container`) takes the caret back after a command: it has it, or nobody does.
 * @param {Node | null | undefined} active The focused element.
 * @param {{ contains?: (node: Node) => boolean } | null | undefined} container
 * @param {Node | null} [body]
 */
export function refocusAfterCommand(active, container, body = null) {
  return !active || active === body || Boolean(container?.contains?.(active));
}
