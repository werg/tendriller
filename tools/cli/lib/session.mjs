import { assessConversationDelivery, declaresConversation } from './conversation-delivery.mjs';
// Operational commands use the application's public session composition. This module
// has no transport, signer, delivery queue, event checkpoint or data store.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { diagnosePageSession } from '@tendriller/core/diagnostics';
import { refusalReport } from '@tendriller/core/refused-writes';
import { normalizeSelector } from '@tendriller/core/log-groups';
import { readHistoryEvents } from '@tendriller/core/history-events';
import { describeQueries, defaultQueryInput } from './page-export.mjs';

/** @typedef {import('./agent.mjs').AttachedSession} AttachedSession */
/** @typedef {{ id?: string, group: string, label?: string }} KeyGroup */
/** @typedef {Parameters<typeof readHistoryEvents>[0]} HistorySource */
/**
 * What a command reads of the attachment it was given.
 * @typedef {{ session: AttachedSession, page?: unknown, mode?: string, inspectConversationDelivery?: (declared: boolean | null) => Promise<import('./conversation-delivery.mjs').ConversationReport | undefined> }} SessionAttachment
 * @typedef {import('./args.mjs').Flags} CommandOptions The command's flags.
 * @typedef {{ code?: string, message?: string, name?: string, cause?: unknown, watch?: unknown, operation?: unknown, publication?: unknown, revision?: unknown }} FailureFields
 */

/** @param {unknown} value @returns {FailureFields | undefined} */
const fields = value => /** @type {FailureFields | undefined} */ (value);

/** @param {unknown} thrown @param {AbortSignal | undefined} signal */
function invocationFailure(thrown, signal) {
  const error = fields(thrown);
  // A watch classifies intentional cancellation itself; its remaining failures
  // carry primary read/output and cleanup evidence that must not be relabeled.
  if (!signal?.aborted || signal.reason === thrown || error?.watch) return thrown;
  const reason = fields(signal.reason);
  return Object.assign(new Error(reason?.message ?? 'Invocation interrupted', { cause: thrown }), {
    code: reason?.code ?? 'invocation_interrupted',
    ...(error?.operation ? { operation: error.operation } : {}),
    ...(error?.publication ? { publication: error.publication } : {}),
    ...(error?.watch ? { watch: error.watch } : {}),
    ...(error?.revision !== undefined ? { revision: error.revision } : {}),
  });
}

/** How long a cancelled action may take to release its own attached resources (for example a captured read view)
 * before the attachment is detached under it. */
const ABORT_DETACH_GRACE_MS = 5000;

/**
 * Attach to one page of the running agent program for one invocation. `open`
 * returns { session, control?, detach() }; detaching never stops the agent.
 * @template {object} A What `open` yields: `{ session, detach() }`, checked here.
 * @template R
 * @param {(options: { signal?: AbortSignal }) => Promise<A>} open
 * @param {(owned: A & { mode: 'attach' }) => R} run
 * @param {{ signal?: AbortSignal, detachGraceMs?: number }} [options]
 * @returns {Promise<Awaited<R>>}
 */
export async function withSession(open, run, { signal, detachGraceMs = ABORT_DETACH_GRACE_MS } = {}) {
  if (typeof open !== 'function') throw Error('Supply the page attachment.');
  signal?.throwIfAborted();
  let owned;
  try { owned = await open({ signal }); }
  catch (error) { throw invocationFailure(error, signal); }
  const attachment = /** @type {{ session?: { detach?: () => unknown }, detach?: () => unknown, close?: () => unknown } | null | undefined} */ (owned);
  const dispose = typeof attachment?.detach === 'function' ? () => attachment.detach?.()
    : typeof attachment?.session?.detach === 'function' ? () => attachment.session?.detach?.()
      : typeof attachment?.close === 'function' ? () => attachment.close?.() : undefined;
  if (!attachment?.session || !dispose) throw Error('A page attachment must return { session, detach } with a local detach method; detaching must not stop the agent program.');
  /** @type {Promise<unknown> | undefined} */
  let closing;
  /** @type {Promise<void> | undefined} */
  let actionSettled;
  const close = () => closing ??= Promise.resolve().then(dispose);
  // Cancellation first lets the cooperative action finish releasing what it holds on the attachment (a view release is an
  // owner request, so detaching beneath it would turn a clean stop into a cleanup failure). Only an action that ignores the
  // signal is detached after the bounded grace, which also fails its pending owner requests.
  const abort = () => {
    void (async () => {
      await Promise.resolve();
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      const grace = new Promise(resolve => { timer = setTimeout(resolve, detachGraceMs); });
      try { await Promise.race([actionSettled ?? Promise.resolve(), grace]); } finally { clearTimeout(timer); }
      await close();
    })().catch(() => {});
  };
  signal?.addEventListener('abort', abort, { once: true });
  /** @type {Awaited<R> | undefined} */
  let result;
  /** @type {unknown} */
  let failure;
  try {
    signal?.throwIfAborted();
    const action = run({ ...owned, mode: /** @type {const} */ ('attach') });
    actionSettled = Promise.resolve(action).then(() => {}, () => {});
    result = await action;
  } catch (error) {
    failure = invocationFailure(error, signal);
  } finally {
    signal?.removeEventListener('abort', abort);
    try { await close(); }
    catch (cleanupError) {
      if (!failure) failure = cleanupError;
      else {
        const failed = /** @type {Error & { cleanupError?: unknown }} */ (!(failure instanceof Error) || !Object.isExtensible(failure) ? new Error('Application action failed', { cause: failure }) : failure);
        failed.cleanupError = cleanupError;
        failure = failed;
      }
    }
  }
  if (failure) throw failure;
  return /** @type {Awaited<R>} */ (result);
}

