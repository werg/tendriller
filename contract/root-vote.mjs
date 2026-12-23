// Commands that ask a page's members for a root run, wherever they are typed: the page's terminal,
// `tendril exec` or an agent's tool.

/** Whether a command asks the page's members for a root run: `sudo …`, `pkg add …`, `pkg remove …`. @param {string | null} [cmd] @param {readonly unknown[] | null} [argv] */
export function asksForRoot(cmd = null, argv = null) {
  const text = Array.isArray(argv) ? argv.slice(0, 2).map(String).join(' ') : String(cmd ?? '');
  return /(?:^|[;&|(\n])\s*(?:sudo|pkg\s+(?:add|remove))(?=\s|$)/u.test(text);
}

/**
 * What such a command is told about the vote: a page takes two members' votes (the Desktop's
 * DESKTOP_SUDO), and the shell says how many it asked for from the people it is told are present.
 */
export const ROOT_VOTE_ENV = Object.freeze({ CHRONOLOG_PRESENT: '2' });
