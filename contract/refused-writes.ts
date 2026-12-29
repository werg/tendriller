// What people, agents and tools say about a write the page refused (`LogRefusal`,
// session/refused-writes.mjs): what it was, why, and what to do. Pure, so the page's notice, the
// CLI, MCP and diagnostics say the same.

export interface RefusedUpdate {
  readonly topic?: string;
  readonly command?: string;
  readonly input?: unknown;
}

/** A `LogRefusal`. */
export interface RefusedWrite {
  readonly operationId: string;
  readonly code: string;
  readonly reason?: string;
  readonly late: boolean;
  readonly authorTimeMs: number;
  readonly updates: readonly RefusedUpdate[];
}

export interface RefusalWords {
  /** Why, one sentence. */
  title: string;
  /** What to do. */
  next: string;
  /** Whether the same write, made now, can go through. */
  again: boolean;
  /** What stands before the write's text, if not "Not saved". */
  heading?: string;
  /** What several of its kind are called, if not "changes were not saved". */
  group?: string;
}

export interface RefusalReport {
  operationId: string;
  what: string;
  why: string;
  next: string;
  canSendAgain: boolean;
  code: string;
  reason?: string;
  background?: true;
  late: boolean;
  at: string;
}

const AGAIN = 'Send it again to make it now.';
const WORDS: Readonly<Record<string, RefusalWords>> = Object.freeze({
  UNAUTHORIZED: { title: 'You may not make this change here.', next: 'Ask an administrator of this page for access, then send it again.', again: true },
  late: { title: 'It reached the page too late to count.', next: `It was made offline too long ago. ${AGAIN}`, again: true },
  undetermined: { title: 'The page could not settle whether this change counts.', next: AGAIN, again: true },
  quota: { title: 'There were too many changes at once.', next: 'Wait a minute, then send it again.', again: true },
  INGRESS_RATE_LIMITED: { title: 'There were too many changes at once.', next: 'Wait a minute, then send it again.', again: true },
  ASSUMPTION_FAILED: { title: 'Somebody changed the same thing first.', next: 'Look at how it is now, then make your change again if it is still needed.', again: false },
  PRINCIPAL_SUSPENDED: { title: 'You no longer have access to this page.', next: 'Ask an administrator of this page to let you back in.', again: false },
  withdrawn: {
    title: 'An owner of this page took this change back.',
    next: 'It is gone from the page and does not come back by itself. Send it again to make it as a new change.',
    again: true,
    heading: 'Taken back',
    group: 'changes were taken back',
  },
  LOG_GONE: { title: 'This page no longer exists.', next: 'Copy what you want to keep.', again: false },
  fuel_exhausted: { title: 'It took more work than one change may.', next: 'Make it in smaller steps.', again: false },
});

/**
 * Why a write was refused, in plain words. A code this does not know is the page's own rule: it is
 * read out ("task_not_found": "task not found").
 */
export function refusalWords(code: unknown): RefusalWords {
  const text = String(code ?? '');
  const known = WORDS[text] ?? WORDS[text.split(':')[0] ?? ''];
  if (known) return known;
  const said = words(text.split(':').pop() ?? '').toLowerCase();
  return { title: said && said.length <= 80 ? `The page's rules did not allow it: ${said}.` : "The page's rules did not allow it.", next: 'Nothing of it was applied.', again: false };
}

/** `addTask`, `add_task`, `task/add`: "Add task". */
function words(name: string): string {
  const text = name.replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/[_\-./]+/gu, ' ').trim();
  return text && text[0]?.toUpperCase() + text.slice(1).replace(/\b[A-Z](?=[a-z])/gu, c => c.toLowerCase());
}

const TEXT_KEYS = ['text', 'title', 'body', 'message', 'content', 'name', 'label', 'question', 'value'];

/** A routed command's input names the command again beside its arguments. */
const argumentsOf = ({ input }: RefusedUpdate): unknown => {
  const routed = input as { command?: unknown; arguments?: unknown } | null | undefined;
  return routed && typeof routed === 'object' && typeof routed.command === 'string' && 'arguments' in routed ? routed.arguments : input;
};

/** The command of an update, a routed one's own. */
const commandOf = ({ command, input }: RefusedUpdate): string => {
  const routed = input as { command?: unknown; arguments?: unknown } | null | undefined;
  return routed && typeof routed === 'object' && typeof routed.command === 'string' && 'arguments' in routed ? routed.command : command ?? '';
};

/** What somebody wrote in it, if it holds text for people. */
function textOf(update: RefusedUpdate): string {
  const given = argumentsOf(update);
  if (typeof given === 'string') return given.trim();
  if (!given || typeof given !== 'object') return '';
  const fields = given as Record<string, unknown>;
  for (const key of TEXT_KEYS) {
    const value = fields[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** The write's own text, one short line in quotes, or null. */
export function quotedText({ updates }: Pick<RefusedWrite, 'updates'>): string | null {
  const text = (updates.map(textOf).find(Boolean) ?? '').split('\n')[0] ?? '';
  return text ? `“${text.length > 60 ? `${text.slice(0, 57).trimEnd()}…` : text}”` : null;
}

/** What the write did, by its command and text: `Add task “Buy milk”`. */
export function describeWrite({ updates }: Pick<RefusedWrite, 'updates'>): string {
  const names = [...new Set(updates.map(u => words(commandOf(u))).filter(Boolean))];
  const what = names.length === 1 ? names[0] : names.length ? `${names.length} changes` : 'A change';
  return [what, quotedText({ updates })].filter(Boolean).join(' ');
}

/** What to copy so nothing written is lost: its texts, else its whole input. */
export function writtenText({ updates }: Pick<RefusedWrite, 'updates'>): string {
  const texts = updates.map(textOf).filter(Boolean);
  if (texts.length) return texts.join('\n\n');
  const plain = (_key: string, value: unknown): unknown =>
    value instanceof Uint8Array ? `${value.length} bytes` : typeof value === 'bigint' ? String(value) : value;
  const inputs = updates.map(argumentsOf).filter(input => input !== undefined && input !== null && JSON.stringify(input, plain) !== '{}');
  return inputs.length ? JSON.stringify(inputs.length === 1 ? inputs[0] : inputs, plain, 2) : '';
}

/**
 * Whether no person made the write: work a page does by itself, under an operation id that says so
 * (`wake.`, `sim.`, `background.`), its own bookkeeping topics, and the ticks a live game puts in the
 * log (`live` on a process tree), which its run writes again from where the log is when another
 * player's came first. It stays in diagnostics. A write
 * made right after its simulation is a person's: Chronolog names it `sim.` and 32 hex digits.
 */
export const backgroundWrite = ({ operationId = '', updates = [] }: { readonly operationId?: string; readonly updates?: readonly RefusedUpdate[] }): boolean =>
  /^(?:wake|background|sim(?!\.[\da-f]{32}$))\./u.test(operationId)
  || (updates.length > 0 && updates.every(u => u.topic === 'access' || u.topic?.startsWith('$') === true ||
    (u.topic?.startsWith('proc-tree/') === true && commandOf(u) === 'live')));

/** A refusal as tools list it. */
export function refusalReport(write: RefusedWrite): RefusalReport {
  const { title, next, again } = refusalWords(write.code);
  return {
    operationId: write.operationId,
    what: describeWrite(write),
    why: title,
    next,
    canSendAgain: again,
    code: write.code,
    ...(write.reason ? { reason: write.reason } : {}),
    ...(backgroundWrite(write) ? { background: true } : {}),
    late: write.late,
    at: new Date(write.authorTimeMs).toISOString(),
  };
}