/** @param {unknown} value @param {string} description */
const required = (value, description) => {
  if (typeof value !== 'string' || !value.length) throw Error(`Supply ${description}`);
  return value;
};
/** @param {string | undefined} value */
export function jsonInput(value, description = 'JSON input') {
  if (value === undefined) throw Error(`Supply ${description}`);
  try { return JSON.parse(value); } catch { throw Error(`Invalid ${description}`); }
}
/** @param {unknown} value */
const authorTime = value => {
  const ms = typeof value === 'string' && /^(?:0|[1-9][0-9]{0,15})$/u.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(ms)) throw Error('Author time must be a nonnegative integer of milliseconds (a safe integer)');
  return ms;
};
/** @param {CommandOptions} options */
const identity = options => ({ operationId: required(options.operation, '--operation with a stable operation identity'),
  ...(options['author-time'] === undefined ? {} : { authorTimeMs: authorTime(options['author-time']) }) });
/** @param {AttachedSession} session @param {string} id */
async function inspection(session, id) {
  const operation = await session.operations.get(id);
  return operation === null ? null : operation.inspect();
}
/**
 * @typedef {'materialized' | 'finalized'} WaitStage
 * @typedef {Record<WaitStage, (options: { signal?: AbortSignal }) => Promise<unknown>> & { inspect(): Promise<unknown> }} SubmittedOperation
 */
/** @param {unknown} operation @param {CommandOptions} options @param {AbortSignal | undefined} signal */
async function observe(operation, options, signal) {
  const submitted = /** @type {SubmittedOperation} */ (operation);
  if (options.wait !== undefined) {
    const stage = options.wait;
    if (stage !== 'materialized' && stage !== 'finalized') throw Error('Use --wait materialized or finalized');
    await submitted[stage]({ signal });
  }
  return submitted.inspect();
}
/**
 * This agent's writes the page refused, after it heard they were saved or never at all: background
 * work included, which people are not shown.
 * @param {AttachedSession} session
 */
export async function refusedWritesOf(session) {
  return (await session.refusedWrites.list()).map(refusalReport);
}
/** `result` of a write, with the earlier writes that were refused meanwhile. @param {AttachedSession} session @param {object | null} result @param {readonly string[]} [ids] the operations `result` answers for */
async function withRefused(session, result, ids = []) {
  // A verdict in the answer is told by it (as `materialized()` read by a page is)
  for (const id of ids) await session.refusedWrites.dismiss(id);
  const refusedWrites = await refusedWritesOf(session).catch(() => []);
  return refusedWrites.length ? { ...result, refusedWrites } : result;
}
/** @param {unknown} inspection An operation's (`inspect()`). */
const refusedNow = inspection => /** @type {{ materialized?: { outcome?: string } | null } | null} */ (inspection)?.materialized?.outcome === 'rejected';

/** The log's roles, from the words the CLI takes. */
/** @type {Record<string, 'admin' | 'writer' | 'reader' | undefined>} */
const ROLE = { administrator: 'admin', admin: 'admin', writer: 'writer', reader: 'reader' };
/** @param {{ role?: string, administrator?: boolean, writer?: boolean }} member */
const roleOf = member => ROLE[member.role ?? ''] ?? (member.administrator ? 'admin' : member.writer === false ? 'reader' : 'writer');
/** A write's options on the log: its stable id and, optionally, its author time. */
const writeOptions = identity;
/** One command to a topic's program (`{ command, arguments }`, as application routes send it). */
/** @param {AttachedSession} session @param {string} topic @param {string} command @param {unknown} args @param {CommandOptions} options */
const topicCommand = (session, topic, command, args, options) => session.submit({
  ...writeOptions(options),
  updates: [{ topic, command, input: { command, arguments: args } }],
});
/** @param {AttachedSession} session @param {string} name @param {unknown[]} args */
const ownerCall = (session, name, ...args) => {
  if (typeof session.extensions?.call !== 'function') throw Object.assign(Error('This needs the page owner (tendril agent run).'), { code: 'OWNER_UNREACHABLE' });
  return /** @type {Promise<unknown>} */ (session.extensions.call(name, args));
};

