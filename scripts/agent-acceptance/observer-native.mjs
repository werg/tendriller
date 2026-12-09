import { fork } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { importReviewPackages } from '../review/packages.mjs';
import { at, need, same, MeasurementError } from './observer-data.mjs';
import { hash } from './evidence.mjs';

export function requireAuthoredProofSDK(sdk) {
  if (['computeGenesisLogId', 'verifyLogHistory', 'encodeSignedFact', 'bytesToHex', 'isSigningPublicKeyHex'].some(name => typeof sdk?.[name] !== 'function')) {
    throw new MeasurementError('authored-public-proof-sdk-unavailable');
  }
}

/** The page log's genesis, as the host's `genesisOf` and a session's `genesis` give it. */
function genesisOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !/^[a-f0-9]{64}$/u.test(value.logId ?? '') || !Array.isArray(value.domains)) {
    throw new MeasurementError('genesis-record-format', 'failed');
  }
  return value;
}

/** Verify a page log's genesis without opening a device or store: it hashes to its log id, the pinned one. */
export async function verifiedAuthority(genesisRecord, pinned, sdk) {
  requireAuthoredProofSDK(sdk);
  const genesis = genesisOf(genesisRecord);
  let logId;
  try { logId = sdk.computeGenesisLogId(genesis); } catch { throw new MeasurementError('genesis-record-format', 'failed'); }
  if (logId !== genesis.logId) throw new MeasurementError('genesis-record-format', 'failed');
  if (pinned !== undefined && pinned !== null) same(logId, genesisOf(pinned).logId, 'pinned-genesis-mismatch');
  // A page log's writes are final once its sequencer settles them: the sequencer the genesis names, or one its takeovers hand the log to
  const finality = { kind: 'sequencer', sequencer: genesis.sequencerPublicKeyHex, takeover: genesis.takeover ?? null };
  return { logId, applicationId: logId, genesis, finality };
}

/**
 * Verify an exported page-log history (`exportHistory({ factIds: [opId] })`) against the pinned log,
 * with no session: the operation's fact is signed by `author` for this log and, once settled, sits
 * in an entry of a statement the log's sequencer signed, whose author held `write` there by the
 * authority the export replays from height 0. A sealed entry binds to the fact by its author's
 * envelope signature, author time, label and epoch; its plaintext is not opened.
 */
export async function verifyOperationHistory(history, authority, { opId, author }, sdk) {
  let verified;
  try { verified = await sdk.verifyLogHistory(history, { logId: authority.logId }); }
  catch (error) { throw new MeasurementError('operation-history-' + String(error?.code ?? 'invalid').toLowerCase().replaceAll('_', '-'), 'failed'); }
  const fact = need(verified.facts.find(item => item.factId === opId), 'signed-operation-fact');
  same(fact.author, author, 'operation-signer');
  const bytes = sdk.encodeSignedFact(fact.fact);
  let settlement = null;
  if (fact.settlement) {
    const s = fact.settlement;
    same(s.author, author, 'settled-operation-signer');
    if (!s.capabilities) throw new MeasurementError('operation-writer-grant-unverified');
    same(s.capabilities.includes('write'), true, 'operation-writer-grant');
    settlement = { domain: s.domain, height: s.height, position: s.position, epoch: s.epoch, statementTimeMs: s.statementTimeMs, binding: s.binding };
  }
  return { fact, bytes, settlement, authorityHeight: verified.authority?.height ?? null };
}

