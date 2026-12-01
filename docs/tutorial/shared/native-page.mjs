// One optional page inside the workspace's single agent program.
// Portable QuickJS-NG + sqlite-cas.wasm, and atomic `$admission` + `$keys` admission.
import { bytesToHex, createApplicationSession, describeApplication, encodeSignedOperation, genesisLogId, hexToBytes, verifySignedOperation } from '@chronolog/peer-session';
import { createApplicationOwner } from '@chronolog/peer-session/worker';
import { createNodeReducerHost } from '@chronolog/peer-session/native';
import { authorityRecord, authorityRecordBytes } from '@tendriller/core/authority';
import { composeOwnerExtensions, createAdmission, openPageGenesis } from '@tendriller/core/admission';
import { createSourceOwnerExtensions } from '@tendriller/core/source';
import { participateNativeApplication } from '@tendriller/core/native-rtc';
import { watchApplicationSetup } from '@tendriller/core/setup';
import { createHash } from 'node:crypto';
import { superviseParticipant } from './participant-lifecycle.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');

// Every page of the agent program runs its reducer calls on the same two worker threads, so a long
// call never stalls the program's sync, admissions or signing (idle workers never keep it alive).
// The threads start once a page has opened: compiling both while the program opens its pages (often
// while a browser tab boots against it, the cold-agent bench) tripled that tab's boot; calls before
// then run in process.
const REDUCER_WORKERS_AFTER_OPEN_MS = 1_500;
let reducerHost, reducerStart, openPages = 0;
function acquireReducerHost() {
  openPages += 1;
  return reducerHost ??= createNodeReducerHost({ deferStart: true });
}
function startReducerWorkersSoon() {
  if (reducerStart || !reducerHost || openPages <= 0) return;
  reducerStart = setTimeout(() => {
    reducerStart = undefined;
    if (openPages > 0) reducerHost?.start?.();
  }, REDUCER_WORKERS_AFTER_OPEN_MS);
  reducerStart.unref?.();
}
async function releaseReducerHost() {
  openPages = Math.max(0, openPages - 1);
  if (openPages > 0) return;
  clearTimeout(reducerStart);
  reducerStart = undefined;
  const host = reducerHost;
  reducerHost = undefined;
  await host?.close?.();
}

export function publicationControl(context, definition) {
  return Object.freeze({
    definition: async () => ({ definition: describeApplication(definition) }),
    publication: () => context.host.peers.publication(),
    async publicationOperation(id) {
      const saved = await context.readPrivate(`pub-v2-${digest(id)}.json`, true);
      return saved ? {
        op: saved.op,
        opId: saved.opId,
        operationId: saved.operationId,
        receipt: await context.host.peers.publication(saved.opId),
      } : null;
    },
    async preparePublication({ operationId, entry = 'index.html', files, treeRoot }) {
      // Every release names its files' chronolog-tree/v1 (the publications reducer refuses one without).
      if (typeof treeRoot !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(treeRoot)) {
        throw Object.assign(Error('A publication names its files\' treeRoot (@tendriller/core/publication preparePublication).'), { code: 'publication_tree_root_required' });
      }
      const name = `pub-v2-${digest(operationId)}.json`;
      const saved = await context.readPrivate(name, true);
      if (saved) {
        if (saved.entry !== entry || JSON.stringify(saved.files) !== JSON.stringify(files)) {
          throw Object.assign(Error('Publication operation ID already binds another graph'), { code: 'PEER_PUBLICATION_OPERATION_REUSED' });
        }
        return saved.op;
      }
      const metadata = await context.host.peers.application();
      const targetLogId = metadata.genesis
        ? bytesToHex(genesisLogId(authorityRecordBytes(metadata.genesis, 1024 * 1024)))
        : metadata.selection.id;
      const previous = await context.host.peers.publication();
      const { signOperationCore } = await import('@chronolog/peer-session/kernel');
      const signed = await signOperationCore({
        version: 1,
        logId: hexToBytes(targetLogId),
        author: hexToBytes(context.signer.publicKey),
        operationId,
        authorTimestampMs: BigInt(Date.now()),
        nonce: crypto.getRandomValues(new Uint8Array(16)),
        visibility: 'public',
        updates: [{
          topic: '$publications',
          input: {
            action: 'publish',
            entry,
            files,
            // How peers address, retain and recover the files once the host prunes this version.
            treeRoot,
            ...(previous ? { previous: previous.opId, expectedRevision: previous.revision } : {}),
          },
        }],
      }, context.signer.privateKey);
      const { opId: opIdBytes } = await verifySignedOperation(signed);
      const opId = bytesToHex(opIdBytes);
      const op = authorityRecord(encodeSignedOperation(signed));
      await context.savePrivate(name, { entry, files, op, opId, operationId });
      return op;
    },
    publish: (op, assets) => context.host.peers.publish(op, assets),
  });
}

