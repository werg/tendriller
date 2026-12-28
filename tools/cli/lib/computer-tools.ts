// Local page-log tools. Branch handles belong to one authenticated attachment, never a slug
// or global daemon. A branch is an in-memory log fork, distinct from a published UI branch.

// Loaded when a command is run: it brings Chronolog OS (the built tools take it from `@tendriller/core`)
type SubmitRun = typeof import('../../../contract/os-run.ts').submitRun;
type OsApp = Parameters<SubmitRun>[0];
/** One write, of the page or of a fork. */
type RunWrite = Parameters<SubmitRun>[1];

/** The JSON Schema the tool arguments are declared in (the parts `matches` reads). */
export interface Schema {
  type: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  maxItems?: number;
  items?: Schema;
  enum?: string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
}

/** A tool call's arguments once `validate` has held them to the tool's schema (which fields a tool has depends on its name). */
export interface ToolArgs {
  branchId?: string;
  operationId?: string;
  preview?: boolean;
  drive?: string;
  topic?: string;
  cwd?: string;
  cmd?: string;
  argv?: string[];
  factIds: string[];
  challenge?: string;
  action: string;
  input: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Update {
  topic: string;
  command: string;
  input: unknown;
}

/** A topic's state after a submit: what the command wrote and answered. */
export interface SentWrite {
  command?: string;
  action?: string;
  path?: string;
  arguments?: { path?: string };
}

export interface StagedResult {
  outcomes: readonly { outcome: string; reason?: string | null; result?: unknown }[];
  accepted?: boolean;
  /** False for a command that changed nothing: this is its answer. */
  stored?: boolean;
  factId?: string | null;
  states?: Readonly<Record<string, unknown>>;
}

/** An in-memory fork of the page's log. */
export interface Fork {
  pending: readonly { factId: string }[];
  publish(): Promise<readonly { operationId?: string; id?: string }[]>;
  close(): Promise<unknown>;
  query(topic: string, input: object): Promise<unknown>;
  readView(): Promise<unknown>;
  submit(request: RunWrite): Promise<StagedResult>;
  simulate(request: { updates: Update[] }): Promise<StagedResult>;
}

/** The attached page session, as far as these tools use it. */
export interface ComputerSession {
  branch(options: { shared: boolean; follow: boolean }): Promise<Fork>;
  sync(): Promise<unknown>;
  query(topic: string, input: object): Promise<unknown>;
  simulate(request: { updates: Update[] }): Promise<StagedResult>;
  submit(request: {
    updates: RunWrite['updates'];
    operationId?: string;
    authorTimeMs?: number;
    content?: readonly string[];
  }): Promise<{ materialized(): Promise<unknown> }>;
}

export interface Change {
  factId?: string;
  topic: string;
  command: string;
  writes: { command?: string; path?: string }[];
  writeCount: number;
}

interface ForkEntry {
  changes: Change[];
  busy: boolean;
  log?: Fork;
  timer?: NodeJS.Timeout;
}

/** Forks by branch id. */
type Forks = Map<string, ForkEntry>;

interface BuildersSummary {
  builders: unknown;
  auditors: unknown;
  verifiers: unknown;
  threshold: unknown;
  quorum: unknown;
  sanctions: unknown;
  distrusted: object;
  challenges: Record<string, { status?: string }>;
}

const invalid = (message: string) => Object.assign(Error(message), { code: 'invalid_arguments' });
const fail = (code: string, message: string) => Object.assign(Error(message), { code });
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const word: Schema = { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' };
const name: Schema = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$' };
const os: Schema = { type: 'string', pattern: '^os/[A-Za-z0-9._-]{1,64}$' };
const ref: Schema = { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' };
const handle: Schema = { type: 'string', pattern: '^[a-f0-9-]{36}$' };
const flag: Schema = { type: 'boolean' };
const wakeAtMs: Schema = { type: 'integer', minimum: 0, maximum: 8_640_000_000_000_000 };
const list = (items: Schema, maxItems = 128): Schema => ({ type: 'array', items, maxItems });
const str = (maxLength: number): Schema => ({ type: 'string', maxLength });
const oneOf = (...values: string[]): Schema => ({ type: 'string', enum: values });
const record: Schema = { type: 'object' };
const argv = list(str(8192));
const branch = { branchId: handle };
const write = { preview: flag, operationId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,95}$' } };
const proc = { ...write, ...branch, topic: name, pid: word };
const tool = (toolName: string, description: string, properties: Record<string, Schema>, required: string[] = []) => ({
  name: toolName,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const mode = ' Preview by default. Pass preview:false and operationId for a live write, or branchId to stage on a fork.';

export const computerTools = [
  tool('page_branch_fork', 'Open an isolated page-log computer fork. No parent writes.', {}),
  tool('page_branch_run', 'Stage one shell command on a fork with atomic VFS writes. Returns its result and changed paths.',
    { ...branch, topic: os, cmd: str(65536), argv, cwd: str(4096), stdin: str(262144) }, ['branchId']),
  tool('page_branch_diff', 'Review pending facts in order, their affected topics and file operations.', branch, ['branchId']),
  tool('page_branch_discard', 'Close this fork and forget its staged writes.', branch, ['branchId']),
  tool('page_branch_publish', 'Promote the exact factIds reviewed via page_branch_diff, in order as individual parent writes. Closes the fork.',
    { ...branch, factIds: list(str(128), 64) }, ['branchId', 'factIds']),
  tool('page_builders', 'Read the page builder policy and sanctions, or one challenge by ID.', { challenge: { type: 'string', pattern: '^[a-f0-9]{64}$' } }),
  tool('page_builder_decide', 'Claim what a build gives, challenge a claim, vote on a challenge with what you built yourself, or reopen one with something new. Only an administrator can pardon a signer. Simulates by default. A live vote requires preview:false and operationId.',
    { ...write, action: oneOf('claim', 'challenge', 'vote', 'reopen', 'pardon'), input: record }, ['action', 'input']),
  tool('page_proc_list', 'List process hierarchy and lifecycle state without reading inboxes or guest memory.', { ...branch, topic: name }),
  tool('page_proc_spawn', 'Spawn a process on a bound proc-tree topic (default procs).' + mode,
    {
      ...proc, descriptorRef: ref, lifecycle: oneOf('ephemeral', 'resident'), argv, cwd: str(4096), stdin: str(262144),
      halt: record, permissions: record, capabilities: record, parentPid: word, runFirstQuantum: flag, wakeAtMs,
    }, ['pid']),
  tool('page_proc_deliver', 'Deliver a message or stdin to a process. Set step:true to advance a quantum.' + mode,
    { ...proc, kind: oneOf('message', 'stdin'), data: str(262144), step: flag, wakeAtMs }, ['pid', 'data']),
  tool('page_proc_signal', 'Signal a process. SIGKILL terminates immediately.' + mode,
    { ...proc, signal: oneOf('SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGTERM'), step: flag }, ['pid', 'signal']),
  tool('page_proc_fork', 'Fork a process at its current checkpoint.' + mode, { ...proc, childPid: word }, ['pid', 'childPid']),
];
const schemas = new Map(computerTools.map(t => [t.name, t.inputSchema]));
export const isComputerTool = (key: string) => schemas.has(key);

function matches(value: unknown, schema: Schema): boolean {
  if (schema.type === 'integer') {
    return Number.isSafeInteger(value)
      && (value as number) >= (schema.minimum as number)
      && (value as number) <= (schema.maximum as number);
  }
  if (schema.type === 'object') return plain(value);
  if (schema.type === 'array') {
    return Array.isArray(value)
      && value.length <= (schema.maxItems as number)
      && value.every(v => matches(v, schema.items as Schema));
  }
  // A pattern, length or enum is only declared on strings.
  const text = value as string;
  return typeof value === schema.type
    && (!schema.pattern || new RegExp(schema.pattern, 'u').test(text))
    && (!schema.maxLength || text.length <= schema.maxLength)
    && (!schema.enum || schema.enum.includes(text));
}

function validate(key: string, given: unknown): asserts given is ToolArgs {
  const schema = schemas.get(key);
  const args = given as Record<string, unknown> & { cwd?: string };
  if (
    !schema
    || !plain(given)
    || schema.required.some(field => !Object.hasOwn(args, field))
    || Object.entries(args).some(([field, value]) => {
      const prop = schema.properties[field];
      return prop === undefined || !matches(value, prop);
    })
  ) {
    throw invalid('Invalid ' + key + ' arguments.');
  }
  if (args.branchId && (args.preview !== undefined || args.operationId !== undefined)) throw invalid('Use branchId alone for a staged operation.');
  if (args.preview === false && !args.operationId) throw invalid('Live writes require a stable operationId.');
  if (args.cwd !== undefined && !args.cwd.startsWith('/')) throw invalid('cwd must be absolute.');
}

const sessions = new WeakMap<ComputerSession, Forks>();
const MAX_FACTS = 64;
const MAX_BRANCHES = 8;
const IDLE_MS = 15 * 60_000;

async function closeFork(forks: Forks, id: string, entry: ForkEntry): Promise<void> {
  clearTimeout(entry.timer);
  forks.delete(id);
  // Set once the entry is idle.
  await (entry.log as Fork).close();
}

function armExpiry(forks: Forks, id: string, entry: ForkEntry): void {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { void closeFork(forks, id, entry).catch(() => {}); }, IDLE_MS);
  entry.timer.unref?.();
}

async function openFork(session: ComputerSession) {
  if (!sessions.has(session)) sessions.set(session, new Map());
  const forks = sessions.get(session) as Forks;
  if (forks.size >= MAX_BRANCHES) throw fail('branch_limit', 'Discard an inactive computer fork first.');
  const branchId = crypto.randomUUID();
  const entry: ForkEntry = { changes: [], busy: true };
  forks.set(branchId, entry);
  try {
    entry.log = await session.branch({ shared: false, follow: false });
    entry.busy = false;
    armExpiry(forks, branchId, entry);
    return { branchId, idleMs: IDLE_MS };
  } catch (error) {
    forks.delete(branchId);
    throw error;
  }
}

function review(id: string, entry: ForkEntry) {
  const factIds = entry.changes.map(c => c.factId);
  return { branchId: id, factIds, changes: entry.changes };
}

async function promote(session: ComputerSession, forks: Forks, id: string, entry: ForkEntry, factIds: string[]) {
  const log = entry.log as Fork;
  const current = log.pending.map(item => item.factId);
  if (!current.length || current.length !== factIds.length || current.some((v, i) => v !== factIds[i])) {
    throw fail('branch_changed', 'Review page_branch_diff and supply all current factIds in order.');
  }
  // The owner promotes each fact separately. A lost response can mean partial promotion.
  // Retiring the handle prevents a blind second publish of the same command sequence.
  let operations: readonly { operationId?: string; id?: string }[];
  try {
    operations = await log.publish();
  } catch (error) {
    throw fail('branch_publish_uncertain', 'Some writes may have landed. Inspect parent state before retrying. ' + (error as Error).message);
  } finally {
    await closeFork(forks, id, entry).catch(() => {});
  }
  const synced = await session.sync().then(() => true, () => false);
  return { branchId: id, synced, operations: operations.map(op => ({ operationId: op.operationId, id: op.id })) };
}

const isAccepted = (r: StagedResult) => r.accepted ?? (r.outcomes.length > 0 && r.outcomes.every(o => o.outcome === 'accepted'));

/** Note what a fork accepted as one of its changes. */
function stage(entry: ForkEntry, topic: string, write: RunWrite, result: StagedResult): StagedResult {
  if (!isAccepted(result) || result.stored === false) return result;
  const outcomes = result.outcomes as readonly { applies?: readonly { commands?: readonly SentWrite[] }[] }[];
  const writes: SentWrite[] = outcomes.flatMap(o => (o?.applies ?? []).flatMap(a => a?.commands ?? []));
  entry.changes.push({
    factId: result.factId ?? undefined,
    topic,
    command: write.updates[0]!.command as string,
    writes: writes.slice(0, 128).map(item => ({ command: item.command ?? item.action, path: item.path ?? item.arguments?.path })),
    writeCount: writes.length,
  });
  return result;
}

async function run(
  session: ComputerSession,
  key: string,
  args: ToolArgs,
  entry: ForkEntry | null,
  signal: AbortSignal | undefined,
) {
  const { branchId, operationId, preview, topic = key.startsWith('page_proc_') ? 'procs' : 'os/dev', ...input } = args;
  const target = entry?.log ?? session;
  if (key === 'page_builders') {
    const buildersTopic = '$builders';
    if (input.challenge) return { topic: buildersTopic, challenge: await session.query(buildersTopic, { kind: 'challenge', id: input.challenge }) };
    const { builders, auditors, verifiers, threshold, quorum, sanctions, distrusted, challenges } =
      (await session.query(buildersTopic, {})) as BuildersSummary;
    return {
      topic: buildersTopic,
      builders,
      auditors,
      verifiers,
      threshold,
      quorum,
      sanctions,
      distrusted: Object.keys(distrusted),
      openChallenges: Object.keys(challenges).filter(id => challenges[id]?.status === 'open'),
    };
  }
  if (key === 'page_builder_decide') {
    const buildersTopic = '$builders';
    const payload = { ...(input.input as object), action: input.action };
    // `page_builder_decide` requires `input.action`.
    const updates: Update[] = [{ topic: buildersTopic, command: input.action as string, input: payload }];
    if (preview !== false) return { topic: buildersTopic, preview: true, outcomes: (await session.simulate({ updates })).outcomes };
    const op = await session.submit({ updates, operationId });
    return { topic: buildersTopic, operationId, preview: false, materialized: await op.materialized() };
  }
  if (key === 'page_proc_list') return { topic, processes: await target.query(topic, { query: 'tree', arguments: {} }) };
  let updates: Update[];
  if (key === 'page_branch_run') {
    if ((input.cmd === undefined) === (input.argv === undefined) || (input.argv as string[] | undefined)?.length === 0) {
      throw invalid('Supply either cmd or a nonempty argv.');
    }
    updates = [{ topic, command: 'run', input: { command: input } }];
  } else {
    const command = key.slice('page_proc_'.length);
    updates = [{ topic, command, input: { command, arguments: input } }];
  }
  signal?.throwIfAborted();
  if (!entry && preview === false) {
    const write = { operationId: operationId as string, updates };
    const sync = () => session.sync().then(() => true, () => false);
    if (key === 'page_branch_run') {
      // A command that installs packages goes out again with them, under an ID made from this one
      const { submitRun } = await import('../../../contract/os-run.ts');
      const { operationId, outcome, rejectionCode, record } = await submitRun(session as unknown as OsApp, write);
      return { topic, operationId, preview: false, synced: await sync(), materialized: { outcome, rejectionCode }, result: record?.result ?? null };
    }
    const materialized = await (await session.submit(write)).materialized();
    return { topic, operationId, preview: false, synced: await sync(), materialized };
  }
  if (entry && entry.changes.length >= MAX_FACTS) throw fail('branch_full', 'Review and publish or discard the fork.');
  let result: StagedResult;
  if (key === 'page_branch_run') {
    // Each accepted write on a fork is one of its changes, also a run that is written again for want of packages
    const fork = target as Fork;
    const app = entry ? {
      query: fork.query.bind(fork), readView: fork.readView.bind(fork), simulate: fork.simulate.bind(fork),
      submit: async (write: RunWrite) => stage(entry, topic, write, await fork.submit(write)),
    } : session;
    const { submitRun } = await import('../../../contract/os-run.ts');
    result = await submitRun(app as unknown as OsApp, { operationId: operationId ?? `os.${crypto.randomUUID()}`, updates }, { preview: !entry });
  } else {
    const write = { operationId: operationId ?? crypto.randomUUID(), updates };
    result = entry ? stage(entry, topic, write, await (target as Fork).submit(write)) : await session.simulate({ updates });
  }
  const accepted = isAccepted(result);
  const out = { topic, preview: true, accepted, outcomes: result.outcomes };
  if (entry && accepted) {
    return {
      ...out,
      branchId,
      ...(result.stored === false ? { writes: [], writeCount: 0 } : entry.changes.at(-1)),
      ...(key === 'page_branch_run' ? { result: (result.outcomes[0]?.result as { result?: unknown } | null | undefined)?.result ?? null } : {}),
    };
  }
  return out;
}

export async function runComputerTool(
  session: ComputerSession,
  key: string,
  args: unknown,
  { signal }: { signal?: AbortSignal } = {},
): Promise<unknown> {
  validate(key, args);
  signal?.throwIfAborted();
  if (key === 'page_branch_fork') return openFork(session);
  const id = args.branchId;
  if (!id) return run(session, key, args, null, signal);
  const forks = sessions.get(session) as Forks | undefined;
  const entry = forks?.get(id);
  if (!entry) throw fail('branch_missing', 'Fork expired or belongs to another attachment.');
  if (entry.busy) throw fail('branch_busy', 'Wait for the current fork operation.');
  entry.busy = true;
  clearTimeout(entry.timer);
  try {
    if (key === 'page_branch_diff') return review(id, entry);
    if (key === 'page_branch_discard') {
      await closeFork(forks as Forks, id, entry);
      return { branchId: id, discarded: true };
    }
    if (key === 'page_branch_publish') return await promote(session, forks as Forks, id, entry, args.factIds);
    return await run(session, key, args, entry, signal);
  } finally {
    entry.busy = false;
    if (forks?.has(id)) armExpiry(forks, id, entry);
  }
}
