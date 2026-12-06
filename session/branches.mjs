// Page branching stays on an admitted participant. The host receives only the
// public, verifiable branch origin and public CAS; private state stays encrypted.
import { bytesToHex, decodeLogGenesis, decodeRecord, decodeSignedOperation, encodeLogGenesis, encodeRecord, inspectBranch, isApplicationTopic, selfIdentifiedGroupOf, verifySignedOperation, controlFamilyTopic } from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '../contract/authority.mjs';
import { createPageGenesis } from './admission.mjs';

const failure = (code, message = code) => Object.assign(Error(message), { code });
const SIGNING = /^[0-9a-f]{3904}$/u;
const WRAP = /^[0-9a-f]{2368}$/u;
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
  wrapKey, creatorPublicKey = source.identity?.publicKey, hostKey, accounts = [], mode = 'closed', label, topics, resourceRoots = [], keepParentWriters = false,
  subject = 'device', ownerGrant, signalPolicy, minClientVersion, fuel, paranoid, privateLog, resetApplicationState = false, copyPrivatePublications = topics === undefined,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (!['closed', 'open'].includes(mode)) throw failure('PAGE_BRANCH_MODE_INVALID', 'Choose closed or open.');
  if (keepParentWriters && mode !== 'open') throw failure('PAGE_BRANCH_POLICY_INVALID', 'Retaining parent writers requires follow-parent mode.');
  if (!SIGNING.test(source.identity?.publicKey ?? '') || !SIGNING.test(creatorPublicKey ?? '') || !WRAP.test(wrapKey ?? '')) throw failure('PAGE_FORK_IDENTITY_REQUIRED');
  const info = await source.branchInfo();
  const view = await source.readView();
  const privateRegistries = new Map(), privatePublications = new Map();
  let reducers, sourceKeys, sourceRoster, expectedStateRoot, effectiveBindings, selectedBindings;
  const capturedResourceRoots = new Set();
  try {
    reducers = await view.topic('$reducers');
    sourceKeys = await view.topic('$keys');
    if (info.privateLog) for (const group of Object.keys(sourceKeys?.groups ?? {})) {
      const config = await view.topic(controlFamilyTopic('reducers', group));
      if (config?.topics && config.imports) privateRegistries.set(group, { config, seals: await view.topic(controlFamilyTopic('seals', group)) });
      if (copyPrivatePublications) {
        const publications = await view.topic(controlFamilyTopic('publications', group));
        if (publications?.branches) privatePublications.set(group, publications);
      }
    }
    // Modern private pages expose only control bindings in $reducers. Read
    // encrypted registries and selected JSON roots at the same captured revision.
    effectiveBindings = { ...reducers?.topics };
    for (const { config } of privateRegistries.values()) for (const [topic, binding] of Object.entries(config.topics)) {
      if (!Object.hasOwn(effectiveBindings, topic)) effectiveBindings[topic] = binding;
    }
    if (topics !== undefined && (!Array.isArray(topics) || new Set(topics).size !== topics.length || topics.some(topic => typeof topic !== 'string' || !isApplicationTopic(topic) || !Object.hasOwn(effectiveBindings, topic)))) throw failure('PAGE_FORK_TOPICS_INVALID');
    const selectedTopics = topics === undefined ? null : new Set(topics);
    selectedBindings = Object.entries(effectiveBindings).filter(([topic]) => isApplicationTopic(topic) && (selectedTopics === null || selectedTopics.has(topic)));
    if (creatorPublicKey !== source.identity.publicKey && !resetApplicationState) for (const [topic, binding] of selectedBindings) {
      if (binding.module === 'chronolog/source' && binding.export === 'sourceRepo') continue;
      collectStateResourceRoots(await view.topic(topic), capturedResourceRoots);
    }
    if (keepParentWriters) sourceRoster = await view.query('$admission', { kind: 'roster' });
    expectedStateRoot = view.revision.stateRoot;
  } finally { await view.release(); }
  // Granting parent contributors a role in the fork is an owner's decision: only a source
  // administrator (the page's owner device or agent) can carry them over.
  if (keepParentWriters && !rosterMember(sourceRoster, source.identity.publicKey)?.administrator) {
    throw failure('PAGE_BRANCH_OWNER_REQUIRED', 'Only an administrator of the source page can keep its writers in a fork.');
  }
  if (!reducers?.topics || !reducers.imports || !HEX.test(expectedStateRoot ?? '')) throw failure('PAGE_FORK_SOURCE_INVALID');
  if (mode === 'open' && selectedBindings.some(([topic]) => !Object.hasOwn(reducers.topics, topic))) throw failure('BRANCH_PRIVATE_FOLLOW_REQUIRES_TARGET_POLICY', 'Following hidden private topics requires an encrypted target policy. Choose a closed state or clean fork.');
  const sourceTopics = selectedBindings.filter(([, binding]) => binding.module === 'chronolog/source' && binding.export === 'sourceRepo').map(([topic]) => topic);
  // Source Git objects live outside its SQL cells. Rebuild that repository from
  // verified Git objects, using destination content keys and the same Git SHAs.
  const sourceSeeds = await captureForkSources(source, sourceTopics, signal);
  const copiedTopics = selectedBindings.map(([topic]) => topic).filter(topic => !sourceTopics.includes(topic) && !resetApplicationState);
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
  // Original content keys remain sealed to their original recipients. A new
  // device must not acquire an ancestor epoch key merely to open an attachment.
  if (creatorPublicKey !== source.identity.publicKey) {
    const inspectedRoots = [...new Set([...resourceRoots, ...capturedResourceRoots])];
    if (inspectedRoots.length) await assertForkResourcesTransferable(source, inspectedRoots, signal);
  }
  const copiedGroups = new Set(selectedBindings.map(([topic, binding]) => binding.group ?? selfIdentifiedGroupOf(topic) ?? 'default'));
  const privatePublicationSeeds = await captureForkPublications(source, [...privatePublications].filter(([group]) => topics === undefined || copiedGroups.has(group)), signal);
  for (const publication of privatePublicationSeeds) copiedGroups.add(publication.group);
  const fresh = await createPageGenesis({
    identity: { publicKey: creatorPublicKey }, wrapKey, hostKey, accounts, subject,
    privateLog: privateLog ?? info.privateLog,
    ownerGrant, signalPolicy, minClientVersion, fuel, paranoid,
  });
  if (!fresh.genesis.privateLog && (privatePublicationSeeds.length || selectedBindings.some(([topic]) => !Object.hasOwn(reducers.topics, topic)))) throw failure('PAGE_FORK_PRIVATE_REDUCERS_REQUIRE_ENCRYPTION', 'Private reducer bindings and UI releases require an encrypted destination page.');
  const controls = fresh.genesis.initialTopics;
  if (keepParentWriters) {
    // This explicit choice grants existing contributors application write
    // authority without administration, publication or access to child keys.
    for (const member of sourceRoster?.members ?? []) {
      if (member.publicKey === creatorPublicKey || !SIGNING.test(member.publicKey ?? '') || !(member.writer || member.administrator)) continue;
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
  const bound = binding => {
    if (!metered) return binding;
    const { fuel: _fuel, ...bounded } = binding;
    return bounded;
  };
  const bindings = Object.fromEntries(selectedBindings.filter(([topic]) => Object.hasOwn(reducers.topics, topic)).map(([topic, binding]) => [topic, bound(binding)]));
  const rewrite = {};
  const selectedNames = new Set(selectedBindings.map(([topic]) => topic));
  for (const [group, { config, seals }] of privateRegistries) {
    const retained = Object.fromEntries(Object.entries(config.topics).filter(([topic]) => selectedNames.has(topic) && !Object.hasOwn(reducers.topics, topic)).map(([topic, binding]) => [topic, bound(binding)]));
    if (!Object.keys(retained).length) continue;
    const { unmetered: privateUnmetered, verifierFuel: privateVerifierFuel, ...privateConfig } = config;
    rewrite[controlFamilyTopic('reducers', group)] = { ...privateConfig, topics: retained,
      ...(!metered && privateUnmetered?.length ? { unmetered: privateUnmetered } : {}),
      ...(!metered && privateVerifierFuel ? { verifierFuel: privateVerifierFuel } : {}) };
    if (seals) rewrite[controlFamilyTopic('seals', group)] = {
      reducers: Object.fromEntries(Object.entries(seals.reducers ?? {}).filter(([topic]) => Object.hasOwn(retained, topic))),
      paths: Object.fromEntries(Object.entries(seals.paths ?? {}).filter(([topic]) => Object.hasOwn(retained, topic))),
    };
  }
  const freshReducers = controls.$reducers;
  const { unmetered: sourceUnmetered, fuelPolicy: sourceFuelPolicy, verifierFuel: sourceVerifierFuel, ...sourceReducers } = reducers;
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
      ...(!metered && sourceVerifierFuel ? { verifierFuel: sourceVerifierFuel } : {}),
    },
  };
  signal?.throwIfAborted();
  const prepared = await source.fork({ origin: encodeLogGenesis({ ...fresh.genesis, initialTopics }), mode, topics: copiedTopics, rewrite, ...(label === undefined ? {} : { label }),
    // Copying readable state into this new page deliberately gives its creator
    // the new envelope keys. Source recipients keep only their original scopes.
    groupRecipients: Object.fromEntries(Object.keys(controls.$keys.groups).map(group => [group, [creatorPublicKey]])),
    resourceRoots: [...new Set(resourceRoots)].sort(),
    expectedStateRoot, casNodes: fresh.casNodes, ...(fresh.epoch0Key ? { epoch0Key: fresh.epoch0Key } : {}) });
  return { ...prepared, ...(sourceSeeds.length ? { sourceSeeds } : {}), ...(privatePublicationSeeds.length ? { privatePublicationSeeds } : {}) };
}

