/**
 * Chronolog v2 signed code publications.
 *
 * A publication is a normal signed public-control operation targeting `$publications`
 * (`chronolog/publications` standard reducer), accompanied by any referenced asset
 * bytes not already stored in R2. The blind host replays the candidate op through
 * `TopicKernel({ blindHostMode: true })` so publisher/admin rights, revision guards,
 * and late-revocation reconciliation obey the exact same CRDT semantics as every replica.
 */
import { setVersionTreeRoot } from './release-tree';
import { sha256Hex } from './ids';
import { authorityRecordBytes } from '../../contract/authority.mjs';
import { assertFilePath } from '../../contract/index.mjs';
import { RESOURCE_LIMITS } from '../../contract/limits.mjs';
import { requireAgentScope, type Principal } from './access';
import { authorityAccount, authorityError, freshAuthorityAccess, reconcileHostEffects, withAuthorityMutation } from './authority';
import {
  activeLogId, canReadBranch, finalizedPublications, hasFinalizingPolicy, principalKeys, publicationsBranches, readStoredGenesisBytes,
  servedRelease, verifyPublicControlOp, type ControlRelease, type ControlState,
} from './control-state';
import { readControlState, withControlCandidate } from './control-replay';
import type { HostAppConfig } from '../../contract/authority.mjs';
import { notifyDiscoveryWatchers } from './discovery';
import { createVersion, storeContent, type VersionFile } from './files';
import { cachedAccountEntitlements } from './billing/entitlements';
import { HttpError } from './http';
import type { Tendril } from './tendril';

/**
 * Asset bytes one publish or stage request may carry (base64 in JSON, so the request is buffered;
 * this keeps one request well inside an isolate). A larger site stages its assets over several
 * requests (`stage`), each bounded by this, and the publish then names already-stored content.
 * The site total is bounded by `RESOURCE_LIMITS.page_bytes` and the account's storage.
 */
export const PUBLICATION_REQUEST_CONTENT_BYTES = 8 * 1024 * 1024;
const CONTENT_LIMIT = PUBLICATION_REQUEST_CONTENT_BYTES;
const MAX_PUBLICATION_FILES = RESOURCE_LIMITS.files_per_publication;
const ASSET_UPLOAD_CONCURRENCY = 4;

async function storeSuppliedAssets(
  t: Tendril,
  principal: Principal,
  supplied: Map<string, Uint8Array>,
  required: Map<string, { path: string; hash: string; size: number; type: string }>,
): Promise<void> {
  await freshAuthorityAccess(t, principal);
  if (supplied.size === 0) return;
  const owner = t.db.get<string | null>('owner_account', null);
  const pageLimit = owner
    ? (await cachedAccountEntitlements(t.env, owner).catch(() => null))?.quotas.pageStorageBytes
    : undefined;
  const entries = [...supplied.entries()];
  for (let i = 0; i < entries.length; i += ASSET_UPLOAD_CONCURRENCY) {
    const batch = entries.slice(i, i + ASSET_UPLOAD_CONCURRENCY);
    await Promise.all(batch.map(([hash, bytes]) =>
      storeContent(t, bytes.slice().buffer, required.get(hash)!.type, { pageLimit }),
    ));
  }
  await freshAuthorityAccess(t, principal);
}

/** Authorization refusals of the `$publications` reducer (and the admission layer before it). */
const PUBLICATION_AUTH_CODES = new Set(['publisher_required', 'admin_required', 'branch_write_forbidden', 'publisher_distrusted', 'writer_required', 'author_blocked']);

/** The caller's error for a release the `$publications` reducer refused, under the reducer's own code. */
function publicationRejected(code: string | null): HttpError {
  return PUBLICATION_AUTH_CODES.has(code ?? '')
    ? new HttpError(403, code!, 'The author may not publish this branch')
    : new HttpError(409, 'peer_publication_rejected', `The $publications reducer rejected this release${code ? ` (${code})` : ''}`);
}