/**
 * Call one public command. Operation identities and exact retry semantics stay in Chronolog.
 * @param {SessionAttachment} owned
 * @param {string} command
 * @param {string[]} args
 * @param {CommandOptions} [options]
 * @param {{ signal?: AbortSignal }} [options2]
 */
export async function runSessionCommand(owned, command, args, options = {}, { signal } = {}) {
  const { session } = owned;
  signal?.throwIfAborted();
  if (command === 'describe') return session.describe();
  if (command === 'status') return session.status;
  if (command === 'self') return { mode: 'attach', page: owned.page ?? null, applicationId: session.applicationId,
    identity: { publicKey: session.identity.publicKey }, logId: session.logId ?? null, endpoint: session.endpoint ?? null };
  if (command === 'endpoints') {
    if (typeof session.endpoints !== 'function') throw Error('Endpoint diagnostics require an attached application owner.');
    return session.endpoints();
  }
  if (command === 'doctor') {
    const diagnosis = await diagnosePageSession(session, { mode: 'attach', signal });
    const declared = declaresConversation(diagnosis.definition);
    const conversationDelivery = await owned.inspectConversationDelivery?.(declared)
      ?? assessConversationDelivery({ declared });
    const finding = conversationDelivery.finding;
    return { ...diagnosis, conversationDelivery, ...(finding ? {
      assessment: diagnosis.assessment === 'unavailable' ? 'unavailable' : 'attention-required',
      findings: [...diagnosis.findings, finding],
    } : {}) };
  }
  if (command === 'query') {
    const queryName = required(args[0], 'a query name');
    if (args[1] !== undefined) return session.query(queryName, jsonInput(args[1]));
    const desc = await Promise.resolve(session.describe?.() ?? null).catch(() => null);
    const meta = describeQueries(desc).find((/** @type {{ name: string, inputSchema?: unknown }} */ q) => q.name === queryName);
    const inferred = meta ? defaultQueryInput(meta.inputSchema) : undefined;
    const primary = inferred === undefined ? {} : inferred;
    try {
      return await session.query(queryName, primary);
    } catch (error) {
      const msg = String(fields(error)?.message ?? '');
      if (primary !== null && /expected null/iu.test(msg)) {
        return session.query(queryName, null);
      }
      throw error;
    }
  }
  if (command === 'operation') return inspection(session, required(args[0], 'an operation identity'));
  if (command === 'command') {
    const metadata = writeOptions(options);
    try {
      const operation = await session.command(required(args[0], 'a command name'), jsonInput(args[1]), metadata);
      const observed = /** @type {object | null} */ (await observe(operation, options, signal));
      return await withRefused(session, observed, refusedNow(observed) ? [metadata.operationId] : []);
    } catch (error) {
      /** @type {{ operation?: unknown }} */ (error).operation = await inspection(session, metadata.operationId).catch(() => null); throw error;
    }
  }
  if (command === 'command-batch') {
    const items = jsonInput(args[0], 'command batch JSON array');
    if (!Array.isArray(items) || items.length > 64) throw Error('Supply a JSON array of 0..64 command objects');
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !['operationId', 'command', 'input', 'authorTimestampMs'].includes(key)) || !Object.hasOwn(item, 'input')) throw Error('Every batch item needs command, input and stable operationId');
      required(item.operationId, 'operationId on every command'); required(item.command, 'command name');
      if (item.authorTimestampMs !== undefined) authorTime(item.authorTimestampMs);
    }
    /** @type {{ operationId: string, command: string, observation: unknown, error?: unknown, nextAction?: string }[]} */
    const results = [];
    for (const item of items) {
      if (signal?.aborted) break;
      try {
        const operation = await session.command(item.command, item.input, { operationId: item.operationId, ...(item.authorTimestampMs === undefined ? {} : { authorTimeMs: authorTime(item.authorTimestampMs) }) });
        results.push({ operationId: item.operationId, command: item.command, observation: await observe(operation, options, signal) });
      } catch (error) {
        results.push({ operationId: item.operationId, command: item.command, observation: await inspection(session, item.operationId).catch(() => null),
          error: { code: fields(error)?.code ?? 'operation_uncertain', message: fields(error)?.message ?? String(error) }, nextAction: 'Inspect this original ID; exact retry never changes authored time or signed intent.' }); break;
      }
    }
    return withRefused(session, { results, complete: results.length === items.length && results.every(item => !item.error), nextIndex: results.length },
      results.filter(item => refusedNow(item.observation)).map(item => item.operationId));
  }
  if (command === 'refusals') {
    const sub = args[0] ?? 'list';
    if (sub === 'list') return { refusedWrites: await refusedWritesOf(session) };
    const operationId = required(args[1], 'the operation id of a refused write (see refusals)');
    if (sub === 'dismiss') { await session.refusedWrites.dismiss(operationId); return { dismissed: operationId }; }
    if (sub === 'send-again') return observe(await session.refusedWrites.sendAgain(operationId), options, signal);
    throw Error('Use refusals [list | dismiss OPERATION_ID | send-again OPERATION_ID]');
  }
  if (command === 'retry') {
    const operation = await session.operations.retry(required(args[0], 'the original operation identity'));
    if (operation === null) throw Object.assign(Error('No such operation on this device'), { code: 'operation_not_found' });
    return observe(operation, options, signal);
  }
  if (command === 'events') {
    // Commands as they happen: final ones, then the provisional ones as folded here. The cursor
    // remembers what was delivered, so a revision or a refusal comes as an event (contract/history-events.mjs)
    return readHistoryEvents(session, { ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.topics === undefined ? {} : { topics: jsonInput(options.topics, 'topic array JSON') }),
      ...(options.limit === undefined ? {} : { limit: Number(options.limit) }) });
  }
  if (command === 'simulate') {
    // What a write would do, folded into a fork of the owner's local state; nothing is stored or sent
    const target = required(args[0], 'a command name, a topic, or a JSON updates array');
    if (target.trim().startsWith('[')) return session.simulate({ updates: jsonInput(target, 'updates JSON array') });
    const route = session.definition?.commands?.[target];
    const input = jsonInput(args[1] ?? '{}');
    return session.simulate({ updates: [route
      ? { topic: route.topic, command: route.command, input: { command: route.command, arguments: input } }
      : { topic: target, input }] });
  }
  if (command === 'forks') {
    // The page's lineage and family; following and merging are workspace commands over both pages
    if (args[0] === undefined || args[0] === 'status') return ownerCall(session, 'forks.describe');
    throw Error('Use forks [status]; copies follow and merge with `tendril page follow` and `tendril page merge`');
  }
  if (command === 'blueprint') {
    const sub = required(args[0], 'blueprint subcommand: export');
    if (sub !== 'export') throw Error('Use blueprint export [out.json] [--title TEXT]');
    const [described, bindings] = await Promise.all([session.describe().catch(() => null),
      /** @type {Promise<{ domains?: unknown, topics: Record<string, { module: unknown, export: unknown, imports: unknown }> }>} */ (ownerCall(session, 'log.bindings'))]);
    const bp = {
      format: 'tendriller-log-blueprint/v1',
      ...(options.title ? { title: options.title } : {}),
      definition: described,
      domains: bindings.domains,
      topics: Object.fromEntries(Object.entries(bindings.topics).map(([topic, b]) => [topic, { module: b.module, export: b.export, imports: b.imports }])),
    };
    if (args[1]) {
      mkdirSync(dirname(args[1]), { recursive: true });
      writeFileSync(args[1], JSON.stringify(bp, null, 2) + '\n');
      return { format: bp.format, writtenTo: args[1], topics: Object.keys(bp.topics) };
    }
    return bp;
  }
  if (command === 'definition') return session.describe();
  if (command === 'publication') return { releases: await session.releases(), routes: await session.routes() };
  if (command === 'signal') {
    await session.signals.send(required(args[0], 'a live topic'), jsonInput(args[1]),
      options.ttl === undefined ? {} : { ttlMs: Number(options.ttl) });
    return { sent: true, durable: false };
  }
  if (command === 'topic') {
    return session.topic(required(args[0], 'a topic name'));
  }
  if (command === 'sql') {
    const sub = required(args[0], 'sql subcommand: query, exec, migrate, migrate-file, rls, schema, tables, audit, conflicts or resolve-conflict');
    const topic = options.topic || 'sql';
    const ask = (/** @type {string} */ query, /** @type {unknown} */ input) => session.query(topic, { query, arguments: input });
    if (sub === 'schema' || sub === 'tables') return ask(sub, {});
    if (sub === 'audit') {
      return ask('audit', { ...(options.table ? { table: String(options.table) } : {}), ...(options.limit !== undefined ? { limit: Number(options.limit) } : {}) });
    }
    if (sub === 'conflicts') return ask('conflicts', { unresolvedOnly: options.all !== true });
    if (sub === 'query') {
      const input = args[1] ? (args[1].trim().startsWith('{') ? jsonInput(args[1], 'SQL query JSON') : { sql: args[1], format: 'objects' }) : null;
      if (!input) throw Error('Supply a SQL string or JSON query object');
      return ask('sql', input);
    }
    if (sub === 'resolve-conflict') {
      const conflictOpId = required(args[1], 'the conflicting operation ID');
      return observe(await topicCommand(session, topic, 'resolveConflict', { opId: conflictOpId, ...(options.resolution ? { resolution: String(options.resolution) } : {}) }, options), options, signal);
    }
    if (sub === 'migrate-file') {
      const filePath = required(args[1], 'a .sql migration file path');
      const statements = readFileSync(filePath, 'utf8').split(/;\s*(?:\r?\n|$)/).map(s => s.trim()).filter(Boolean);
      if (!statements.length) throw Error(`Migration file ${filePath} contains no SQL statements`);
      const policies = options.policies ? jsonInput(readFileSync(options.policies, 'utf8'), 'RLS policies JSON file') : undefined;
      return observe(await topicCommand(session, topic, 'migrate', { statements, ...(policies ? { policies } : {}) }, options), options, signal);
    }
    if (['exec', 'migrate', 'rls'].includes(sub)) {
      const payload = jsonInput(args[1], `SQL ${sub} JSON payload`);
      return observe(await topicCommand(session, topic, sub === 'rls' ? 'setRls' : sub, payload, options), options, signal);
    }
    throw Error('Use sql query|exec|migrate|migrate-file|rls|schema|tables|audit|conflicts|resolve-conflict');
  }
  if (command === 'reducers') {
    const sub = args[0] ?? 'inspect';
    if (sub === 'inspect') return ownerCall(session, 'log.bindings');
    if (sub === 'publish') {
      const specifier = required(args[1], 'a module specifier (e.g. @app/custom)');
      const filePath = required(args[2], 'an ES Module or TypeScript reducer file path');
      const usePack = Boolean(options.pack) || Boolean(options.verify) || /\.(?:ts|tsx|mts)$/u.test(filePath);
      const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/log-service');
      /** @type {string} */
      let casUri;
      /** @type {{ specifier: string, ref: string, nodes: unknown[] } | null} */
      let pkg = null;
      /** @type {string | null} */
      let source = null;
      /** @type {{ builtins: unknown, diagnostics: unknown } | undefined} */
      let packedMeta;
      if (usePack) {
        const { packReducers } = await import('@chronolog/pack');
        const { cwd, entry: packEntry } = packRoot(resolve(filePath));
        const packCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
        const packed = await packReducers({ cas: /** @type {Parameters<typeof packReducers>[0]['cas']} */ (/** @type {unknown} */ (packCas)), cwd, entries: { [specifier]: packEntry }, ...(options.verify ? { verify: true } : {}) });
        const entry = packed.entries[specifier];
        if (options.verify) {
          const verdict = entry.verifyResult?.verdict ?? null;
          if (verdict !== 'passed-bounded' && verdict !== 'proved') throw Error(`Packed reducer verification failed for ${specifier}: verdict=${String(verdict)}`);
        }
        casUri = entry.pkgRef;
        pkg = { specifier, ref: casUri, nodes: packed.casNodes.map(n => ({ hash: n.hash, bytes: n.bytes })) };
        packedMeta = { builtins: entry.manifest.builtins ?? [], diagnostics: packed.diagnostics };
      } else {
        source = readFileSync(filePath, 'utf8');
        if (!options['skip-dry-run']) {
          const { checkReducerModule } = await import('./reducer-publish.mjs');
          const dry = await checkReducerModule({ specifier, source });
          if (dry.ok === false) throw Object.assign(Error(`Reducer dry-run failed for ${specifier}: ${dry.error}`), { code: 'reducer_dry_run_failed' });
        }
        casUri = `cas:sha256-${await new ContentAddressedStore({ store: new MemoryBytesStore() }).put(new TextEncoder().encode(source), [], 'public')}`;
      }
      /** @type {Record<string, { module: string, export?: string }>} */
      const topics = {};
      if (typeof options.bind === 'string' && options.bind.trim()) {
        for (const entry of options.bind.split(',').map(s => s.trim()).filter(Boolean)) {
          const [topicName, target] = entry.split('=');
          if (!topicName) throw Error(`Invalid --bind entry "${entry}"; expected topic=specifier[:export]`);
          const [moduleSpec, exportName] = (target || specifier).split(':');
          topics[topicName.trim()] = { module: (moduleSpec || specifier).trim(), ...(exportName ? { export: exportName.trim() } : {}) };
        }
      }
      const bound = await ownerCall(session, 'log.bind', { ...(source !== null ? { sources: { [specifier]: source } } : {}), ...(pkg ? { packages: [pkg] } : {}), topics });
      return { specifier, casUri, packed: usePack, ...(packedMeta ? { package: packedMeta } : {}), .../** @type {object} */ (bound) };
    }
    throw Error('Use reducers inspect, or reducers publish <specifier> <file.mjs|.ts> [--pack] [--verify] [--skip-dry-run] [--bind topic=spec[:export],...]');
  }
  if (command === 'admission') {
    const sub = args[0] ?? 'members';
    if (sub === 'members' || sub === 'status') {
      const [members, invites] = await Promise.all([session.members(), session.can?.('admit') ? session.invites() : []]);
      const { principalIdOf } = await import('@tendriller/core/principal');
      const selfId = session.identity.principalId ?? session.identity.id ?? principalIdOf(session.identity.publicKey);
      return { members, invites, self: session.identity.publicKey, ...(selfId ? { selfId } : {}) };
    }
    if (sub === 'set-member') {
      const member = jsonInput(args[1], 'admission set-member JSON ({ publicKey, role: admin|writer|reader })');
      await session.admitMember({ principalHex: required(member.publicKey ?? member.principalHex, 'publicKey inside the member JSON'), role: roleOf(member),
        ...(member.accountId ? { accountId: member.accountId } : {}) });
      return { admitted: member.publicKey ?? member.principalHex, role: roleOf(member) };
    }
    if (sub === 'remove-member') {
      const publicKey = required(args[1], 'a member principal id (64-hex) or 3904-hex publicKey');
      // Removing a member rotates the page key: it cannot read later writes
      await session.removeDevice(publicKey);
      return { removed: publicKey };
    }
    // This member's display name for the others (`members()` lists it); without a name, clears it
    if (sub === 'name') {
      const name = args.slice(1).join(' ').trim();
      await session.setDisplayName(name || null);
      return { displayName: name || null };
    }
    if (sub === 'invite') {
      const payload = args[1] ? jsonInput(args[1], 'invite JSON ({ role?, maxUses?, expiresInMs? })') : {};
      const invite = await session.createInvite({ role: ROLE[payload.role ?? 'writer'] ?? 'writer', ...(payload.maxUses ? { maxUses: payload.maxUses } : {}),
        expiresAtMs: Date.now() + (payload.expiresInMs ?? 7 * 86_400_000) });
      return { ...invite, fragment: `invite=${invite.token}` };
    }
    if (sub === 'revoke-invite') {
      const inviteId = required(args[1], 'an invite id');
      await session.revokeInvite(inviteId.trim().startsWith('{') ? jsonInput(inviteId).inviteId : inviteId);
      return { revoked: true };
    }
    // Recovery with trusted contacts (session/log-recovery.mjs, the page owner's `recovery.*`)
    if (sub === 'recovery-status') return ownerCall(session, 'recovery.status');
    if (sub === 'recovery-setup') {
      return ownerCall(session, 'recovery.setup', jsonInput(args[1], 'recovery-setup JSON ({ guardians: [{ publicKey, wrapKey, label? }], threshold?, delayMs? })'));
    }
    if (sub === 'recovery-clear') return ownerCall(session, 'recovery.clear');
    if (sub === 'recovery-request') return ownerCall(session, 'recovery.request', args[1] ? { label: args[1] } : {});
    if (sub === 'recovery-approve') return ownerCall(session, 'recovery.approve', required(args[1], 'the requesting device\'s 64-hex principal id or 3904-hex publicKey (recovery-status lists it)'));
    if (sub === 'recovery-cancel') return ownerCall(session, 'recovery.cancel', args[1]);
    if (sub === 'recovery-complete') return ownerCall(session, 'recovery.complete');
    throw Error('Use admission members|name|set-member|remove-member|invite|revoke-invite|recovery-status|recovery-setup|recovery-clear|recovery-request|recovery-approve|recovery-cancel|recovery-complete');
  }
  if (command === 'groups') {
    const sub = args[0] ?? 'list';
    const find = async (/** @type {string} */ ref) => {
      const all = /** @type {KeyGroup[]} */ (await ownerCall(session, 'groups.status'));
      const found = all.find(g => g.label === ref || g.group === ref || g.id === ref);
      if (!found) throw Error(`No key group ${ref}; this page has ${all.map(g => g.label).join(', ')}`);
      return found;
    };
    if (sub === 'list' || sub === 'status') return ownerCall(session, 'groups.status');
    if (sub === 'get') return find(required(args[1], 'a group label or id'));
    if (sub === 'of') return ownerCall(session, 'groups.visibility', required(args[1], 'a topic'));
    if (sub === 'add-member' || sub === 'remove-member') {
      // One member selector (owner, agents, role:X, account:<id>, pk:<principal id>) more or less in the group's grants
      const g = await find(required(args[1], 'a group label or id'));
      if (g.id === 'default') throw Error('The page\'s own group is every member\'s; change membership with admission set-member|remove-member.');
      const selector = normalizeSelector(required(args[2], 'a member: owner, agents, role:admin|writer|reader, account:<id> or pk:<principal id>'));
      await ownerCall(session, 'groups.member', g.group, selector, { remove: sub === 'remove-member' });
      return find(g.group);
    }
    throw Error('Use groups list|status|get <label>|of <topic>|add-member <label> <member>|remove-member <label> <member>');
  }
  if (command === 'content') {
    const sub = required(args[0], 'content subcommand: put or get');
    if (sub === 'put') {
      const filePath = required(args[1], 'a file path to store in session.content');
      const bytes = new Uint8Array(readFileSync(filePath));
      const { visibility } = options;
      if (visibility !== undefined && visibility !== 'public' && visibility !== 'private') throw Error('--visibility is public or private; without it the content is as open as the page');
      const mediaType = typeof options.type === 'string' && options.type.trim() ? options.type.trim() : 'application/octet-stream';
      const deduplicate = options['no-dedup'] !== true;
      const ref = await session.content.put(bytes, { ...(visibility ? { visibility: /** @type {'public' | 'private'} checked above */ (visibility) } : {}), deduplicate, mediaType });
      return { visibility: 'visibility' in ref ? ref.visibility : 'private', mediaType, bytes: bytes.byteLength, deduplicate, ref };
    }
    if (sub === 'get') {
      const rawTarget = required(args[1], 'a SHA-256 hex hash or JSON ContentReference/BlobReference');
      const target = rawTarget.trim().startsWith('{') ? jsonInput(rawTarget, 'content reference JSON') : rawTarget.trim();
      const bytes = await session.content.get(target, { ...(signal ? { signal } : {}) });
      if (bytes === null) throw Object.assign(Error('Content not found on this device or the page'), { code: 'content_not_found' });
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (args[2]) {
        mkdirSync(dirname(args[2]), { recursive: true });
        writeFileSync(args[2], bytes);
        return { bytes: bytes.byteLength, sha256, writtenTo: args[2] };
      }
      return { bytes: bytes.byteLength, sha256, base64: Buffer.from(bytes).toString('base64') };
    }
    throw Error('Use content put <file> [--visibility public|private] [--no-dedup] [--type mime] or get <hash|ref-json> [outPath]');
  }
  throw Error(`Unknown application command: ${command}`);
}

