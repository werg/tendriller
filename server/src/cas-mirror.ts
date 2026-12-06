/**
 * Edge CAS mirror and binary CBOR sync-v3 endpoint over Chronolog's WinterCG
 * `@chronolog/peer-session/mirror` handlers.
 *
 *   - GET/HEAD /_tendril/cas/sha256-<hash>        public control CAS, public-log mailbox CAS and
 *                                                 published files (owner review applies)
 *   - PUT /_tendril/cas/…, POST /_tendril/cas/batch  owner or `$publications` publishers only
 *   - GET/PUT /_tendril/derivations|audits/…      ML-DSA-65-verified attestations (writers may add)
 *   - GET/HEAD /_tendril/trees/sha256-<hash>/*    the served release's `treeRoot` as web content
 *                                                 (upstream `isServableTree`); other trees inert
 *   - POST /_tendril/sync/control                 sync-v3 public facts (`sync-store.ts`)
 *   - POST /_tendril/sync/mailbox                 sync-v3 blind mailbox envelopes (readers)
 *
 * Every mirror response is `private`, `nosniff`, and carries `Content-Security-Policy: sandbox`
 * so stored bytes can never run as same-origin page script.
 */
import {
  createCasMirrorHandler,
  createHttpSyncHandler,
  type CasMirrorStore,
  type MirrorAuditClaim,
  type MirrorDerivationClaim,
} from '@chronolog/peer-session/mirror';
import { allows, currentPrincipal, hasAgentScope, participantIdentity, type Principal } from './access';
import { controlError, CONTROL_CAS_LIMITS, freshControlAccess, isAnonymousPrincipal, isPageOrigin, withControlMutation } from './control/engine';
import { asBytes, blob } from './bytes';
import { canReadBranch, mayUploadPublicationContent, principalHasRole, principalKeys, publicationsBranches, servedReleasesByBranch, type ControlState } from './control/state';
import { lease } from './capacity';
import { readControlState } from './control/replay';
import { fileKey } from './files';
import { errorResponse, HttpError } from './http';
import { immutableObject } from './immutable-cache';
import { guessType } from './mime';
import { attachmentAvailable, attachmentRoot, getRetainedNode, hasRetainedNode, putRetainedNode } from './retained-cas';
import { createTendrilBlindSyncStore } from './sync-store';
import type { Tendril } from './tendril';

const MAX_ATTESTATIONS_PER_HASH = 32;
/**
 * Mirror CAS uploads land in the page's public control CAS, which the blind host replays with
 * every retained node in memory: so they share its absolute ceiling (`CONTROL_CAS_LIMITS.max*`),
 * and nodes no control state references are collected (archived) on the next control sync.
 * Site-sized content (tens of MB, thousands of files) is published through `peers/publication`,
 * whose bytes live in R2, not here.
 */
const MAX_MIRROR_CAS_NODES = CONTROL_CAS_LIMITS.maxNodes;
const MAX_MIRROR_CAS_TOTAL_BYTES = CONTROL_CAS_LIMITS.maxTotalBytes;
/** One sync-v3 request body (Chronolog's handler default): bounded so one call cannot monopolize the object. */
const MAX_SYNC_REQUEST_BYTES = 8 * 1024 * 1024;
export const CAS_MIRROR_ROUTE = /^(?:cas\/(?:attachments|batch|(?:sha256-)?[0-9a-f]{64})|(?:derivations|audits)\/(?:sha256-)?[0-9a-f]{64}|trees\/(?:sha256-)?[0-9a-f]{64}(?:\/.*)?|sync\/(?:control|mailbox))$/u;

const SAFE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': 'sandbox',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

/** Owner, or a principal holding a key that may upload release content (`mayUploadPublicationContent`). */
function principalCanPublish(t: Tendril, state: ControlState | null, principal: Principal): boolean {
  const current = currentPrincipal(t, principal);
  if (!current) return false;
  if (current.kind === 'page') {
    if (current.openPublic || !current.accountId) return false;
    if (current.accountId === t.db.get<string | null>('owner_account', null)) return true;
  } else if (!hasAgentScope(current, 'publication:write')) {
    return false;
  }
  if (state === null) return false;
  const keys = principalKeys(t, principal);
  return keys.some(key => mayUploadPublicationContent(state, key, t.now()));
}

/** Whether a published file may be read: the owner always; others only from a readable branch version that passed owner review. */
function publishedFileReadable(t: Tendril, state: ControlState | null, principal: Principal, hash: string): boolean {
  const current = currentPrincipal(t, principal);
  if (current?.kind === 'page' && current.role === 'owner') {
    return Boolean(t.db.one("SELECT 1 AS x FROM stored_files WHERE hash = ? AND status = 'ready'", hash));
  }
  const rows = t.db.all<{ branch: string }>(`SELECT DISTINCT v.branch FROM version_files f JOIN versions v ON v.version = f.version
    JOIN stored_files s ON s.hash = f.hash WHERE f.hash = ? AND v.risk_score < 5 AND s.status = 'ready'`, hash);
  return rows.some(row => canReadBranch(t, state, principal, row.branch || 'main').allowed);
}

