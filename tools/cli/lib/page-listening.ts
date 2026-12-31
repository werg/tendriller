// Listening is part of creating a page.
//
// A page asks people to write to it from the moment it is published, so the commands that create
// one (`page new`, `page init`, `page publish --init`, `page fork`, `session start`) first make sure
// this agent can hear them: the page log is reachable from here, and the workspace's agent program
// runs. Only then does anything go to the host. Where that cannot be done, nothing is published
// and the error names what blocks it and the ways on; a page that wants no agent says so once
// (`--passive`).
//
// A page may show a moment before the agent program has opened it. What people write by then is not
// lost: the first `tendril listen` reads from the page's creation. A command returns only once the
// agent program holds the page open, and says so where that fails although the page is up.
//
// Three things stay apart here, and the results say which of them holds:
// - open: the agent program follows the page log, so what people write is kept and in reach;
// - heard: `tendril listen` (or an MCP wait) is waiting right now and returns the next write;
// - woken: the host starts an idle conversation again. No command can prove that; a rehearsal does
//   (docs/CONVERSATION_DELIVERY.md), and nothing here claims it.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HistoryEvent } from '@tendriller/core/history-events';
import type { AttachedSession } from './agent.ts';
import type { Flags } from './args.ts';
import { pageConversationPolicy } from './conversation-delivery.ts';
import { reportProgress } from './progress.ts';
import { ensureAgentRunning, isAgentSocketReachable, readDaemonState, releaseLease, touchLease } from './session-leases.ts';
import type { Workspace } from './workspace.ts';

// A small or busy machine takes its time. Only an agent program that ended is given up on sooner.
const AGENT_START_MS = 120_000, PAGE_OPEN_MS = 120_000;

/** The page a creation or `listen` command is about. */
export interface ListenPage {
  slug: string;
  id: string;
  page_url: string;
  handle?: string;
  bio?: string;
}

/** What a command reports about hearing a page: the `listening` field of its result. */
export interface Listening {
  state: 'open' | 'opted-out' | 'not-started' | 'unavailable' | 'awaiting-owner';
  reason?: string;
  note?: string;
  since?: 'creation';
  log?: 'unreachable' | 'service-route' | 'page-host';
  host?: string;
  holds?: string;
  idleWake?: 'not-established';
  agent?: { mode?: string; started?: boolean };
  confirmed?: boolean;
  now?: string;
  next?: string;
}

/** How this process's host hears a listener. */
export interface ListeningHost {
  host: string;
  holds: string;
  route: string;
}

/** One change of a heard write. */
export interface HeardChange {
  topic: string;
  command: unknown;
  input: unknown;
}

/** What a person did, as `tendril listen` returns it. */
export interface HeardEvent {
  id: string;
  author: string;
  account?: string;
  at: string | null;
  changes: HeardChange[];
}

/** A listen result. */
export interface Heard {
  slug: string;
  id: string;
  heard: HeardEvent[];
  timedOut: boolean;
  earlier?: HeardEvent[];
  synced?: boolean;
  next: string;
}

/** A command as a history read delivers it. */
export type HeardCommand = HistoryEvent & { readonly credentialAccount?: string };

/** Where `listen` reads up to, as the workspace keeps it. */
export interface ListenState {
  pageId?: string;
  from: string;
  acked: string | null;
  next: string | null;
  rejected?: string[];
  ackedRejected?: string[];
  earlier?: HeardEvent[];
}

/** Opens (or lends) a page's session only to see that it opens. */
export type ProbePage = (ref: string, options: { signal?: AbortSignal; autoStart?: boolean }) => Promise<{ detach(): Promise<unknown> }>;

/** Opens (or lends) the session `listen` reads. */
export type ListenAttach = (ref: string, options: { signal?: AbortSignal; autoStart?: boolean; waitMs?: number }) => Promise<{ session: AttachedSession; detach(): Promise<unknown> }>;

/** Shows the page's people that an agent listens, until closed. */
export type Announce = (session: AttachedSession, options: { signal: AbortSignal }) => Promise<{ close?(): unknown } | null | void | undefined> | null | void;