/** @typedef {(value: unknown) => unknown} Emit */
/** @typedef {{ readonly kind?: string, readonly revision?: unknown, readonly events?: unknown, readonly cursor?: unknown, readonly hasMore?: boolean }} Delivered */

/**
 * Stream disposable live signals (e.g. page dev/telemetry errors and diagnostics) as NDJSON.
 * @param {SessionAttachment} owned
 * @param {Emit} emit
 * @param {{ signal?: AbortSignal, topics?: string[], mode?: string }} [options]
 */
export async function watchSignals(owned, emit, { signal, topics = ['dev/telemetry', 'dev/error', 'dev/health'], mode = 'all' } = {}) {
  const session = owned.session;
  let count = 0;
  try {
    signal?.throwIfAborted();
    for await (const item of session.signals.subscribe({ topics, mode, signal })) {
      signal?.throwIfAborted();
      await emit({
        topic: item.topic,
        authorId: item.authorId,
        issuedAtMs: item.sentAtMs,
        payload: item.payload,
      });
      count++;
    }
  } catch (error) {
    if (!(signal?.aborted && (error === signal.reason || fields(error)?.name === 'AbortError'))) throw error;
  }
  return { mode: 'signals', topics, count, reason: fields(signal?.reason)?.code === 'invocation_timeout' ? 'timeout' : 'interrupted' };
}