const MAX_FORK_UI_BYTES = 8 * 1024 * 1024;

// Match Chronolog branchDataRoots for selected application JSON. Opaque SQL
// cells still require forkResources; source repositories use the verified Git path.
function collectStateResourceRoots(value, roots) {
  const pending = [value], seen = new Set();
  const addHash = hash => { if (typeof hash === 'string' && HEX.test(hash)) roots.add(`cas:sha256-${hash}`); };
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(next)) roots.add(next);
    else if (next && typeof next === 'object' && !seen.has(next)) {
      seen.add(next);
      if (Array.isArray(next)) for (const child of next) pending.push(child);
      else {
        addHash(next.dbRoot);
        if (next.profile === 'authored-content-v1') addHash(next.id);
        if (next.profile === 'chronolog-blob-v2') addHash(next.hash);
        if (Array.isArray(next.casRoots)) for (const hash of next.casRoots) addHash(hash);
        for (const child of Object.values(next)) pending.push(child);
      }
    }
    if (roots.size > 8192) throw failure('PAGE_FORK_RESOURCE_TOO_LARGE', 'This fork supports at most 8192 attachment objects. Use a clean fork or migrate larger resources separately.');
  }
}

async function assertForkResourcesTransferable(source, roots, signal) {
  const { decodeEncBlobManifest } = await import('@chronolog/peer-session/kernel');
  if (typeof decodeEncBlobManifest !== 'function') throw failure('PAGE_FORK_CORE_UPGRADE_REQUIRED', 'Upgrade the Chronolog package before transferring private resources.');
  const get = typeof source.cas?.get === 'function' ? hash => source.cas.get(hash, 'any') : hash => source.extensions.call('cas.get', [hash, 'any']);
  const pending = roots.map(ref => ref.slice('cas:sha256-'.length)), seen = new Set();
  let bytes = 0;
  while (pending.length) {
    signal?.throwIfAborted();
    const hash = pending.pop();
    if (seen.has(hash)) continue;
    seen.add(hash);
    const node = await get(hash);
    if (!node) throw failure('PAGE_FORK_RESOURCES_MISSING', 'Fetch the selected attachment bytes before copying this page.');
    bytes += node.bytes.byteLength;
    if (bytes > MAX_FORK_UI_BYTES || seen.size > 8192) throw failure('PAGE_FORK_RESOURCE_TOO_LARGE', 'This fork supports at most 8 MiB / 8192 attachment objects. Use a clean fork or migrate larger resources separately.');
    let encrypted = false;
    try { decodeEncBlobManifest(node.bytes); encrypted = true; } catch {}
    if (encrypted) throw failure('PAGE_FORK_RESOURCE_REKEY_REQUIRED', 'This state copy contains private attachments sealed to the source device. Use a clean fork, keep the same workspace identity, or re-encrypt and rewrite those attachments for the new page.');
    pending.push(...(node.links ?? []));
  }
}

