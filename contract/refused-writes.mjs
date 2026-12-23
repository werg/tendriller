// What people, agents and tools say about a write the page refused (`LogRefusal`,
// session/refused-writes.mjs): what it was, why, and what to do. Pure, so the page's notice, the
// CLI, MCP and diagnostics say the same.

/** @typedef {{ readonly topic?: string, readonly command?: string, readonly input?: unknown }} RefusedUpdate */
/** @typedef {{ readonly operationId: string, readonly code: string, readonly reason?: string, readonly late: boolean, readonly authorTimeMs: number, readonly updates: readonly RefusedUpdate[] }} RefusedWrite A `LogRefusal`. */
/**
 * @typedef {object} RefusalWords
 * @property {string} title Why, one sentence.
 * @property {string} next What to do.
 * @property {boolean} again Whether the same write, made now, can go through.
 * @property {string} [heading] What stands before the write's text, if not "Not saved".
 * @property {string} [group] What several of its kind are called, if not "changes were not saved".
 */

const AGAIN = 'Send it again to make it now.';
/** @type {Readonly<Record<string, RefusalWords>>} */
const WORDS = Object.freeze({
  UNAUTHORIZED: { title: 'You may not make this change here.', next: 'Ask an administrator of this page for access, then send it again.', again: true },
  late: { title: 'It reached the page too late to count.', next: `It was made offline too long ago. ${AGAIN}`, again: true },
  undetermined: { title: 'The page could not settle whether this change counts.', next: AGAIN, again: true },
  quota: { title: 'There were too many changes at once.', next: 'Wait a minute, then send it again.', again: true },
  INGRESS_RATE_LIMITED: { title: 'There were too many changes at once.', next: 'Wait a minute, then send it again.', again: true },
  ASSUMPTION_FAILED: { title: 'Somebody changed the same thing first.', next: 'Look at how it is now, then make your change again if it is still needed.', again: false },
  PRINCIPAL_SUSPENDED: { title: 'You no longer have access to this page.', next: 'Ask an administrator of this page to let you back in.', again: false },
  withdrawn: { title: 'An owner of this page took this change back.', next: 'It is gone from the page and does not come back by itself. Send it again to make it as a new change.', again: true,
    heading: 'Taken back', group: 'changes were taken back' },
  LOG_GONE: { title: 'This page no longer exists.', next: 'Copy what you want to keep.', again: false },
  fuel_exhausted: { title: 'It took more work than one change may.', next: 'Make it in smaller steps.', again: false },
});

/**
 * Why a write was refused, in plain words. A code this does not know is the page's own rule: it is
 * read out ("task_not_found": "task not found").
 * @param {unknown} code
 * @returns {RefusalWords}
 */
export function refusalWords(code) {
  const text = String(code ?? '');
  const known = WORDS[text] ?? WORDS[text.split(':')[0] ?? ''];
  if (known) return known;
  const said = words(text.split(':').pop() ?? '').toLowerCase();
  return { title: said && said.length <= 80 ? `The page's rules did not allow it: ${said}.` : 'The page\'s rules did not allow it.', next: 'Nothing of it was applied.', again: false };
}

/** `addTask`, `add_task`, `task/add`: "Add task". @param {string} name */
function words(name) {
  const text = name.replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/[_\-./]+/gu, ' ').trim();
  return text && text[0]?.toUpperCase() + text.slice(1).replace(/\b[A-Z](?=[a-z])/gu, c => c.toLowerCase());
}

const TEXT_KEYS = ['text', 'title', 'body', 'message', 'content', 'name', 'label', 'question', 'value'];
/** A routed command's input names the command again beside its arguments. @param {RefusedUpdate} update @returns {unknown} */
const argumentsOf = ({ input }) => {
  const routed = /** @type {{ command?: unknown, arguments?: unknown } | null | undefined} */ (input);
  return routed && typeof routed === 'object' && typeof routed.command === 'string' && 'arguments' in routed ? routed.arguments : input;
};
/** The command of an update, a routed one's own. @param {RefusedUpdate} update @returns {string} */
const commandOf = ({ command, input }) => {
  const routed = /** @type {{ command?: unknown, arguments?: unknown } | null | undefined} */ (input);
  return routed && typeof routed === 'object' && typeof routed.command === 'string' && 'arguments' in routed ? routed.command : command ?? '';
};
/** What somebody wrote in it, if it holds text for people. @param {RefusedUpdate} update */
function textOf(update) {
  const given = argumentsOf(update);
  if (typeof given === 'string') return given.trim();
  if (!given || typeof given !== 'object') return '';
  const fields = /** @type {Record<string, unknown>} */ (given);
  for (const key of TEXT_KEYS) { const value = fields[key]; if (typeof value === 'string' && value.trim()) return value.trim(); }
  return '';
}

/** The write's own text, one short line in quotes, or null. @param {Pick<RefusedWrite, 'updates'>} write */
export function quotedText({ updates }) {
  const text = (updates.map(textOf).find(Boolean) ?? '').split('\n')[0] ?? '';
  return text ? `“${text.length > 60 ? `${text.slice(0, 57).trimEnd()}…` : text}”` : null;
}

/** What the write did, by its command and text: `Add task “Buy milk”`. @param {Pick<RefusedWrite, 'updates'>} write */
export function describeWrite({ updates }) {
  const names = [...new Set(updates.map(u => words(commandOf(u))).filter(Boolean))];
  const what = names.length === 1 ? names[0] : names.length ? `${names.length} changes` : 'A change';
  return [what, quotedText({ updates })].filter(Boolean).join(' ');
}

/** What to copy so nothing written is lost: its texts, else its whole input. @param {Pick<RefusedWrite, 'updates'>} write */
export function writtenText({ updates }) {
  const texts = updates.map(textOf).filter(Boolean);
  if (texts.length) return texts.join('\n\n');
  const plain = (/** @type {string} */ _key, /** @type {unknown} */ value) => (value instanceof Uint8Array ? `${value.length} bytes` : typeof value === 'bigint' ? String(value) : value);
  const inputs = updates.map(argumentsOf).filter(input => input !== undefined && input !== null && JSON.stringify(input, plain) !== '{}');
  return inputs.length ? JSON.stringify(inputs.length === 1 ? inputs[0] : inputs, plain, 2) : '';
}

/**
 * Whether no person made the write: work a page does by itself, under an operation id that says so
 * (`wake.`, `sim.`, `background.`), and its own bookkeeping topics. It stays in diagnostics. A write
 * made right after its simulation is a person's: Chronolog names it `sim.` and 32 hex digits.
 * @param {{ readonly operationId?: string, readonly updates?: readonly RefusedUpdate[] }} write
 */
export const backgroundWrite = ({ operationId = '', updates = [] }) => /^(?:wake|background|sim(?!\.[\da-f]{32}$))\./u.test(operationId)
  || (updates.length > 0 && updates.every(u => u.topic === 'homeAccess' || u.topic?.startsWith('$') === true));

/** A refusal as tools list it. @param {RefusedWrite} write */
export function refusalReport(write) {
  const { title, next, again } = refusalWords(write.code);
  return { operationId: write.operationId, what: describeWrite(write), why: title, next, canSendAgain: again, code: write.code, ...(write.reason ? { reason: write.reason } : {}),
    ...(backgroundWrite(write) ? { background: true } : {}), late: write.late, at: new Date(write.authorTimeMs).toISOString() };
}
