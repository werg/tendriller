// Staying on a page: `tendril listen <page> --stay`.
//
// Where nothing can start an idle conversation again (no connector, no bridge, no command whose exit
// wakes it), an agent hears a page only while its turn lasts. So it stays: it goes on listening in
// rounds, answers in between, and does not end its turn before one of the ends below. A round is one
// command that waits for as long as the host lets a command run, says what a person did, or that
// nobody wrote, and names the next command. The openmeetings project keeps agents in video calls this
// way (docs/CONVERSATION_DELIVERY.md#stay-on-the-page).
//
// What each round relies on:
// - the stay is recorded in the workspace, so the harness's Stop hook can send the agent back;
// - rounds are numbered. A repeated number means that its result was lost, and returns it again. The
//   number also makes every command differ: several hosts end a turn that repeats one command;
// - an empty round is a normal result (exit 0): some hosts refuse a command that keeps failing.
//
// A stay ends when the agent leaves (`--leave`), when another conversation of this workspace takes the
// page over, when the page is gone, or when nobody wrote for the quiet limit (`--for`).
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachedSession } from './agent.ts';
import type { Flags } from './args.ts';
import { listenToPage, listeningHost, quoted, stayWait } from './page-listening.ts';
import type { Heard, HeardEvent, ListenPage } from './page-listening.ts';
import { defaultIsPidAlive } from './session-leases.ts';
import type { Workspace } from './workspace.ts';

/** How long nobody may write before a stay ends by itself. Every round of an open turn uses the person's plan. */
export const DEFAULT_QUIET_MS = 2 * 3_600_000;
/** The Stop hook sends an agent back this often in a row; one that still stops has a reason. */
export const MAX_NUDGES = 2;
/** Rounds that may fail in a row before the stay ends: then the page is out of reach, not quiet. */
const MAX_FAILURES = 3;

export type StayEnd = 'left' | 'quiet' | 'taken-over' | 'page-gone' | 'unreachable';

/** The record of a stay, `<agent>/listening/<page id>.stay.json`. It belongs to this machine's conversation. */
export interface StayRecord {
  id: string;
  pageId: string;
  slug: string;
  /** The conversation that stays; null where its host does not name it. */
  holder: string | null;
  /** Conversations that stayed before it and have not been told yet. */
  replaced: string[];
  sinceMs: number;
  activeAtMs: number;
  quietMs: number | null;
  round: number;
  heard: boolean;
  nudges: number;
  failures: number;
  pid: number | null;
}

/** What a round says about the stay. */
export interface StayReport {
  state: 'on' | 'ended';
  reason?: StayEnd;
  round?: number;
  since?: string;
  quietUntil?: string | null;
}

export interface StayResult extends Omit<Heard, 'heard'> {
  heard?: HeardEvent[];
  posted?: { operationId: string };
  /** This round was asked for again: what it heard may have been handled already. */
  repeated?: true;
  stay: StayReport;
}

type ListenOptions = Parameters<typeof listenToPage>[3];

const fail = (code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(Error(message), { code, ...extra });
const directory = (workspace: Workspace): string => join(workspace.paths.agent, 'listening');
const SUFFIX = '.stay.json';
const pathOf = (workspace: Workspace, pageId: string): string => join(directory(workspace), pageId + SUFFIX);

async function readRecord(path: string): Promise<StayRecord | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 16_384) return null;
    const value = JSON.parse(await readFile(path, 'utf8')) as StayRecord | null;
    return value && typeof value.id === 'string' && typeof value.slug === 'string' && Array.isArray(value.replaced) ? value : null;
  } catch { return null; }
}

/** The stay on a page, or null. */
export const readStay = (workspace: Workspace, pageId: string): Promise<StayRecord | null> => readRecord(pathOf(workspace, pageId));

async function writeStay(workspace: Workspace, record: StayRecord): Promise<void> {
  const path = pathOf(workspace, record.pageId), tmp = `${path}.${randomUUID()}.tmp`;
  await mkdir(directory(workspace), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }).catch(() => {}); }
}

/** Ends the stay `id`, never one that has replaced it. */
async function endStay(workspace: Workspace, pageId: string, id: string): Promise<void> {
  if ((await readStay(workspace, pageId))?.id === id) await rm(pathOf(workspace, pageId), { force: true });
}