export async function sessionMeasurement(session, config, sdk, { operationId, author, member } = {}) {
  same(session.applicationId, config.applicationId, 'session-application');
  const deviceId = need(session.identity?.publicKey, 'session-public-key');
  same(deviceId, config.native.deviceId, 'session-native-device');
  const authority = await verifiedAuthority(need(config.descriptor, 'pinned-data-descriptor'), config.descriptor, sdk);
  const query = need(config.query, 'query-config');
  const snapshot = await session.query(need(query.name, 'query-name'), query.input ?? null);
  same(snapshot.applicationId, config.applicationId, 'query-application');
  need(snapshot.revision?.digest, 'query-materialized-revision');
  const rows = need(at(snapshot, query.rows ?? '/value'), 'query-rows');
  if (!Array.isArray(rows)) throw new MeasurementError('query-row-array', 'failed');
  const result = {
    applicationId: session.applicationId,
    deviceId,
    revision: snapshot.revision,
    rows,
    status: session.status,
    module: config.native.modulePath,
  };
  // Another device's capabilities as this session holds the log's authority (a session observation)
  if (member) result.member = { publicKey: member, capabilities: ['read', 'write', 'admin'].filter(capability => session.can?.(capability, member) === true) };
  if (operationId) {
    const handle = need(await session.operations.get(operationId), 'stored-operation-handle');
    const state = await handle.inspect();
    same(state.applicationId, config.applicationId, 'operation-application');
    same(state.author, need(author, 'expected-operation-author'), 'operation-author');
    const stateOpId = state.opId;
    same(stateOpId, handle.id, 'operation-proposal-id');
    if (operationId !== stateOpId) same(state.operationId, operationId, 'requested-operation-id');
    if (typeof session.exportHistory !== 'function') throw new MeasurementError('operation-history-unsupported');
    const history = await session.exportHistory({ factIds: [stateOpId] });
    const proof = await verifyOperationHistory(history, authority, { opId: stateOpId, author: state.author }, sdk);
    // The request and author time the author signed are those the session reports
    same(proof.fact.operationId, state.operationId, 'operation-signed-request');
    same(String(proof.fact.authorTimeMs), state.authorTimestampMs, 'operation-signed-author-time');
    result.operation = {
      state,
      fact: { record: Buffer.from(proof.bytes).toString('hex') },
      proofHash: hash(proof.bytes),
      signatureVerified: true,
      settlement: proof.settlement,
      authorityHeight: proof.authorityHeight,
      inspectionSource: 'exportHistory',
      proofScope: 'Signed operation fact (author, log, request id and author time) and, once settled, its sequencer-signed statement, delta root and the author\'s write grant replayed from the log\'s authority; a sealed write is bound by its author\'s envelope signature, not decrypted; reducer execution and the revisable outcome remain session observations',
    };
    if (config.query.operationId === null) {
      const view = await session.readView(), events = [];
      try {
        same(view.applicationId, config.applicationId, 'event-view-application');
        if (JSON.stringify(view.revision) !== JSON.stringify(snapshot.revision)) throw new MeasurementError('coherent-query-event-view');
        let cursor;
        for (let page = 0; ; page++) {
          if (page >= 64) throw new MeasurementError('event-scan-bound');
          const batch = await view.readEvents({ limit: 128, ...(cursor ? { cursor } : {}), ...(config.query.eventTopic ? { topics: [config.query.eventTopic] } : {}) });
          if (JSON.stringify(batch.revision) !== JSON.stringify(view.revision)) throw new MeasurementError('coherent-event-batch', 'failed');
          events.push(...batch.events.filter(event => event.opId === stateOpId && event.operationId === state.operationId && event.author === state.author));
          if (!batch.hasMore) break;
          if (!batch.cursor || batch.cursor === cursor) throw new MeasurementError('event-cursor-stalled', 'failed');
          cursor = batch.cursor;
        }
      } finally { await view.release(); }
      result.events = events;
    }
  }
  return result;
}

async function importWorkspaceTools(project) {
  const path = resolve(project, '.observer-imports-' + randomUUID() + '.mjs');
  writeFileSync(path, "export { openWorkspace, attachPage } from '@tendriller/tools/workspace';\n", { flag: 'wx', mode: 0o600 });
  try { return await import(pathToFileURL(path).href); }
  finally { rmSync(path, { force: true }); }
}