export interface BeginListeningOptions {
  flags?: Flags;
  env?: Record<string, string | undefined>;
  required?: boolean;
  publishOnly?: boolean;
  command?: string;
  signal?: AbortSignal;
  ensure?: (workspace: Workspace, options: NonNullable<Parameters<typeof ensureAgentRunning>[1]>) => Promise<{ running: boolean; mode?: string; spawned?: boolean } | null | undefined>;
  sessionId?: string | null;
}

const fail = (code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(Error(message), { code, ...extra });
export const quoted = (value: string): string => /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`;

/**
 * How this process's host hears a listener, from what the host itself states in its environment.
 * `holds` is how long a waiting command lasts there: `background` (its exit starts the conversation
 * again) or `turn` (only while the agent is working).
 */
export function listeningHost(env: Record<string, string | undefined> = process.env): ListeningHost {
  if (env.CLAUDE_CODE_REMOTE === 'true') return { host: 'claude-cloud', holds: 'turn', route: 'mcp-task' };
  if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE) return { host: 'claude-code', holds: 'background', route: 'background-command' };
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CODEX_SANDBOX) return { host: 'codex', holds: 'turn', route: 'codex-queue' };
  if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_LS_ADDRESS) return { host: 'antigravity', holds: 'turn', route: 'antigravity-bridge' };
  return { host: env.TENDRIL_SESSION_HOST || 'unknown', holds: 'turn', route: 'listen-loop' };
}

/**
 * How long one round of `tendril listen --stay` waits on a host. `safe` fits in the time a command gets
 * there unasked. `timeout` is what the next command names, with `note` on what it needs; a longer round
 * means fewer empty ones, and each is a step of the model. What a person writes ends a round at once.
 */
export function stayWait({ host }: Pick<ListeningHost, 'host'>): { safe: number; timeout?: number; note: string } {
  // Bash: 120 s unasked, 600 s at most. Under five minutes, a person who writes to the agent itself does not wait long
  if (host === 'claude-cloud' || host === 'claude-code') return { safe: 100, timeout: 270, note: ' Give that command a tool timeout of 300000 ms.' };
  if (host === 'codex') return { safe: 270, timeout: 1500, note: ' Start it once, then wait for it with empty write_stdin calls (yield_time_ms 300000) until it exits.' };
  if (host === 'antigravity') return { safe: 270, note: ' Run it as a non-daemon background task (IsDaemon: false).' };
  return { safe: 45, note: ' If your host lets a command run longer, add --timeout with a little less than that, up to 270.' };
}

/** What the agent does now to hear the page, and what its host still needs to be woken when idle. */
export function listeningSteps(
  { host, holds }: Pick<ListeningHost, 'host' | 'holds'>,
  { slug, id, service, command }: { slug: string; id: string; service: string; command?: string },
) {
  const wakes: Record<string, string> = {
    'claude-cloud': `This cloud session pauses when it is idle, which ends any command here. To be woken, use the Tendriller connector (${service}/mcp, added once in claude.ai connector settings): call wait_for_messages({"page":"${id}"}), without timeoutSeconds, once the person has opened the page. If you have no such tool, ask the person once to add ${service}/mcp as a custom connector and sign in. Where the call answers with a task, end your turn: a message on the page can start the session again, as observed once in Claude Duet (docs/CONVERSATION_DELIVERY.md#what-was-observed-in-claude-duet). Wait again after every wake. Where it answers without a task, stay on the page.`,
    'claude-code': `Its exit starts this conversation again with what the person wrote.`,
    codex: 'To be woken instead of staying, supervise consumers/codex-queue.mjs (docs/CONVERSATION_DELIVERY.md#codex-mechanisms-and-the-supplied-conversation-bridge).',
    antigravity: 'To be woken instead of staying, supervise consumers/antigravity-bridge.mjs (docs/CONVERSATION_DELIVERY.md#antigravity-mechanisms-and-the-supplied-bridge).',
  };
  const wake = wakes[host] ?? `To be woken instead of staying, use the Tendriller connector (${service}/mcp) and wait_for_messages({"page":"${id}"}), or the route for your host in docs/CONVERSATION_DELIVERY.md.`;
  const now = holds === 'background'
    ? `Run \`${command ?? `tendril listen ${slug}`}\` now as a background command, before you give anyone the page.`
    : command
      ? `Run \`${command} --timeout 45\` now and again after each answer while you work, before you give anyone the page.`
      : `Run \`tendril listen ${slug} --stay\` now, before you give anyone the page, then do what \`next\` in each result says. Do not end your turn while \`stay.state\` is \`on\`: without a way to be woken, nobody hears the page after that.`;
  return { now, wake };
}

