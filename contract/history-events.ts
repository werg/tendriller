// Commands as they happen, read from an application session's history (`history()` of a
// `LogApplicationSession` or an owner session): what `tendril data events`, `tendril watch --events` and
// MCP `read_application_events` deliver. Nothing here waits for finality.
//
// A read lists the final commands from the cursor in authored order and, once it has caught up,
// the provisional ones as this device folds them (`final: false`). The cursor is stable: the final
// history's place (final pages never change) plus each provisional command already delivered, with
// a digest of its outcomes. So a provisional command is delivered once, as soon as it is folded,
// and delivered again only when something changes:
// - its outcome changes in the fold (an earlier-authored write arrived): `revised: true`;
// - it settles with another outcome than the one delivered: `final: true, revised: true` (settling
//   with the same outcome delivers nothing more);
// - it leaves the fold without settling (the service or the log's signers refused it, or it was
//   withdrawn): `{ domain, factId, final: false, refused: true, parts: [] }`.

/** A command as `history()` lists it. */
export interface HistoryCommandPart {
  readonly kind?: string;
  readonly topic: string;
  readonly command?: string;
  readonly input?: unknown;
  readonly outcome?: 'accepted' | 'rejected' | 'fuel_exhausted' | 'yielded';
  readonly reason?: string;
}

export interface HistoryCommand {
  readonly domain: string;
  readonly factId: string;
  readonly authorHex?: string;
  readonly authorTimeMs?: number | null;
  readonly withdrawn?: true;
  readonly parts: readonly HistoryCommandPart[];
  readonly final?: boolean;
}

/**
 * A command with how this event relates to an earlier delivery. `final`: settled, so its place and
 * outcome never change. `revised`: delivered before with another outcome. `refused`: delivered
 * before, then left the fold without settling (refused or withdrawn); `parts` is empty.
 */
export interface HistoryEvent extends HistoryCommand {
  readonly final: boolean;
  readonly revised?: true;
  readonly refused?: true;
}

export interface HistoryEventsPage {
  readonly commands: readonly HistoryEvent[];
  readonly next: string;
  readonly more: boolean;
}

export interface HistoryPage {
  readonly commands: readonly HistoryCommand[];
  readonly next: string;
  readonly more: boolean;
}

export interface HistorySource {
  history(params: {
    readonly topics?: readonly string[];
    readonly cursor?: string;
    readonly limit?: number;
    readonly final?: boolean;
  }): HistoryPage | Promise<HistoryPage>;
}

/** A provisional command already delivered: its outcomes' digest and its domain. */
export interface DeliveredCommand {
  readonly digest: string;
  readonly domain: string;
}

const PREFIX = 'ev1.';
const PAGE = 256;
/** Provisional commands a cursor remembers at most; past that a read reports `more` and stops. */
export const HISTORY_EVENTS_MAX_PENDING = 2048;