/** Attach only. Never open another signer/store. */
export async function probe(config, options, { packages = importReviewPackages, workspaceTools = importWorkspaceTools } = {}) {
  if (!config.native) throw new MeasurementError('optional-native-observer-not-configured');
  const { session: sdk } = await packages(config.native.project);
  const { openWorkspace, attachPage } = await workspaceTools(config.native.project);
  const signal = AbortSignal.timeout(15000);
  const attached = await attachPage(await openWorkspace({ root: config.native.project }), config.handle.id, { signal });
  const session = need(attached?.session, 'attached-session');
  const detach = attached.detach?.bind(attached) ?? session.detach?.bind(session);
  if (!detach) throw new MeasurementError('native-detach-method');
  try {
    await sessionMeasurement(session, config, sdk);
    let operationId = options.operationId, author = options.author, waiterInterrupted = false;
    if (options.action === 'submit' || options.action === 'submit-lost') {
      if (typeof session.exportHistory !== 'function') throw new MeasurementError('operation-history-unsupported');
      const operation = await session.command(options.command, options.input, { operationId });
      const saved = await operation.inspect();
      same(saved.stored, true, 'submission-not-stored');
      if (options.action === 'submit-lost') {
        const interrupted = new AbortController(); interrupted.abort(Error('Acceptance observer discarded this materialization waiter'));
        try { await operation.materialized({ signal: interrupted.signal }); } catch { waiterInterrupted = true; }
        if (!waiterInterrupted) throw new MeasurementError('materialized-response-not-lost');
      } else await operation.materialized({ signal });
      author = session.identity.publicKey;
      const result = await sessionMeasurement(session, config, sdk, { ...options, operationId, author });
      same(saved.opId, result.operation.state.opId, 'saved-proposal-changed');
      return { ...result, clientOperationId: operationId, waiterInterrupted };
    }
    if (options.action === 'retry') {
      const before = await sessionMeasurement(session, config, sdk, { ...options, operationId, author });
      same(before.operation.proofHash, options.expectedProofHash, 'retry-signed-fact-changed');
      const beforeOpId = before.operation.state.opId;
      same(beforeOpId, options.expectedOpId, 'retry-proposal-changed');
      const operation = await session.operations.retry(beforeOpId);
      same(operation.id, beforeOpId, 'retry-handle-changed');
      await operation.materialized({ signal });
    }
    return await sessionMeasurement(session, config, sdk, { ...options, operationId, author });
  } finally { await detach(); }
}

export function nativeMeasurement(config, options = {}) {
  if (!config.native) return Promise.reject(new MeasurementError('optional-native-observer-not-configured'));
  return new Promise((resolveResult, reject) => {
    const child = fork(fileURLToPath(import.meta.url), [], { cwd: config.native.project, execArgv: [], detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { PATH: process.env.PATH, RUST_LOG: 'off', OTEL_SDK_DISABLED: 'true' } });
    let response;
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 22000);
    child.on('message', value => { response = value; });
    child.once('error', () => { clearTimeout(timer); reject(new MeasurementError('native-probe-launch')); });
    child.once('exit', () => {
      clearTimeout(timer);
      if (response?.ok) resolveResult(response.value);
      else reject(new MeasurementError(response?.metric ?? 'native-probe-timeout-or-exit', response?.status ?? 'blocked'));
    });
    child.send({ config, options });
  });
}

if (process.send && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.once('message', async ({ config, options }) => {
    try { process.send({ ok: true, value: { ...await probe(config, options),
      observerImplementationSha256: hash(readFileSync(fileURLToPath(import.meta.url))) } }, () => process.exit(0)); }
    catch (error) {
      const metric = error instanceof MeasurementError ? error.metric : /^[A-Z_]{1,100}$/.test(error.code ?? '') ? error.code : 'native-probe-unavailable';
      const invalid = /^(?:AUTHORITY|OPERATION|PUBLICATION)_.*(?:INVALID|MISMATCH|FORBIDDEN)$/u.test(error.code ?? '');
      process.send({ ok: false, metric, status: error instanceof MeasurementError ? error.status : invalid ? 'failed' : 'blocked' }, () => process.exit(0));
    }
  });
}
