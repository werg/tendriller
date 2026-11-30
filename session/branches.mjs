// Page branching stays on an admitted participant. The host receives only the
// public, verifiable branch origin and public CAS; private state stays encrypted.
import { bytesToHex, decodeLogGenesis, decodeRecord, decodeSignedOperation, encodeLogGenesis, encodeRecord, inspectBranch, verifySignedOperation } from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '../contract/authority.mjs';
import { createPageGenesis } from './admission.mjs';

const failure = (code, message = code) => Object.assign(Error(message), { code });
const HEX = /^[0-9a-f]{64}$/u;
const cacheKey = applicationId => `tendriller/admission/genesis/${applicationId}`;
const sameBytes = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Create a real Merkle descendant of a page's current state. The source signs its
 * origin; the destination creator defaults to that signer. Host controls reset to the destination's owner
 * policy, while application state and its exact reducer bindings are retained.
 * Both modes pin the same exact source checkpoint and rewritten state.
 * `mode: 'open'` additionally admits later parent operations against that child
 * state. Transports must explicitly supply subsequent parent operations.
 *
 * Keep this result in private durable storage before initializing the
 * host page. It contains a fresh epoch key and private CAS, and is never a public
 * blueprint or a JSON document to upload to the host.
 */
export async function createPageFork(source, {
  wrapKey, pqWrapKey, creatorPublicKey = source.identity?.publicKey, hostKey, accounts = [], mode = 'closed', label, topics, resourceRoots = [], keepParentWriters = false,
  subject = 'device', ownerGrant, signalPolicy, snapshotTrust, fuel, paranoid, privateLog, resetApplicationState = false,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (!['closed', 'open'].includes(mode)) throw failure('PAGE_BRANCH_MODE_INVALID', 'Choose closed or open.');
  if (keepParentWriters && mode !== 'open') throw failure('PAGE_BRANCH_POLICY_INVALID', 'Retaining parent writers requires follow-parent mode.');
  if (!HEX.test(source.identity?.publicKey ?? '') || !HEX.test(creatorPublicKey ?? '') || !HEX.test(wrapKey ?? '')) throw failure('PAGE_FORK_IDENTITY_REQUIRED');
  const info = await source.branchInfo();
  const view = await source.readView();
  let reducers, sourceKeys, sourceRoster, expectedStateRoot;
  try {
    reducers = await view.topic('$reducers');
    sourceKeys = await view.topic('$keys');
    if (keepParentWriters) sourceRoster = await view.query('$admission', { kind: 'roster' });
    expectedStateRoot = view.revision.stateRoot;
  } finally { await view.release(); }
  if (!reducers?.topics || !reducers.imports || !HEX.test(expectedStateRoot ?? '')) throw failure('PAGE_FORK_SOURCE_INVALID');
  if (topics !== undefined && (!Array.isArray(topics) || topics.some(topic => typeof topic !== 'string' || topic.startsWith('$') || !Object.hasOwn(reducers.topics, topic)))) throw failure('PAGE_FORK_TOPICS_INVALID');
  const selectedTopics = topics === undefined ? null : new Set(topics);
  const selectedBindings = Object.entries(reducers.topics).filter(([topic]) => !topic.startsWith('$') && (selectedTopics === null || selectedTopics.has(topic)));
  const copiedTopics = selectedBindings.map(([topic]) => topic).filter(topic => !resetApplicationState || topic === 'source');
  // Applications may declare resources hidden inside SQL cells or other opaque
  // state through this query. Its result must describe this exact snapshot.
  const described = await source.describe();
  if (described.queries.some(query => query.name === 'forkResources')) {
    const resources = await source.query('forkResources', { topics: copiedTopics });
    if (resources.revision.stateRoot !== expectedStateRoot) throw failure('PAGE_FORK_SOURCE_CHANGED', 'The page changed while its resources were being selected. Retry from a new snapshot.');
    if (!Array.isArray(resources.value)) throw failure('PAGE_FORK_RESOURCES_INVALID');
    resourceRoots = [...resourceRoots, ...resources.value];
  }
  if (!Array.isArray(resourceRoots) || resourceRoots.some(ref => typeof ref !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(ref))) throw failure('PAGE_FORK_RESOURCES_INVALID');
  const copiedGroups = new Set(selectedBindings.map(([, binding]) => binding.group ?? 'default'));
  const fresh = await createPageGenesis({
    identity: { publicKey: creatorPublicKey }, wrapKey, pqWrapKey, hostKey, accounts, subject,
    privateLog: privateLog ?? info.privateLog,
    ownerGrant, signalPolicy, snapshotTrust, fuel, paranoid,
  });
  const controls = fresh.genesis.initialTopics;
  if (keepParentWriters) {
    // This explicit choice grants existing contributors application write
    // authority without administration, publication or access to child keys.
    for (const member of sourceRoster?.members ?? []) {
      if (member.publicKey === creatorPublicKey || !HEX.test(member.publicKey ?? '') || !(member.writer || member.administrator)) continue;
      controls.$admission.members[member.publicKey] = { publicKey: member.publicKey,
        reader: false, writer: true, administrator: false, publisher: false,
        ...(member.subject ? { subject: member.subject } : {}),
        ...(member.scopes ? { scopes: member.scopes } : {}),
        ...(member.expiresAtMs === undefined ? {} : { expiresAtMs: member.expiresAtMs }) };
    }
  }
  const keyGroups = Object.fromEntries(Object.entries(sourceKeys?.groups ?? {}).filter(([id]) => copiedGroups.has(id)).map(([id, group]) => [id, {
    distribution: group.distribution ?? 'flat', policy: group.policy ?? controls.$keys.groups.default.policy,
    currentEpoch: -1, epochs: {},
  }]));
  controls.$keys = { groups: { ...controls.$keys.groups, ...keyGroups } };
  const metered = paranoid === true || fuel === 'metered';
  const bindings = Object.fromEntries(selectedBindings.map(([topic, binding]) => {
    if (!metered) return [topic, binding];
    const { fuel: _fuel, ...bounded } = binding;
    return [topic, bounded];
  }));
  const freshReducers = controls.$reducers;
  const { unmetered: sourceUnmetered, fuelPolicy: sourceFuelPolicy, ...sourceReducers } = reducers;
  const unmetered = metered ? [] : [...new Set([...(sourceUnmetered ?? []), ...(freshReducers.unmetered ?? [])])].sort();
  const fuelPolicy = freshReducers.fuelPolicy ?? (metered ? undefined : sourceFuelPolicy);
  const initialTopics = {
    ...controls,
    $reducers: {
      ...sourceReducers,
      imports: { ...reducers.imports, ...freshReducers.imports },
      topics: { ...freshReducers.topics, ...bindings },
      // A source's unmetered app hashes keep their explicit policy. The target's
      // control policy is taken from its freshly generated page genesis.
      ...(fuelPolicy === undefined ? {} : { fuelPolicy }),
      ...(unmetered.length ? { unmetered } : {}),
    },
  };
  signal?.throwIfAborted();
  return source.fork({ origin: encodeLogGenesis({ ...fresh.genesis, initialTopics }), mode, topics: copiedTopics, ...(label === undefined ? {} : { label }),
    // Copying readable state into this new page deliberately gives its creator
    // the new envelope keys. Source recipients keep only their original scopes.
    groupRecipients: Object.fromEntries(Object.keys(controls.$keys.groups).map(group => [group, [creatorPublicKey]])),
    resourceRoots: [...new Set(resourceRoots)].sort(),
    expectedStateRoot, casNodes: fresh.casNodes, ...(fresh.epoch0Key ? { epoch0Key: fresh.epoch0Key } : {}) });
}

/** Validate the exact package, without accepting an unrelated genesis as a fork. */
export function validatePageFork(prepared) {
  if (!prepared || !HEX.test(prepared.logId ?? '') || !HEX.test(prepared.parentLogId ?? '') ||
      !HEX.test(prepared.rootLogId ?? '') || !HEX.test(prepared.originHash ?? '') || !['closed', 'open'].includes(prepared.mode) ||
      !(prepared.genesisBytes instanceof Uint8Array) || !Array.isArray(prepared.casNodes)) throw failure('PAGE_FORK_INVALID');
  const genesis = decodeLogGenesis(prepared.genesisBytes);
  const lineage = inspectBranch(prepared.genesisBytes);
  if (!lineage.depth || ['logId', 'parentLogId', 'rootLogId', 'originHash', 'mode'].some(key => lineage[key] !== prepared[key])) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
  if (genesis.privateLog && (!(prepared.epoch0Key instanceof Uint8Array) || prepared.epoch0Key.length !== 32)) throw failure('PAGE_FORK_KEY_REQUIRED');
  if (!prepared.groupEpochKeys || typeof prepared.groupEpochKeys !== 'object' || Object.values(prepared.groupEpochKeys).some(key => !(key instanceof Uint8Array) || key.length !== 32)) throw failure('PAGE_FORK_KEY_REQUIRED');
  if (genesis.privateLog && !sameBytes(prepared.epoch0Key, prepared.groupEpochKeys.default)) throw failure('PAGE_FORK_KEY_MISMATCH');
  return { ...prepared, genesis };
}

/** Canonical private transfer record. Encrypt it for a recipient before transmission. */
export function encodePageFork(prepared) {
  const { genesis: _genesis, ...record } = validatePageFork(prepared);
  return encodeRecord({ format: 'tendriller-private-page-fork/v1', ...record });
}

export function decodePageFork(bytes) {
  const { format, ...record } = decodeRecord(bytes);
  if (format !== 'tendriller-private-page-fork/v1') throw failure('PAGE_FORK_INVALID');
  return validatePageFork(record);
}

/** Retain/retry exactly one prepared branch when initializing its target host page. */
export async function initializePageFork({ store, peers, applicationId, prepared, publicOps = [], casNodes = [], wasmModule, signal }) {
  signal?.throwIfAborted();
  if (!store || typeof store.get !== 'function' || typeof store.put !== 'function' || !HEX.test(applicationId ?? '')) {
    throw failure('PAGE_FORK_STORAGE_REQUIRED', 'Use the target page device store and its exact application id.');
  }
  const branch = validatePageFork(prepared);
  const retained = await store.get(cacheKey(applicationId));
  const cached = retained ? decodeRecord(retained) : null;
  if (cached && !sameBytes(cached.genesisBytes, branch.genesisBytes)) throw failure('PAGE_FORK_TARGET_OCCUPIED', 'The target device already holds another page genesis.');
  const nodes = new Map();
  for (const node of [...(cached?.casNodes ?? []), ...branch.casNodes, ...casNodes]) {
    const key = `${node.partition}:${node.hash}`;
    if (!HEX.test(node.hash ?? '') || !(node.bytes instanceof Uint8Array) || !['public', 'private'].includes(node.partition)) throw failure('PAGE_FORK_CAS_INVALID');
    const prior = nodes.get(key);
    if (prior && !sameBytes(prior.bytes, node.bytes)) throw failure('PAGE_FORK_CAS_CONFLICT');
    nodes.set(key, { hash: node.hash, bytes: node.bytes, partition: node.partition });
  }
  publicOps = [...new Map([...(cached?.publicOps ?? []), ...publicOps].map(bytes => [bytesToHex(bytes), bytes])).values()];
  const record = {
    initialized: cached?.initialized === true,
    logId: branch.logId, genesisBytes: branch.genesisBytes,
    casNodes: [...nodes.values()],
    publicOps, checkpoints: [], ...(branch.epoch0Key ? { epoch0Key: branch.epoch0Key } : {}),
    groupEpochKeys: branch.groupEpochKeys,
  };
  // This durable intent survives a lost host reply. A retry never regenerates a
  // branch origin, changes its snapshot, or replaces another target log.
  await store.put(cacheKey(applicationId), encodeRecord(record), { durability: 'strict' });
  let metadata = await peers.application({ bootstrap: true, signal });
  if (metadata.selection?.id !== undefined && metadata.selection.id !== applicationId) throw failure('application_scope_mismatch');
  if (metadata.genesis === null) {
    signal?.throwIfAborted();
    // The signed origin already establishes child controls. Keep enrollment
    // bounded: its own default key grant first, then up to 31 other child
    // control operations. Remaining public records are retained locally and
    // follow through ordinary paged participant sync after initialization.
    const initial = [];
    for (const bytes of publicOps) {
      const { core, opId } = await verifySignedOperation(decodeSignedOperation(bytes));
      if (bytesToHex(core.logId) !== branch.logId || core.visibility !== 'public' || core.historyInclusion || !core.updates.length || core.updates.some(update => !update.topic.startsWith('$'))) continue;
      const defaultKey = core.updates.some(update => update.topic === '$keys' &&
        update.input?.action === 'rotateGroupEpoch' && (update.input.group === undefined || update.input.group === 'default'));
      initial.push({ bytes, core, opId, defaultKey });
    }
    const bootstrap = await forkBootstrap(branch.genesis, record.casNodes, initial.sort((a, b) => Number(b.defaultKey) - Number(a.defaultKey)), wasmModule);
    signal?.throwIfAborted();
    try {
      metadata = await peers.initialize({
        genesis: authorityRecord(branch.genesisBytes),
        casNodes: bootstrap.casNodes.map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })),
        ...(bootstrap.publicOps.length ? { publicOps: bootstrap.publicOps.map(authorityRecord) } : {}),
      });
    } catch (error) {
      if (error?.status !== 409 && error?.code !== 'application_initialized') throw error;
      metadata = await peers.application({ bootstrap: true, signal });
    }
  }
  if (!sameBytes(authorityRecordBytes(metadata.genesis), branch.genesisBytes)) {
    throw failure('PAGE_FORK_TARGET_OCCUPIED', 'The host target was initialized with different bytes; this fork was not substituted or adopted.');
  }
  record.initialized = true;
  await store.put(cacheKey(applicationId), encodeRecord(record), { durability: 'strict' });
  if (applicationId !== branch.logId) await store.put(cacheKey(branch.logId), encodeRecord(record), { durability: 'strict' });
  return { ...branch, publicOps, created: cached?.initialized !== true };
}