const statePath = (workspace: Workspace, pageId: string): string => join(workspace.paths.agent, 'listening', `${pageId}.json`);

async function readState(workspace: Workspace, pageId: string): Promise<ListenState | null> {
  try {
    const path = statePath(workspace, pageId), info = await lstat(path);
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    const value = JSON.parse(await readFile(path, 'utf8')) as ListenState | null;
    return value?.pageId === pageId ? value : null;
  } catch { return null; }
}

async function writeState(workspace: Workspace, pageId: string, value: ListenState): Promise<void> {
  const path = statePath(workspace, pageId), tmp = `${path}.${randomUUID()}.tmp`;
  await mkdir(join(workspace.paths.agent, 'listening'), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify({ pageId, ...value }), { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }).catch(() => {}); }
}

/** Record that a page wants no agent: every later command reads this file as its policy. */
export async function declarePassive(root: string, slug: string): Promise<void> {
  const directory = join(root, 'pages', slug);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'conversation-delivery.json'), '{"mode":"passive"}\n');
}

const PASSIVE_WAY = 'If nobody should answer this page, create it with --passive.';
const noAutoAgent = (flags: Flags, env: Record<string, string | undefined>): boolean => Boolean(flags['no-auto-agent']) || env.TENDRIL_NO_AUTO_AGENT === '1';

function unavailable(slug: string, reason: string, message: string, ways: string[], shown = false) {
  const text = `${shown
    ? `pages/${slug} is published, but this agent does not hear it yet. What people write there is kept.`
    : `Nothing was published: this agent could not listen to pages/${slug}.`} ${message} ${ways.map((way, i) => `(${i + 1}) ${way}`).join(' ')}`;
  return fail('PAGE_LISTENER_UNAVAILABLE', text, { reason, page: slug, ...(shown ? { published: true } : {}), nextActions: ways });
}

/**
 * Make sure this agent can hear a page it is creating, before anything of it is published. Returns the
 * `listening` record a creation command reports. With `required`, a page nobody here could hear
 * throws `PAGE_LISTENER_UNAVAILABLE`; without it (a page with no source yet) the record says so.
 */
