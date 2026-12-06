import { assessConversationDelivery, declaresConversation } from './conversation-delivery.mjs';
// Operational commands use the application's public session composition. This module
// has no transport, signer, delivery queue, event checkpoint or data store.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pack } from './pack.mjs';
import { publishReducers } from './reducer-publish.mjs';
import { diagnoseApplicationSession } from '@tendriller/core/diagnostics';
import { retainPublicationBlobs, recoverPublication } from '@tendriller/core/publication-blobs';

function invocationFailure(error, signal) {
  // A watch classifies intentional cancellation itself; its remaining failures
  // carry primary read/output and cleanup evidence that must not be relabeled.
  if (!signal?.aborted || signal.reason === error || error?.watch) return error;
  const reason = signal.reason;
  return Object.assign(new Error(reason?.message ?? 'Invocation interrupted', { cause: error }), {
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

/** Attach to one page of the running agent program for one invocation. `open`
 * returns { session, control?, detach() }; detaching never stops the agent. */
export async function withSession(open, run, { signal, detachGraceMs = ABORT_DETACH_GRACE_MS } = {}) {
  if (typeof open !== 'function') throw Error('Supply the page attachment.');
  signal?.throwIfAborted();
  let owned;
  try { owned = await open({ signal }); }
  catch (error) { throw invocationFailure(error, signal); }
  const dispose = typeof owned?.detach === 'function' ? () => owned.detach()
    : typeof owned?.session?.detach === 'function' ? () => owned.session.detach()
      : typeof owned?.close === 'function' ? () => owned.close() : undefined;
  if (!owned?.session || !dispose) throw Error('A page attachment must return { session, detach } with a local detach method; detaching must not stop the agent program.');
  let closing, actionSettled;
  const close = () => closing ??= Promise.resolve().then(dispose);
  // Cancellation first lets the cooperative action finish releasing what it holds on the attachment (a view release is an
  // owner request, so detaching beneath it would turn a clean stop into a cleanup failure). Only an action that ignores the
  // signal is detached after the bounded grace, which also fails its pending owner requests.
  const abort = () => {
    void (async () => {
      await Promise.resolve();
      let timer;
      const grace = new Promise(resolve => { timer = setTimeout(resolve, detachGraceMs); });
      try { await Promise.race([actionSettled ?? Promise.resolve(), grace]); } finally { clearTimeout(timer); }
      await close();
    })().catch(() => {});
  };
  signal?.addEventListener('abort', abort, { once: true });
  let result, failure;
  try {
    signal?.throwIfAborted();
    const action = run({ ...owned, mode: 'attach' });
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
        if (!(failure instanceof Error) || !Object.isExtensible(failure)) failure = new Error('Application action failed', { cause: failure });
        failure.cleanupError = cleanupError;
      }
    }
  }
  if (failure) throw failure;
  return result;
}

const required = (value, description) => {
  if (typeof value !== 'string' || !value.length) throw Error(`Supply ${description}`);
  return value;
};
export function jsonInput(value, description = 'JSON input') {
  if (value === undefined) throw Error(`Supply ${description}`);
  try { return JSON.parse(value); } catch { throw Error(`Invalid ${description}`); }
}
const authorTime = value => {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,18})$/.test(value) || BigInt(value) > (1n << 63n) - 1n) throw Error('Author time must be an exact nonnegative int64 decimal string');
  return BigInt(value);
};
const identity = options => ({ operationId: required(options.operation, '--operation with a stable operation identity'),
  ...(options['author-time'] === undefined ? {} : { authorTimestampMs: authorTime(options['author-time']) }) });
const controlOf = owned => {
  if (!owned.control) throw Error('This action needs an independently authorized publisher/control port returned by the bootstrap. No data root or native participant is required to prepare/publish the browser-first starter.');
  return owned.control;
};
async function inspection(session, id) {
  const operation = await session.operations.get(id);
  return operation === null ? null : operation.inspect();
}
async function observe(operation, options, signal) {
  if (options.wait !== undefined) {
    if (!['materialized', 'retained', 'finalized'].includes(options.wait)) throw Error('Use --wait materialized, retained, or finalized');
    await operation[options.wait]({ signal });
  }
  return operation.inspect();
}