// Loading the execution package is deferred to the participant's initialization
// call; importing this SDK into a passive page does not instantiate an engine.
async function forkBootstrap(genesis, nodes, operations, wasmModule) {
  const { ContentAddressedStore, MemoryBytesStore, MissingDependencyError, openBlindHostControl,
    collectReducerModuleImports, collectControlReferencedCasHashes } = await import('@chronolog/peer-session/kernel');
  const publicNodes = new Map(nodes.filter(node => node.partition === 'public').map(node => [node.hash, node]));
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  await cas.putManyVerified([...publicNodes.values()]);
  const reducers = genesis.initialTopics.$reducers;
  const code = await collectReducerModuleImports(reducers, Object.keys(reducers.topics).filter(topic => topic.startsWith('$')), cas, { partition: 'public', ...(wasmModule ? { wasmModule } : {}) });
  const required = await collectControlReferencedCasHashes({ topics: { $reducers: { imports: code.imports,
    roots: [...code.roots].map(hash => `cas:sha256-${hash}`) } }, executionState: {}, cas });
  let selected = new Map();
  let bytes = 0;
  const add = (stage, hashes) => {
    const extra = [...new Set(hashes)].filter(hash => !stage.nodes.has(hash)).map(hash => publicNodes.get(hash));
    if (extra.some(node => !node || node.bytes.length > 512 * 1024) || stage.nodes.size + extra.length > 128 ||
      stage.bytes + extra.reduce((sum, node) => sum + node.bytes.length, 0) > 8 * 1024 * 1024) return false;
    for (const node of extra) { stage.nodes.set(node.hash, node); stage.bytes += node.bytes.length; }
    return true;
  };
  const seed = { nodes: selected, bytes };
  if (!add(seed, required) || (genesis.executionState?.public && !add(seed, [genesis.executionState.public.slice('cas:sha256-'.length)]))) {
    throw failure('PAGE_FORK_CONTROL_BOOTSTRAP_LIMIT', 'The destination control code and execution root exceed the host’s bounded initialization request.');
  }
  bytes = seed.bytes;
  const probe = await openBlindHostControl({ genesis, publicCasNodes: [...selected.values()], ...(wasmModule ? { wasmModule } : {}) });
  const publicOps = [];
  // Follow the kernel's missing paths, never expand the complete inherited
  // execution graph just to initialize a page. Each attempt adds at least one
  // bounded node, or defers the operation to ordinary paged sync.
  const hydrate = async (inputs, stage) => {
    for (;;) {
      let pending;
      try { pending = (await probe.apply({ publicOps: inputs })).pendingDependencies; }
      catch (error) {
        if (!(error instanceof MissingDependencyError)) throw error;
        pending = [`${error.kind}/${error.hash}`];
      }
      if (!pending.length) return true;
      const hashes = pending.map(dependency => dependency.slice(dependency.indexOf('/') + 1));
      if (hashes.some(hash => !HEX.test(hash) || stage.nodes.has(hash))) return false;
      if (!add(stage, hashes)) return false;
      await probe.addCasNodes(hashes.map(hash => stage.nodes.get(hash)));
    }
  };
  try {
    if (!await hydrate([], seed)) throw failure('PAGE_FORK_CONTROL_BOOTSTRAP_LIMIT', 'The origin needs more control dependencies than fit in one initialization request.');
    bytes = seed.bytes;
    for (const op of operations) {
      if (publicOps.length === 32) break;
      const stage = { nodes: new Map(selected), bytes };
      const refs = await collectControlReferencedCasHashes({ publicOps: [op.core], executionState: {}, cas });
      if (!add(stage, refs)) continue;
      await probe.addCasNodes([...stage.nodes.values()].filter(node => !selected.has(node.hash)));
      const input = { core: op.core, opId: op.opId, verified: true };
      if (await hydrate([input], stage)) {
        selected = stage.nodes; bytes = stage.bytes; publicOps.push(op.bytes);
      } else {
        await probe.retract([bytesToHex(op.opId)]);
        await probe.dropCasNodes([...stage.nodes.keys()].filter(hash => !selected.has(hash)));
      }
    }
    return { casNodes: [...selected.values()], publicOps };
  } finally { probe.dispose(); }
}

