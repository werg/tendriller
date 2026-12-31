// The operations on a page, once for everybody who runs them: an assistant's connection and a cloud
// agent on the server, the program on somebody's computer, and a tab. Each runs beside the page's log
// session (`PageHost`), and says whether it reads or writes. Who may ask for it is the caller's to
// check first (`accessOf`, `rawOf`); what the asker may do on the page is the log's to decide.
import { PAGE, SIGNED_IN, applicationCommand, bindApplicationSession, bytesToHex, normalizeJsonValue, type ApplicationDefinition, type BytesStore } from '@chronolog/peer-session';
import type { LogApplicationSession, LogOperation } from '@chronolog/peer-session/log-service';
import { Refusal, knownCode } from './error-codes.ts';
import { readHistoryEvents } from './history-events.ts';
import { computerRoute, hostedComputerTools, missingFileApproval, validProcessInput, writtenFiles } from './page-computer.ts';
import { exportQueries } from './page-export.ts';
import { parsePresenceArgs } from './page-mcp.ts';
import { readBrowserErrors, readPeople, readReleases } from './page-reads.ts';
import { isStopError, summarizeStops, withStops } from './page-stops.ts';
import { dispatchSandboxMcpTool, isSandboxMcpTool, sandboxMcpToolAccess } from './sandbox-mcp.ts';
import type { PageEnvKit } from './sandbox-tools-types.d.mts';
import { discoverLogTools } from './sandbox-tools.ts';
import { runSourceTool, sourceTool, type SourceToolContext } from './source-tools.ts';
import type { UpstreamContext } from './source-upstreams.ts';
import { createSourceRepo } from './source.ts';

export type Access = 'read' | 'write';
type Args = Readonly<Record<string, unknown>>;

/** An agent of the page, as its host lists it. */
export interface PageAgent {
  readonly id: string;
  readonly handle: string | null;
  readonly publicKey: string;
}

/** What a place that holds the page's log brings to its operations. */
export interface PageHost {
  readonly app: LogApplicationSession;
  readonly definition: ApplicationDefinition | null;
  readonly pageId: string;
  /** Who writes: the key of this device, and the name in its commits and beside its messages. */
  readonly self: { readonly key: string; readonly label: string };
  /** The caller's own computer: it may say which of its agents a message is from, and when something happened that it records later. */
  readonly ownDevice?: boolean;
  agents(): readonly PageAgent[] | Promise<readonly PageAgent[]>;
  readonly source: Parameters<typeof createSourceRepo>[0];
  readonly commits?: Omit<SourceToolContext, 'upstreams'>;
  /** Run `work` with a way to the pages this one builds on. */
  withUpstreams?<T>(work: (upstreams: UpstreamContext) => Promise<T>): Promise<T>;
  envKit(): Promise<PageEnvKit>;
  /** The only queries and commands the asker may use, where its owner approved a list. */
  readonly limits?: { readonly queries: string[] | null; readonly commands: string[] | null };
  /** Remembers which request an operation id was used for, where one device serves many callers. */
  readonly requests?: BytesStore;
  /** How many reports of browsers the page's relay hands the session once it listens. */
  readonly reports?: Promise<number>;
}

type BoundPage = Omit<LogApplicationSession, 'query'> & {
  command(name: string, input?: unknown, options?: { operationId?: string; authorTimeMs?: number }): Promise<LogOperation>;
  query(name: string, input?: unknown): Promise<{ revision: unknown; value: unknown }>;
};

interface OpenPage extends PageHost { readonly bound: BoundPage | null }

interface PageOperation {
  readonly access: Access | ((args: Args) => Access);
  /** It names its own topic, SQL or file: not for an asker with a list of approved queries or commands. */
  readonly raw?: boolean | ((args: Args) => boolean);
  run(page: OpenPage, args: Args): Promise<object>;
}

/** How long a write waits for its result. After that it is pending, never accepted. */
const RESULT_WAIT_MS = 10_000;
const REQUESTS_KEY = 'mcp/requests';
const NO_LIMITS = { queries: null, commands: null };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value === '' || value.length > max) throw new Refusal(400, 'invalid_arguments', `${name} is a text of at most ${max} characters.`);
  return value;
}

/** What `error` of a declared query or command means to whoever asked for it. */
export function applicationError(error: unknown, kind: 'command' | 'query', name: string): unknown {
  if (error instanceof Refusal || isStopError(error)) return error;
  const code = knownCode(error);
  if (code === null) return error;
  const { message } = error as Error, said = `${code} ${message}`;
  if (kind === 'command' && (code === 'UNKNOWN_COMMAND' || message.startsWith('UNKNOWN_COMMAND'))) return unknownName(kind, name);
  if (kind === 'query' && (message.startsWith('UNKNOWN_TOPIC') || message.startsWith('UNKNOWN_QUERY'))) return unknownName(kind, name);
  if (/unauthorized|forbidden|not authorized|authorization denied|not_admitted|capability|NOT_MEMBER|DENIED/i.test(said)) return new Refusal(403, 'forbidden', message);
  if (/fuel|stack_exhausted|reducer:crash|runtime/i.test(said)) return new Refusal(422, 'execution_failed', message);
  return new Refusal(400, 'invalid_input', message);
}
const unknownName = (kind: 'command' | 'query', name: string): Refusal => new Refusal(404, `${kind}_not_found`, `Unknown ${kind} "${name}".`);