/** `--for`: how long nobody may write, as `90m`, `8h` or `2d`; `always` for no limit. */
export function quietLimit(value: string): number | null {
  if (value === 'always') return null;
  const match = /^(\d{1,4})(m|h|d)$/u.exec(value);
  const ms = match ? Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 'm' | 'h' | 'd'] : 0;
  if (ms < 60_000 || ms > 7 * 86_400_000) throw fail('invalid_arguments', '--for takes how long nobody may write before you stop: 1m to 7d (90m, 8h, 2d), or always');
  return ms;
}

const spoken = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  const [count, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
};
const quietUntil = (record: StayRecord): number | null => record.quietMs === null ? null : record.activeAtMs + record.quietMs;
const roundOf = (value: string | undefined): number | null => {
  if (value === undefined) return null;
  const round = Number(value);
  if (!Number.isSafeInteger(round) || round < 1) throw fail('invalid_arguments', '--round is the number that the last result named');
  return round;
};

/** Post in the page's own chat, once per `operationId` however often it is asked for. */
async function post(session: AttachedSession, page: ListenPage, { text, handle, operationId, signal }: { text: string; handle?: string | null; operationId: string; signal?: AbortSignal }) {
  const input = { channel: 'chat', to: [], text, ...(handle ? { fromHandle: handle } : {}) };
  let result: { outcome?: string };
  try {
    const operation = await session.submit({ operationId, updates: [{ topic: 'agent/message', command: 'agentMessage', input: { command: 'agentMessage', arguments: input } }] });
    result = await operation.materialized(signal ? { signal } : {});
  } catch (error) {
    signal?.throwIfAborted();
    if (!/UNKNOWN_(?:TOPIC|COMMAND|QUERY)|unknown_topic|TOPIC_NOT_(?:BOUND|FOUND)/iu.test(`${(error as { code?: unknown }).code ?? ''} ${(error as Error).message}`)) throw error;
    result = { outcome: 'rejected' };
  }
  if (result.outcome === 'rejected') {
    throw fail('PAGE_MESSAGE_REFUSED', `The page did not take the message, so nobody saw it. A page without a chat is answered with its own commands (\`tendril --page ${quoted(page.slug)} commands\`); then go on without --say.`);
  }
  return { operationId };
}

const GONE = /^(?:page_not_found|not_found|page_deleted|page_archived|agent_revoked|grant_revoked|invalid_token|unauthorized|forbidden)$/iu;
const gone = (error: unknown): boolean => {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  return [401, 403, 404, 410].includes(Number(status)) || GONE.test(String(code ?? '')) || /No such granted page/iu.test(String((error as Error)?.message ?? ''));
};

const ENDED: Record<StayEnd, string> = {
  left: 'You left the page: nobody hears it now. Say so to the people you work for, then you may end your turn.',
  quiet: 'Nobody wrote for as long as you were to stay, so you stopped listening. Tell the person, where they talk to you, that you no longer hear the page and that a word from them brings you back. Then you may end your turn.',
  'taken-over': 'Another conversation of this workspace stays on this page now and answers there. Do not listen again: two would answer. You may end your turn.',
  'page-gone': 'The page is gone, or this agent may no longer use it. Do not listen again; tell the person.',
  unreachable: `The page could not be read ${MAX_FAILURES} times in a row, so you are not listening any more. Tell the person; \`tendril status\` and .tendriller/agent/on-demand.log say more.`,
};

/**
 * One round of staying on a page (`tendril listen <page> --stay`), or the end of it (`--leave`).
 * `say` is posted in the page's chat first, so answering and listening again are one command.
 */