export async function beginListening(
  workspace: Workspace,
  page: ListenPage,
  { flags = {}, env = process.env, required = true, publishOnly = false, command, signal, ensure = ensureAgentRunning, sessionId = null }: BeginListeningOptions = {},
): Promise<Listening> {
  const { slug, id } = page;
  if (flags.passive) await declarePassive(workspace.root, slug);
  const policy = await pageConversationPolicy(workspace.root, slug, env);
  if (policy.passive) return { state: 'opted-out', reason: 'passive', note: 'This page declared that no agent answers it (conversation-delivery.json). Tell its people so.' };
  if (publishOnly) return { state: 'opted-out', reason: 'publish-only', note: 'This agent may publish the page but does not take part in it, so it cannot hear it.' };

  const service = String(workspace.config.service ?? '').replace(/\/+$/u, '');
  const host = listeningHost(env), steps = listeningSteps(host, { slug, id, service, ...(command ? { command } : {}) });
  const refuse = (reason: string, message: string, ways: string[]): Listening => {
    const error = unavailable(slug, reason, message, [...ways, PASSIVE_WAY]);
    if (required) throw error;
    return { state: 'unavailable', reason, note: message, next: [...ways, PASSIVE_WAY].join(' ') };
  };

  // The agent program opens a page only under a handle of its own on it
  const named = await workspace.resolvePageHandle?.(slug);
  if (named && !named.ok) {
    return refuse('agent-handle-required', 'The agent program needs a handle for itself on this page first.', [
      `Run \`tendril page handle ${slug} --handle <name>\`, then run the same command again.`]);
  }

  // 1. The page log, from this network: the page's own address, else the service's addresses for it
  const client = await workspace.client();
  const transport = client.page(id).logTransport({ pageUrl: page.page_url });
  const reach = await transport.check({ signal });
  // Whoever turned automatic start off runs the agent program, here or elsewhere: say what is known
  const manual = noAutoAgent(flags, env), found = manual ? await runningAgent(workspace) : null, supervised = manual && !found;
  if (!reach.reachable && !supervised) {
    const pages = new URL(page.page_url).hostname;
    return refuse('page-log-unreachable', `Its log is not reachable from here (${reach.reason ?? `HTTP ${reach.status}`}), at ${pages} or through ${new URL(service).hostname}.`, [
      `Allow this environment's network to reach ${new URL(service).hostname} and *.${pages.split('.').slice(1).join('.')}, then run the same command again.`,
      `Create the page from a computer that reaches them.`,
    ]);
  }
  // What people write from now on is new to the first `tendril listen`, even if this process ends first
  if (!await readState(workspace, id)) await writeState(workspace, id, { from: 'creation', acked: null, next: null });
  const heard: Pick<Listening, 'log' | 'host' | 'holds' | 'idleWake'> = {
    log: !reach.reachable ? 'unreachable' : reach.route ? 'service-route' : 'page-host',
    host: host.host,
    holds: host.holds,
    idleWake: 'not-established',
  };
  if (supervised) return { state: 'not-started', ...heard,
    note: `Nothing here follows this page: automatic start is off.${reach.reachable ? '' : ` Its log is not reachable from here either (${reach.reason ?? `HTTP ${reach.status}`}).`}`,
    now: 'Start `tendril agent run` under your supervisor.', next: `Start \`tendril agent run\` under your supervisor${reach.reachable ? '' : ', on a machine that reaches the page'}. ${steps.now} ${steps.wake}` };

  // 2. The agent program that holds the page open, started here unless one already runs
  await touchLease(workspace, sessionId ?? `page:${slug}`, { create: true, host: host.host === 'claude-cloud' ? 'claude-code' : host.host === 'unknown' ? 'agent' : host.host, slug }).catch(() => {});
  let agent: { running: boolean; mode?: string; spawned?: boolean } | null | undefined;
  let failure: { code?: string; message?: string } | undefined;
  reportProgress({ step: 'listen' });
  try { agent = found ?? await ensure(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), idleGraceSec: 120, waitMs: AGENT_START_MS, signal }); }
  catch (error) { signal?.throwIfAborted(); failure = error as NodeJS.ErrnoException; }
  if (!agent?.running) {
    const { holdsPrivateFiles } = await import('./kept-copy.ts');
    if (!await holdsPrivateFiles(workspace.paths.agent)) {
      return refuse('workspace-not-private', `The workspace is in a folder that cannot keep files private to this user (${workspace.root}), so its agent program does not run there.`, [
        `Run \`tendril session start ${slug} --folder ${quoted(workspace.root)}\`: it works on this machine's own disk and keeps this folder as the lasting copy.`,
        `Move the workspace to a folder on this machine's own disk, then run the same command again.`,
      ]);
    }
    return refuse('agent-not-running', `Its agent program did not start${failure ? ` (${failure.code ?? failure.message})` : ''}; see .tendriller/agent/on-demand.log.`, [
      `Run \`tendril agent run\` yourself to see why, leave it running, then run the same command again.`,
    ]);
  }
  return { state: 'open', since: 'creation', ...heard, agent: { mode: agent.mode, started: Boolean(agent.spawned) },
    note: 'The agent program follows this page from its creation. Nothing is waiting on it yet.', now: steps.now, next: `${steps.now} ${steps.wake}` };
}

/**
 * Once the page has a log: whether the agent program really holds it open. One that does not throws
 * `PAGE_LISTENER_UNAVAILABLE`, which says whether people can open the page already (`shown`). A `browser-first` page has no log
 * until its owner's first visit, so nobody can hear it before that, and the record says so.
 */