async function settled(op: LogOperation): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([op.materialized(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), RESULT_WAIT_MS); })]);
  } finally { clearTimeout(timer); }
}

/** The command `name` of the page as `limits` allow it. */
function route({ definition, limits = NO_LIMITS }: OpenPage, name: string) {
  if (limits.commands && !limits.commands.includes(name)) throw new Refusal(403, 'operation_not_approved');
  if (!definition || !Object.hasOwn(definition.commands ?? {}, name)) throw unknownName('command', name);
  return definition.commands[name]!;
}

/**
 * Write one command. An operation id that was used before names the same write again, so a retry
 * answers that one's outcome; for another request it is refused.
 */
async function write(page: OpenPage, tool: string, name: string, input: unknown, given: unknown, happened?: unknown) {
  const { app, bound, definition, limits = NO_LIMITS, requests: store, self } = page, to = route(page, name);
  if (!bound) throw unknownName('command', name);
  const operationId = given === undefined ? crypto.randomUUID() : text(given, 'operationId', 512);
  if (happened !== undefined && !page.ownDevice) throw new Refusal(403, 'author_time_not_permitted', 'A connected assistant writes at the time it is.');
  if (happened !== undefined && (!Number.isSafeInteger(happened) || (happened as number) < 0)) throw new Refusal(400, 'invalid_arguments', 'authorTimeMs is a whole number of milliseconds since 1970.');
  const when = happened === undefined ? {} : { authorTimeMs: happened as number };
  const fingerprint = store && bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([tool, name, normalizeJsonValue(input ?? null)])))));
  const requests = store ? await readRequests(store) : {}, known = requests[operationId];
  if (known && known.fingerprint !== fingerprint) throw new Refusal(409, 'operation_id_conflict', 'operationId was already used for a different request.');
  let op = known ? await app.operations.get(operationId) : null;
  if (!op) {
    try {
      const missing = missingFileApproval(definition, limits, to);
      if (missing) {
        // It lands only where its program does what it did here
        const update = applicationCommand(to, input), view = await app.readView();
        const expects = view.topics.filter(topic => topic === to.topic || topic === 'vfs').map(topic => ({ topic, entry: view.topicLastOpId(topic) ?? null }));
        view.release();
        const files = writtenFiles((await app.simulate({ operationId, updates: [update] }) as { outcomes?: Parameters<typeof writtenFiles>[0] }).outcomes);
        if (files) throw new Refusal(403, 'files_not_approved', `Nothing was run: the program would change ${files.join(', ') || 'files'}. ${missing}`);
        op = await app.submit({ operationId, updates: [update], expects, ...when });
      } else op = await bound.command(name, input, { operationId, ...when });
    } catch (error) { throw applicationError(error, 'command', name); }
    if (store) await store.put(REQUESTS_KEY, new TextEncoder().encode(JSON.stringify({ ...requests, [operationId]: { fingerprint, operationId } })));
  }
  const materialized = await settled(op), { stored, pending, finalized, excluded } = await op.inspect();
  return { operationId, opId: op.id, author: self.key, handle: self.label, stored, materialized, pending, finalized, excluded };
}

/** The most commands of one batch, and how long it goes on starting them. */
const BATCH_COMMANDS = 64, BATCH_MS = 25_000;
/** Run commands in order, each a write of its own. `nextIndex` is the first one that was not run. */
async function batch(page: OpenPage, { commands, stopOnError }: Args) {
  if (!Array.isArray(commands) || commands.length > BATCH_COMMANDS || !commands.every(isRecord)) throw new Refusal(400, 'invalid_arguments', `commands is a list of at most ${BATCH_COMMANDS}, each { command, input }.`);
  // One that could not be run at all stops the batch before the first is written
  for (const { command, operationId } of commands) { route(page, text(command, 'command', 128)); if (operationId !== undefined) text(operationId, 'operationId', 512); }
  const results: object[] = [], until = Date.now() + BATCH_MS;
  let failed = false;
  for (const { command, input, operationId, authorTimeMs } of commands) {
    if (Date.now() > until || (failed && stopOnError === true)) break;
    try {
      const result = await write(page, 'call_application_command', command as string, input ?? null, operationId, authorTimeMs);
      const refused = (result.materialized as { outcome?: string } | null)?.outcome === 'rejected';
      // One whose outcome is not known yet may be refused still, and the next would be written past it
      const waits = stopOnError === true && result.materialized === null;
      failed ||= refused || waits;
      results.push({ ok: !refused && !waits, ...(waits ? { pending: true } : {}), operationId: result.operationId, command, result });
    } catch (error) {
      failed = true;
      results.push({ ok: false, operationId, command, error: { code: knownCode(error) ?? 'failed', message: (error as Error).message } });
    }
  }
  return { ok: !failed && results.length === commands.length, results, complete: results.length === commands.length, nextIndex: results.length };
}

async function readRequests(store: BytesStore): Promise<Record<string, { fingerprint: string; operationId: string }>> {
  try {
    const raw = await store.get(REQUESTS_KEY);
    return Object.assign(Object.create(null), raw ? JSON.parse(new TextDecoder().decode(raw)) : {});
  } catch { return Object.create(null); }
}