// Subscribe before observing initial local state, so a quiet retained owner is
// immediately useful and an invalidation during the first capture is not lost.
/** @param {AttachedSession} session @param {AbortSignal | undefined} signal */
async function* initialAndChanges(session, signal) {
  const stop = new AbortController(), lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(item => item !== undefined));
  const changes = session.changes({ signal: lifetime })[Symbol.asyncIterator]();
  let pending = Promise.resolve(changes.next());
  pending.catch(() => {});
  try {
    yield { kind: 'status', status: session.status };
    while (!lifetime.aborted) {
      const next = await pending;
      if (next.done) return;
      yield next.value;
      if (lifetime.aborted) return;
      pending = Promise.resolve(changes.next()); pending.catch(() => {});
    }
  } finally { stop.abort(); await changes.return?.(); }
}

/**
 * Pulling the next change is backpressure. Emitted cursors are not processing receipts.
 * @param {SessionAttachment} owned
 * @param {Emit} emit
 * @param {{ signal?: AbortSignal, events?: boolean, cursor?: unknown, topics?: string[], limit?: number }} [options]
 */
export async function watchSession(owned, emit, { signal, events = false, cursor, topics, limit } = {}) {
  const session = owned.session;
  /** @type {unknown} */
  let lastCursor = cursor ?? null;
  let emitting = false;
  /** @type {unknown} */
  let lastRevision = null;
  /** @type {boolean | undefined} */
  let cancelledFailure;
  const isInvocationCancellation = (/** @type {unknown} */ error) => Boolean(signal?.aborted && (error === signal.reason ||
    (fields(error)?.name === 'AbortError' && (fields(error)?.cause === undefined || fields(error)?.cause === signal.reason))));
  const progress = () => ({ mode: events ? 'events' : 'changes', cursor: lastCursor, revision: lastRevision });
  const emitDelivered = async (/** @type {Delivered} */ value) => {
    emitting = true;
    await emit(value);
    emitting = false;
    lastRevision = value.revision ?? null;
    if (events) lastCursor = value.cursor;
  };
  try {
    signal?.throwIfAborted();
    for await (const change of initialAndChanges(session, signal)) {
      signal?.throwIfAborted();
      if (!events) { await emitDelivered(change); continue; }
      // After each change, the commands as they happen from the cursor: new ones at once, provisional
      // or final, and a revised or refused one again (contract/history-events.mjs)
      try {
        for (;;) {
          signal?.throwIfAborted();
          const batch = await readHistoryEvents(session, { ...(lastCursor === null ? {} : { cursor: /** @type {string} */ (lastCursor) }),
            ...(topics === undefined ? {} : { topics }), ...(limit === undefined ? {} : { limit }), ...(signal ? { signal } : {}) });
          if (batch.commands.length > 0) await emitDelivered({ kind: 'snapshot', revision: session.revision, events: batch.commands, cursor: batch.next, hasMore: batch.more });
          if (!batch.more) break;
        }
      } catch (error) {
        cancelledFailure = isInvocationCancellation(error);
        throw error;
      }
    }
    if (!signal?.aborted) throw session.signal?.reason ?? Object.assign(
      Error('Session change stream ended unexpectedly; restart the listener after checking the session.'), { code: 'SESSION_WATCH_ENDED' });
  } catch (error) {
    // Only failures caused by this invocation's cancellation are normal stops.
    // Cleanup and independent read/output failures remain failures even if an
    // interruption arrives while those failures are being cleaned up.
    if (!(cancelledFailure ?? isInvocationCancellation(error))) {
      /** @type {Error & { cleanupError?: unknown, watch?: unknown }} */
      let failure = error instanceof Error && Object.isExtensible(error) ? error : new Error('Session watch failed', { cause: error });
      if (!emitting && owned.mode === 'attach' && session.signal?.aborted && error === session.signal.reason) {
        const cause = /** @type {Error & { code?: string, status?: number }} */ (session.signal.reason ?? failure);
        failure = Object.assign(new Error(`Owner connection lost: ${cause?.message ?? 'OWNER_UNREACHABLE'}. Restart this attachment after the owner is available.`, { cause }), {
          code: cause?.code ?? 'OWNER_UNREACHABLE', ...(Number.isInteger(cause?.status) ? { status: cause.status } : {}),
          ...(failure.cleanupError ? { cleanupError: failure.cleanupError } : {}),
        });
      }
      failure.watch = progress();
      throw failure;
    }
  }
  return { ...progress(), reason: fields(signal?.reason)?.code === 'invocation_timeout' ? 'timeout' : 'interrupted' };
}