export async function confirmListening(
  page: ListenPage,
  listening: Listening,
  { attach, signal, waitMs = PAGE_OPEN_MS, browserFirst = false, shown = false }: {
    attach: ProbePage;
    signal?: AbortSignal;
    waitMs?: number;
    browserFirst?: boolean;
    shown?: boolean;
  },
): Promise<Listening> {
  if (listening?.state !== 'open') return listening;
  if (browserFirst) {
    const { now: _now, next: _next, ...record } = listening;
    return { ...record, state: 'awaiting-owner', note: `The page has no log until its owner opens it in a browser. The agent program is running and joins at that moment; \`tendril listen ${page.slug}\` works from then on.` };
  }
  reportProgress({ step: 'listen' });
  const deadline = Date.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    try { const owned = await attach(page.slug, { signal, autoStart: false }); await owned.detach(); return { ...listening, confirmed: true }; }
    catch (error) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw unavailable(page.slug, 'page-not-opened', `The agent program is running but did not open the page (${(error as NodeJS.ErrnoException)?.code ?? 'unknown'}); see .tendriller/agent/on-demand.log.`, [
        'Resolve what the log names, then run the same command again: it goes on with the same page.', PASSIVE_WAY], shown);
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
}

/**
 * What a command that creates a page does with this module: `begin(page)` before anything of the
 * page is published, `confirm(page, listening)` once it has a log.
 */
export function pageListening(workspace: Workspace, { flags = {}, signal }: { flags?: Flags; signal?: AbortSignal } = {}) {
  return Object.freeze({
    begin: async (page: ListenPage, options: BeginListeningOptions = {}) => {
      const { sessionIdFrom } = await import('./companion.ts');
      return beginListening(workspace, page, { flags, signal, sessionId: sessionIdFrom(flags), ...options });
    },
    confirm: (page: ListenPage, listening: Listening, { shown = false }: { shown?: boolean } = {}) => confirmListening(page, listening, { signal, shown, browserFirst: Boolean(flags['browser-first']),
      attach: async (ref, options) => (await import('./agent.ts')).attachPage(workspace, ref, options) }),
  });
}

/**
 * The same record for a page that already exists, without starting anything: publishing an update
 * may happen on another machine than the one that serves the page, and a second agent program there
 * would take over its connection.
 */
export async function listeningStatus(
  workspace: Workspace,
  page: ListenPage,
  { env = process.env }: { env?: Record<string, string | undefined> } = {},
): Promise<Listening> {
  const policy = await pageConversationPolicy(workspace.root, page.slug, env);
  if (policy.passive) return { state: 'opted-out', reason: 'passive' };
  const running = await runningAgent(workspace);
  if (running) return { state: 'open', agent: { mode: running.mode } };
  const host = listeningHost(env), service = String(workspace.config.service ?? '').replace(/\/+$/u, '');
  const steps = listeningSteps(host, { slug: page.slug, id: page.id, service });
  return { state: 'not-started', note: 'No agent program follows this page on this computer. If none does elsewhere, people will write to it unheard.', now: steps.now, next: `${steps.now} ${steps.wake}` };
}

/** The agent program that runs here now, whoever started it; null when none does. */
async function runningAgent(workspace: Workspace): Promise<{ running: true; mode: string } | null> {
  if (!await isAgentSocketReachable(workspace)) return null;
  const daemon = await readDaemonState(workspace);
  return { running: true, mode: daemon?.alive ? daemon.mode : 'standing' };
}

/** Hex keys and 64-hex principal ids of every agent on the page: their writes never wake anyone. */
async function agentKeys(workspace: Workspace, page: ListenPage, signal: AbortSignal): Promise<Set<string>> {
  const [info, { principalIdOf }] = await Promise.all([
    (await workspace.client()).page(page.id).request('', { signal }).catch(() => null) as Promise<{ agents?: { public_key?: unknown }[] } | null>,
    import('@tendriller/core/principal'),
  ]);
  return new Set((Array.isArray(info?.agents) ? info.agents : []).flatMap(agent => {
    if (typeof agent?.public_key !== 'string') return [];
    const hex = /^[0-9a-f]{3904}$/iu.test(agent.public_key) ? agent.public_key.toLowerCase() : Buffer.from(agent.public_key, 'base64url').toString('hex');
    const pid = principalIdOf(hex);
    return pid && pid !== hex ? [hex, pid] : [hex];
  }));
}