async function query({ bound, definition, limits = NO_LIMITS }: OpenPage, name: string, input: unknown) {
  if (limits.queries && !limits.queries.includes(name)) throw new Refusal(403, 'operation_not_approved');
  if (!bound || !Object.hasOwn(definition?.queries ?? {}, name)) throw unknownName('query', name);
  try {
    // Without an input a query gets what it declares for one: nothing, or an object with nothing in it
    const none = (definition!.queries![name] as { readonly input?: { readonly type?: unknown } }).input?.type === 'object' ? {} : null;
    const { revision, value } = await bound.query(name, input ?? none);
    return { revision, value };
  } catch (error) { throw applicationError(error, 'query', name); }
}

/** What a command would do, on the state as it is, with nothing written. */
async function simulate({ app }: OpenPage, name: string, to: ReturnType<typeof route>, input: unknown, states: boolean) {
  try {
    const told = await app.simulate({ updates: [applicationCommand(to, input ?? null)], ...(states ? { states: [to.topic] } : {}) });
    return { accepted: told.outcomes.length > 0 && told.outcomes.every(({ outcome }) => outcome === 'accepted'), outcomes: told.outcomes, ...(states ? { states: told.states } : {}) };
  } catch (error) { throw applicationError(error, 'command', name); }
}

/** The page's bound topics, with their program. */
function boundTopics(app: LogApplicationSession): Record<string, { programHash: string; domain: string }> {
  const bindings = [...app.session.authority?.latest().registers.bindings ?? []].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(bindings.map(([topic, { programHash, domain }]) => [topic, { programHash, domain }]));
}

interface SqlSchema { readonly tables: readonly unknown[]; readonly schemaVersion?: number; readonly allowUserDdl?: boolean; readonly policies?: object }
/** A topic's SQL schema, or null where its program is not SQL (`chronolog/sql`). */
async function sqlSchema(app: LogApplicationSession, topic: string): Promise<SqlSchema | null> {
  try {
    const value = await app.query<SqlSchema | null>(topic, { query: 'schema', arguments: {} });
    return isRecord(value) && Array.isArray(value.tables) ? value : null;
  } catch { return null; }
}

/** `topic`, or the page's only SQL topic. */
async function sqlTopic(app: LogApplicationSession, topic: unknown): Promise<string> {
  if (typeof topic === 'string' && topic.trim()) return topic.trim();
  const sql: string[] = [];
  for (const name of Object.keys(boundTopics(app))) if (await sqlSchema(app, name)) sql.push(name);
  if (sql.length === 1) return sql[0]!;
  if (sql.includes('sql')) return 'sql';
  throw new Refusal(400, 'sql_topic_required', 'Specify "topic" because this page has zero or multiple SQL topics.');
}

async function askSql({ app }: OpenPage, args: Args, input: { query: string; arguments: object }, failed: string) {
  const topic = await sqlTopic(app, args.topic);
  try {
    const value = await app.query(topic, input);
    return { topic, revision: app.revision, value };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (input.query === 'sql' && /not authorized|authorization denied|readonly/i.test(message)) throw new Refusal(403, 'sql_read_only', 'query_sql only permits read-only SQL queries.');
    // The SQL engine's words arrive as the program's (`reducer:crash: …`)
    throw knownCode(error) === null ? error : new Refusal(400, failed, message);
  }
}

/**
 * Commands as they happen, in authored order: the final ones, then, once the reader has caught up,
 * those not final yet as this device folds them (`final: false`). A reader sees a write as soon as the
 * page does and once: it comes again only if its outcome changes (`revised`), if it settles with
 * another outcome (`final`, `revised`), or if it leaves the log without settling (`refused`).
 */
async function events({ app }: OpenPage, args: Args) {
  const topics = Array.isArray(args.topics) ? args.topics.slice(0, 24).map(topic => text(topic, 'topics', 128)) : [];
  const limit = args.limit === undefined ? 50 : Math.min(256, Math.max(1, Math.floor(Number(args.limit)) || 1));
  const cursor = typeof args.cursor === 'string' && args.cursor ? text(args.cursor, 'cursor', 262_144) : undefined;
  const page = await readHistoryEvents(app, { ...(topics.length ? { topics } : {}), limit, ...(cursor ? { cursor } : {}) }).catch((error: { code?: unknown }) => {
    throw error.code === 'HISTORY_CURSOR_INVALID' ? new Refusal(400, 'cursor_invalid', 'Pass the cursor a previous read_application_events returned.') : error;
  });
  type Part = { readonly topic: string; readonly command?: string; readonly input?: unknown; readonly outcome?: string; readonly reason?: string };
  const listed = page.commands.flatMap((c): object[] => c.refused
    ? [{ opId: c.factId, partIndex: null, author: null, authorTimeMs: null, topic: null, command: null, input: null, outcome: 'refused', final: false, refused: true }]
    : (c.parts as readonly Part[]).map((part, partIndex) => {
      // An application command is invoked as `{ command, arguments }`: show what its caller sent
      const invoked = isRecord(part.input) && typeof part.input.command === 'string' && Object.hasOwn(part.input, 'arguments') ? part.input : null;
      return {
        opId: c.factId, partIndex, author: c.authorHex ?? null, authorTimeMs: c.authorTimeMs ?? null, topic: part.topic,
        command: invoked?.command ?? part.command ?? null, input: (invoked ? invoked.arguments : part.input) ?? null,
        outcome: part.outcome ?? 'pending', final: c.final, ...(c.revised ? { revised: true } : {}), ...(part.reason ? { reason: part.reason } : {}),
      };
    }));
  return { revision: app.revision, value: { events: listed, cursor: page.next, more: page.more } };
}