async function captureForkSources(session, topics, signal) {
  if (!topics.length) return [];
  if (topics.length > 32) throw failure('PAGE_FORK_SOURCE_TOO_LARGE', 'This fork supports at most 32 source repositories. Export and import additional repositories separately.');
  const { createSourceRepo } = await import('../contract/source.mjs');
  const seeds = [];
  let bytes = 0, count = 0;
  for (const topic of topics) {
    const repo = createSourceRepo(session, { topic }), refs = [], objects = [];
    let cursor, defaultBranch = 'main';
    do {
      signal?.throwIfAborted();
      const page = await repo.refs({ ...(cursor ? { cursor } : {}), limit: 256 });
      defaultBranch = page.defaultBranch;
      refs.push(...page.refs.map(({ name, sha }) => ({ name, sha })));
      if (refs.length > 256) throw failure('PAGE_FORK_SOURCE_TOO_LARGE', 'This fork supports at most 256 source refs. Export and import the larger Git repository separately.');
      cursor = page.cursor;
    } while (cursor);
    await repo.exportGit({ tips: refs.map(ref => ref.sha), write: async (type, sha, body) => {
      signal?.throwIfAborted();
      bytes += body.byteLength; count++;
      if (bytes > MAX_FORK_UI_BYTES || count > 8192) throw failure('PAGE_FORK_SOURCE_TOO_LARGE', 'This fork supports at most 8 MiB / 8192 source objects. Export and import the larger Git repository separately.');
      objects.push({ type, sha, bytes: body });
    } });
    seeds.push({ topic, defaultBranch, refs, objects });
  }
  return seeds;
}