/**
 * Whether the host may serve release `opId` of `branch`: always under an open schedule (served
 * provisionally); under a finalizing schedule once the admitted `$publications` names it.
 */
function releaseAdmitted(state: ControlState, branch: string, opId: string): boolean {
  if (!hasFinalizingPolicy(state)) return true;
  const fin = finalizedPublications(state);
  const entry = fin?.branches?.[branch] ?? (branch === publicationsBranches(state).defaultBranch ? fin : undefined);
  return Boolean(entry && (entry.current?.opId === opId || (entry.history ?? []).some(h => h.opId === opId)));
}

export interface PeerPublicationReceipt {
  readonly opId: string;
  readonly branch?: string;
  readonly revision: number;
  readonly version: number;
  readonly release: ControlRelease;
  readonly finalized: boolean;
  /**
   * Whether the page serves this release now. Under a finalizing `$admission` schedule a release
   * is served once history closes over it (the frontier signer's checkpoint); until then `false`.
   */
  readonly served?: boolean;
}

function record(value: unknown, fields: readonly string[]): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new HttpError(400, 'peer_publication_invalid', 'Unexpected publication fields');
  }
  return value as Record<string, any>;
}

function assetBytes(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length > Math.ceil(CONTENT_LIMIT / 3) * 4) {
    throw new HttpError(413, 'peer_publication_too_large');
  }
  let binary: string;
  try { binary = atob(value); } catch { throw new HttpError(400, 'peer_publication_bytes_invalid'); }
  if (btoa(binary) !== value) throw new HttpError(400, 'peer_publication_bytes_invalid', 'Expected canonical base64 bytes');
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function exchangePeerPublication(
  t: Tendril,
  principal: Principal,
  action: 'read' | 'publish' | 'stage',
  input: unknown,
): Promise<unknown> {
  // A receipt read observes committed state only, so it need not wait behind
  // an in-flight publication that is still uploading assets.
  const run = action === 'read' ? <T>(work: () => Promise<T>) => work() : <T>(work: () => Promise<T>) => withAuthorityMutation(t, work);
  return run(async () => {
    await freshAuthorityAccess(t, principal);
    const genesisBytes = readStoredGenesisBytes(t);
    const state = genesisBytes ? await readControlState(t) : null;
    const config = t.db.get<HostAppConfig | null>('application_configuration', null);
    if (!genesisBytes && !config) {
      throw new HttpError(409, 'application_uninitialized', 'Prepare or initialize Chronolog v2 genesis before publishing.');
    }

    if (action === 'read') {
      const query = record(input, ['id', 'branch']);
      if (query.id !== undefined && (typeof query.id !== 'string' || !/^[0-9a-f]{64}$/.test(query.id))) {
        throw new HttpError(400, 'peer_publication_id_invalid');
      }
      if (query.branch !== undefined && (typeof query.branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(query.branch))) {
        throw new HttpError(400, 'peer_publication_branch_invalid');
      }
      if (query.id !== undefined) {
        const receipt = t.db.get<PeerPublicationReceipt | null>(`pub_receipt:${query.id}`, null);
        if (receipt && state) {
          const receiptBranch = receipt.branch ?? publicationsBranches(state).defaultBranch;
          const access = canReadBranch(t, state, principal, receiptBranch);
          if (!access.allowed) {
            throw new HttpError(access.hidden ? 404 : 403, access.hidden ? 'not_found' : 'branch_forbidden');
          }
        }
        return receipt && state ? { ...structuredClone(receipt), served: releaseAdmitted(state, receipt.branch ?? publicationsBranches(state).defaultBranch, receipt.opId) } : structuredClone(receipt);
      }
      if (!state) {
        return structuredClone(t.db.get<PeerPublicationReceipt | null>('bootstrap_pub_receipt', null));
      }
      const { defaultBranch } = publicationsBranches(state);
      const targetBranch = (query.branch as string | undefined) ?? defaultBranch;
      const access = canReadBranch(t, state, principal, targetBranch);
      if (!access.allowed) {
        throw new HttpError(access.hidden ? 404 : 403, access.hidden ? 'not_found' : 'branch_forbidden');
      }
      const effective = servedRelease(state, targetBranch);
      if (!effective) return targetBranch === defaultBranch ? structuredClone(t.db.get<PeerPublicationReceipt | null>('bootstrap_pub_receipt', null)) : null;
      const version = t.db.get<number | null>(`pub_version:${effective.opId}`, null) ?? 0;
      const fin = finalizedPublications(state);
      const finOpId = fin?.branches?.[targetBranch]?.current?.opId ?? (targetBranch === defaultBranch ? fin?.current?.opId : undefined);
      const receipt: PeerPublicationReceipt = {
        opId: effective.opId,
        branch: targetBranch,
        revision: effective.revision,
        version,
        release: effective,
        finalized: hasFinalizingPolicy(state) && finOpId === effective.opId,
      };
      return structuredClone(receipt);
    }

    authorityAccount(t, principal, !genesisBytes || !state);
    if (principal.kind === 'page' && principal.openPublic === true) throw new HttpError(403, 'forbidden');
    if (principal.kind === 'agent') requireAgentScope(principal, 'publication:write');

    const value = record(input, ['op', 'assets']);
    const staging = action === 'stage';
    const rawOp = authorityRecordBytes(value.op, 512 * 1024);
    const logId = activeLogId(t);
    const parsed = await verifyPublicControlOp(rawOp, logId);
    if (principal.kind === 'page' && principal.role !== 'owner' && !principalKeys(t, principal).includes(parsed.author)) {
      throw new HttpError(403, 'publisher_required', 'Participants may only publish operations signed by their own admitted key');
    }
    const pubUpdate = parsed.kernelInput.core.updates.find(u => u.topic === '$publications');
    if (!pubUpdate || !pubUpdate.input || typeof pubUpdate.input !== 'object' || Array.isArray(pubUpdate.input)) {
      throw new HttpError(400, 'peer_publication_invalid', 'Publication operation must update $publications');
    }

    // Idempotent retry of an already-stored publication op.
    const existingReceipt = t.db.get<PeerPublicationReceipt | null>(`pub_receipt:${parsed.opId}`, null);
    if (existingReceipt) return structuredClone(existingReceipt);

    const payload = pubUpdate.input as { action?: unknown; branch?: unknown; entry?: unknown; files?: unknown; treeRoot?: unknown };
    if (payload.action !== 'publish' || typeof payload.entry !== 'string' || !Array.isArray(payload.files) || !payload.files.length || payload.files.length > MAX_PUBLICATION_FILES) {
      throw new HttpError(400, 'peer_publication_invalid', 'Invalid $publications payload');
    }
    if (payload.branch !== undefined && (typeof payload.branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(payload.branch))) {
      throw new HttpError(400, 'peer_publication_invalid', 'Invalid $publications branch name');
    }
    const targetBranch = typeof payload.branch === 'string'
      ? payload.branch
      : (state ? publicationsBranches(state).defaultBranch : 'main');

    const files = new Map<string, VersionFile>();
    const required = new Map<string, { path: string; hash: string; size: number; type: string }>();
    try {
      assertFilePath(payload.entry);
      for (const rawFile of payload.files as Array<Record<string, unknown>>) {
        if (!rawFile || typeof rawFile !== 'object' || typeof rawFile.path !== 'string' ||
          typeof rawFile.hash !== 'string' || !/^[0-9a-f]{64}$/.test(rawFile.hash) ||
          typeof rawFile.size !== 'number' || !Number.isSafeInteger(rawFile.size) || rawFile.size < 0 ||
          typeof rawFile.type !== 'string') {
          throw new Error('Invalid publication file entry');
        }
        assertFilePath(rawFile.path);
        if (rawFile.size > RESOURCE_LIMITS.file_bytes) throw new HttpError(413, 'peer_publication_file_too_large');
        const entry = { path: rawFile.path, hash: rawFile.hash, size: rawFile.size, type: rawFile.type };
        files.set(entry.path, entry);
        const dup = required.get(entry.hash);
        if (dup && dup.size !== entry.size) throw new Error('Conflicting file size for content hash');
        required.set(entry.hash, entry);
      }
      const entryFile = files.get(payload.entry);
      if (!entryFile || !/\.html?$/i.test(entryFile.path) || !/^text\/html(?:;|$)/i.test(entryFile.type)) {
        throw new Error('The publication entry must be an authored HTML file');
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'peer_publication_invalid', error instanceof Error ? error.message : 'Invalid page entry');
    }

    if (!Array.isArray(value.assets) || value.assets.length > files.size) {
      throw new HttpError(400, 'peer_publication_assets_invalid');
    }
    let total = 0;
    const supplied = new Map<string, Uint8Array>();
    for (const inputAsset of value.assets) {
      const asset = record(inputAsset, ['hash', 'bytes']);
      if (typeof asset.hash !== 'string' || !required.has(asset.hash) || supplied.has(asset.hash)) {
        throw new HttpError(400, 'peer_publication_assets_invalid', 'Only unique referenced code content may reach the host');
      }
      const bytes = assetBytes(asset.bytes);
      total += bytes.byteLength;
      if (total > CONTENT_LIMIT) throw new HttpError(413, 'peer_publication_too_large');
      // One definition (contract/publication.mjs): a file's hash is the SHA-256 of its bytes, the
      // key it is stored and served under and what every reader verifies.
      if (bytes.byteLength !== required.get(asset.hash)!.size || (await sha256Hex(bytes)) !== asset.hash) {
        throw new HttpError(400, 'peer_publication_assets_invalid', 'Asset content hash or size mismatch');
      }
      supplied.set(asset.hash, bytes);
    }
    const storedReady = (hash: string, size: number) => {
      const stored = t.db.one<{ size: number; status: string }>('SELECT size,status FROM stored_files WHERE hash=?', hash);
      return stored?.status === 'ready' && stored.size === size;
    };
    // Staging: one page of a large release's assets, stored ahead of its publish. Only content the
    // signed release references reaches the host, and only for an author who may publish it.
    if (staging) {
      // The `$publications` reducer is the one judge of who may publish a branch: stage only for
      // an op it would accept now (judged, not committed).
      if (genesisBytes && state) {
        const outcome = await withControlCandidate(t, genesisBytes, { publicOps: [parsed], publicCas: [], checkpoints: [] }, () => false,
          ({ outcomes }) => outcomes.get(parsed.opId) ?? null);
        if (outcome?.outcome !== 'accepted') throw publicationRejected(outcome?.rejectionCode ?? null);
      } else if (!config?.publisherKeys?.includes(parsed.author)) {
        throw new HttpError(403, 'publisher_required', 'Author is not in prepared publisherKeys');
      }
      await storeSuppliedAssets(t, principal, supplied, required);
      return { staged: supplied.size, missing: [...required].filter(([hash, file]) => !storedReady(hash, file.size)).map(([hash]) => hash) };
    }
    for (const [hash, file] of required) {
      if (storedReady(hash, file.size)) continue;
      if (!supplied.has(hash)) {
        throw new HttpError(409, 'peer_publication_content_missing', 'A code publication requires every referenced asset');
      }
    }

    // Pre-genesis bootstrap publication (browser-first flow): authorize against prepared `publisherKeys`,
    // store immutable R2 assets, and serve v1 so the owner's browser can initialize Chronolog v2 genesis.
    if (!genesisBytes || !state) {
      if (!config?.publisherKeys?.includes(parsed.author)) {
        throw new HttpError(403, 'publisher_required', 'Author is not in prepared publisherKeys');
      }
      // Every release names its treeRoot (the publications reducer refuses one without): the
      // browser that creates genesis signs this one on-log with it.
      if (typeof payload.treeRoot !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(payload.treeRoot)) {
        throw new HttpError(400, 'publication_tree_root_required', 'A publication names its files\' chronolog-tree/v1 treeRoot');
      }
      await storeSuppliedAssets(t, principal, supplied, required);
      const release: ControlRelease = {
        revision: 0,
        opId: parsed.opId,
        author: parsed.author,
        timestampMs: Number(parsed.authorTimestampMs),
        entry: payload.entry,
        files: [...files.values()],
        // The signed chronolog-tree/v1 of the files: the browser that creates genesis republishes
        // the release with it, so peers can address and retain its files (publication-blobs.mjs).
        treeRoot: payload.treeRoot,
      };
      let receipt: PeerPublicationReceipt | null = null;
      await createVersion(t, files, null, parsed.author, {
        entry: payload.entry,
        beforeCommit: () => freshAuthorityAccess(t, principal),
        commit(version) {
          t.db.set(`pub_version:${parsed.opId}`, version);
          setVersionTreeRoot(t, version, payload.treeRoot as string);
          receipt = { opId: parsed.opId, revision: 0, version, release, finalized: false, served: true };
          t.db.set(`pub_receipt:${parsed.opId}`, receipt);
          t.db.set('bootstrap_pub_receipt', receipt);
          notifyDiscoveryWatchers(t, 'c');
        },
      });
      if (receipt === null) throw new HttpError(500, 'peer_publication_receipt_missing');
      return structuredClone(receipt);
    }

    // Judge the candidate publication op before writing assets or versions.
    const candidate = { publicOps: [parsed], publicCas: [], checkpoints: [] };
    const entry = payload.entry;
    return withControlCandidate(t, genesisBytes, candidate, () => false, async ({ state: nextState, outcomes, commit }) => {
      const nextPub = publicationsBranches(nextState);
      const branchEntry = nextPub.branches[targetBranch];
      const accepted = Boolean(branchEntry && (branchEntry.current?.opId === parsed.opId || branchEntry.history.some(h => h.opId === parsed.opId)));
      if (!accepted) throw publicationRejected(outcomes.get(parsed.opId)?.rejectionCode ?? null);

      // Store all referenced assets in R2 before creating the DO version.
      await storeSuppliedAssets(t, principal, supplied, required);

      const release: ControlRelease = branchEntry!.current?.opId === parsed.opId
        ? branchEntry!.current
        : {
            revision: branchEntry!.revision,
            branch: targetBranch,
            opId: parsed.opId,
            author: parsed.author,
            timestampMs: Number(parsed.authorTimestampMs),
            entry,
            files: [...files.values()],
          };

      let receipt: PeerPublicationReceipt | null = null;
      await createVersion(t, files, null, parsed.author, {
        entry,
        branch: targetBranch,
        beforeCommit: () => freshAuthorityAccess(t, principal),
        commit(version) {
          t.db.run('INSERT OR IGNORE INTO control_ops(op_id, author, author_ts, raw) VALUES(?, ?, ?, ?)',
            parsed.opId, parsed.author, Number(parsed.authorTimestampMs), rawOp.slice().buffer);
          t.db.set('publications_managed', true);
          t.db.set(`pub_version:${parsed.opId}`, version);
          const finTopic = finalizedPublications(nextState);
          const finOpId = finTopic?.branches?.[targetBranch]?.current?.opId ?? (targetBranch === nextPub.defaultBranch ? finTopic?.current?.opId : undefined);
          const finalized = hasFinalizingPolicy(nextState) && finOpId === parsed.opId;
          receipt = { opId: parsed.opId, branch: targetBranch, revision: release.revision, version, release, finalized,
            served: releaseAdmitted(nextState, targetBranch, parsed.opId) };
          t.db.set(`pub_receipt:${parsed.opId}`, receipt);
          // Under a finalizing `$admission` schedule `current` stays on the last finalized
          // release until this one is finalized.
          reconcileHostEffects(t, nextState);
          notifyDiscoveryWatchers(t, 'c');
          commit();
        },
      });
      if (receipt === null) throw new HttpError(500, 'peer_publication_receipt_missing');
      return structuredClone(receipt);
    });
  }).catch(authorityError);
}