/** A short digest of what a command's fold says (outcomes, reasons, withdrawn). */
function outcomeDigest(command: HistoryCommand): string {
  const text = JSON.stringify([command.withdrawn === true, (command.parts ?? []).map(part => [part.outcome ?? '', part.reason ?? ''])]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(16).padStart(8, '0');
}

const invalidCursor = (): Error & { code: string } =>
  Object.assign(Error('Pass the cursor a previous events read returned.'), { code: 'HISTORY_CURSOR_INVALID' });

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function fromBase64Url(text: string): string {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
}

/** `{ final, pending }`: the final history's cursor (null: the start) and the delivered provisional commands. */
export function decodeHistoryEventsCursor(cursor: string | null | undefined): {
  readonly final: string | null;
  readonly pending: Map<string, DeliveredCommand>;
} {
  if (cursor === undefined || cursor === null || cursor === '') return { final: null, pending: new Map() };
  if (typeof cursor !== 'string' || !cursor.startsWith(PREFIX)) throw invalidCursor();
  let value: unknown;
  try { value = JSON.parse(fromBase64Url(cursor.slice(PREFIX.length))); } catch { throw invalidCursor(); }
  if (!value || typeof value !== 'object') throw invalidCursor();
  const obj = value as { f?: unknown; d?: unknown };
  if ((obj.f !== null && typeof obj.f !== 'string') || !Array.isArray(obj.d)) throw invalidCursor();
  const pending = new Map<string, DeliveredCommand>();
  for (const entry of obj.d) {
    if (!Array.isArray(entry) || entry.length !== 3 || !entry.every(item => typeof item === 'string')) throw invalidCursor();
    const [factId, digest, domain] = entry;
    if (factId === undefined || digest === undefined || domain === undefined) throw invalidCursor();
    pending.set(factId, { digest, domain });
  }
  return { final: obj.f, pending };
}

export function encodeHistoryEventsCursor({ final, pending }: {
  readonly final: string | null;
  readonly pending: ReadonlyMap<string, DeliveredCommand>;
}): string {
  return PREFIX + toBase64Url(JSON.stringify({ f: final, d: [...pending].map(([factId, { digest, domain }]) => [factId, digest, domain]) }));
}

export interface ReadHistoryEventsOptions {
  readonly cursor?: string;
  readonly topics?: readonly string[];
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

/**
 * One page of events from `session.history` (sync or async) after `cursor`: `{ commands, next,
 * more }`. Each command is a history command with `final`, and `revised` or `refused` when it was
 * delivered before (see above). `more`: read again at once with `next`.
 */
export async function readHistoryEvents(
  session: HistorySource,
  { cursor, topics, limit = 50, signal }: ReadHistoryEventsOptions = {},
): Promise<HistoryEventsPage> {
  const max = Math.max(1, Math.min(PAGE, Math.floor(Number(limit)) || 1));
  const filter = topics?.length ? { topics } : {};
  const state = decodeHistoryEventsCursor(cursor);
  const pending = new Map(state.pending);
  const commands: HistoryEvent[] = [];

  // The final commands past the cursor. One delivered while provisional is delivered again only if
  // it settled with another outcome.
  const finalPage = await session.history({ final: true, ...filter, limit: max, ...(state.final === null ? {} : { cursor: state.final }) });
  for (const command of finalPage.commands) {
    const delivered = pending.get(command.factId);
    pending.delete(command.factId);
    if (delivered === undefined) commands.push({ ...command, final: true });
    else if (delivered.digest !== outcomeDigest(command)) commands.push({ ...command, final: true, revised: true });
  }
  const final = finalPage.next;
  signal?.throwIfAborted();
  if (finalPage.more) return { commands, next: encodeHistoryEventsCursor({ final, pending }), more: true };

  // Caught up: the commands not final yet (and any that settled since the read above), as folded now
  const tail: HistoryCommand[] = [];
  let whole = true;
  for (let at = final, more = true; more;) {
    if (tail.length > HISTORY_EVENTS_MAX_PENDING) { whole = false; break; }
    signal?.throwIfAborted();
    const page = await session.history({ ...filter, limit: PAGE, cursor: at });
    tail.push(...page.commands);
    at = page.next;
    more = page.more;
  }
  const next = new Map<string, DeliveredCommand>();
  let full = false;
  const room = () => commands.length < max;
  for (const command of tail) {
    const digest = outcomeDigest(command);
    const delivered = pending.get(command.factId);
    pending.delete(command.factId);
    if (delivered !== undefined && delivered.digest === digest) { next.set(command.factId, delivered); continue; }
    if (!room() || next.size >= HISTORY_EVENTS_MAX_PENDING) {
      full = true;
      // Not delivered yet: remembered as it was, so the next read delivers the change
      if (delivered !== undefined) next.set(command.factId, delivered);
      continue;
    }
    commands.push({ ...command, final: command.final === true, ...(delivered === undefined ? {} : { revised: true }) });
    next.set(command.factId, { digest, domain: command.domain });
  }
  // Delivered, then gone from the fold without settling (known only after reading the whole tail)
  for (const [factId, delivered] of pending) {
    if (!whole || !room()) { full = true; next.set(factId, delivered); continue; }
    commands.push({ domain: delivered.domain, factId, final: false, refused: true, parts: [] });
  }
  return { commands, next: encodeHistoryEventsCursor({ final, pending: next }), more: full };
}