/**
 * One combined change/event stream over several pages, with a cursor per page.
 * Each page attachment keeps its own backpressure; any page failure stops all.
 * @param {{ page: string | null, open: (options: { signal?: AbortSignal }) => Promise<SessionAttachment> }[]} pages
 * @param {Emit} emit
 * @param {{ signal?: AbortSignal, events?: boolean, cursor?: unknown, topics?: string[], limit?: number }} [options]
 */
export async function watchPages(pages, emit, { signal, events = false, cursor = {}, topics, limit } = {}) {
  const stop = new AbortController(), lifetime = AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]);
  const given = /** @type {Record<string, unknown>} */ (cursor);
  /** @type {Record<string, unknown>} */
  const cursors = Object.fromEntries(pages.map(({ page }) => [page, given?.[/** @type {string} */ (page)] ?? null]));
  /** @type {Record<string, unknown>} */
  const revisions = {};
  /** @type {Promise<unknown>} */
  let output = Promise.resolve();
  const serialized = (/** @type {unknown} */ value) => (output = output.then(() => emit(value)));
  const progress = () => ({ mode: events ? 'events' : 'changes', cursors: { ...cursors }, revisions: { ...revisions } });
  try {
    await Promise.all(pages.map(({ page, open }) => withSession(open, owned => watchSession(owned, async delivered => {
      const value = /** @type {Delivered} */ (delivered);
      await serialized({ page, ...value });
      revisions[/** @type {string} */ (page)] = value.revision ?? null;
      if (events) cursors[/** @type {string} */ (page)] = value.cursor;
    }, { signal: lifetime, events, ...(cursors[/** @type {string} */ (page)] === null ? {} : { cursor: cursors[/** @type {string} */ (page)] }), topics, limit }), { signal: lifetime })
      .catch(error => { if (!stop.signal.aborted) stop.abort(error); throw Object.assign(error, { page }); })));
  } catch (error) {
    /** @type {Error & { watch?: unknown }} */
    const failure = error instanceof Error && Object.isExtensible(error) ? error : new Error('Session watch failed', { cause: error });
    failure.watch = progress();
    throw failure;
  }
  return { ...progress(), reason: fields(signal?.reason)?.code === 'invocation_timeout' ? 'timeout' : 'interrupted' };
}

/** The nearest ancestor of `file` holding a package.json (else its directory), and `file` relative to it. */
/** @param {string} file */
export function packRoot(file) {
  let dir = dirname(file);
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, 'package.json'))) { dir = at; break; }
    if (dirname(at) === at) break;
  }
  return { cwd: dir, entry: relative(dir, file).split(sep).join('/') };
}
