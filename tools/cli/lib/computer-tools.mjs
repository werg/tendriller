// Local page-log tools. Branch handles belong to one authenticated attachment, never a slug
// or global daemon. A branch is an in-memory log fork, distinct from a published UI branch.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const invalid = message => Object.assign(Error(message), { code: 'invalid_arguments' });
const fail = (code, message) => Object.assign(Error(message), { code });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const word = { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' };
const name = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$' };
const os = { type: 'string', pattern: '^os/[A-Za-z0-9._-]{1,64}$' };
const ref = { type: 'string', pattern: '^cas:sha256-[a-f0-9]{64}$' };
const handle = { type: 'string', pattern: '^[a-f0-9-]{36}$' };
const flag = { type: 'boolean' };
const list = (items, maxItems = 128) => ({ type: 'array', items, maxItems });
const str = maxLength => ({ type: 'string', maxLength });
const oneOf = (...values) => ({ type: 'string', enum: values });
const record = { type: 'object' };
const argv = list(str(8192));
const branch = { branchId: handle };
const write = { preview: flag, operationId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:#-]{0,95}$' } };
const proc = { ...write, ...branch, topic: name, pid: word, drive: name };
const tool = (name, description, properties, required = []) => ({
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
  tool('page_env_inspect', 'Inspect installed packages and policy on os/dev or a named OS.', { ...branch, topic: os }),
  tool('page_env_apply', 'Plan or apply an environment lock against packages already in the page CAS. prune:true removes unlisted packages. Requires TENDRIL_SANDBOX_ROOT.' + mode,
    { ...branch, ...write, topic: os, lock: record, prune: flag }, ['lock']),
  tool('page_proc_list', 'List process hierarchy and lifecycle state without reading inboxes or guest memory.', { ...branch, topic: name }),
  tool('page_proc_spawn', 'Spawn a process on a bound proc-tree topic (default procs).' + mode,
    { ...proc, descriptorRef: ref, lifecycle: oneOf('ephemeral', 'resident'), argv, cwd: str(4096), stdin: str(262144),
      halt: record, permissions: record, runFirstQuantum: flag }, ['pid']),
  tool('page_proc_deliver', 'Deliver a message or stdin to a process. Set step:true to advance a quantum.' + mode,
    { ...proc, kind: oneOf('message', 'stdin'), data: str(262144), step: flag }, ['pid', 'data']),
  tool('page_proc_signal', 'Signal a process. SIGKILL terminates immediately.' + mode,
    { ...proc, signal: oneOf('SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGTERM'), step: flag }, ['pid', 'signal']),
  tool('page_proc_fork', 'Fork a process at its current checkpoint.' + mode, { ...proc, childPid: word }, ['pid', 'childPid']),
];
const schemas = new Map(computerTools.map(t => [t.name, t.inputSchema]));
export const isComputerTool = key => schemas.has(key);

function matches(value, schema) {
  if (schema.type === 'object') return plain(value);
  if (schema.type === 'array') return Array.isArray(value) && value.length <= schema.maxItems && value.every(v => matches(v, schema.items));
  return typeof value === schema.type && (!schema.pattern || new RegExp(schema.pattern, 'u').test(value)) &&
    (!schema.maxLength || value.length <= schema.maxLength) && (!schema.enum || schema.enum.includes(value));
}

function validate(key, args) {
  const schema = schemas.get(key);
  if (!schema || !plain(args) || schema.required.some(field => !Object.hasOwn(args, field)) ||
      Object.entries(args).some(([field, value]) => !Object.hasOwn(schema.properties, field) || !matches(value, schema.properties[field]))) {
    throw invalid('Invalid ' + key + ' arguments.');
  }
  if (args.branchId && (args.preview !== undefined || args.operationId !== undefined)) throw invalid('Use branchId alone for a staged operation.');
  if (args.preview === false && !args.operationId) throw invalid('Live writes require a stable operationId.');
  if (args.cwd !== undefined && !args.cwd.startsWith('/')) throw invalid('cwd must be absolute.');
}

const sessions = new WeakMap();
const MAX_FACTS = 64;
const MAX_BRANCHES = 8;
const IDLE_MS = 15 * 60_000;

async function closeFork(forks, id, entry) {
  clearTimeout(entry.timer);
  forks.delete(id);
  await entry.log.close();
}
function armExpiry(forks, id, entry) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { void closeFork(forks, id, entry).catch(() => {}); }, IDLE_MS);
  entry.timer.unref?.();
}

async function openFork(session, domain) {
  if (!sessions.has(session)) sessions.set(session, new Map());
  const forks = sessions.get(session);
  if (forks.size >= MAX_BRANCHES) throw fail('branch_limit', 'Discard an inactive computer fork first.');
  const branchId = crypto.randomUUID();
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

function review(id, entry) {
  const factIds = entry.changes.map(c => c.factId);
  return { branchId: id, factIds, changes: entry.changes };
}

async function promote(session, forks, id, entry, factIds) {
  const current = entry.log.pending.map(item => item.factId);
  if (!current.length || current.length !== factIds.length || current.some((v, i) => v !== factIds[i])) {
    throw fail('branch_changed', 'Review page_branch_diff and supply all current factIds in order.');
  }
  // The owner promotes each fact separately. A lost response can mean partial promotion.
  // Retiring the handle prevents a blind second publish of the same command sequence.
  let operations;
  try {
    operations = await entry.log.publish({ attest: true });
  } catch (error) {
    throw fail('branch_publish_uncertain', 'Some writes may have landed. Inspect parent state before retrying. ' + error.message);
  } finally {
    await closeFork(forks, id, entry).catch(() => {});
  }
  const synced = await session.sync().then(() => true, () => false);
  return { branchId: id, synced, operations: operations.map(op => ({ operationId: op.operationId, id: op.id })) };
}

// Use Chronolog OS's own diff planner so SQL, seed files, daemons, expected revisions
// and package metadata stay in sync. The checkout is operator-chosen, never a tool argument.
async function environment(target, topic, { lock, prune }) {
  const root = process.env.TENDRIL_SANDBOX_ROOT;
  if (!root) throw fail('sandbox_runtime_missing', 'Set TENDRIL_SANDBOX_ROOT to your chronolog-os checkout.');
  const url = pathToFileURL(join(root, 'packages/wasm-os/src/converge.mjs'));
  const { diffEnv } = await import(url.href);
  const diff = await diffEnv(target, { lock, osName: topic.slice(3), prune });
  const content = [...new Set(Object.values(diff.packages).map(item => item.ref.slice('cas:sha256-'.length)))];
  const plan = { installs: Object.keys(diff.packages), remove: diff.remove,
    updates: diff.updates.map(({ topic, command }) => ({ topic, command })) };
  return { plan, content, updates: diff.updates };
}

function withDrive(topic, command, input, drive) {
  return [{ topic, command, input }, ...(drive ? [
    { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
  ] : [])];
}

async function run(session, key, args, entry, signal) {
  const { branchId, operationId, preview, drive, topic = key.startsWith('page_proc_') ? 'procs' : 'os/dev', ...input } = args;
  const target = entry?.log ?? session;
  if (key === 'page_env_inspect') {
    const state = await target.query(topic, { query: 'environment' });
    if (!Number.isSafeInteger(state?.envRevision)) throw fail('os_unavailable', 'Upgrade the Wasm OS environment binding at ' + topic);
    return { topic, revision: state.envRevision, packages: state.packages ?? {}, policy: state.policy ?? null };
  }
  if (key === 'page_proc_list') return { topic, processes: await target.query(topic, { query: 'tree', arguments: {} }) };
  let updates, plan, content;
  if (key === 'page_env_apply') {
    const env = await environment(target, topic, input);
    plan = env.plan;
    if (!env.updates.length) return { changed: false, plan };
    // Branch submissions cannot declare extra CAS content roots. A live, single-fact apply can.
    if (entry && env.content.length) throw invalid('Use a direct page_env_apply preview for new CAS packages.');
    content = env.content;
    updates = env.updates;
  } else if (key === 'page_branch_run') {
    if ((input.cmd === undefined) === (input.argv === undefined) || input.argv?.length === 0) throw invalid('Supply either cmd or a nonempty argv.');
    updates = withDrive(topic, 'run', { command: input }, drive ?? 'vfs');
  } else {
    const command = key.slice('page_proc_'.length);
    updates = withDrive(topic, command, { command, arguments: input }, drive);
  }
  signal?.throwIfAborted();
  if (!entry && preview === false) {
    const op = await session.submit({ updates, operationId, attest: true, ...(content ? { content } : {}) });
    const observed = await op.materialized();
    const synced = await session.sync().then(() => true, () => false);
    return { topic, operationId, preview: false, synced, materialized: observed, ...(plan ? { plan } : {}) };
  }
  if (entry && entry.changes.length >= MAX_FACTS) throw fail('branch_full', 'Review and publish or discard the fork.');
  const result = entry ? await target.submit({ updates }) : await target.simulate({ updates });
  const accepted = result.accepted ?? (result.outcomes.length > 0 && result.outcomes.every(o => o.outcome === 'accepted'));
  const state = result.states?.[topic];
  const out = { topic, preview: true, accepted, outcomes: result.outcomes, ...(plan ? { plan } : {}) };
  if (entry && accepted) {
    const writes = state?.driveOutput?.commands ?? [];
    const change = { factId: result.factId, topic, command: updates[0].command,
      writes: writes.slice(0, 128).map(item => ({ command: item.command ?? item.action, path: item.path ?? item.arguments?.path })),
      writeCount: writes.length };
    entry.changes.push(change);
    return { ...out, branchId, ...change, ...(key === 'page_branch_run' ? { result: state?.results?.at(-1)?.result ?? null } : {}) };
  }
  return out;
}

export async function runComputerTool(session, key, args, { signal } = {}) {
  validate(key, args);
  signal?.throwIfAborted();
  if (key === 'page_branch_fork') return openFork(session, args.domain ?? 'os');
  const id = args.branchId;
  if (!id) return run(session, key, args, null, signal);
  const forks = sessions.get(session);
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