/** Call one public command. Operation identities and exact retry semantics stay in Chronolog. */
export async function runSessionCommand(owned, command, args, options = {}, { signal } = {}) {
  const { session } = owned;
  signal?.throwIfAborted();
  if (command === 'describe') return session.describe();
  if (command === 'status') return session.status;
  if (command === 'self') return { mode: 'attach', page: owned.page ?? null, applicationId: session.applicationId,
    identity: { publicKey: session.identity.publicKey }, endpoint: session.endpoint ?? null };
  if (command === 'endpoints') {
    if (typeof session.endpoints !== 'function') throw Error('Endpoint diagnostics require an attached application owner.');
    return session.endpoints();
  }
  if (command === 'doctor') {
    const diagnosis = await diagnoseApplicationSession(session, { mode: 'attach', signal });
    const declared = declaresConversation(diagnosis.definition);
    const conversationDelivery = await owned.inspectConversationDelivery?.(declared)
      ?? assessConversationDelivery({ declared });
    const finding = conversationDelivery.finding;
    return { ...diagnosis, conversationDelivery, ...(finding ? {
      assessment: diagnosis.assessment === 'unavailable' ? 'unavailable' : 'attention-required',
      findings: [...diagnosis.findings, finding],
    } : {}) };
  }
  if (command === 'query') return session.query(required(args[0], 'a query name'), jsonInput(args[1] ?? '{}'));
  if (command === 'operation') return inspection(session, required(args[0], 'an operation identity'));
  if (command === 'command') {
    const metadata = identity(options);
    try {
      const operation = await session.command(required(args[0], 'a command name'), jsonInput(args[1]), metadata);
      return await observe(operation, options, signal);
    } catch (error) {
      error.operation = await inspection(session, metadata.operationId).catch(() => null); throw error;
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
    const results = [];
    for (const item of items) {
      if (signal?.aborted) break;
      try {
        const operation = await session.command(item.command, item.input, { operationId: item.operationId, ...(item.authorTimestampMs === undefined ? {} : { authorTimestampMs: authorTime(item.authorTimestampMs) }) });
        results.push({ operationId: item.operationId, command: item.command, observation: await observe(operation, options, signal) });
      } catch (error) {
        results.push({ operationId: item.operationId, command: item.command, observation: await inspection(session, item.operationId).catch(() => null),
          error: { code: error?.code ?? 'operation_uncertain', message: error?.message ?? String(error) }, nextAction: 'Inspect this original ID; exact retry never changes authored time or signed intent.' }); break;
      }
    }
    return { results, complete: results.length === items.length && results.every(item => !item.error), nextIndex: results.length };
  }
  if (command === 'retry') return observe(await session.operations.retry(required(args[0], 'the original operation identity')), options, signal);
  if (command === 'events') {
    const view = await session.readView();
    try { return await view.readEvents({ ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.topics === undefined ? {} : { topics: jsonInput(options.topics, 'topic array JSON') }),
      ...(options.limit === undefined ? {} : { limit: Number(options.limit) }) }); }
    finally { await view.release(); }
  }
  if (command === 'admission' && ['status', 'op', 'notarize', 'close', 'submit', 'schedule'].includes(args[0] ?? 'status')) {
    const record = async value => {
      const [{ encodeRecord }, { authorityRecord }] = await Promise.all([import('@chronolog/peer-session'), import('@tendriller/core/authority')]);
      return authorityRecord(encodeRecord(value));
    };
    if ((args[0] ?? 'status') === 'status') {
      const status = await session.admission.status();
      return {
        hasActiveAdmission: status.hasActiveAdmission ?? (Array.isArray(status.schedule) && status.schedule.some(e => e?.policy?.kind && e.policy.kind !== 'open')),
        closedThroughMs: status.closedThroughMs === null ? null : status.closedThroughMs.toString(),
        evidence: status.verifiedEvidence.length,
        equivocations: status.equivocations,
      };
    }
    if (args[0] === 'op') {
      const opId = required(args[1], 'an operation ID');
      if (typeof session.admissionStatus !== 'function') throw Error('Admission status lookup is unavailable on this session.');
      const status = await session.admissionStatus(opId);
      const equivocations = (await session.admission.status()).equivocations;
      return { opId, status, equivocations };
    }
    if (args[0] === 'notarize') {
      if (typeof owned.notarizeFrontier !== 'function') {
        throw Error('Blind host notarization requires a workspace host connection (run via tendril CLI).');
      }
      if (options.include !== undefined) throw Error('The host checkpoints exact public history (control history on private pages). Private operation inclusions require an authorized participant replay.');
      const notarized = await owned.notarizeFrontier({ signal });
      const [{ decodeRecord }, { authorityRecordBytes }] = await Promise.all([import('@chronolog/peer-session'), import('@tendriller/core/authority')]);
      const checkpoint = decodeRecord(authorityRecordBytes(notarized.checkpoint));
      const submitted = await session.admission.submitEvidence([checkpoint]);
      return { ...notarized, submitted };
    }
    if (args[0] === 'close') {
      const created = await session.admission.createCheckpoint({ throughMs: authorTime(required(options.through, '--through with an explicit author-time frontier')) });
      const closedMs = created.evidence?.payload?.closedThroughMs ?? created.payload?.closedThroughMs;
      return { closedThroughMs: String(closedMs), checkpoint: await record(created.evidence) };
    }
    if (args[0] === 'submit') {
      const [{ decodeRecord }, { authorityRecordBytes }] = await Promise.all([import('@chronolog/peer-session'), import('@tendriller/core/authority')]);
      const parsed = decodeRecord(authorityRecordBytes(jsonInput(args[1], 'canonical hex admission evidence record')));
      const evidence = Array.isArray(parsed) ? parsed : [parsed];
      const result = await session.admission.submitEvidence(evidence);
      // Say what was submitted (and the frontier it closes) even when the session answers nothing.
      const closedThroughMs = evidence.map(item => item?.payload?.closedThroughMs).filter(value => value !== undefined).map(String).at(-1) ?? null;
      return { submitted: evidence.length, closedThroughMs, ...(result && typeof result === 'object' && !Array.isArray(result) ? result : result !== undefined ? { result } : {}) };
    }
    if (args[0] === 'schedule') {
      const kind = required(options.kind, '--kind open|signed-frontier|threshold-quorum|member-quorum');
      let policy;
      if (kind === 'open') {
        policy = { kind: 'open' };
      } else if (kind === 'signed-frontier') {
        const signer = options.signer || session.identity?.publicKey || session.device?.identity?.publicKey;
        if (!/^[0-9a-f]{3904}$/u.test(signer ?? '')) throw Error('Supply --signer with a 3904-hex ML-DSA-65 public key');
        policy = { kind: 'signed-frontier', signer };
      } else if (kind === 'threshold-quorum') {
        const validatorsList = String(options.validators ?? '').split(',').map(s => s.trim()).filter(Boolean);
        if (!validatorsList.length || validatorsList.some(v => !/^[0-9a-f]{3904}$/u.test(v))) {
          throw Error('Supply --validators with comma-separated 3904-hex ML-DSA-65 public keys');
        }
        const threshold = options.threshold === undefined ? validatorsList.length : Number(options.threshold);
        if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > validatorsList.length) {
          throw Error(`--threshold must be between 1 and ${validatorsList.length}`);
        }
        const validators = Object.fromEntries(validatorsList.map(v => [v, 1]));
        policy = { kind: 'threshold-quorum', validators, threshold };
      } else if (kind === 'member-quorum') {
        const threshold = options.threshold === undefined ? 1 : Number(options.threshold);
        policy = { kind: 'member-quorum', threshold };
      } else {
        throw Error('Use --kind open, signed-frontier, threshold-quorum, or member-quorum');
      }
      const effectiveAfterMs = options['effective-after'] !== undefined
        ? Number(options['effective-after'])
        : Date.now() + 5_000;
      if (!Number.isSafeInteger(effectiveAfterMs) || effectiveAfterMs < 0) {
        throw Error('--effective-after must be a nonnegative integer timestamp in ms');
      }
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$admission', input: { action: 'schedulePolicy', effectiveAfterMs, policy } }],
      });
      return observe(op, options, signal);
    }
  }
  if (command === 'seals') {
    const sub = args[0] ?? 'inspect';
    if (sub === 'inspect') {
      const raw = session.topic?.('$seals');
      const specs = raw && typeof raw === 'object' && raw.specs && typeof raw.specs === 'object' ? raw.specs : {};
      return {
        ...session.seals(),
        specs,
        audit: {
          mismatches: session.verificationAuditMismatches ?? [],
          skipped: session.verificationAuditSkipped ?? [],
        },
      };
    }
    if (sub === 'seal') {
      const payload = jsonInput(args[1], 'seal JSON ({ reducers?, paths? })');
      const op = await session.seal({ ...payload, ...(options.operation ? { operationId: options.operation } : {}) });
      return observe(op, options, signal);
    }
    if (sub === 'spec') {
      const payload = jsonInput(args[1], 'spec seal JSON ({ topic, specId, kind, specRef, engineRef, obligations, ... })');
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$seals', input: { action: 'sealSpec', ...payload } }],
      });
      return observe(op, options, signal);
    }
    if (sub === 'audit') {
      if (typeof session.auditTopicVerifications !== 'function') {
        throw Error('Verification auditing is unavailable on this session.');
      }
      const mismatches = await session.auditTopicVerifications({ respectMode: false, onlyUnseen: false });
      return {
        ok: mismatches.length === 0,
        mismatches,
        skipped: session.verificationAuditSkipped ?? [],
      };
    }
    throw Error('Use seals inspect, seals audit, seals seal <json> [--operation ID], or seals spec <json> --operation ID');
  }
  if (command === 'simulate') {
    const target = required(args[0], 'a command name or JSON updates array');
    if (target.trim().startsWith('[')) {
      return session.simulate({ updates: jsonInput(target, 'updates JSON array') });
    }
    return session.simulate({ updates: [{ topic: target, input: jsonInput(args[1] ?? '{}') }] });
  }
  if (command === 'branches') {
    const action = args[0] ?? 'status';
    if (action === 'status') {
      const { describePageBranches } = await import('@tendriller/core/branches');
      return describePageBranches(session);
    }
    if (action === 'enable') {
      const result = await session.enableBranches(identity(options));
      const operation = result?.operation ?? result;
      return typeof operation?.inspect === 'function' ? observe(operation, options, signal) : result;
    }
    if (!['include', 'close', 'select'].includes(action)) throw Error('Use branches status|enable|include|close|select');
    const logId = required(args[1], 'the registered branch log hash');
    if (!/^[0-9a-f]{64}$/u.test(logId)) throw Error('Supply a 64-hex branch log hash.');
    const opIds = action === 'select' ? String(required(options.operations, '--operations with comma-separated original operation hashes')).split(',').map(id => id.trim()).filter(Boolean) : undefined;
    if (opIds && (!opIds.length || opIds.length > 1024 || opIds.some(id => !/^[0-9a-f]{64}$/u.test(id)))) throw Error('Select 1–1024 original 64-hex operation hashes.');
    const operation = await session.setBranchStatus({ action, logId, ...(opIds ? { opIds: [...new Set(opIds)].sort() } : {}) }, identity(options));
    return observe(operation, options, signal);
  }
  if (command === 'blueprint') {
    const sub = required(args[0], 'blueprint subcommand: export');
    if (sub === 'export') {
      const { exportPageBlueprint } = await import('@tendriller/core/blueprint');
      const bp = await exportPageBlueprint(session, {
        ...(options.title ? { title: options.title } : {}),
        includeSchema: options['no-schema'] !== true,
        includePrivatePrograms: options['include-private-programs'] === true,
      });
      if (args[1]) {
        mkdirSync(dirname(args[1]), { recursive: true });
        writeFileSync(args[1], JSON.stringify(bp, null, 2) + '\n');
        return { format: bp.format, writtenTo: args[1], topics: Object.keys(bp.reducers.topics), schemas: bp.schemas.length };
      }
      return bp;
    }
    throw Error('Use blueprint export [out.json] [--title TEXT] [--no-schema] [--include-private-programs]. The last option intentionally shares hidden source/configuration, which can contain secrets; rows, history, and keys are excluded.');
  }
  if (command === 'definition') return controlOf(owned).definition();
  if (command === 'publication') return controlOf(owned).publication();
  if (command === 'publication-operation') {
    const control = controlOf(owned);
    if (typeof control.publicationOperation !== 'function') throw Object.assign(Error('The installed Chronolog package cannot inspect retained publication receipts. Install the qualified composition; use publication to inspect the signed selected head in the meantime.'), { code: 'publication_inspection_unsupported' });
    return control.publicationOperation(required(args[0], 'the original publication operation identity'));
  }
  if (command === 'publish') {
    const control = controlOf(owned);
    const source = pack(required(args[0], 'the complete authored directory'), { entry: options.entry });
    const manifestFiles = source.files.map(file => ({ path: file.path, type: file.type, size: file.size, hash: file.sha256 }));
    let currentHead = null;
    try { currentHead = await control.publication(); }
    catch (error) {
      // Automatic identities depend on a verified head. A failed read is not an empty history.
      if (options.operation === undefined) throw error;
      // An explicitly retained identity can still retry with the complete original bytes.
    }
    const currentFiles = currentHead?.release?.files ?? [];
    const currentId = currentHead?.opId ?? null;
    const currentRevision = currentHead?.revision ?? -1;
    const knownHashes = new Set(currentFiles.map(file => `${file.hash}:${file.size}`));
    const operationId = options.operation ?? (() => {
      const digest = createHash('sha256').update(JSON.stringify({
        previous: currentId, entry: source.entry, files: manifestFiles,
      })).digest('hex').slice(0, 16);
      return `pub-${currentRevision + 1}-${digest}`;
    })();
    let publication, treeNode = null;
    try {
      // The files' chronolog-tree/v1: peers (the agent's release retainer, publication-recover)
      // address and retain the release's files through it once the host prunes this version.
      const { preparePublication } = await import('@tendriller/core/publication');
      const prepared = await preparePublication(source.files.map(file => ({ path: file.path, bytes: new Uint8Array(file.bytes), type: file.type })));
      treeNode = prepared.tree;
      publication = await control.preparePublication({ operationId, entry: source.entry, files: manifestFiles, treeRoot: prepared.treeRoot });
      const uniqueFiles = [...new Map(source.files.map(file => [file.sha256, file])).values()];
      const deltaAssets = uniqueFiles
        .filter(file => !knownHashes.has(`${file.sha256}:${file.size}`))
        .map(file => ({ hash: file.sha256, bytes: file.bytes.toString('base64') }));
      let receipt;
      try {
        receipt = await control.publish(publication, deltaAssets);
      } catch (error) {
        const missing = error?.code === 'peer_publication_content_missing' || error?.cause?.code === 'peer_publication_content_missing' ||
          /peer_publication_content_missing/u.test(error?.message ?? '');
        if (!missing || deltaAssets.length === uniqueFiles.length) throw error;
        const fullAssets = uniqueFiles.map(file => ({ hash: file.sha256, bytes: file.bytes.toString('base64') }));
        receipt = await control.publish(publication, fullAssets);
      }
      // Best-effort local blob seeding so this agent can serve historical assets
      // to connected Chronolog peers if the host later prunes this version.
      try {
        await retainPublicationBlobs(
          session,
          uniqueFiles.map(file => ({ hash: file.sha256, bytes: file.bytes })),
          { signal },
        );
        if (treeNode) {
          if (typeof session.cas?.put === 'function') await session.cas.put(treeNode.bytes, treeNode.links, 'public');
          else if (typeof session.extensions?.call === 'function') await session.extensions.call('cas.put', [treeNode.bytes, treeNode.links, 'public']);
        }
      } catch { /* Never fail a committed publish if blob retention is unavailable. */ }
      return receipt;
    } catch (error) {
      const receiptId = error.receipt?.opId ?? null;
      const publicationId = error.publicationId ?? publication?.opId ?? receiptId ?? null;
      const committed = error.outcome === 'committed' && receiptId !== null && (publicationId === null || receiptId === publicationId);
      const effectiveOperationId = error.operationId ?? publication?.operationId ?? operationId;
      error.publication = { operationId: effectiveOperationId,
        ...(effectiveOperationId !== operationId ? { localOperationId: operationId } : {}),
        publicationId,
        outcome: committed ? 'committed' : publication ? 'unknown' : 'not_submitted',
        phase: error.phase ?? (publication ? 'submission' : 'preparation'),
        receipt: committed ? { publicationId: receiptId, version: error.receipt.version } : null,
        nextAction: committed
          ? 'The host acknowledged this publication. Reopen the same device and inspect publication plus publication-operation; verify the signed selected head before calling the release current.'
          : 'Keep this operation identity, device store and authored bytes. Inspect publication and publication-operation after reopening. Retry only the original publication intent; do not create a replacement operation because the response was uncertain.' };
      throw error;
    }
  }
  if (command === 'signal') {
    await session.signals.send(required(args[0], 'a live topic'), jsonInput(args[1]),
      options.ttl === undefined ? {} : { ttlMs: Number(options.ttl) });
    return { sent: true, durable: false };
  }
  if (command === 'topic') {
    return session.topic(required(args[0], 'a Chronolog topic name'));
  }
  if (command === 'sql') {
    const sub = required(args[0], 'sql subcommand: query, exec, migrate, migrate-file, rls, schema, tables, audit, conflicts, resolve-conflict, or history');
    const topic = options.topic || 'sql';
    if (sub === 'schema' || sub === 'tables') {
      return session.query(topic, { query: sub, arguments: {  } });
    }
    if (sub === 'audit') {
      return session.query(topic, { query: 'audit', arguments: { ...(options.table ? { table: String(options.table) } : {}), ...(options.limit !== undefined ? { limit: Number(options.limit) } : {}) } });
    }
    if (sub === 'conflicts') {
      return session.query(topic, { query: 'conflicts', arguments: { unresolvedOnly: options.all !== true } });
    }
    if (sub === 'resolve-conflict') {
      const conflictOpId = required(args[1], 'the conflicting operation ID');
      const op = await session.submit({
        ...identity(options),
        updates: [{
          topic,
          input: { command: 'resolveConflict', arguments: { opId: conflictOpId, ...(options.resolution ? { resolution: String(options.resolution) } : {}) } },
        }],
      });
      return observe(op, options, signal);
    }
    if (sub === 'history') {
      if (typeof session.queryAsOf !== 'function') throw Error('Time-travel queries (queryAsOf) require a Chronolog session supporting queryAsOf.');
      const input = args[1] ? (args[1].trim().startsWith('{') ? jsonInput(args[1], 'SQL query JSON') : { sql: args[1], format: 'objects' }) : null;
      if (!input) throw Error('Supply a SQL string or JSON query object');
      const asOf = options.op
        ? { opId: String(options.op) }
        : options.at !== undefined
          ? { timestampMs: Number(options.at) }
          : null;
      if (!asOf || (asOf.timestampMs !== undefined && !Number.isFinite(asOf.timestampMs))) {
        throw Error('Supply --op <opId> or --at <epochMs> for sql history');
      }
      return session.queryAsOf(topic, { query: 'sql', arguments: input }, asOf);
    }
    if (sub === 'query') {
      const input = args[1] ? (args[1].trim().startsWith('{') ? jsonInput(args[1], 'SQL query JSON') : { sql: args[1], format: 'objects' }) : null;
      if (!input) throw Error('Supply a SQL string or JSON query object');
      return session.query(`${topic}:sql`, input);
    }
    if (sub === 'migrate-file') {
      const filePath = required(args[1], 'a .sql migration file path');
      const sqlText = readFileSync(filePath, 'utf8');
      const statements = sqlText
        .split(/;\s*(?:\r?\n|$)/)
        .map(s => s.trim())
        .filter(Boolean);
      if (!statements.length) throw Error(`Migration file ${filePath} contains no SQL statements`);
      const policies = options.policies ? jsonInput(readFileSync(options.policies, 'utf8'), 'RLS policies JSON file') : undefined;
      const op = await session.submit({
        ...identity(options),
        updates: [{ topic, input: { command: 'migrate', arguments: { statements, ...(policies ? { policies } : {}) } } }],
      });
      return observe(op, options, signal);
    }
    if (['exec', 'migrate', 'rls'].includes(sub)) {
      const payload = jsonInput(args[1], `SQL ${sub} JSON payload`);
      const action = sub === 'rls' ? 'setRls' : sub;
      const op = await session.submit({
        ...identity(options),
        updates: [{ topic, input: { command: action, arguments: payload } }],
      });
      return observe(op, options, signal);
    }
    throw Error('Use sql query|exec|migrate|migrate-file|rls|schema|tables|audit|conflicts|resolve-conflict|history');
  }
  if (command === 'reducers') {
    const sub = args[0] ?? 'inspect';
    if (sub === 'inspect') {
      const pub = await session.topic('$reducers');
      if (!pub || typeof pub !== 'object') return pub;
      const keys = await Promise.resolve(session.topic?.('$keys')).catch(() => null);
      const groupIds = ['default', ...Object.keys(keys?.groups ?? {}).filter(id => id !== 'default')];
      const imports = { ...(pub.imports ?? {}) };
      const topics = { ...(pub.topics ?? {}) };
      const privateGroups = {};
      for (const groupId of groupIds) {
        const priv = await Promise.resolve(session.topic?.(`chronolog.reducers.${groupId}`)).catch(() => null);
        if (!priv || typeof priv !== 'object') continue;
        privateGroups[groupId] = priv;
        if (priv.imports && typeof priv.imports === 'object') Object.assign(imports, priv.imports);
        if (priv.topics && typeof priv.topics === 'object') Object.assign(topics, priv.topics);
      }
      return Object.keys(privateGroups).length ? { ...pub, imports, topics, privateGroups } : pub;
    }
    if (sub === 'set') {
      const payload = jsonInput(args[1], 'reducers JSON ({ imports?, topics? })');
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$reducers', input: payload }],
      });
      return observe(op, options, signal);
    }
    if (sub === 'publish') {
      const specifier = required(args[1], 'a module specifier (e.g. @app/custom)');
      const filePath = required(args[2], 'an ES Module or TypeScript reducer file path');
      const verify = Boolean(options.verify);
      const closedImports = Boolean(options['closed-imports']);
      const usePack = Boolean(options.pack) || verify || /\.(?:ts|tsx|mts)$/u.test(filePath);
      const { computeCasHash, dryRunReducerUpgrade, ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
      let hash, casUri, casNodes, source, packedMeta, verificationMeta;
      if (usePack) {
        const { packReducers } = await import('@chronolog/pack');
        // The packer takes entries relative to a root it may read (no absolute paths): the
        // reducer's nearest package root, so its imports and lockfile stay in scope.
        const { cwd, entry: packEntry } = packRoot(resolve(filePath));
        const packCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
        const packed = await packReducers({ cas: packCas, cwd, entries: { [specifier]: packEntry }, ...(verify ? { verify: true } : {}) });
        const entry = packed.entries[specifier];
        hash = entry.pkgHash;
        casUri = entry.pkgRef;
        const byHash = new Map(packed.casNodes.map(n => [n.hash, { hash: n.hash, bytes: n.bytes, partition: 'public' }]));
        if (entry.drvHash) {
          for (const n of await packCas.collectSubgraph([entry.drvHash], { allowedPartition: 'public', maxNodes: 4096, maxBytes: 32 * 1024 * 1024 })) {
            if (!byHash.has(n.hash)) byHash.set(n.hash, { hash: n.hash, bytes: n.bytes, partition: 'public' });
          }
        }
        casNodes = [...byHash.values()];
        if (verify) {
          const verdict = entry.verifyResult?.verdict ?? null;
          if (verdict !== 'passed-bounded' && verdict !== 'proved') {
            throw Error(`Packed reducer verification failed for ${specifier}: verdict=${String(verdict)}`);
          }
          verificationMeta = {
            drvRef: entry.verifyDrvRef ?? null,
            outputRef: entry.verifyResultRef ?? null,
            verdict,
            engineRef: entry.verifyResult?.engineRef ?? null,
            obligations: entry.verifyResult?.obligations ?? [],
          };
        }
        packedMeta = {
          drvRef: entry.drvRef ?? null,
          builtins: entry.manifest.builtins ?? [],
          diagnostics: packed.diagnostics,
          ...(verificationMeta ? { verification: verificationMeta } : {}),
        };
        if (!options['skip-dry-run']) {
          const dry = await dryRunReducerUpgrade({
            specifier,
            pkg: {
              name: entry.manifest.name,
              version: entry.manifest.version,
              files: Object.fromEntries(
                Object.entries(entry.manifest.files).map(([p, ref]) => {
                  const h = ref.replace(/^cas:sha256-/u, '');
                  const node = packed.casNodes.find(n => n.hash === h);
                  return [p, node ? new TextDecoder().decode(node.bytes) : ''];
                }),
              ),
              exports: entry.manifest.exports,
              ...(entry.manifest.builtins ? { builtins: entry.manifest.builtins } : {}),
            },
          });
          if (!dry.ok) throw Error(`Packed reducer dry-run failed for ${specifier}: ${dry.error ?? 'unknown error'}`);
        }
      } else {
        source = readFileSync(filePath, 'utf8');
        const bytes = new TextEncoder().encode(source);
        if (!options['skip-dry-run']) {
          const dry = await dryRunReducerUpgrade({ specifier, source });
          if (!dry.ok) throw Error(`Reducer dry-run failed for ${specifier}: ${dry.error ?? 'unknown error'}`);
        }
        hash = computeCasHash(bytes, []);
        casUri = `cas:sha256-${hash}`;
      }
      const topicBindings = {};
      if (typeof options.bind === 'string' && options.bind.trim()) {
        for (const entry of options.bind.split(',').map(s => s.trim()).filter(Boolean)) {
          const [tName, target] = entry.split('=');
          if (!tName) throw Error(`Invalid --bind entry "${entry}"; expected topic=specifier[:export]`);
          const [modSpec, expName] = (target || specifier).split(':');
          const resolvedSpec = (modSpec || specifier).trim();
          topicBindings[tName.trim()] = {
            module: closedImports && resolvedSpec === specifier ? casUri : resolvedSpec,
            ...(expName ? { export: expName.trim() } : {}),
            ...(closedImports ? { closedImports: true } : {}),
          };
        }
      }
      // The owner pins the exact reducer bytes in public CAS and submits `$reducers` in one call, under
      // the ordinary `commands` capability (no `replication`), so this works through `tendril agent run`.
      const op = await publishReducers(session, {
        ...(usePack ? { pkg: { specifier, ref: casUri, casNodes } } : { sources: { [specifier]: source } }),
        topics: topicBindings, ...identity(options),
      });
      return {
        specifier,
        hash,
        casUri,
        packed: usePack,
        ...(packedMeta ? { package: packedMeta } : {}),
        ...(verificationMeta ? { verification: verificationMeta } : {}),
        topics: topicBindings,
        operation: await observe(op, options, signal),
      };
    }
    throw Error('Use reducers inspect, reducers set <json> --operation ID, or reducers publish <specifier> <file.mjs|.ts> [--pack] [--verify] [--closed-imports] [--skip-dry-run] [--bind topic=spec[:export]] --operation ID');
  }
  if (command === 'mount') {
    const sub = args[0] ?? 'inspect';
    if (sub === 'inspect') return session.topic('$mounts');
    if (sub === 'set') {
      const alias = required(args[1], 'a mount alias');
      const spec = jsonInput(args[2], 'mount spec JSON ({ logId, stateRoot, topics?, casRoots? })');
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$mounts', input: { action: 'setMount', alias, ...spec } }],
      });
      return observe(op, options, signal);
    }
    if (sub === 'remove') {
      const alias = required(args[1], 'a mount alias to remove');
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$mounts', input: { action: 'removeMount', alias } }],
      });
      return observe(op, options, signal);
    }
    throw Error('Use mount inspect, mount set <alias> <json> --operation ID, or mount remove <alias> --operation ID');
  }
  if (command === 'builders') {
    // `$builders` (chronolog/builders, docs/DERIVATIONS.md): one sub-command per reducer action.
    const sub = args[0] ?? 'inspect';
    if (sub === 'inspect') return session.topic('$builders');
    if (sub === 'sanctions') return { sanctions: session.derivations.sanctions(), faults: session.derivations.faults?.() ?? {}, locallyDistrusted: Object.fromEntries(session.derivations.locallyDistrusted) };
    const key = () => ({ publicKey: required(args[1], 'a 3904-hex ML-DSA-65 public key') });
    const json = what => () => jsonInput(required(args[1], what), what);
    const actions = {
      add: ['addBuilder', () => ({ ...key(), ...(args[2] ? jsonInput(args[2], 'builder metadata JSON ({ label?, runtimes? })') : {}) })],
      remove: ['removeBuilder', key],
      'set-policy': ['setPolicy', json('builders policy JSON ({ threshold?, quorum?, verifiers?, auditors?, sanctions?, requireVerifiable?, topicPolicies? })')],
      'set-topic-policy': ['setTopicPolicy', () => ({ topic: required(args[1], 'a topic name (or "*")'), policy: jsonInput(required(args[2], 'topic policy JSON ({ authorities?, auditors?, threshold?, requireAudit?, requireMountApproval?, requireVerifiable?, allowAdminBypass?, adminSubmitOnly? })'), 'topic policy JSON') })],
      'remove-topic-policy': ['removeTopicPolicy', () => ({ topic: required(args[1], 'a topic name (or "*")') })],
      pardon: ['pardon', () => ({ signer: required(args[1], 'the distrusted 3904-hex signer') })],
      challenge: ['challenge', json('challenge JSON ({ drvRef, claimedOutput, recomputedOutput, challenger, claim })')],
      attest: ['attest', json('attestation JSON ({ challenge, claims: [SignedClaim, …] })')],
      // A one-step replay proof refuting (or upholding) a replay claim; build `verify.proof` with
      // replayStepProof / findFirstDivergence from @chronolog/peer-session/kernel.
      prove: ['prove', json('proof JSON ({ claim, verify: { kind: "replay-step", proof, derivation: { drvRef, outputRef, runtime } } })')],
      reopen: ['reopen', json('reopen JSON ({ challenge, … })')],
      fault: ['fault', json('fault JSON ({ fn, challenges, notes? })')],
    };
    const entry = actions[sub];
    if (!entry) throw Error(`Use builders inspect|sanctions, or builders ${Object.keys(actions).join('|')} <pk|json> --operation ID`);
    const op = await session.submit({
      visibility: 'public',
      ...identity(options),
      updates: [{ topic: '$builders', input: { action: entry[0], ...entry[1]() } }],
    });
    return observe(op, options, signal);
  }
  if (command === 'derive') {
    const rawTarget = required(args[0], 'a derivation cas:sha256-... reference or derivation JSON');
    const target = rawTarget.trim().startsWith('{') ? jsonInput(rawTarget, 'derivation JSON') : rawTarget.trim();
    // An in-process session evaluates here; an attached one asks the agent program that holds the page, because the
    // builders that run a derivation are functions and cannot cross the attach connection.
    if (typeof session.evaluateDerivation === 'function') {
      const { evaluatePageDerivation } = await import('./page-derivation.mjs');
      return evaluatePageDerivation(session, target);
    }
    if (typeof owned.control?.evaluateDerivation === 'function') return owned.control.evaluateDerivation(target);
    throw Error('Derivation evaluation is unavailable on this session.');
  }
  if (command === 'admission') {
    const sub = args[0] ?? 'status';
    if (sub === 'members') return session.query('$admission', { kind: 'roster' });
    if (sub === 'recovery-status') return session.query('$admission', { kind: 'guardians' });
    if (sub === 'recovery-setup') {
      if (typeof session.setupSocialRecovery !== 'function') throw Error('Social recovery is unavailable on this session.');
      const payload = jsonInput(args[1], 'recovery setup JSON ({ threshold, guardians })');
      const op = await session.setupSocialRecovery(payload);
      return observe(op, options, signal);
    }
    if (sub === 'recovery-request') {
      if (typeof session.requestSocialRecovery !== 'function') throw Error('Social recovery is unavailable on this session.');
      const payload = args[1] ? jsonInput(args[1], 'recovery request JSON ({ label? })') : {};
      const res = await session.requestSocialRecovery(payload);
      return {
        requestId: res.requestId,
        verificationCode: res.verificationCode,
        operation: await observe(res.operation, options, signal),
      };
    }
    if (sub === 'recovery-approve') {
      if (typeof session.approveSocialRecovery !== 'function') throw Error('Social recovery is unavailable on this session.');
      const op = await session.approveSocialRecovery(required(args[1], 'a recovery requestId'));
      return observe(op, options, signal);
    }
    if (sub === 'recovery-complete') {
      if (typeof session.completeSocialRecovery !== 'function') throw Error('Social recovery is unavailable on this session.');
      return session.completeSocialRecovery();
    }
    if (sub === 'set-member') {
      const member = jsonInput(args[1], 'admission set-member JSON ({ publicKey, wrapKey, writer?, administrator?, ... })');
      required(member.publicKey, 'publicKey inside the member JSON');
      return observe(await session.admitMember({ ...member, ...(options.operation ? { operationId: options.operation } : {}) }), options, signal);
    }
    if (sub === 'remove-member') {
      const publicKey = required(args[1], 'a 3904-hex member publicKey');
      // Removal always rotates the epoch key so the removed device cannot read later writes.
      return observe(await session.removeMember(publicKey, { rotateEpoch: true, ...(options.operation ? { operationId: options.operation } : {}) }), options, signal);
    }
    if (['invite', 'revoke-invite', 'set-open', 'set-admin', 'block-author', 'multisig-propose', 'set-antispam'].includes(sub)) {
      const payload = jsonInput(args[1], `admission ${sub} JSON payload`);
      const actionMap = {
        'invite': 'createInvite',
        'revoke-invite': 'revokeInvite',
        'set-open': 'setOpen',
        'set-admin': 'setAdmin',
        'block-author': 'blockAuthor',
        'multisig-propose': 'propose',
        'set-antispam': 'setAntiSpam',
      };
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$admission', input: { action: actionMap[sub], ...payload } }],
      });
      return observe(op, options, signal);
    }
    if (sub === 'unblock-author' || sub === 'vouch-author') {
      const publicKey = required(args[1], 'a 3904-hex author publicKey');
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$admission', input: { action: sub === 'vouch-author' ? 'vouchAuthor' : 'unblockAuthor', publicKey } }],
      });
      return observe(op, options, signal);
    }
    if (sub === 'multisig-approve' || sub === 'multisig-cancel') {
      const id = required(args[1], 'a multisig proposal id');
      const op = await session.submit({
        visibility: 'public',
        ...identity(options),
        updates: [{ topic: '$admission', input: { action: sub === 'multisig-approve' ? 'approve' : 'cancel', id } }],
      });
      return observe(op, options, signal);
    }
    throw Error('Use admission status|op|notarize|schedule|close|submit|members|set-member|remove-member|invite|revoke-invite|set-open|set-admin|block-author|unblock-author|set-antispam|vouch-author|multisig-propose|multisig-approve|multisig-cancel|recovery-status|recovery-setup|recovery-request|recovery-approve|recovery-complete');
  }
  if (command === 'groups') {
    const groups = session.groups;
    if (!groups || typeof groups.list !== 'function') throw Error('Key groups are unavailable on this session.');
    const sub = args[0] ?? 'list';
    const registry = typeof options.registry === 'string' && options.registry ? { registry: options.registry } : {};
    const opFields = () => (options.operation ? { operationId: options.operation } : {});
    const groupId = () => {
      const id = required(args[1], 'a key group id (see groups list)');
      // Envelope groups: default or 64 hex; private groups (--registry): 32 hex.
      if (!/^(?:default|[0-9a-f]{32}|[0-9a-f]{64})$/u.test(id)) throw Error('Key group ids are default or 32/64 lowercase hex characters.');
      return id;
    };
    if (sub === 'list') {
      // Attached sessions forward `groups.*` asynchronously; in-process sessions answer directly.
      return Promise.all((await groups.list(registry)).map(async id => {
        const state = await groups.get(id, registry);
        return { id, epoch: state?.currentEpoch ?? -1, distribution: state?.distribution ?? 'flat', hasKey: await groups.hasKey(id, undefined, registry) };
      }));
    }
    // Labeled groups (declared by person and role) go through the page owner's `groups.*` calls.
    const isId = value => /^(?:default|[0-9a-f]{32}|[0-9a-f]{64})$/u.test(value ?? '');
    const ownerCall = (name, ...callArgs) => {
      if (typeof session.extensions?.call !== 'function') throw Error('Labeled key groups need the page owner (tendril agent run).');
      return session.extensions.call(name, callArgs);
    };
    const labeled = async label => {
      const entry = (await ownerCall('groups.status')).find(item => item.label === label);
      if (!entry) throw Object.assign(Error(`No key group labeled ${label} on this device; see groups status.`), { code: 'group_label_unknown' });
      return entry;
    };
    const editMembers = async (label, change) => {
      const entry = await labeled(label);
      if (!entry.policy) throw Object.assign(Error(`This agent does not hold groups.${label} (agents: false), so it cannot read or change its members here. Edit "groups" in the page's tendril.json and run tendril page groups <slug>; the owner's browser applies it on its next visit.`), { code: 'group_not_held' });
      const members = change(entry.policy.members);
      return ownerCall('groups.declare', { label, members, ...(entry.policy.agents === false ? { agents: false } : {}), topics: [] }, { apply: Boolean(options.apply) });
    };
    if (sub === 'status') return ownerCall('groups.status');
    if (sub === 'get') return registry.registry || isId(args[1]) ? groups.get(groupId(), registry) : labeled(required(args[1], 'a group label or id'));
    if (sub === 'of') {
      const topic = required(args[1], 'a topic name');
      const group = await groups.groupOf(topic);
      return { topic, group, ...(typeof groups.visibility === 'function' ? { visibility: await groups.visibility(topic) } : {}) };
    }
    if (sub === 'create' && !registry.registry && typeof jsonInput(args[1], 'group JSON').label === 'string') {
      const { label, members, agents, topics = {}, imports = {}, policy } = jsonInput(args[1], 'group JSON');
      const bindings = Array.isArray(topics) ? {} : topics;
      return ownerCall('groups.declare', { label, members, ...(agents === false ? { agents: false } : {}), topics: Array.isArray(topics) ? topics : Object.keys(topics), ...(policy ? { policy } : {}) },
        { bindings, imports, apply: Boolean(options.apply) });
    }
    if ((sub === 'add-member' || sub === 'remove-member') && !registry.registry && !isId(args[1])) {
      const label = required(args[1], 'a group label');
      const member = required(args[2], 'a member (owner, agents, role:reader, account:<id> or a public key)');
      const selector = /^[0-9a-f]{3904}$/u.test(member) ? `pk:${member}` : member;
      return editMembers(label, current => sub === 'add-member' ? [...new Set([...current, selector])] : current.filter(item => item !== selector));
    }
    if (sub === 'create') {
      const payload = jsonInput(args[1], 'group JSON ({ label, members, agents?, topics } or { members, admins?, topics?, distribution?, policy?, id? })');
      if (!Array.isArray(payload.members)) throw Error('Supply a members array (public keys or { publicKey, wrapKey }) in the group JSON.');
      const res = await groups.create({ ...payload, ...registry, ...opFields() });
      return { groupId: res.groupId, epoch: res.epoch, operation: await observe(res.operation, options, signal) };
    }
    if (sub === 'rotate') {
      const id = groupId();
      const payload = args[2] ? jsonInput(args[2], 'rotation JSON ({ members?, excludeMembers?, mode? })') : {};
      const res = await groups.rotate(id, { ...payload, ...registry, ...opFields() });
      return { groupId: id, epoch: res.epoch, operation: await observe(res.operation, options, signal) };
    }
    if (sub === 'add-member') {
      const id = groupId();
      const member = required(args[2], 'a 3904-hex member public key');
      const operation = await groups.addMember(id, member, { ...registry, ...(options.admin ? { admin: true } : {}), ...opFields() });
      return { groupId: id, member, operation: await observe(operation, options, signal) };
    }
    if (sub === 'remove-member') {
      const id = groupId();
      const member = required(args[2], 'a 3904-hex member public key');
      // Removal always rotates the group so the removed member cannot read later writes.
      const res = await groups.removeMember(id, member, { ...registry, ...opFields() });
      return { groupId: id, member, epoch: res.epoch, operation: await observe(res.operation, options, signal) };
    }
    throw Error('Use groups list|status|get <label|id>|of <topic>|create <json>|rotate <id> [json]|add-member <label|id> <member> [--admin]|remove-member <label|id> <member> [--apply] [--registry TOPIC] [--operation ID]');
  }
  if (command === 'publication-history') {
    const res = await session.query('$publications', { history: true });
    const history = Array.isArray(res?.value) ? res.value : [];
    const current = (await session.query('$publications', {}))?.value?.current ?? null;
    return {
      currentRevision: current?.revision ?? 0,
      currentOpId: current?.opId ?? null,
      releases: history.map(rel => ({
        revision: rel.revision,
        opId: rel.opId,
        author: rel.author,
        timestampMs: rel.timestampMs,
        entry: rel.entry,
        fileCount: Array.isArray(rel.files) ? rel.files.length : 0,
        totalBytes: Array.isArray(rel.files) ? rel.files.reduce((s, f) => s + Number(f.size ?? 0), 0) : 0,
        ...(rel.rollbackOf !== undefined ? { rollbackOf: rel.rollbackOf } : {}),
      })),
    };
  }
  if (command === 'content') {
    const sub = required(args[0], 'content subcommand: put or get');
    if (sub === 'put') {
      const filePath = required(args[1], 'a file path to store in session.content');
      const bytes = new Uint8Array(readFileSync(filePath));
      const visibility = options.visibility === 'public' ? 'public'
        : options.visibility === 'private' ? 'private'
          : (session.genesis?.privateLog === false ? 'public' : 'private');
      const mediaType = typeof options.type === 'string' && options.type.trim() ? options.type.trim() : 'application/octet-stream';
      const deduplicate = options['no-dedup'] !== true;
      const attachmentId = visibility === 'private' && !options['peer-only']
        ? createHash('sha256').update(crypto.randomUUID()).digest('hex') : undefined;
      const ref = await session.content.put(bytes, { visibility, deduplicate, mediaType,
        ...(attachmentId ? { attachmentId, durability: 'mirrored' } : { durability: 'peer-only' }),
        ...(signal ? { signal } : {}) });
      return { visibility, mediaType, bytes: bytes.byteLength, deduplicate, ref, ...(attachmentId ? { attachmentId } : {}) };
    }
    if (sub === 'status' || sub === 'release') {
      const id = required(args[1], 'an attachment ID');
      return session.extensions.call('attachments.' + sub, [id]);
    }
    if (sub === 'get') {
      const rawTarget = required(args[1], 'a SHA-256 hex hash or JSON ContentReference/BlobReference');
      const target = rawTarget.trim().startsWith('{') ? jsonInput(rawTarget, 'content reference JSON') : rawTarget.trim();
      const bytes = await session.content.get(target, { ...(signal ? { signal } : {}) });
      if (bytes === null) {
        throw Object.assign(Error('Content not found locally or on connected peers'), { code: 'content_not_found' });
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (args[2]) {
        mkdirSync(dirname(args[2]), { recursive: true });
        writeFileSync(args[2], bytes);
        return { bytes: bytes.byteLength, sha256, writtenTo: args[2] };
      }
      return { bytes: bytes.byteLength, sha256, base64: Buffer.from(bytes).toString('base64') };
    }
    throw Error('Use content put <file> [--visibility public|private] [--peer-only] [--no-dedup] [--type mime], get <hash|ref-json> [outPath], status <attachment-id> or release <attachment-id>');
  }
  if (command === 'publication-recover') {
    const target = required(args[0], 'a revision number or publication opId');
    const query = /^\d+$/.test(target) ? { revision: Number(target) } : { opId: target };
    const found = (await session.query('$publications', query))?.value ?? null;
    if (!found || !Array.isArray(found.files)) {
      throw Object.assign(Error(`Historical publication ${target} was not found in $publications`), { code: 'publication_not_found' });
    }
    // Peers address the files through the release treeRoot; the host's CAS mirror serves that tree node.
    const mirror = owned.page?.page_url ? (await import('@chronolog/peer-session/mirror')).createCasMirrorClient(new URL('_tendril/', owned.page.page_url).href) : undefined;
    const result = await recoverPublication(session, found, { signal, ...(mirror ? { mirror } : {}) });
    if (args[1] && result.complete) {
      const outRoot = resolve(args[1]);
      for (const file of result.files) {
        const dest = resolve(outRoot, file.path);
        if (dest !== outRoot && !dest.startsWith(outRoot + sep)) {
          throw Object.assign(Error(`Refusing unsafe publication file path: ${file.path}`), { code: 'invalid_publication_path' });
        }
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, file.bytes);
      }
    }
    return {
      revision: found.revision,
      opId: found.opId,
      entry: found.entry,
      complete: result.complete,
      fromPeers: result.fromPeers,
      fromHost: result.fromHost,
      writtenTo: args[1] && result.complete ? args[1] : null,
      missing: result.missing.map(f => ({ path: f.path, hash: f.hash, size: f.size })),
      files: result.files.map(f => ({ path: f.path, hash: f.hash, size: f.size, source: f.source })),
    };
  }
  if (command === 'publication-rollback') {
    const target = required(args[0], 'a revision number or publication opId');
    const payload = /^\d+$/.test(target) ? { action: 'rollback', revision: Number(target) } : { action: 'rollback', opId: target };
    const op = await session.submit({
      visibility: 'public',
      ...identity(options),
      updates: [{ topic: '$publications', input: payload }],
    });
    return observe(op, options, signal);
  }
  throw Error(`Unknown application command: ${command}`);
}

