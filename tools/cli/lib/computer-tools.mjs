// Local page-log tools. Branch handles belong to one authenticated attachment, never a slug
// or global daemon. A branch is an in-memory log fork, distinct from a published UI branch.
import { withProcessWrites } from '@tendriller/core/process-writes';

/** The JSON Schema the tool arguments are declared in (the parts `matches` reads).
 * @typedef {{ type: string, pattern?: string, minimum?: number, maximum?: number, maxLength?: number, maxItems?: number, items?: Schema, enum?: string[],
 *   properties?: Record<string, Schema>, required?: string[], additionalProperties?: boolean }} Schema */
/** A tool call's arguments once `validate` has held them to the tool's schema (which fields a tool has depends on its name).
 * @typedef {{ branchId?: string, domain?: string, operationId?: string, preview?: boolean, drive?: string, topic?: string, cwd?: string, cmd?: string,
 *   argv?: string[], factIds: string[], challenge?: string,
 *   action: string, input: Record<string, unknown>, [key: string]: unknown }} ToolArgs */
/** @typedef {{ topic: string, command: string, input: unknown }} Update */
/** A topic's state after a submit: what the command wrote and answered.
 * @typedef {{ driveOutput?: { commands?: { command?: string, action?: string, path?: string, arguments?: { path?: string } }[] }, results?: { result?: unknown }[] }} TopicState */
/** @typedef {{ outcomes: readonly { outcome: string, reason?: string | null, result?: unknown }[], accepted?: boolean, factId?: string, states?: Readonly<Record<string, unknown>> }} StagedResult */
/** An in-memory fork of one log domain.
 * @typedef {{ pending: readonly { factId: string }[], publish(options: { attest: boolean }): Promise<readonly { operationId?: string, id?: string }[]>, close(): Promise<unknown>,
 *   query(topic: string, input: object): Promise<unknown>, submit(request: { updates: Update[] }): Promise<StagedResult>, simulate(request: { updates: Update[] }): Promise<StagedResult> }} Fork query answers in the shape of its question */
/** The attached page session, as far as these tools use it.
 * @typedef {{ branch(options: { domain: string, shared: boolean, follow: boolean }): Promise<Fork>, sync(): Promise<unknown>,
 *   query(topic: string, input: object): Promise<unknown>, simulate(request: { updates: Update[] }): Promise<StagedResult>,
 *   submit(request: { updates: Update[], operationId?: string, authorTimeMs?: number, attest?: boolean, content?: string[], target?: 'log' }): Promise<{ materialized(): Promise<unknown> }> }} ComputerSession */
/** @typedef {{ factId?: string, topic: string, command: string, writes: { command?: string, path?: string }[], writeCount: number }} Change */
/** @typedef {{ changes: Change[], busy: boolean, log?: Fork, timer?: NodeJS.Timeout }} ForkEntry */
/** @typedef {Map<string, ForkEntry>} Forks by branch id */