/**
 * What a person did, as one line of a listen result. Null: an agent's write, or no new write at all.
 * `rejected` holds the writes seen so far that were not accepted: one of them may still be, when a
 * write authored earlier arrives, and that is the first time it is heard.
 */
export function heardEvent(
  command: HeardCommand | null | undefined,
  ignored: ReadonlySet<string>,
  rejected: Set<string> = new Set(),
): HeardEvent | null {
  if (command?.refused || command?.withdrawn) rejected.delete(command.factId);
  if (!command || command.refused || command.withdrawn || (command.revised && !rejected.has(command.factId)) || !command.authorHex || ignored.has(command.authorHex.toLowerCase())) return null;
  const parts = command.parts.filter(part => part.outcome === undefined || part.outcome === 'accepted');
  if (!parts.length) { rejected.add(command.factId); return null; }
  rejected.delete(command.factId);
  return { id: command.factId, author: command.authorHex.slice(0, 16), ...(command.credentialAccount ? { account: command.credentialAccount } : {}),
    at: command.authorTimeMs == null ? null : new Date(command.authorTimeMs).toISOString(),
    changes: parts.map(part => {
      const wrapped = part.input && typeof part.input === 'object' && Object.hasOwn(part.input, 'arguments')
        ? (part.input as { arguments: unknown; command?: unknown })
        : null;
      return { topic: part.topic, command: wrapped?.command ?? part.command ?? null, input: wrapped ? wrapped.arguments : part.input ?? null };
    }) };
}

const EARLIER = 20;

/** Read everything after `cursor` once: what people did, and where the next read starts. */
async function readHeard(
  session: AttachedSession,
  cursor: string | null,
  ignored: ReadonlySet<string>,
  rejected: Set<string>,
  signal: AbortSignal,
) {
  // Creating a page loads this module too, and reads nothing
  const { decodeHistoryEventsCursor, readHistoryEvents } = await import('@tendriller/core/history-events');
  const events: HeardEvent[] = [];
  let next: string | undefined = cursor ?? undefined;
  for (;;) {
    signal?.throwIfAborted();
    const batch = await readHistoryEvents(session, { ...(next === undefined ? {} : { cursor: next }), limit: 256, ...(signal ? { signal } : {}) });
    // Too many unsettled writes for one cursor: go on when some have settled, not at once
    const stalled = batch.next === next;
    next = batch.next;
    for (const command of batch.commands) { const event = heardEvent(command, ignored, rejected); if (event) events.push(event); }
    if (!batch.more || stalled) {
      // A settled write is never revised, so only those the cursor still follows can be accepted later
      const { pending } = decodeHistoryEventsCursor(next);
      for (const id of rejected) if (!pending.has(id)) rejected.delete(id);
      return { events, next };
    }
  }
}

/** Bring the session up to what the page's log holds now. False when the log does not answer. */
async function catchUp(session: AttachedSession, signal: AbortSignal): Promise<boolean> {
  const { caughtUp, sync } = session as { caughtUp?(): Promise<unknown>; sync?(): Promise<unknown> };
  const run = typeof caughtUp === 'function' ? caughtUp : sync;
  if (typeof run !== 'function') return true; // an owner that has nothing to ask
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), 20_000);
  timer.unref?.();
  try {
    const step = () => Promise.race([run.call(session), new Promise((_, reject) => {
      AbortSignal.any([signal, limit.signal]).addEventListener('abort', () => reject(Error('no answer')), { once: true });
    })]);
    const live = session as unknown as { status?: { awaitingKeys?: boolean }; onStatus?: (fn: (s: { awaitingKeys?: boolean }) => void) => () => void };
    const neededKeys = Boolean(live.status?.awaitingKeys);
    await step();
    if (live.status?.awaitingKeys) {
      await new Promise<void>((resolve, reject) => {
        const both = AbortSignal.any([signal, limit.signal]);
        let off: (() => void) | undefined;
        const onAbort = () => { off?.(); reject(Error('no answer')); };
        both.addEventListener('abort', onAbort, { once: true });
        off = live.onStatus?.(next => {
          if (!next?.awaitingKeys) { both.removeEventListener('abort', onAbort); off?.(); resolve(); }
        });
        if (!off) { both.removeEventListener('abort', onAbort); resolve(); }
      });
      await step();
    } else if (neededKeys) {
      await step();
    }
    return true;
  } catch { signal.throwIfAborted(); return false; }
  finally { clearTimeout(timer); }
}