/** Stream disposable live signals (e.g. page dev/telemetry errors and diagnostics) as NDJSON. */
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
        issuedAtMs: item.issuedAtMs,
        ...(item.stream ? { stream: item.stream } : {}),
        payload: item.payload,
      });
      count++;
    }
  } catch (error) {
    if (!(signal?.aborted && (error === signal.reason || error?.name === 'AbortError'))) throw error;
  }
  return { mode: 'signals', topics, count, reason: signal?.reason?.code === 'invocation_timeout' ? 'timeout' : 'interrupted' };
}

// Subscribe before observing initial local state, so a quiet retained owner is
// immediately useful and an invalidation during the first capture is not lost.
const sameReadableRevision = (a, b) => a.digest === b.digest && a.eventsFrom === b.eventsFrom &&
  a.basis?.state === b.basis?.state && a.basis?.control === b.basis?.control;

async function* initialAndChanges(session, signal) {
  const stop = new AbortController(), lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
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

/** Pulling the next change is backpressure. Emitted cursors are not processing receipts. */
export async function watchSession(owned, emit, { signal, events = false, cursor, topics, limit } = {}) {
  const session = owned.session;
  let lastCursor = cursor ?? null, lastRevision = null, emitting = false, releaseFailed = false, cancelledFailure;
  const isInvocationCancellation = error => Boolean(signal?.aborted && (error === signal.reason ||
    (error?.name === 'AbortError' && (error.cause === undefined || error.cause === signal.reason))));
  const progress = () => ({ mode: events ? 'events' : 'changes', cursor: lastCursor, revision: lastRevision });
  const emitDelivered = async value => {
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
      // A readable revision is (digest, eventsFrom, basis): a settled snapshot keeps the digest but can
      // fill in the covered ops' events (eventsFrom drops) or move what reads rest on (basis).
      if (lastRevision && change.revision && sameReadableRevision(change.revision, lastRevision)) continue;
      const view = await session.readView();
      let viewFailure, viewFailed = false;
      try {
        if (lastRevision && (lastRevision.digest !== view.revision.digest || lastRevision.eventsFrom !== view.revision.eventsFrom)) await emitDelivered({ kind: 'reset', reason: 'materialization-revised', revision: view.revision, events: [], cursor: null, hasMore: true });
        for (;;) {
          signal?.throwIfAborted();
          const batch = await view.readEvents({ ...(lastCursor === null ? {} : { cursor: lastCursor }),
            ...(topics === undefined ? {} : { topics }), ...(limit === undefined ? {} : { limit }) });
          if (batch.hasMore && batch.cursor === lastCursor)
            throw Object.assign(Error('Event cursor did not advance; inspect the retained history before restarting'), { code: 'EVENT_CURSOR_STALLED' });
          if (batch.cursor !== lastCursor) await emitDelivered({ kind: 'snapshot', ...batch });
          if (!batch.hasMore) break;
        }
      } catch (error) {
        viewFailed = true; viewFailure = error;
        // Classify the original failure now. A later timeout during asynchronous
        // release must not turn a failed read into a successful cancellation.
        cancelledFailure = isInvocationCancellation(error);
        throw error;
      }
      finally {
        try { await view.release(); }
        catch (cleanupError) {
          releaseFailed = true;
          if (!viewFailed) throw cleanupError;
          if (!(viewFailure instanceof Error) || !Object.isExtensible(viewFailure))
            viewFailure = new Error('Event watch failed', { cause: viewFailure });
          viewFailure.cleanupError = cleanupError;
          throw viewFailure;
        }
      }
    }
    if (!signal?.aborted) throw session.signal?.reason ?? Object.assign(
      Error('Session change stream ended unexpectedly; restart the listener after checking the session.'), { code: 'SESSION_WATCH_ENDED' });
  } catch (error) {
    // Only failures caused by this invocation's cancellation are normal stops.
    // Cleanup and independent read/output failures remain failures even if an
    // interruption arrives while those failures are being cleaned up.
    if (releaseFailed || !(cancelledFailure ?? isInvocationCancellation(error))) {
      let failure = error instanceof Error && Object.isExtensible(error) ? error : new Error('Session watch failed', { cause: error });
      if (!emitting && owned.mode === 'attach' && session.signal?.aborted && error === session.signal.reason) {
        const cause = session.signal.reason ?? failure;
        failure = Object.assign(new Error(`Owner connection lost: ${cause?.message ?? 'OWNER_UNREACHABLE'}. Restart this attachment after the owner is available.`, { cause }), {
          code: cause?.code ?? 'OWNER_UNREACHABLE', ...(Number.isInteger(cause?.status) ? { status: cause.status } : {}),
          ...(failure.cleanupError ? { cleanupError: failure.cleanupError } : {}),
        });
      }
      failure.watch = progress();
      throw failure;
    }
  }
  return { ...progress(), reason: signal?.reason?.code === 'invocation_timeout' ? 'timeout' : 'interrupted' };
}