const invalid = (/** @type {string} */ message) => Object.assign(Error(message), { code: 'invalid_arguments' });
const fail = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const plain = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const word = { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' };
const name = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$' };
const os = { type: 'string', pattern: '^os/[A-Za-z0-9._-]{1,64}$' };
const ref = { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' };
const handle = { type: 'string', pattern: '^[a-f0-9-]{36}$' };
const flag = { type: 'boolean' };
const wakeAtMs = { type: 'integer', minimum: 0, maximum: 8_640_000_000_000_000 };
const list = (/** @type {Schema} */ items, maxItems = 128) => ({ type: 'array', items, maxItems });
const str = (/** @type {number} */ maxLength) => ({ type: 'string', maxLength });
const oneOf = (/** @type {string[]} */ ...values) => ({ type: 'string', enum: values });
const record = { type: 'object' };
const argv = list(str(8192));
const branch = { branchId: handle };
const write = { preview: flag, operationId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,95}$' } };
const proc = { ...write, ...branch, topic: name, pid: word, drive: name };
const tool = (/** @type {string} */ name, /** @type {string} */ description, /** @type {Record<string, Schema>} */ properties, /** @type {string[]} */ required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const mode = ' Preview by default. Pass preview:false and operationId for a live write, or branchId to stage on a fork.';

export const computerTools = [
  tool('page_branch_fork', 'Open an isolated page-log computer fork on one domain (default os). No parent writes.', { domain: name }),
  tool('page_branch_run', 'Stage one shell command on a fork with atomic VFS writes. Returns its result and changed paths.',
    { ...branch, topic: os, drive: name, cmd: str(65536), argv, cwd: str(4096), stdin: str(262144) }, ['branchId']),
  tool('page_branch_diff', 'Review pending facts in order, their affected topics and file operations.', branch, ['branchId']),
  tool('page_branch_discard', 'Close this fork and forget its staged writes.', branch, ['branchId']),
  tool('page_branch_publish', 'Promote the exact factIds reviewed via page_branch_diff, in order as individual parent writes. Closes the fork.',
    { ...branch, factIds: list(str(128), 64) }, ['branchId', 'factIds']),
  tool('page_builders', 'Read the page builder policy and sanctions, or one challenge by ID.', { challenge: { type: 'string', pattern: '^[a-f0-9]{64}$' } }),
  tool('page_builder_decide', 'Relay a signed build challenge, independent votes or new evidence. Only an administrator can pardon a signer. Simulates by default. A live vote requires preview:false and operationId.',
    { ...write, action: oneOf('challenge', 'attest', 'reopen', 'pardon'), input: record }, ['action', 'input']),
  tool('page_proc_list', 'List process hierarchy and lifecycle state without reading inboxes or guest memory.', { ...branch, topic: name }),
  tool('page_proc_spawn', 'Spawn a process on a bound proc-tree topic (default procs).' + mode,
    { ...proc, descriptorRef: ref, lifecycle: oneOf('ephemeral', 'resident'), argv, cwd: str(4096), stdin: str(262144),
      halt: record, permissions: record, capabilities: record, parentPid: word, runFirstQuantum: flag, wakeAtMs }, ['pid']),
  tool('page_proc_deliver', 'Deliver a message or stdin to a process. Set step:true to advance a quantum.' + mode,
    { ...proc, kind: oneOf('message', 'stdin'), data: str(262144), step: flag, wakeAtMs }, ['pid', 'data']),
  tool('page_proc_signal', 'Signal a process. SIGKILL terminates immediately.' + mode,
    { ...proc, signal: oneOf('SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGTERM'), step: flag }, ['pid', 'signal']),
  tool('page_proc_fork', 'Fork a process at its current checkpoint.' + mode, { ...proc, childPid: word }, ['pid', 'childPid']),
];
const schemas = new Map(computerTools.map(t => [t.name, t.inputSchema]));
export const isComputerTool = (/** @type {string} */ key) => schemas.has(key);

/** @returns {boolean} */
function matches(/** @type {unknown} */ value, /** @type {Schema} */ schema) {
  if (schema.type === 'integer') return Number.isSafeInteger(value) && /** @type {number} */ (value) >= /** @type {number} */ (schema.minimum) && /** @type {number} */ (value) <= /** @type {number} */ (schema.maximum);
  if (schema.type === 'object') return plain(value);
  if (schema.type === 'array') return Array.isArray(value) && value.length <= /** @type {number} */ (schema.maxItems) && value.every(v => matches(v, /** @type {Schema} */ (schema.items)));
  const text = /** @type {string} a pattern, length or enum is only declared on strings */ (value);
  return typeof value === schema.type && (!schema.pattern || new RegExp(schema.pattern, 'u').test(text)) &&
    (!schema.maxLength || text.length <= schema.maxLength) && (!schema.enum || schema.enum.includes(text));
}

/**
 * @param {string} key @param {unknown} given
 * @returns {asserts given is ToolArgs}
 */
function validate(key, given) {
  const schema = schemas.get(key);
  const args = /** @type {Record<string, unknown> & { cwd?: string }} */ (given);
  if (!schema || !plain(given) || schema.required.some(field => !Object.hasOwn(args, field)) ||
      Object.entries(args).some(([field, value]) => !Object.hasOwn(schema.properties, field) || !matches(value, /** @type {Record<string, Schema>} */ (schema.properties)[field]))) {
    throw invalid('Invalid ' + key + ' arguments.');
  }
  if (args.branchId && (args.preview !== undefined || args.operationId !== undefined)) throw invalid('Use branchId alone for a staged operation.');
  if (args.preview === false && !args.operationId) throw invalid('Live writes require a stable operationId.');
  if (args.cwd !== undefined && !args.cwd.startsWith('/')) throw invalid('cwd must be absolute.');
}

/** @type {WeakMap<ComputerSession, Forks>} */
const sessions = new WeakMap();
const MAX_FACTS = 64;
const MAX_BRANCHES = 8;
const IDLE_MS = 15 * 60_000;

async function closeFork(/** @type {Forks} */ forks, /** @type {string} */ id, /** @type {ForkEntry} */ entry) {
  clearTimeout(entry.timer);
  forks.delete(id);
  await /** @type {Fork} set once the entry is idle */ (entry.log).close();
}
function armExpiry(/** @type {Forks} */ forks, /** @type {string} */ id, /** @type {ForkEntry} */ entry) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { void closeFork(forks, id, entry).catch(() => {}); }, IDLE_MS);
  entry.timer.unref?.();
}

async function openFork(/** @type {ComputerSession} */ session, /** @type {string} */ domain) {
  if (!sessions.has(session)) sessions.set(session, new Map());
  const forks = /** @type {Forks} */ (sessions.get(session));
  if (forks.size >= MAX_BRANCHES) throw fail('branch_limit', 'Discard an inactive computer fork first.');
  const branchId = crypto.randomUUID();
  /** @type {ForkEntry} */
  const entry = { changes: [], busy: true };
  forks.set(branchId, entry);
  try {
    entry.log = await session.branch({ domain, shared: false, follow: false });
    entry.busy = false;
    armExpiry(forks, branchId, entry);
    return { branchId, domain, idleMs: IDLE_MS };
  } catch (error) {
    forks.delete(branchId);
    throw error;
  }
}

function review(/** @type {string} */ id, /** @type {ForkEntry} */ entry) {
  const factIds = entry.changes.map(c => c.factId);
  return { branchId: id, factIds, changes: entry.changes };
}

/** @param {ComputerSession} session @param {Forks} forks @param {string} id @param {ForkEntry} entry @param {string[]} factIds */
async function promote(session, forks, id, entry, factIds) {
  const log = /** @type {Fork} */ (entry.log);
  const current = log.pending.map(item => item.factId);
  if (!current.length || current.length !== factIds.length || current.some((v, i) => v !== factIds[i])) {
    throw fail('branch_changed', 'Review page_branch_diff and supply all current factIds in order.');
  }
  // The owner promotes each fact separately. A lost response can mean partial promotion.
  // Retiring the handle prevents a blind second publish of the same command sequence.
  let operations;
  try {
    operations = await log.publish({ attest: true });
  } catch (error) {
    throw fail('branch_publish_uncertain', 'Some writes may have landed. Inspect parent state before retrying. ' + /** @type {Error} */ (error).message);
  } finally {
    await closeFork(forks, id, entry).catch(() => {});
  }
  const synced = await session.sync().then(() => true, () => false);
  return { branchId: id, synced, operations: operations.map(op => ({ operationId: op.operationId, id: op.id })) };
}

function withDrive(/** @type {string} */ topic, /** @type {string} */ command, /** @type {unknown} */ input, /** @type {string | undefined} */ drive) {
  return [{ topic, command, input }, ...(drive ? [
    { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
  ] : [])];
}

/**
 * @param {ComputerSession} session @param {string} key @param {ToolArgs} args
 * @param {ForkEntry | null} entry the fork to stage on @param {AbortSignal | undefined} signal
 */
async function run(session, key, args, entry, signal) {
  const { branchId, operationId, preview, drive, topic = key.startsWith('page_proc_') ? 'procs' : 'os/dev', ...input } = args;
  const target = entry?.log ?? session;
  if (key === 'page_builders') {
    const topic = '$builders';
    if (input.challenge) return { topic, challenge: await session.query(topic, { kind: 'challenge', id: input.challenge }) };
    const { builders, auditors, verifiers, threshold, quorum, sanctions, distrusted, challenges } = /** @type {Record<'builders' | 'auditors' | 'verifiers' | 'threshold' | 'quorum' | 'sanctions', unknown> & { distrusted: object, challenges: Record<string, { status?: string }> }} */ (await session.query(topic, {}));
    return { topic, builders, auditors, verifiers, threshold, quorum, sanctions, distrusted: Object.keys(distrusted),
      openChallenges: Object.keys(challenges).filter(id => challenges[id].status === 'open') };
  }
  if (key === 'page_builder_decide') {
    const topic = '$builders';
    const payload = { .../** @type {object} */ (input.input), action: input.action };
    const updates = [{ topic, command: /** @type {string} page_builder_decide requires it */ (input.action), input: payload }];
    if (preview !== false) return { topic, preview: true, outcomes: (await session.simulate({ updates })).outcomes };
    const op = await session.submit({ updates, operationId, target: 'log' });
    return { topic, operationId, preview: false, materialized: await op.materialized() };
  }
  if (key === 'page_proc_list') return { topic, processes: await target.query(topic, { query: 'tree', arguments: {} }) };
  /** @type {Update[]} */
  let updates;
  if (key === 'page_branch_run') {
    if ((input.cmd === undefined) === (input.argv === undefined) || /** @type {string[] | undefined} */ (input.argv)?.length === 0) throw invalid('Supply either cmd or a nonempty argv.');
    updates = withDrive(topic, 'run', { command: input }, drive ?? 'vfs');
  } else {
    const command = key.slice('page_proc_'.length);
    updates = withDrive(topic, command, { command, arguments: input }, drive);
  }
  signal?.throwIfAborted();
  // A process command that names no drive still keeps the files its program writes
  const prepare = async (/** @type {import('@tendriller/core/process-writes').Target<StagedResult>} */ on, own = {}) => key.startsWith('page_proc_') && !drive
    ? (await withProcessWrites({ ...own, updates }, on)).submission : { ...own, updates };
  if (!entry && preview === false) {
    const op = await session.submit({ ...await prepare(session, { operationId }), attest: true });
    const observed = await op.materialized();
    const synced = await session.sync().then(() => true, () => false);
    return { topic, operationId, preview: false, synced, materialized: observed };
  }
  if (entry && entry.changes.length >= MAX_FACTS) throw fail('branch_full', 'Review and publish or discard the fork.');
  const result = entry ? await /** @type {Fork} */ (target).submit(await prepare(/** @type {Fork} */ (target))) : await /** @type {ComputerSession} */ (target).simulate({ updates });
  const accepted = result.accepted ?? (result.outcomes.length > 0 && result.outcomes.every((/** @type {{ outcome: string }} */ o) => o.outcome === 'accepted'));
  const state = /** @type {TopicState | undefined} */ (result.states?.[topic]);
  const out = { topic, preview: true, accepted, outcomes: result.outcomes };
  if (entry && accepted) {
    const writes = state?.driveOutput?.commands ?? [];
    const change = { factId: result.factId, topic, command: updates[0].command,
      writes: writes.slice(0, 128).map(item => ({ command: item.command ?? item.action, path: item.path ?? item.arguments?.path })),
      writeCount: writes.length };
    entry.changes.push(change);
    return { ...out, branchId, ...change, ...(key === 'page_branch_run' ? { result: /** @type {{ result?: unknown } | null | undefined} */ (result.outcomes[0]?.result)?.result ?? null } : {}) };
  }
  return out;
}

/** @param {ComputerSession} session @param {string} key @param {unknown} args @returns {Promise<unknown>} */
export async function runComputerTool(session, key, args, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  validate(key, args);
  signal?.throwIfAborted();
  if (key === 'page_branch_fork') return openFork(session, args.domain ?? 'os');
  const id = args.branchId;
  if (!id) return run(session, key, args, null, signal);
  const forks = /** @type {Forks} an entry below implies its map */ (sessions.get(session));
  const entry = forks?.get(id);
  if (!entry) throw fail('branch_missing', 'Fork expired or belongs to another attachment.');
  if (entry.busy) throw fail('branch_busy', 'Wait for the current fork operation.');
  entry.busy = true;
  clearTimeout(entry.timer);
  try {
    if (key === 'page_branch_diff') return review(id, entry);
    if (key === 'page_branch_discard') {
      await closeFork(forks, id, entry);
      return { branchId: id, discarded: true };
    }
    if (key === 'page_branch_publish') return await promote(session, forks, id, entry, args.factIds);
    return await run(session, key, args, entry, signal);
  } finally {
    entry.busy = false;
    if (forks.has(id)) armExpiry(forks, id, entry);
  }
}