/**
 * Whether CAS node `hash` reads the same for every viewer of an open-read page: a public control
 * node, or a published file of some branch everyone may read. A node only a restricted branch
 * names is answered per viewer, so it must never be cached as `public`.
 */
function casNodePublic(t: Tendril, state: ControlState | null, hash: string): boolean {
  if (t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)) return true;
  const branches = state ? publicationsBranches(state).branches : {};
  return t.db.all<{ branch: string }>(`SELECT DISTINCT v.branch FROM version_files f JOIN versions v ON v.version = f.version
    WHERE f.hash = ? AND v.risk_score < 5`, hash)
    .some(row => (branches[row.branch || 'main']?.policy?.read?.mode ?? 'all') === 'all');
}

function createTendrilMirrorStore(t: Tendril, state: ControlState | null, principal: Principal, attachment?: string): CasMirrorStore {
  const mailboxCas = state !== null && !state.genesis.privateLog && principalHasRole(t, state, principal, 'read');
  // Retained opaque nodes (a group's private release ciphertext, `retained-cas.ts`): readers only.
  const retainedReadable = state !== null && principalHasRole(t, state, principal, 'read');
  const lookup = async (hash: string): Promise<Uint8Array | null> => {
    const control = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM control_cas WHERE hash = ?', hash);
    if (control) return asBytes(control.bytes);
    if (retainedReadable) {
      const retained = await getRetainedNode(t, hash);
      if (retained) return retained;
    }
    if (mailboxCas) {
      const row = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM mailbox_cas WHERE hash = ?', hash);
      if (row) return asBytes(row.bytes);
    }
    if (t.env.FILES && publishedFileReadable(t, state, principal, hash)) {
      const resp = await immutableObject(t.env, fileKey(t, hash), { context: t.ctx });
      if (resp) return new Uint8Array(await resp.arrayBuffer());
    }
    return null;
  };
  return {
    async hasNode(hash) {
      if (t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)) return true;
      if (mailboxCas && t.db.one('SELECT 1 AS x FROM mailbox_cas WHERE hash = ?', hash)) return true;
      if (retainedReadable && hasRetainedNode(t, hash)) return true;
      return publishedFileReadable(t, state, principal, hash);
    },
    getNode: lookup,

    async putNode(hash, encodedNode) {
      // A node the retained sets reach goes to R2, never into the replayed control CAS.
      if (await putRetainedNode(t, state, hash, encodedNode, attachment)) return;
      if (attachment !== undefined) throw new HttpError(403, 'attachment_node_unreachable');
      if (t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)) return;
      const stats = t.db.one<{ n: number; total: number }>('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(bytes)), 0) AS total FROM control_cas');
      if ((stats?.n ?? 0) >= MAX_MIRROR_CAS_NODES || (stats?.total ?? 0) + encodedNode.byteLength > MAX_MIRROR_CAS_TOTAL_BYTES) {
        throw new Error('MIRROR_CAS_QUOTA_EXCEEDED');
      }
      t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', hash, blob(encodedNode));
    },

    // Derivation claims (build, publication, state, control, checkpoint) by drv hash.
    async listAttestations(drvHash) {
      return t.db.get<MirrorDerivationClaim[]>(`cas_drv:${drvHash}`, []);
    },
    async putAttestation(drvHash, attestation) {
      const key = `cas_drv:${drvHash}`;
      const existing = t.db.get<MirrorDerivationClaim[]>(key, []);
      if (existing.some(a => a.signer === attestation.signer && a.payload.outputRef === attestation.payload.outputRef && a.payload.runtime === attestation.payload.runtime)) return;
      t.db.set(key, [...existing, attestation].slice(-MAX_ATTESTATIONS_PER_HASH));
    },
    // Audit claims by the audited output's hash.
    async listAudits(outputHash) {
      return t.db.get<MirrorAuditClaim[]>(`cas_audit:${outputHash}`, []);
    },
    async putAudit(outputHash, audit) {
      const key = `cas_audit:${outputHash}`;
      const existing = t.db.get<MirrorAuditClaim[]>(key, []);
      if (existing.some(a => a.signer === audit.signer && a.payload.verdict === audit.payload.verdict && (a.payload.notes ?? '') === (audit.payload.notes ?? ''))) return;
      t.db.set(key, [...existing, audit].slice(-MAX_ATTESTATIONS_PER_HASH));
    },
  };
}

function hardened(response: Response, cacheControl: string): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SAFE_HEADERS)) headers.set(name, value);
  headers.set('Cache-Control', cacheControl);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Map of served branch `treeRoot` hashes readable by `principal` → whether that branch is public-read (`read.mode === 'all'`). */
