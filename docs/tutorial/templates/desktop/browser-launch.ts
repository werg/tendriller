// SPDX-License-Identifier: MIT
/**
 * Pure default-browser launcher contract for Chronolog OS Desktop (zero `@chronolog/browser`
 * imports so `shell-window.ts` stays lightweight and the browser viewer stays lazy-loaded).
 */

/**
 * Default `$BROWSER` value exposed to OS shells and foreground jobs so Python `webbrowser.open(...)`
 * and Unix tools emit `OSC 777;open-url;<url>` and launch the Desktop Browser app automatically.
 */
export const OS_BROWSER_ENV = "sh -c 'printf \"\\033]777;open-url;%s\\007\" \"$1\"' _ %s";

const BROWSER_ONLY_CMDS = new Set(['browser', 'chronolog-browser', 'sensible-browser', 'x-www-browser']);
const OPEN_CMDS = new Set(['open', 'xdg-open']);

/** Strip matching outer single or double quotes from a single shell argument token. */
function unquoteArg(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Whether a token looks like a web or localhost URL (as opposed to a VFS file path). */
function looksLikeUrl(target: string): boolean {
  if (/^https?:\/\/\S+$/iu.test(target)) return true;
  if (/^(?:localhost|[\w-]+\.localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?(?:[/?#]\S*)?$/iu.test(target)) return true;
  if (/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|dev|app|site|edu|gov|ai|co|uk|de|fr|jp|wiki|gg|me|xyz)(?::\d{1,5})?(?:[/?#]\S*)?$/iu.test(target)) return true;
  return false;
}

export type BrowserLaunchIntent =
  | { kind: 'browser'; url?: string }
  | { kind: 'file'; path: string };

/**
 * Parses top-level interactive browser/launcher commands (`browser`, `xdg-open`, `open`,
 * `sensible-browser`, `x-www-browser`) into a Desktop launch intent, or returns null for
 * ordinary shell commands (including pipelines / compound commands).
 */
export function parseBrowserLaunchCommand(cmd: string): BrowserLaunchIntent | null {
  const trimmed = cmd.trim();
  if (!trimmed || /[|;&<>`]/u.test(trimmed)) return null;
  const match = /^([A-Za-z0-9._-]+)(?:\s+(.+))?$/u.exec(trimmed);
  if (!match) return null;
  const prog = match[1] ?? '';
  const argRaw = (match[2] ?? '').trim();
  if (argRaw.startsWith('-')) return null;

  if (BROWSER_ONLY_CMDS.has(prog)) {
    const target = unquoteArg(argRaw);
    return target ? { kind: 'browser', url: target } : { kind: 'browser' };
  }
  if (OPEN_CMDS.has(prog) && argRaw) {
    const target = unquoteArg(argRaw);
    if (!target) return null;
    return looksLikeUrl(target) ? { kind: 'browser', url: target } : { kind: 'file', path: target };
  }
  return null;
}