/** A device's key as the page's log names it, from hex or base64. */
function keyOf(raw: string): string | null {
  if (/^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/iu.test(raw)) return raw.toLowerCase();
  if (!/^[A-Za-z0-9+/_-]{2603}=?$/u.test(raw)) return null;
  const bytes = Uint8Array.from(atob(raw.replace(/-/gu, '+').replace(/_/gu, '/').padEnd(2604, '=')), char => char.charCodeAt(0));
  return bytes.length === 1952 ? bytesToHex(bytes) : null;
}

/** The recipients of a message as the log names them: `*`, or a key, which a handle stands for. */
async function recipients(page: OpenPage, to: unknown): Promise<string[]> {
  const names = Array.isArray(to) ? to.map(at => text(at, 'to', 3904)) : [];
  const agents = names.some(name => name !== '*' && keyOf(name) === null) ? await page.agents() : [];
  return names.map(name => {
    if (name === '*') return name;
    const handle = name.replace(/^@+/u, '').toLowerCase(), agent = agents.find(at => at.handle === handle);
    const key = keyOf(name) ?? (agent ? keyOf(agent.publicKey) : null);
    if (key === null) throw new Refusal(404, 'unknown_agent_handle', `No agent @${handle} on this page.`);
    return key;
  });
}

/** The queries and commands the page declares, as far as `limits` allow them. */
export function declared(definition: ApplicationDefinition | null, limits: NonNullable<PageHost['limits']> = NO_LIMITS) {
  const named = (entries: Readonly<Record<string, { readonly description?: string; readonly input?: unknown }>> | undefined, allowed: string[] | null) =>
    Object.keys(entries ?? {}).sort().filter(name => !allowed || allowed.includes(name)).map(name => ({ name, description: entries![name]!.description ?? '', input: entries![name]!.input ?? {} }));
  return { queries: named(definition?.queries, limits.queries), commands: named(definition?.commands, limits.commands) };
}

async function describe({ app, definition, limits = NO_LIMITS, pageId }: OpenPage) {
  const topics = boundTopics(app), members = app.members(), sqlSchemas: Record<string, object> = {}, raw = limits.queries === null;
  if (raw) for (const topic of Object.keys(topics)) {
    const schema = await sqlSchema(app, topic);
    if (schema) sqlSchemas[topic] = { schemaVersion: schema.schemaVersion ?? 0, allowUserDdl: schema.allowUserDdl !== false, tables: schema.tables, policies: schema.policies ?? {} };
  }
  return {
    pageId, topics, sqlSchemas,
    tools: raw ? await discoverLogTools(app).catch(() => []) : [],
    stopped: await summarizeStops(await withStops(app).stopped.list()),
    membership: {
      memberCount: members.length,
      role: members.find(({ principalHex }) => principalHex === app.id)?.role ?? null,
      // The role a signed-in account the log names no other way gets: the `@signed-in` grant on the page (none on a page that follows Home)
      selfAdmitRole: app.grants().find(({ subject, target }) => subject === SIGNED_IN && target === PAGE)?.role ?? null,
      canRead: app.can('read'),
    },
    ...declared(definition, limits),
  };
}

const PROCESS_TREE_PREFIX = 'proc-tree/';
const TERMINAL_PID_RE = /^[A-Za-z0-9._-]{1,64}$/u;
const ANSI_STRIP_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/gu;
const OSC_CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/u;

interface DesktopWinLike {
  readonly id: string;
  readonly order?: number;
  readonly kind?: string;
  readonly title?: string;
  readonly pid?: string;
  readonly procTopic?: string;
}

interface DesktopProcLike {
  readonly pid: string;
  readonly status?: string;
  readonly step?: number;
  readonly exitCode?: number | null;
  readonly waitReason?: string | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly lastInput?: string | null;
  readonly tty?: { readonly cols?: number; readonly rows?: number; readonly raw?: boolean } | null;
}

interface DesktopJournalRowLike {
  readonly command?: { readonly cmd?: string; readonly cwd?: string };
  readonly result?: { readonly stdout?: string; readonly stderr?: string; readonly cwd?: string; readonly exitCode?: number | null };
}

function decodeOsc7501Base64(encoded: string, maxBytes = 512): string | undefined {
  if (!encoded || encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) return undefined;
  const norm = encoded.replace(/-/gu, '+').replace(/_/gu, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(norm)) return undefined;
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  try {
    const bin = atob(padded);
    if (bin.length > maxBytes) return undefined;
    const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return OSC_CTRL_RE.test(decoded) ? undefined : decoded;
  } catch {
    return undefined;
  }
}