function readableServedTreeHashes(t: Tendril, state: ControlState | null, principal: Principal): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (!state) return out;
  const { branches } = publicationsBranches(state);
  for (const [branch, { release }] of servedReleasesByBranch(state)) {
    if (!canReadBranch(t, state, principal, branch).allowed) continue;
    const treeRoot = (release as { treeRoot?: unknown }).treeRoot;
    const match = typeof treeRoot === 'string' ? /^cas:sha256-([0-9a-f]{64})$/.exec(treeRoot) : null;
    if (!match) continue;
    const branchPublic = (branches[branch]?.policy?.read?.mode ?? 'all') === 'all';
    const hash = match[1]!;
    out.set(hash, (out.get(hash) ?? false) || branchPublic);
  }
  return out;
}

/** Handle `/_tendril/{cas,derivations,audits,trees,sync}/*` inside a Tendril Durable Object. */
export async function handleCasMirror(t: Tendril, req: Request, sub: string, principal: Principal): Promise<Response> {
  const orig = new URL(req.url);
  const forwarded = new Request(new URL(`/${sub}${orig.search}`, orig.origin).toString(), {
    method: req.method,
    headers: req.headers,
    ...(req.method !== 'GET' && req.method !== 'HEAD' ? { body: req.body } : {}),
  });

  if (sub === 'sync/control' || sub === 'sync/mailbox') {
    // Same-origin page code only (the CBOR media type also forces a CORS preflight).
    if (principal.kind === 'page' && req.headers.has('Origin') && !await isPageOrigin(t, req.headers.get('Origin'))) {
      throw new HttpError(403, 'sync_origin_forbidden');
    }
    // One sync round in flight is one `sync` unit (capacity.ts): anonymous viewers share the
    // `public:<page>` pool, so they never take the participants' slots.
    const slot = await lease(t, principal, 'sync');
    if (!slot.ok) {
      const response = errorResponse(429, 'sync_busy', 'This page is busy syncing; retry shortly.');
      response.headers.set('Retry-After', String(slot.retryAfterSeconds));
      return hardened(response, 'private, no-store');
    }
    // Authorize against the same control state used by reconciliation.
    return withControlMutation(t, async () => {
      await freshControlAccess(t, principal);
      const current = await readControlState(t);
      if (!current) throw new HttpError(409, 'application_uninitialized');
      if (sub === 'sync/mailbox' && !principalHasRole(t, current, principal, 'read')) {
        throw new HttpError(403, 'participant_member_required', 'Only admitted readers can reconcile the mailbox');
      }
      const handler = createHttpSyncHandler({ store: createTendrilBlindSyncStore(t, current, principal), maxRequestBytes: MAX_SYNC_REQUEST_BYTES });
      return hardened(await handler(forwarded), 'private, no-store');
    }).catch(controlError).finally(slot.release);
  }

  const state = await readControlState(t);
  const attachment = orig.searchParams.get('attachment') ?? undefined;
  if (attachment !== undefined) {
    if (!/^[0-9a-f]{64}$/u.test(attachment) || !state?.genesis.privateLog ||
        (req.method !== 'HEAD' && principal.kind === 'page' && !allows(principal, 'page.write')) ||
        !principalHasRole(t, state, principal, req.method === 'HEAD' ? 'read' : 'write') ||
        !attachmentRoot(state, attachment)) return hardened(new Response(null, { status: 403 }), 'no-store');
    if (req.method === 'HEAD' && sub === 'cas/attachments') {
      return hardened(new Response(null, { status: attachmentAvailable(t, state, attachment) ? 200 : 404 }), 'no-store');
    }
    if (req.method !== 'POST' || sub !== 'cas/batch') return hardened(new Response(null, { status: 405 }), 'no-store');
  }
  const servedTrees = readableServedTreeHashes(t, state, principal);
  const handler = createCasMirrorHandler({
    store: createTendrilMirrorStore(t, state, principal, attachment),
    resolveMediaType: path => guessType(path),
    // Only a readable served `$publications` branch release tree renders as web content; others stay inert.
    isServableTree: treeHash => servedTrees.has(treeHash),
    authorizeWrite: (_r, kind) => kind === 'cas'
      ? attachment !== undefined || principalCanPublish(t, state, principal)
      // Build and audit attestations are self-verifying signed records.
      : allows(principal, 'page.write') && !isAnonymousPrincipal(t, principal),
  });
  const response = await handler(forwarded);
  const isPublicRead = Boolean(state && !state.genesis.privateLog && state.control.roster.openRead);
  if (sub.startsWith('trees/')) {
    const treeMatch = /^trees\/(?:sha256-)?([0-9a-f]{64})/.exec(sub);
    const treePublic = isPublicRead && Boolean(treeMatch && servedTrees.get(treeMatch[1]!));
    return hardened(response, response.headers.get('Cache-Control') === 'no-store' ? 'no-store' : (treePublic ? 'public, max-age=5, stale-while-revalidate=30' : 'private, no-cache'));
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return hardened(response, 'private, no-cache');
  // One node only (a subgraph answer depends on what this viewer may read).
  const node = /^cas\/sha256-([0-9a-f]{64})$/.exec(sub);
  const shared = isPublicRead && !new URL(req.url).search && node !== null && casNodePublic(t, state, node[1]!);
  return hardened(response, shared ? 'public, max-age=31536000, immutable' : 'private, max-age=31536000, immutable');
}