/** A small, serializable lineage/registry model for page UI and CLI. */
export async function describePageBranches(session) {
  const lineage = await session.branchInfo();
  const registry = await session.topic('$branches');
  const admission = await session.topic('$admission');
  const reducers = await session.topic('$reducers');
  const branches = Object.values(registry?.branches ?? {}).sort((a, b) => String(a.logId).localeCompare(String(b.logId)));
  return { ...lineage, enabled: Boolean(reducers?.topics?.$branches), branches, logTargets: admission?.logTargets ?? null };
}

/** Review source operation identities before selecting an import. No mutation. */
export async function previewPageMerge(source, { opIds } = {}) {
  const operations = await source.exportBranchOperations({ ...(opIds === undefined ? {} : { opIds }) });
  const rows = await Promise.all(operations.map(async bytes => {
    const { core, opId } = await verifySignedOperation(decodeSignedOperation(bytes));
    return { opId: bytesToHex(opId), operationId: core.operationId,
      author: bytesToHex(core.author), authorTimestampMs: String(core.authorTimestampMs),
      logId: bytesToHex(core.logId), topics: core.updates.map(update => update.topic),
      ...(core.historyInclusion ? { historyRef: core.historyInclusion.historyRef } : {}) };
  }));
  // Export only this exact selection's reachable graph. Unrelated private CAS
  // from the source must not travel to the receiving page during a review.
  const history = await source.exportBranchHistory({ opIds: rows.map(row => row.opId) });
  return { source: await source.branchInfo(), operations, rows, history };
}