function scanTerminalOsc7501(raw: string): Record<string, unknown> | null {
  if (!raw || !raw.includes('\x1b]')) return null;
  const validStates = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
  const validKinds = new Set(['permission', 'question', 'auth']);
  const active = new Map<string, Record<string, unknown>>();
  for (const match of raw.matchAll(/\x1b\](7501|133);([^\x07\x1b]*)(?:\x07|\x1b\\)/gu)) {
    const code = match[1];
    const body = (match[2] ?? '').trim();
    if (code === '133') {
      if (body.split(';')[0]?.trim() === 'A') {
        for (const [k, rec] of active.entries()) {
          if (rec.state === 'working' || rec.state === 'blocked') active.delete(k);
        }
      }
      continue;
    }
    if (!body || body === '?' || body.length > 4096) continue;
    const pairs = new Map<string, string>();
    for (const part of body.split(':')) {
      const eq = part.indexOf('=');
      if (eq > 0) pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    const state = pairs.get('state');
    if (!state || !validStates.has(state)) continue;
    const id = pairs.get('id') ?? '';
    if (state === 'clear') {
      if (!id) active.clear();
      else {
        const prefix = `${id}/`;
        for (const k of [...active.keys()]) if (k === id || k.startsWith(prefix)) active.delete(k);
      }
      continue;
    }
    const kind = state === 'blocked' && validKinds.has(pairs.get('kind') ?? '') ? pairs.get('kind') : undefined;
    const rawProgress = pairs.get('progress');
    const progress = (state === 'working' || state === 'blocked') && rawProgress && /^\d{1,3}$/u.test(rawProgress)
      ? Math.min(100, Number(rawProgress))
      : undefined;
    const title = pairs.has('title') ? decodeOsc7501Base64(pairs.get('title') ?? '', 256) : undefined;
    const msg = pairs.has('msg') ? decodeOsc7501Base64(pairs.get('msg') ?? '', 512) : undefined;
    const appName = pairs.get('app');
    active.set(id, {
      id,
      state,
      ...(kind ? { kind } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(appName && /^[A-Za-z0-9_./+-]{1,64}$/u.test(appName) ? { app: appName } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(msg !== undefined ? { msg } : {}),
    });
  }
  if (active.size === 0) return null;
  const weight: Record<string, number> = { blocked: 5, error: 4, working: 3, done: 2, idle: 1 };
  let best: Record<string, unknown> | null = null;
  let bestWeight = -1;
  for (const rec of active.values()) {
    const w = weight[String(rec.state)] ?? 0;
    if (w >= bestWeight) { bestWeight = w; best = rec; }
  }
  return best;
}

function stripTerminalAnsi(raw: string): string {
  return raw
    .replaceAll('\r\n', '\n')
    .replace(ANSI_STRIP_RE, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '');
}

async function resolveDesktopTerminalTarget(
  app: LogApplicationSession,
  target: string | undefined,
  wmTopic: string,
): Promise<{ win: DesktopWinLike | null; proc: DesktopProcLike | null; procTopic: string | null; pid: string | null }> {
  const wmRaw = await app.query(wmTopic, { query: 'wm', arguments: {} }).catch(() => null) as { list?: DesktopWinLike[]; value?: { list?: DesktopWinLike[] } } | null;
  const list = (wmRaw?.value ?? wmRaw)?.list ?? [];
  const terminals = Array.isArray(list) ? list.filter(w => w && w.kind === 'terminal') : [];

  let win: DesktopWinLike | null = null;
  let procTopic: string | null = null;
  let pid: string | null = null;

  if (!target) {
    win = terminals[0] ?? null;
    if (!win) throw new Refusal(404, 'terminal_not_found', 'No open terminal window found on this Desktop.');
    if (win.pid) {
      pid = win.pid;
      procTopic = win.procTopic ?? `${PROCESS_TREE_PREFIX}${win.pid}`;
    }
  } else {
    win = terminals.find(w => w.id === target) ?? null;
    if (win) {
      if (win.pid) {
        pid = win.pid;
        procTopic = win.procTopic ?? `${PROCESS_TREE_PREFIX}${win.pid}`;
      }
    } else if (target.includes('/')) {
      const parts = target.split('/');
      if (parts.length !== 2 || !parts[0] || !parts[1] || !TERMINAL_PID_RE.test(parts[0]) || !TERMINAL_PID_RE.test(parts[1])) {
        throw new Refusal(400, 'invalid_arguments', 'Expected a terminal window ID, PID, or ROOT/PID.');
      }
      procTopic = `${PROCESS_TREE_PREFIX}${parts[0]}`;
      pid = parts[1];
      win = terminals.find(w => w.pid === pid && (w.procTopic === procTopic || !w.procTopic)) ?? null;
    } else if (TERMINAL_PID_RE.test(target)) {
      pid = target;
      win = terminals.find(w => w.pid === target) ?? null;
      procTopic = win?.procTopic ?? `${PROCESS_TREE_PREFIX}${target}`;
    } else {
      throw new Refusal(400, 'invalid_arguments', 'Invalid terminal window ID or PID.');
    }
  }

  let proc: DesktopProcLike | null = null;
  if (pid && procTopic) {
    proc = await app.query(procTopic, { query: 'get', arguments: { pid } }).catch(() => null) as DesktopProcLike | null;
    if (!proc && procTopic !== 'procs') {
      const fallback = await app.query('procs', { query: 'get', arguments: { pid } }).catch(() => null) as DesktopProcLike | null;
      if (fallback) { proc = fallback; procTopic = 'procs'; }
    }
  }
  if (!win && !proc) {
    throw new Refusal(404, 'terminal_not_found', `No terminal window or process matching "${target}".`);
  }
  return { win, proc, procTopic: proc ? procTopic : null, pid: proc ? pid : null };
}

async function desktopTerminalCapture({ app }: OpenPage, args: Args): Promise<object> {
  const target = args.target === undefined ? undefined : text(args.target, 'target', 128);
  const wmTopic = args.wmTopic === undefined ? 'wm' : text(args.wmTopic, 'wmTopic', 64);
  const journalTopic = args.journalTopic === undefined ? 'os/journals' : text(args.journalTopic, 'journalTopic', 64);
  const maxLines = args.lines === undefined ? 100 : Math.min(2000, Math.max(1, Math.floor(Number(args.lines)) || 100));
  const keepAnsi = args.ansi === true;

  const { win, proc, procTopic, pid } = await resolveDesktopTerminalTarget(app, target, wmTopic);
  let journalRows: DesktopJournalRowLike[] = [];
  let cwd: string | null = null;
  if (win && win.order !== undefined) {
    const stream = `sh:${win.order}:${win.id}:`;
    const queried = await app.query(journalTopic, { stream }).catch(() => null);
    if (Array.isArray(queried)) {
      journalRows = queried as DesktopJournalRowLike[];
      for (const row of journalRows) {
        if (typeof row?.result?.cwd === 'string' && row.result.cwd) cwd = row.result.cwd;
      }
    }
  }

  let rawOutput = '';
  const activeProc = Boolean(proc && !['exited', 'killed'].includes(String(proc.status ?? '')));
  if (proc && (activeProc || journalRows.length === 0)) {
    rawOutput = `${proc.stdout ?? ''}${proc.stderr ?? ''}`;
  } else if (journalRows.length > 0) {
    rawOutput = journalRows
      .map(row => `$ ${row.command?.cmd ?? ''}\n${row.result?.stdout ?? ''}${row.result?.stderr ?? ''}`)
      .join('');
  }

  const programStatus = scanTerminalOsc7501(rawOutput);
  const formatted = keepAnsi ? rawOutput.replaceAll('\r\n', '\n') : stripTerminalAnsi(rawOutput);
  const allLines = formatted.length === 0 ? [] : formatted.split('\n');
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
  const truncated = allLines.length > maxLines;
  const tailLines = truncated ? allLines.slice(-maxLines) : allLines;

  return {
    target: target ?? win?.id ?? pid,
    windowId: win?.id ?? null,
    title: win?.title ?? null,
    pid,
    procTopic,
    status: proc?.status ?? (win ? 'idle' : null),
    exitCode: proc?.exitCode ?? null,
    waitReason: proc?.waitReason ?? null,
    cwd,
    programStatus,
    lines: tailLines,
    text: tailLines.join('\n'),
    lineCount: tailLines.length,
    truncated,
  };
}

async function desktopTerminalSend({ app }: OpenPage, args: Args): Promise<object> {
  const target = text(args.target, 'target', 128);
  const wmTopic = args.wmTopic === undefined ? 'wm' : text(args.wmTopic, 'wmTopic', 64);
  const inputText = args.text === undefined ? undefined : (typeof args.text === 'string' && args.text.length <= 8192 ? args.text : (() => { throw new Refusal(400, 'invalid_arguments', 'text must be a string of at most 8192 characters.'); })());
  const enter = args.enter === true;
  const ctrlC = args.ctrlC === true;
  if (inputText === undefined && !enter && !ctrlC) {
    throw new Refusal(400, 'invalid_arguments', 'Provide text, enter: true, or ctrlC: true.');
  }
  const operationId = args.operationId === undefined ? `term-send.${crypto.randomUUID()}` : text(args.operationId, 'operationId', 128);
  const { win, proc, procTopic, pid } = await resolveDesktopTerminalTarget(app, target, wmTopic);
  const activeProc = Boolean(proc && procTopic && pid && !['exited', 'killed'].includes(String(proc.status ?? '')));

  if (activeProc && proc && procTopic && pid) {
    const updates: { topic: string; command: string; input: object }[] = [];
    if (ctrlC) {
      updates.push({ topic: procTopic, command: 'signal', input: { command: 'signal', arguments: { pid, signal: 'SIGINT', step: inputText === undefined && !enter } } });
    }
    const payload = `${inputText ?? ''}${enter ? '\n' : ''}`;
    if (payload.length > 0) {
      updates.push({
        topic: procTopic,
        command: 'deliver',
        input: {
          command: 'deliver',
          arguments: {
            pid,
            kind: 'stdin',
            data: payload,
            step: true,
            ...(proc.lastInput !== undefined ? { inputAfter: proc.lastInput } : {}),
          },
        },
      });
    }
    const op = await app.submit({ operationId, updates });
    const materialized = await settled(op);
    return {
      ok: (materialized as { outcome?: string } | null)?.outcome !== 'rejected',
      mode: 'process',
      operationId,
      windowId: win?.id ?? null,
      pid,
      procTopic,
      sentBytes: new TextEncoder().encode(payload).length,
      ctrlC,
      materialized,
    };
  }

  if (win) {
    if (ctrlC && !inputText) {
      return { ok: true, mode: 'idle', windowId: win.id, ctrlC: true, note: 'No active foreground process is running in this terminal.' };
    }
    const cmdLine = (inputText ?? '').trim();
    if (!cmdLine) {
      return { ok: true, mode: 'idle', windowId: win.id, note: 'Empty input ignored for idle terminal window.' };
    }
    const topics = Object.keys(boundTopics(app));
    const osTopic = topics.includes('os/desktop') ? 'os/desktop' : (topics.find(t => t.startsWith('os/')) ?? 'os/desktop');
    let cwd = typeof args.cwd === 'string' && args.cwd.startsWith('/') ? args.cwd : '/mnt/shared';
    if (args.cwd === undefined && win.order !== undefined) {
      const stream = `sh:${win.order}:${win.id}:`;
      const rows = await app.query('os/journals', { stream }).catch(() => null);
      if (Array.isArray(rows)) {
        for (const row of rows as DesktopJournalRowLike[]) {
          if (typeof row?.result?.cwd === 'string' && row.result.cwd) cwd = row.result.cwd;
        }
      }
    }
    const updates: { topic: string; command: string; input: object }[] = [
      { topic: osTopic, command: 'run', input: { command: { cmd: cmdLine, cwd } } },
    ];
    if (win.order !== undefined && topics.includes('os/journals')) {
      updates.push({
        topic: 'os/journals',
        command: 'record',
        input: { command: 'record', arguments: { stream: `sh:${win.order}:${win.id}:` } },
      });
    }
    const op = await app.submit({ operationId, updates });
    const materialized = await settled(op);
    return {
      ok: (materialized as { outcome?: string } | null)?.outcome !== 'rejected',
      mode: 'shell',
      operationId,
      windowId: win.id,
      osTopic,
      cwd,
      command: cmdLine,
      materialized,
    };
  }

  throw new Refusal(409, 'process_exited', `Process "${pid ?? target}" is no longer running (${proc?.status ?? 'exited'}).`);
}

const OPERATIONS: Readonly<Record<string, PageOperation>> = {
  describe_application: { access: 'read', run: describe },
  agents_list: { access: 'read', run: async page => ({ agents: (await page.agents()).map(({ id, handle, publicKey }) => ({ id, handle, publicKey })) }) },
  desktop_terminal_capture: { access: 'read', raw: true, run: desktopTerminalCapture },
  desktop_terminal_send: { access: 'write', raw: true, run: desktopTerminalSend },
  page_people: {
    access: 'read', raw: true,
    run: async page => readPeople(page.app, page.self.key, new Map((await page.agents()).map(({ id, handle }) => [id, `@${handle}`]))),
  },
  page_releases: { access: 'read', raw: true, run: ({ app }, args) => readReleases(app, args.branch === undefined ? 'main' : text(args.branch, 'branch', 128)) },
  page_errors: { access: 'read', raw: true, run: ({ app, pageId, reports }) => readBrowserErrors(app, pageId, reports ?? new Promise(() => {})) },
  page_signal: {
    access: 'write', raw: true,
    async run({ app }, args) {
      const topic = text(args.topic, 'topic', 64);
      if (args.message === undefined) throw new Refusal(400, 'invalid_arguments', 'Give the message, as JSON.');
      await app.signals.send(topic, args.message, args.ttlMs === undefined ? {} : { ttlMs: args.ttlMs as number });
      return { sent: true, topic, kept: false };
    },
  },
  page_export: {
    access: 'read',
    async run({ bound, definition, limits = NO_LIMITS }) {
      const queries = Object.fromEntries(Object.entries(definition?.queries ?? {}).filter(([name]) => !limits.queries || limits.queries.includes(name)));
      return bound ? exportQueries(bound, { queries }) : { queries: {}, skipped: {} };
    },
  },
  page_simulate: {
    access: 'read', raw: args => args.states === true,
    async run(page, args) {
      const command = text(args.command, 'command', 128);
      return { command, ...await simulate(page, command, route(page, command), args.input, args.states === true) };
    },
  },
  query_application: { access: 'read', run: (page, args) => query(page, text(args.query, 'query', 128), args.input) },
  agent_feed: { access: 'read', run: page => query(page, 'agentFeed', null) },
  query_sql: {
    access: 'read', raw: true,
    run: (page, args) => askSql(page, args, { query: 'sql', arguments: { sql: text(args.sql, 'sql', 8192), params: Array.isArray(args.params) ? args.params : [], format: args.format === 'rows' ? 'rows' : 'objects' } }, 'sql_query_failed'),
  },
  list_conflicts: { access: 'read', raw: true, run: (page, args) => askSql(page, args, { query: 'conflicts', arguments: { unresolvedOnly: args.unresolvedOnly !== false } }, 'conflicts_query_failed') },
  read_application_events: { access: 'read', raw: true, run: events },
  inspect_application_operation: {
    access: 'read',
    async run({ app }, args) {
      const operationId = text(args.operationId, 'operationId', 512), op = await app.operations.get(operationId);
      return { operationId, operation: op ? await op.inspect() : null };
    },
  },
  call_application_command: { access: 'write', run: (page, args) => write(page, 'call_application_command', text(args.command, 'command', 128), args.input ?? null, args.operationId, args.authorTimeMs) },
  call_application_commands_batch: { access: 'write', run: batch },
  agent_message: {
    access: 'write',
    async run(page, args) {
      if (args.fromHandle !== undefined && !page.ownDevice) throw new Refusal(403, 'handle_not_permitted', `This writes as @${page.self.label}, and under no other name.`);
      // A reply is to whoever wrote the message, unless it says otherwise
      const { inReplyTo } = args, author = isRecord(inReplyTo) && typeof inReplyTo.author === 'string' ? [inReplyTo.author] : undefined;
      return write(page, 'agent_message', 'agentMessage', {
        ...(args.room === undefined ? {} : { room: text(args.room, 'room', 64) }),
        ...(args.fromHandle === undefined ? {} : { fromHandle: text(args.fromHandle, 'fromHandle', 32) }),
        channel: args.channel === 'agents' ? 'agents' : 'chat', to: await recipients(page, args.to ?? author), text: text(args.text, 'text', 8000),
        ...(args.data === undefined ? {} : { data: args.data }), ...(Array.isArray(args.attachments) ? { attachments: args.attachments } : {}),
        ...(isRecord(inReplyTo) ? { inReplyTo } : {}), hopCount: typeof args.hopCount === 'number' ? args.hopCount : 0,
        expectReply: args.expectReply === true, ...(args.replyToUser === true ? { replyToUser: true } : {}),
      }, args.operationId);
    },
  },
  announce_presence: {
    access: 'read',
    async run({ app, self }, args) {
      const { label, ...activity } = parsePresenceArgs(args, self.label);
      await app.presence.set({ who: { label, kind: 'agent' }, activity });
      return { announced: true, label, ...activity, publicKey: self.key };
    },
  },
  ...Object.fromEntries(hostedComputerTools.map((tool): [string, PageOperation] => [tool.name, {
    access: tool.kind === 'command' ? 'write' : 'read',
    async run(page, args) {
      const { definition, limits = NO_LIMITS } = page, name = computerRoute(tool, definition, limits, args);
      if (!name) throw new Refusal(403, 'operation_not_approved');
      if (tool.kind === 'query') return query(page, name, {});
      const { input } = args;
      if (!validProcessInput(tool.operation, input) || (args.preview !== undefined && typeof args.preview !== 'boolean')) throw new Refusal(400, 'invalid_arguments');
      if (args.preview === false) return write(page, tool.name, name, input, args.operationId);
      const to = route(page, name), told = await simulate(page, name, to, input, false);
      const files = writtenFiles(told.outcomes as Parameters<typeof writtenFiles>[0]), missing = files && missingFileApproval(definition, limits, to);
      return { preview: true, route: name, outcomes: told.outcomes, ...(files ? { files } : {}), ...(missing ? { refused: 'files_not_approved', message: missing } : {}), accepted: !missing && told.accepted };
    },
  }])),
};

/** The operation `name`: one of those above, a tool for the page's files, desktop and packages, or one for its source. */
function operation(name: string): PageOperation | null {
  if (Object.hasOwn(OPERATIONS, name)) return OPERATIONS[name]!;
  if (isSandboxMcpTool(name)) return {
    access: args => sandboxMcpToolAccess(name, args), raw: true,
    run: ({ app, self, envKit }, args) => dispatchSandboxMcpTool(app, name, args, { deviceKey: self.key, envKit }),
  };
  const source = sourceTool(name);
  return source ? { access: source.scope, raw: true, run: (page, args) => runSource(page, name, args) } : null;
}

async function runSource({ source, commits = {}, withUpstreams }: OpenPage, name: string, args: Args): Promise<object> {
  const run = (upstreams?: UpstreamContext) => runSourceTool(name, createSourceRepo(source), args, { ...commits, ...(upstreams ? { upstreams } : {}) }) as Promise<object>;
  try { return await (withUpstreams && name.startsWith('source_upstream') ? withUpstreams(run) : run()); }
  catch (error) {
    const code = error instanceof Refusal ? null : knownCode(error);
    throw code === null ? error : new Refusal(409, /^[a-z][a-z0-9_:]{0,63}$/u.test(code) ? code : 'source_failed', (error as Error).message);
  }
}

export const isPageOperation = (name: string): boolean => operation(name) !== null;

/** Whether `name` with these arguments reads or writes, or null for no operation of a page. */
export function accessOf(name: string, args: Args): Access | null {
  const access = operation(name)?.access;
  return typeof access === 'function' ? access(args) : access ?? null;
}

/** Whether it reaches past a list of approved queries and commands. */
export function isRaw(name: string, args: Args): boolean {
  const raw = operation(name)?.raw;
  return typeof raw === 'function' ? raw(args) : raw === true;
}

/** Run the operation `name` on a page. */
export async function runPageOperation(host: PageHost, name: string, args: Args): Promise<object> {
  const found = operation(name);
  if (!found) throw new Refusal(404, 'method_not_found', `There is no operation ${name} on a page.`);
  let bound: BoundPage | null = null;
  if (host.definition) {
    try { bound = bindApplicationSession(host.app as never, host.definition) as unknown as BoundPage; }
    catch (error) { throw knownCode(error) === null ? error : new Refusal(409, 'definition_invalid', (error as Error).message); }
  }
  return found.run({ ...host, bound }, args);
}