/** Restore verified source history under destination content keys, preserving Git object identities. */
export async function initializePageForkSource(session, prepared) {
  const branch = validatePageFork(prepared);
  if (session.logId !== branch.logId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
  const { createSourceRepo, decodeGitTree } = await import('../contract/source.mjs');
  const { sha256Hex } = await import('./private-publication.mjs');
  const restored = [];
  for (const seed of branch.sourceSeeds ?? []) {
    const repo = createSourceRepo(session, { topic: seed.topic }), objects = new Map(seed.objects.map(object => [object.sha, object]));
    const load = (sha, type) => {
      const object = objects.get(sha);
      if (object?.type !== type) throw failure('PAGE_FORK_SOURCE_INVALID', 'The retained source package is incomplete.');
      return object.bytes;
    };
    const commits = seed.objects.filter(object => object.type === 'commit').map(object => ({ sha: object.sha, raw: object.bytes }));
    const tags = seed.objects.filter(object => object.type === 'tag').map(object => ({ sha: object.sha, raw: object.bytes }));
    for (const ref of seed.refs) {
      const identity = await sha256Hex(encodeRecord([branch.originHash, seed.topic, ref.name, ref.sha]));
      const result = await repo.importGit({ ref: ref.name, newSha: ref.sha, commits, tags, operationId: `fork-source-${identity}`,
        loadTree: async sha => decodeGitTree(load(sha, 'tree')), loadBlob: async sha => load(sha, 'blob') });
      if (result.outcome === 'conflict' || result.outcome === 'rejected') throw failure('PAGE_FORK_SOURCE_CONFLICT', 'The target source changed before this retained fork completed.');
    }
    const identity = await sha256Hex(encodeRecord([branch.originHash, seed.topic]));
    await repo.setDefaultBranch(seed.defaultBranch, { operationId: `fork-source-default-${identity}` });
    restored.push({ topic: seed.topic, refs: seed.refs.length, objects: seed.objects.length });
  }
  return restored;
}

async function captureForkPublications(source, groups, signal) {
  const { openPrivateRelease } = await import('./private-publication.mjs');
  const selected = [];
  let total = 0;
  for (const [group, state] of groups) for (const [branch, value] of Object.entries(state.branches)) {
    if (!value?.current) continue;
    const release = value.current;
    total += (release.files ?? []).reduce((sum, file) => sum + file.size, 0);
    if (!Number.isSafeInteger(total) || total < 0 || total > MAX_FORK_UI_BYTES || selected.length >= 32) throw failure('PAGE_FORK_PUBLICATION_TOO_LARGE', 'The private UI exceeds this fork handoff’s 8 MiB / 32 release limit. Use an agent workspace to rebuild and publish it.');
    signal?.throwIfAborted();
    const opened = await openPrivateRelease(source, release, { eagerBytes: MAX_FORK_UI_BYTES, signal });
    const files = [...opened.files].map(([path, file]) => ({ path, bytes: file.bytes, type: file.type }));
    if (opened.lazy.length || files.some(file => !(file.bytes instanceof Uint8Array))) throw failure('PAGE_FORK_PUBLICATION_TOO_LARGE', 'The private UI exceeds this fork handoff’s 8 MiB limit. Use an agent workspace to rebuild and publish it.');
    selected.push({ group, branch, defaultBranch: state.defaultBranch ?? 'main', entry: opened.entry,
      css: [...opened.css], params: opened.params, retainKey: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
      files });
  }
  return selected;
}

/** Re-encrypt the retained UI for the child; no ancestor content key is granted. */
export async function initializePageForkPublications(session, prepared) {
  const branch = validatePageFork(prepared);
  if (session.logId !== branch.logId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
  const { publishPrivateRelease, sha256Hex } = await import('./private-publication.mjs');
  const published = [], defaults = new Map();
  for (const seed of branch.privatePublicationSeeds ?? []) {
    const identity = await sha256Hex(encodeRecord([branch.originHash, seed.group, seed.branch]));
    published.push(await publishPrivateRelease(session, { ...seed, operationId: `fork-ui-${identity}` }));
    defaults.set(seed.group, seed.defaultBranch);
  }
  for (const [group, defaultBranch] of defaults) {
    const topic = controlFamilyTopic('publications', group), current = await session.topic(topic);
    if (current?.defaultBranch === defaultBranch || !current?.branches?.[defaultBranch]?.current) continue;
    const identity = await sha256Hex(encodeRecord([branch.originHash, group, defaultBranch]));
    const op = await session.submit({ operationId: `fork-ui-default-${identity}`, awaitMaterialized: true,
      updates: [{ topic, input: { action: 'setDefaultBranch', branch: defaultBranch } }] });
    const outcome = await op.materialized();
    if (outcome.outcome !== 'accepted') throw failure(outcome.rejectionCode ?? 'PAGE_FORK_PUBLICATION_REJECTED');
  }
  return published;
}

const rosterMember = (roster, publicKey) => (roster?.members ?? []).find(member => member.publicKey === publicKey) ?? null;
const STARTERS = ['clean', 'state', 'follow'];

/**
 * The one client page fork. `source` is the forking participant's session on the parent;
 * `target` is the destination's public identity, gathered by a transport (the browser popup
 * handoff or the CLI workspace): `{ publicKey, wrapKey, hostKey, accounts,
 * paranoidRequired?, subject? }`. One policy decides the branch:
 *
 * - `starter: 'state'` (default for `closed`): copy the current application state.
 * - `starter: 'clean'`: keep the source and reducer bindings, reset application state.
 * - `starter: 'follow'` (exactly `mode: 'open'`): copy state and admit later parent
 *   operations; deliver them with `followParent`, which re-checks parent membership.
 * - A closed copy is a private (encrypted) log; a following fork keeps the parent's mode.
 * - `keepParentWriters` needs `follow` and an administrator of the source.
 *
 * Returns the private prepared branch, or `transport.deliver(prepared)` when a transport is
 * given. Retain the prepared branch privately; it holds the child's epoch keys.
 */
export async function forkPage(source, target, { mode = 'closed', starter = mode === 'open' ? 'follow' : 'state', keepParentWriters = false,
  label, topics, resourceRoots, copyPrivatePublications, transport, signal } = {}) {
  if (!STARTERS.includes(starter) || (starter === 'follow') !== (mode === 'open')) throw failure('PAGE_BRANCH_POLICY_INVALID', 'Following the parent is exactly the open mode; choose starter state or clean for a closed copy.');
  if (!target || !SIGNING.test(target.publicKey ?? '') || !WRAP.test(target.wrapKey ?? '') || !SIGNING.test(target.hostKey ?? '')) throw failure('PAGE_FORK_IDENTITY_REQUIRED');
  const prepared = await createPageFork(source, {
    creatorPublicKey: target.publicKey, wrapKey: target.wrapKey, hostKey: target.hostKey, accounts: target.accounts ?? [], subject: target.subject ?? 'device',
    mode, keepParentWriters, ...(label === undefined ? {} : { label }), ...(topics === undefined ? {} : { topics }),
    ...(resourceRoots === undefined ? {} : { resourceRoots }),
    ...(copyPrivatePublications === undefined ? {} : { copyPrivatePublications }),
    ...(mode === 'closed' ? { privateLog: true } : {}),
    ...(starter === 'clean' ? { resetApplicationState: true } : {}),
    ...(target.paranoidRequired === true ? { paranoid: true } : {}), signal,
  });
  return transport ? transport.deliver(prepared) : prepared;
}

/**
 * Deliver later parent operations to a following (`open`) fork. Only operations whose
 * author is a writer or administrator in the parent's CURRENT membership are relayed: a
 * contributor the parent has since removed (or whose role expired) is dropped, even if the
 * fork copied them as a writer. The child's own admission and reducers still decide.
 */
export async function followParent(parent, child, { opIds, signal } = {}) {
  signal?.throwIfAborted();
  const [childInfo, parentInfo] = await Promise.all([child.branchInfo(), parent.branchInfo()]);
  if (childInfo.parentLogId !== parentInfo.logId || childInfo.mode !== 'open') throw failure('PAGE_BRANCH_NOT_FOLLOWING', 'The target is not a following fork of this page.');
  const view = await parent.readView();
  let roster;
  try { roster = await view.query('$admission', { kind: 'roster' }); } finally { await view.release(); }
  const now = Date.now();
  const current = new Set((roster?.members ?? []).filter(member => (member.writer || member.administrator) &&
    (member.expiresAtMs === undefined || member.expiresAtMs === null || Number(member.expiresAtMs) > now)).map(member => member.publicKey));
  const operations = await parent.exportBranchOperations(opIds === undefined ? {} : { opIds });
  const followed = [], dropped = [];
  for (const bytes of operations) {
    const { core, opId } = await verifySignedOperation(decodeSignedOperation(bytes));
    (current.has(bytesToHex(core.author)) ? followed : dropped).push({ bytes, opId: bytesToHex(opId), author: bytesToHex(core.author) });
  }
  signal?.throwIfAborted();
  if (followed.length) await child.followOperations(followed.map(entry => entry.bytes));
  return { followed: followed.map(({ opId }) => opId), dropped: dropped.map(({ opId, author }) => ({ opId, author })) };
}

/**
 * Merge selected source operations into `target` as one atomic history inclusion. Pass a
 * retained `selection` (from `previewPageMerge`) to reuse an exact earlier review instead of
 * a live `source`. `dryRun` simulates against the target's current policy and reducers and
 * writes nothing to the target.
 */
export async function mergePages(source, target, { opIds, dryRun = false, operationId, selection, signal } = {}) {
  signal?.throwIfAborted();
  if (!dryRun && (typeof operationId !== 'string' || !operationId)) throw failure('PAGE_MERGE_OPERATION_REQUIRED', 'A merge needs a stable operation identity.');
  const chosen = selection ?? await previewPageMerge(source, { opIds });
  const destination = await describePageBranches(target);
  if (!chosen.rows.length) return { dryRun, source: chosen.source, destination, operations: [], result: [] };
  if (dryRun) {
    const preview = await target.previewBranchMerge({ operations: chosen.operations }, operationId ? { operationId } : {});
    return { dryRun: true, source: chosen.source, destination, operations: chosen.rows, preview };
  }
  await target.mergeFacts({ casNodes: chosen.history.casNodes, publicOps: [], encryptedEnvelopes: [], retentions: [], evidence: [] });
  const result = await target.mergeBranch({ operations: chosen.operations, ...(opIds ? { opIds } : {}) }, { operationId });
  return { dryRun: false, source: chosen.source, destination, operations: chosen.rows, result };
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
  if (prepared.sourceSeeds !== undefined) {
    if (!Array.isArray(prepared.sourceSeeds) || prepared.sourceSeeds.length > 32) throw failure('PAGE_FORK_SOURCE_INVALID');
    let bytes = 0, count = 0;
    for (const seed of prepared.sourceSeeds) {
      if (!seed || typeof seed.topic !== 'string' || !isApplicationTopic(seed.topic) || typeof seed.defaultBranch !== 'string' ||
          !Array.isArray(seed.refs) || seed.refs.length > 256 || seed.refs.some(ref => typeof ref?.name !== 'string' || !/^[0-9a-f]{40}$/u.test(ref.sha ?? '')) ||
          !Array.isArray(seed.objects)) throw failure('PAGE_FORK_SOURCE_INVALID');
      for (const object of seed.objects) {
        if (!object || !['commit', 'tree', 'blob', 'tag'].includes(object.type) || !/^[0-9a-f]{40}$/u.test(object.sha ?? '') || !(object.bytes instanceof Uint8Array)) throw failure('PAGE_FORK_SOURCE_INVALID');
        bytes += object.bytes.byteLength; count++;
      }
      if (bytes > MAX_FORK_UI_BYTES || count > 8192) throw failure('PAGE_FORK_SOURCE_INVALID');
    }
  }
  if (prepared.privatePublicationSeeds !== undefined) {
    const seeds = prepared.privatePublicationSeeds;
    let bytes = 0;
    if (!Array.isArray(seeds) || seeds.length > 32) throw failure('PAGE_FORK_PUBLICATION_INVALID');
    const seen = new Set();
    for (const seed of seeds) {
      if (!seed || !Object.hasOwn(prepared.groupEpochKeys, seed.group) || typeof seed.branch !== 'string' || typeof seed.defaultBranch !== 'string' ||
          typeof seed.entry !== 'string' || !HEX.test(seed.retainKey ?? '') || !Array.isArray(seed.css) || seed.css.some(path => typeof path !== 'string') ||
          !seed.params || typeof seed.params !== 'object' || Array.isArray(seed.params) || !Array.isArray(seed.files) || !seed.files.length) throw failure('PAGE_FORK_PUBLICATION_INVALID');
      const key = `${seed.group}:${seed.branch}`;
      if (seen.has(key)) throw failure('PAGE_FORK_PUBLICATION_INVALID');
      seen.add(key);
      const paths = new Set();
      for (const file of seed.files) {
        if (!file || typeof file.path !== 'string' || paths.has(file.path) || !(file.bytes instanceof Uint8Array) || typeof file.type !== 'string') throw failure('PAGE_FORK_PUBLICATION_INVALID');
        paths.add(file.path); bytes += file.bytes.byteLength;
      }
      if (!paths.has(seed.entry) || seed.css.some(path => !paths.has(path)) || bytes > MAX_FORK_UI_BYTES) throw failure('PAGE_FORK_PUBLICATION_INVALID');
    }
  }
  return { ...prepared, genesis };
}

/** Canonical private transfer record. Encrypt it for a recipient before transmission. */
export function encodePageFork(prepared) {
  const { genesis: _genesis, ...record } = validatePageFork(prepared);
  try { return encodeRecord({ format: 'tendriller-private-page-fork/v1', ...record }); }
  catch (error) {
    if (error?.code === 'RECORD_BYTES_LIMIT') throw failure('PAGE_FORK_TRANSFER_TOO_LARGE', 'The selected state, source and UI exceed the 32 MiB private handoff limit. Use a smaller selection or export larger resources separately.');
    throw error;
  }
}

export function decodePageFork(bytes) {
  const { format, ...record } = decodeRecord(bytes);
  if (format !== 'tendriller-private-page-fork/v1') throw failure('PAGE_FORK_INVALID');
  return validatePageFork(record);
}

/** Retain/retry exactly one prepared branch when initializing its target host page. */
export async function initializePageFork({ store, peers, applicationId, prepared, publicOps = [], casNodes = [], wasmModule, sqliteWasmModule, sqliteWasmLoader, signal }) {
  signal?.throwIfAborted();
  if (!store || typeof store.get !== 'function' || typeof store.put !== 'function' || !HEX.test(applicationId ?? '')) {
    throw failure('PAGE_FORK_STORAGE_REQUIRED', 'Use the target page device store and its exact application id.');
  }
  const branch = validatePageFork(prepared);
  let deferredControlOps = [];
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
    const bootstrap = await forkBootstrap(branch.genesis, record.casNodes,
      initial.sort((a, b) => Number(b.defaultKey) - Number(a.defaultKey)), { wasmModule, sqliteWasmModule, sqliteWasmLoader });
    deferredControlOps = bootstrap.deferred;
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

/**
 * Split a control replica's `pendingDependencies` into the CAS hashes it needs (`cas/`,
 * `module/`, `sqlite/<hash>`) and what no CAS node can satisfy (`history/<opId>`: an op waiting
 * for history behind an adopted frontier; `excluded/<opId>`: a frontier op a newer checkpoint
 * excludes). An unknown kind or malformed entry fails closed.
 */
export function controlDependencies(pending) {
  const hashes = [], waiting = [];
  for (const dependency of pending) {
    const at = dependency.indexOf('/'), kind = dependency.slice(0, at), id = dependency.slice(at + 1);
    if (at > 0 && ['cas', 'module', 'sqlite'].includes(kind) && HEX.test(id)) hashes.push(id);
    else if (at > 0 && (kind === 'history' || kind === 'excluded') && HEX.test(id)) waiting.push({ kind, opId: id });
    else throw failure('PAGE_FORK_CONTROL_DEPENDENCY_UNKNOWN', `The control replica needs ${dependency}, which page initialization cannot provide.`);
  }
  return { hashes, waiting };
}

// Loading the execution package is deferred to the participant's initialization
// call; importing this SDK into a passive page does not instantiate an engine.
async function forkBootstrap(genesis, nodes, operations, { wasmModule, sqliteWasmModule, sqliteWasmLoader }) {
  const { ContentAddressedStore, MemoryBytesStore, MissingDependencyError, openBlindHostControl,
    createReplaySqliteDriver, collectReducerModuleImports, collectControlReferencedCasHashes } = await import('@chronolog/peer-session/kernel');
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
  // Fork initialization executes the destination's pinned control programs. Reuse
  // the owner's compiled modules; Node resolves the SDK's own SQLite artifact.
  const sqliteDriver = reducers.runtime?.builtins?.['chronolog:sqlite']
    ? await createReplaySqliteDriver(sqliteWasmModule ?? await sqliteWasmLoader?.())
    : undefined;
  const probe = await openBlindHostControl({ genesis, publicCasNodes: [...selected.values()],
    ...(wasmModule ? { wasmModule } : {}), ...(sqliteDriver ? { sqliteDriver } : {}) });
  const publicOps = [], deferred = [];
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
      const { hashes, waiting } = controlDependencies(pending);
      // An op waiting for history (or excluded by a newer checkpoint) cannot be completed from
      // CAS here; it is deferred to ordinary paged sync, which fetches the archived history.
      if (waiting.length) { deferred.push(...waiting); return false; }
      if (hashes.some(hash => stage.nodes.has(hash))) return false;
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
    return { casNodes: [...selected.values()], publicOps, deferred };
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