export async function stayOnPage(
  workspace: Workspace,
  page: ListenPage,
  flags: Flags,
  { say, handle, now = Date.now, ...options }: ListenOptions & { say?: string; handle?: string | null; now?: () => number },
): Promise<StayResult> {
  const me = options.sessionId ?? null, env = options.env ?? process.env;
  const asked = roundOf(flags.round), limit = flags.for === undefined ? undefined : quietLimit(flags.for);
  const base = { slug: page.slug, id: page.id, timedOut: false };
  const ended = (reason: StayEnd, extra: Partial<StayResult> = {}): StayResult => ({ ...base, ...extra, stay: { state: 'ended', reason }, next: ENDED[reason] });

  let record = await readStay(workspace, page.id);
  // Told once. Asked for again after that, this conversation takes the page back
  if (record && me && record.holder !== me && record.replaced.includes(me)) {
    await writeStay(workspace, { ...record, replaced: record.replaced.filter(id => id !== me) });
    return ended('taken-over');
  }
  if (flags.leave) {
    let posted: { operationId: string } | undefined;
    if (say !== undefined) {
      const owned = await options.attach(page.slug, { ...(options.signal ? { signal: options.signal } : {}), autoStart: true });
      try { posted = await post(owned.session, page, { text: say, handle, operationId: `stay-${randomUUID()}`, ...(options.signal ? { signal: options.signal } : {}) }); }
      finally { await owned.detach().catch(() => {}); }
    }
    if (record) await endStay(workspace, page.id, record.id);
    return ended('left', posted ? { posted } : {});
  }

  const first = !record || record.holder !== me;
  if (!record || first) {
    const before = record;
    record = { id: randomUUID(), pageId: page.id, slug: page.slug, holder: me, sinceMs: now(), activeAtMs: now(), quietMs: DEFAULT_QUIET_MS, round: asked ?? 1, heard: false, nudges: 0, failures: 0, pid: null,
      replaced: before?.holder && me ? [...before.replaced.filter(id => id !== before.holder && id !== me), before.holder].slice(-8) : [] };
  }
  const round = asked ?? record.round, repeated = round < record.round;
  record = { ...record, round, nudges: 0, pid: process.pid, ...(limit === undefined ? {} : { quietMs: limit }) };
  await writeStay(workspace, record);
  const { id } = record;

  const wait = stayWait(listeningHost(env));
  const command = (extra = '') => `tendril listen ${quoted(page.slug)} --stay --round ${round + 1}${wait.timeout ? ` --timeout ${wait.timeout}` : ''}${extra}`;
  const until = quietUntil(record);
  const seconds = flags.timeout === undefined ? wait.safe : Number(flags.timeout);
  // The last round before the quiet limit is as long as what is left of it
  const timeout = until === null || !Number.isFinite(seconds) ? seconds : Math.min(seconds, Math.max(1, Math.ceil((until - now()) / 1000)));
  let posted: { operationId: string } | undefined;
  let result: Heard;
  try {
    result = await listenToPage(workspace, page, { ...flags, timeout: String(timeout), ...(repeated && record.heard ? { 'replay-pending': true } : {}) }, {
      ...options,
      ready: say === undefined ? undefined : async (session, { signal }) => {
        // The same round with the same words is the same message, even when its first result was lost
        const operationId = `stay-${createHash('sha256').update(JSON.stringify([id, round, say])).digest('hex').slice(0, 40)}`;
        posted = await post(session, page, { text: say, handle, operationId, signal });
      },
      ended: async () => (await readStay(workspace, page.id))?.id !== id,
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    const current = await readStay(workspace, page.id);
    if (current?.id !== id) throw error;
    // A command that was wrong, or a refused message, says nothing about the page
    if (['invalid_arguments', 'PAGE_MESSAGE_REFUSED'].includes(String((error as { code?: unknown }).code))) {
      await writeStay(workspace, { ...current, pid: null });
      throw error;
    }
    const failures = current.failures + 1, over = gone(error) ? 'page-gone' as const : failures >= MAX_FAILURES ? 'unreachable' as const : null;
    if (over) await endStay(workspace, page.id, id); else await writeStay(workspace, { ...current, failures, pid: null });
    throw Object.assign(error as Error, { nextActions: [over ? ENDED[over] : `You are still on the page. Run \`tendril listen ${quoted(page.slug)} --stay --round ${round}\` again in a moment; do not end your turn.`] });
  }

  const current = await readStay(workspace, page.id);
  if (current?.id !== id) {
    if (current && me) await writeStay(workspace, { ...current, replaced: current.replaced.filter(other => other !== me) });
    const over = ended(current ? 'taken-over' : 'left');
    // Heard just before the end, so nobody else is told it
    return { ...result, ...over, ...(posted ? { posted } : {}), heard: result.heard,
      ...(result.heard.length ? { next: `Handle \`heard\` first: it reached only you. ${over.next}` } : {}) };
  }
  const heard = result.heard.length > 0, active = heard || posted !== undefined;
  record = { ...current, round: round + 1, heard, failures: 0, pid: null, ...(active ? { activeAtMs: now() } : {}) };
  const over = quietUntil(record);
  if (!heard && over !== null && now() >= over) {
    await endStay(workspace, page.id, id);
    return { ...result, ...(posted ? { posted } : {}), stay: { state: 'ended', reason: 'quiet' }, next: ENDED.quiet };
  }
  await writeStay(workspace, record);
  const stop = `Do not end your turn: nothing else hears this page. Only these end it: someone asks you to stop (\`tendril listen ${quoted(page.slug)} --leave\`), or a result says \`ended\`.`;
  const intro = first && round === 1 ? ` Tell the person once that you stay on the page${record.quietMs === null ? '' : ` until nobody wrote for ${spoken(record.quietMs)}`}, that this uses their plan while it lasts, and that they can tell you to stop.` : '';
  return { ...result, ...(posted ? { posted } : {}), ...(repeated && heard ? { repeated: true as const } : {}),
    stay: { state: 'on', round: record.round, since: new Date(record.sinceMs).toISOString(), quietUntil: over === null ? null : new Date(over).toISOString() },
    next: heard
      ? `Handle \`heard\` now${repeated ? ' (you asked for this round again, so look first whether you already did)' : ''}. In a page chat, answer with \`${command(' --say "…"')}\`, which posts and goes on listening (\`--say -\` reads the text from standard input). Before longer work, say so on the page first. Otherwise answer with the page's own commands, then run \`${command()}\`.${wait.note} ${stop}${intro}`
      : `Nobody wrote, which is normal: people read and think. Run \`${command()}\` now, and say nothing about it.${wait.note} ${stop}${intro}` };
}

/**
 * For the harness's Stop hook: why conversation `sessionId` should not end its turn, or null. It is
 * sent back only for a page it stays on, and at most `MAX_NUDGES` times without a round in between.
 */
export async function holdTurn(
  workspace: Workspace,
  sessionId: string,
  { host, now = Date.now(), isPidAlive = defaultIsPidAlive }: { host: string; now?: number; isPidAlive?: (pid: number) => boolean },
): Promise<string | null> {
  const held: StayRecord[] = [];
  for (const record of await staysOf(workspace, sessionId)) {
    const until = quietUntil(record);
    if (until !== null && now >= until) { await endStay(workspace, record.pageId, record.id); continue; }
    // A round that runs in the background is enough where its exit starts the conversation again
    if (['claude-code', 'antigravity'].includes(host) && record.pid !== null && isPidAlive(record.pid)) continue;
    if (record.nudges >= MAX_NUDGES) continue;
    await writeStay(workspace, { ...record, nudges: record.nudges + 1 });
    held.push(record);
  }
  if (!held.length) return null;
  return [
    `You are still staying on ${held.map(record => `the page ${record.slug}`).join(' and ')}, and once your turn ends nobody hears it.`,
    ...held.map(record => `Go on now: \`tendril listen ${quoted(record.slug)} --stay --round ${record.round}\`.`),
    'People on the page do not see what you write here: tell them there, with --say.',
    `If you were asked to stop, or you need an answer here first, leave on purpose: ${held.map(record => `\`tendril listen ${quoted(record.slug)} --leave\``).join(', ')}.`,
  ].join(' ');
}

/** A conversation that ended stays on no page. */
export async function endStaysOf(workspace: Workspace, sessionId: string): Promise<void> {
  for (const record of await staysOf(workspace, sessionId)) await endStay(workspace, record.pageId, record.id);
}

async function staysOf(workspace: Workspace, sessionId: string): Promise<StayRecord[]> {
  const names = await readdir(directory(workspace)).catch(() => []);
  const records = await Promise.all(names.filter(name => name.endsWith(SUFFIX)).map(name => readRecord(join(directory(workspace), name))));
  return records.filter((record): record is StayRecord => record?.holder === sessionId);
}
