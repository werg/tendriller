// SPDX-License-Identifier: MIT
// Where the caret goes when a terminal command ends. A command can end long after Enter (a shell
// job, a write the page saves): by then the person may have moved on, to the taskbar, a dialog,
// the palette or another window. The terminal takes the caret back only if it still has it, or if
// nothing has it (focus fell to <body> while the command ran). Never from what the person chose.

/**
 * Whether a terminal (`container`) takes the caret back after a command: it has it, or nobody does.
 */
export function refocusAfterCommand(
  active: Node | null | undefined,
  container: { contains?: (node: Node) => boolean } | null | undefined,
  body: Node | null = null,
): boolean {
  return !active || active === body || Boolean(container?.contains?.(active));
}

/**
 * Whether a click on a link in a terminal follows it: with Ctrl (⌘ on a Mac) held, as in other
 * terminals, so that a click meant to put the caret in the terminal opens nothing. A tap follows it.
 * `touch`: the screen is worked with fingers.
 */
export function followsLink(
  event: { ctrlKey?: boolean; metaKey?: boolean },
  { touch = false }: { touch?: boolean } = {},
): boolean {
  return touch || Boolean(event.ctrlKey || event.metaKey);
}