/**
 * `tendril listen <page>`: wait until a person writes to the page, return what they did, and exit.
 * It works on every page this agent takes part in, whatever its app is. The place read up to is
 * kept in the workspace, so nothing written between two calls is missed; `--replay-pending` returns
 * the last batch again for a caller whose output was lost.
 */
export async function listenToPage(
  workspace: Workspace,
  page: ListenPage,
  flags: Flags,
  { signal, env = process.env, attach, ensure = ensureAgentRunning, sessionId = null, announce, ready, ended, rescanMs = 5_000, keep: keepPlace = async write => { await write(); return true; } }: {
    signal?: AbortSignal;
    env?: Record<string, string | undefined>;
    attach: ListenAttach;
    ensure?: typeof ensureAgentRunning;
    sessionId?: string | null;
    announce?: Announce;
    /** Runs once the page is open, before the first read. */
    ready?: ((session: AttachedSession, options: { signal: AbortSignal }) => Promise<void>) | undefined;
    /** Asked after every read: whether nobody waits for this result any more. */
    ended?: (() => Promise<boolean>) | undefined;
    /** Max ms between rescans while waiting on `session.changes` (default 5000 ms). */
    rescanMs?: number | undefined;
    /** Keeps the place read up to, or answers false when somebody else listens now: then nothing counts as heard. */
    keep?: ((write: () => Promise<void>) => Promise<boolean>) | undefined;
  },
): Promise<Heard> {
  const requested = flags.timeout === undefined ? 1800 : Number(flags.timeout);
  if (!Number.isFinite(requested) || requested < 0 || requested > 86_400) throw fail('invalid_arguments', '--timeout must be between 0 and 86400 seconds (a day)');
  const once = requested === 0, timeout = AbortSignal.timeout((once ? 120 : requested) * 1000);
  const lifetime = AbortSignal.any([timeout, ...(signal ? [signal] : [])]);
  const lease = `listen:${page.id}:${process.pid}`;
  const keep = () => Promise.all([
    touchLease(workspace, sessionId ?? `page:${page.slug}`, { create: true, slug: page.slug }),
    touchLease(workspace, lease, { create: true, slug: page.slug, pid: process.pid, ttlMs: 10 * 60_000 }),
  ]).catch(() => {});
  await keep();
  const heartbeat = setInterval(() => { void keep(); }, 60_000);
  heartbeat.unref?.();
  const steps = listeningSteps(listeningHost(env), { slug: page.slug, id: page.id, service: String(workspace.config.service ?? '').replace(/\/+$/u, '') });
  let owned: { session: AttachedSession; detach(): Promise<unknown> } | undefined;
  let card: { close?(): unknown } | null | void | undefined;
  let before: { earlier?: HeardEvent[] } = {}, prepared = false;
  const gone = (): Heard => ({ slug: page.slug, id: page.id, heard: [], timedOut: false, ...before, next: 'You are not listening any more.' });
  try {
    if (!noAutoAgent(flags, env)) await ensure(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), idleGraceSec: 120, waitMs: AGENT_START_MS, signal: lifetime });
    owned = await attach(page.slug, { signal: lifetime, autoStart: !noAutoAgent(flags, env), waitMs: PAGE_OPEN_MS });
    const { session } = owned;
    // The agent program asks the page's log every few seconds, and not at all while its machine was paused:
    // one check says what is there now, so it asks first
    const synced = !once || await catchUp(session, lifetime);
    await ready?.(session, { signal: lifetime });
    prepared = true;
    const ignored = await agentKeys(workspace, page, lifetime);
    if (session.identity?.id) ignored.add(String(session.identity.id).toLowerCase());
    if (session.identity?.publicKey) {
      const pk = String(session.identity.publicKey).toLowerCase();
      ignored.add(pk);
      const { principalIdOf } = await import('@tendriller/core/principal');
      const pid = principalIdOf(pk);
      if (pid) ignored.add(pid);
    }
    const state = await readState(workspace, page.id);
    const replay = Boolean(flags['replay-pending']);
    let from = (replay ? state?.acked : state?.next) ?? null;
    if (replay && state?.earlier?.length) before = { earlier: state.earlier };
    const rejected = new Set((replay ? state?.ackedRejected : state?.rejected) ?? []);
    // A page this workspace never listened to: from now, not from its whole history. The cursor moves
    // past that history here, so this one result shows the last things people did, marked as earlier
    if (!state) {
      const history = await readHeard(session, null, ignored, rejected, lifetime);
      from = history.next;
      if (history.events.length) before = { earlier: history.events.slice(-EARLIER) };
      await writeState(workspace, page.id, { from: 'listen', acked: from, next: from, ackedRejected: [...rejected], rejected: [...rejected], ...before });
    }
    const fromRejected = [...rejected];
    // One check is not listening, so it does not show as such on the page
    card = once ? null : await announce?.(session, { signal: lifetime });
    let cursor = from;
    for (;;) {
      lifetime.throwIfAborted();
      const { events, next } = await readHeard(session, cursor, ignored, rejected, lifetime);
      cursor = next;
      if (events.length) {
        // Whoever listens in place of this reads on from the kept place, so what was read here stays unread
        if (!await keepPlace(() => writeState(workspace, page.id, { from: state?.from ?? 'listen', acked: from, next, ackedRejected: fromRejected, rejected: [...rejected], ...before }))) return gone();
        return { slug: page.slug, id: page.id, heard: events, timedOut: false, ...before, ...(synced ? {} : { synced }),
          next: `Act on this, answer on the page, then listen again: \`tendril listen ${quoted(page.slug)}\`. If this output is lost, \`tendril listen ${quoted(page.slug)} --replay-pending\` returns it again.` };
      }
      if (once || (replay && 'earlier' in before)) return { slug: page.slug, id: page.id, heard: [], timedOut: once, ...before,
        ...(synced ? {} : { synced }),
        next: `${!synced ? 'The page\'s log did not answer just now, so this is only what had arrived here before. Check again.' : 'earlier' in before ? 'This workspace had not listened to this page before: `earlier` holds the last things people did on it.' : 'Nothing new.'} ${steps.now}` };
      if (await ended?.()) return gone();
      // Re-check after async `readHeard`/`ended` so we never hand an already-aborted signal to `changes()`.
      lifetime.throwIfAborted();
      // Close the read/subscribe gap: read again after each change, and at least every `rescanMs`
      const rescan = AbortSignal.timeout(rescanMs);
      try { for await (const _ of session.changes({ signal: AbortSignal.any([lifetime, rescan]) })) break; }
      catch (error) { if (lifetime.aborted) lifetime.throwIfAborted(); if (!rescan.aborted) throw error; }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted && owned && !prepared) throw fail('PAGE_MESSAGE_UNCONFIRMED', 'The page did not confirm the message in time, so people may not see it yet.');
    if (timeout.aborted && owned) return { slug: page.slug, id: page.id, heard: [], timedOut: true, ...before, next: `Nobody wrote in ${requested} s. You are not listening any more. ${steps.now}` };
    if (timeout.aborted) throw fail('OWNER_UNREACHABLE', 'The agent program did not open this page before the deadline; see .tendriller/agent/on-demand.log.');
    throw error;
  } finally {
    clearInterval(heartbeat);
    await releaseLease(workspace, lease).catch(() => {});
    // Best effort: where the page's signals do not get through, the card would wait for a stream
    await Promise.race([Promise.resolve(card?.close?.()).catch(() => {}), new Promise(resolve => setTimeout(resolve, 1_000).unref?.())]);
    await owned?.detach().catch(() => {});
  }
}