/** One combined change/event stream over several pages, with a cursor per page.
 * Each page attachment keeps its own backpressure; any page failure stops all. */
export async function watchPages(pages, emit, { signal, events = false, cursor = {}, topics, limit } = {}) {
  const stop = new AbortController(), lifetime = AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]);
  const cursors = Object.fromEntries(pages.map(({ page }) => [page, cursor?.[page] ?? null]));
  const revisions = {};
  let output = Promise.resolve();
  const serialized = value => (output = output.then(() => emit(value)));
  const progress = () => ({ mode: events ? 'events' : 'changes', cursors: { ...cursors }, revisions: { ...revisions } });
  try {
    await Promise.all(pages.map(({ page, open }) => withSession(open, owned => watchSession(owned, async value => {
      await serialized({ page, ...value });
      revisions[page] = value.revision ?? null;
      if (events) cursors[page] = value.cursor;
    }, { signal: lifetime, events, ...(cursors[page] === null ? {} : { cursor: cursors[page] }), topics, limit }), { signal: lifetime })
      .catch(error => { if (!stop.signal.aborted) stop.abort(error); throw Object.assign(error, { page }); })));
  } catch (error) {
    const failure = error instanceof Error && Object.isExtensible(error) ? error : new Error('Session watch failed', { cause: error });
    failure.watch = progress();
    throw failure;
  }
  return { ...progress(), reason: signal?.reason?.code === 'invocation_timeout' ? 'timeout' : 'interrupted' };
}

/** The nearest ancestor of `file` holding a package.json (else its directory), and `file` relative to it. */
export function packRoot(file) {
  let dir = dirname(file);
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, 'package.json'))) { dir = at; break; }
    if (dirname(at) === at) break;
  }
  return { cwd: dir, entry: relative(dir, file).split(sep).join('/') };
}
