// Commands that may ask a page's members for a root run, wherever they are typed: the page's terminal,
// `tendril exec` or an agent's tool.

/**
 * Whether a command may ask the page's members for a root run: `sudo …`, and `pkg add …` or `pkg remove …`
 * for a name that is the image's or another member's.
 */
export function asksForRoot(cmd: string | null = null, argv: readonly unknown[] | null = null): boolean {
  const text = Array.isArray(argv) ? argv.slice(0, 2).map(String).join(' ') : String(cmd ?? '');
  return /(?:^|[;&|(\n])\s*(?:sudo|pkg\s+(?:add|remove))(?=\s|$)/u.test(text);
}

/**
 * What such a command is told about the vote: a page takes two members' votes (the Desktop's
 * DESKTOP_SUDO), and the shell says how many it asked for from the people it is told are present.
 */
export const ROOT_VOTE_ENV = Object.freeze({ CHRONOLOG_PRESENT: '2' });