export async function openNativePage(context, { definition, imports, topics, assistant, onEpochRotated } = {}) {
  context.signal?.throwIfAborted();
  const initialized = await context.readPrivate('initialized.json', true);
  if (initialized?.applicationId !== context.page.applicationId || initialized.publicKey !== context.signer.publicKey) {
    throw Object.assign(Error(`Run npm run init -- ${context.page.slug} first; browser reads and Save never require the agent`), { code: 'native_page_init_required' });
  }
  const device = await context.openDevice({ create: true });
  let session, participation, lifecycle, admission, acquiredHost = false;
  try {
    const opened = await openPageGenesis({
      store: device.store,
      identity: device.identity,
      wrapKey: context.wrapKey,
      ...(device.pqWrapKey?.publicKey ? { pqWrapKey: device.pqWrapKey.publicKey } : {}),
      peers: context.host.peers,
      applicationId: context.page.applicationId,
      imports,
      topics,
      create: false,
      signal: context.signal,
    });
    const epochKeys = opened.epoch0Key ? new Map([[0, opened.epoch0Key]]) : undefined;
    const pageUrl = context.page?.pageUrl ?? context.page?.page_url ?? null;
    const mirrorUrl = pageUrl
      ? new URL('_tendril', pageUrl).href.replace(/\/+$/u, '')
      : null;
    const hostForSession = acquireReducerHost();
    acquiredHost = true;
    session = await createApplicationSession({
      device,
      applicationId: context.page.applicationId,
      genesis: opened.genesisBytes,
      casNodes: opened.casNodes,
      ...(mirrorUrl ? { casMirrors: [mirrorUrl] } : {}),
      ...(epochKeys ? { epochKeys } : {}),
      definition,
      reducerHost: hostForSession,
    });
    // A never-opened agent store starts from the host's member-sealed control bundle (judged under
    // the page's snapshotTrust); the merge below then folds only the control ops newer than it.
    if (opened.controlSnapshot && session.wantsControlSnapshot?.()) await session.importControlSnapshot(opened.controlSnapshot).catch(() => false);
    if (opened.publicOps.length > 0 || (opened.checkpoints?.length ?? 0) > 0) {
      await session.mergeFacts({
        publicOps: opened.publicOps,
        encryptedEnvelopes: [],
        casNodes: opened.casNodes,
        retentions: [],
        evidence: opened.checkpoints ?? [],
      });
    }
    admission = createAdmission(session, {
      peers: context.host.peers,
      wrapKey: context.wrapKey,
      ...(device.pqWrapKey?.publicKey ? { pqWrapKey: device.pqWrapKey.publicKey } : {}),
      ...(opened.controlRevision ? { initialControlRevision: opened.controlRevision } : {}),
      store: device.store,
      subject: 'agent',
      ...(onEpochRotated ? { onEpochRotated } : {}),
      onEvent: notice => context.report({ admission: notice.kind, publicKey: notice.publicKey, label: notice.label ?? null, ...(notice.reason ? { reason: notice.reason } : {}), ...(notice.error ? { error: notice.error } : {}) }),
    });
    let phase;
    admission.subscribe(state => { if (state.phase !== phase) { phase = state.phase; context.report({ admission: 'phase', phase }); } });
    participation = participateNativeApplication(session, {
      peers: context.host.peers,
      onNotification: notification => admission.notify(notification),
      ...(opened.fromCache ? {} : { controlSnapshotOps: opened.controlSnapshotOps ?? 0 }),
    });
    let optional = {};
    try { if (assistant) optional = await assistant({ context, session }); }
    catch (error) { context.report({ state: 'optional_assistant_unavailable', code: /^[A-Za-z0-9_]{1,96}$/.test(error?.code ?? '') ? error.code : 'assistant_configuration_unavailable', participantRunning: true }); }
    const owned = { session, participation };
    lifecycle = superviseParticipant({ owned, signal: context.signal, report: context.report, watch: callbacks => watchApplicationSetup({ page: context.host, ...callbacks }), ...optional });
    const owner = createApplicationOwner(session, { extensions: composeOwnerExtensions(admission.extensions, createSourceOwnerExtensions(session)) });
    startReducerWorkersSoon();
    const close = owner.close.bind(owner);
    let closing;
    return Object.assign(owner, {
      control: publicationControl(context, definition),
      participation,
      admission,
      close: () => closing ??= (async () => {
        const errors = [];
        for (const finish of [() => admission.close(), () => lifecycle.close(), () => participation.close(), close, () => acquiredHost ? releaseReducerHost() : undefined]) {
          try { await finish(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'Native page cleanup failed', { cause: errors[0] });
      })(),
    });
  } catch (error) {
    const errors = [error];
    for (const finish of [() => admission?.close(), () => lifecycle?.close(), () => participation?.close(), () => session ? session.close() : device.close(), () => acquiredHost ? releaseReducerHost() : undefined]) {
      try { await finish(); } catch (cleanup) { errors.push(cleanup); }
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Native page opening and cleanup failed', { cause: error });
    throw error;
  }
}
