/**
 * Edge CAS mirror and binary CBOR sync-v3 endpoint over Chronolog's WinterCG
 * `@chronolog/peer-session/mirror` handlers.
 *
 *   - GET/HEAD /_tendril/cas/sha256-<hash>        public control CAS, public-log mailbox CAS and
 *                                                 published files (owner review applies)
 *   - PUT /_tendril/cas/…, POST /_tendril/cas/batch  owner or `$publications` publishers only
 *   - GET/PUT /_tendril/derivations|audits/…      Ed25519-verified attestations (writers may add)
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
  type MirrorAuditAttestation,
  type MirrorBuildAttestation,
} from '@chronolog/peer-session/mirror';
import { allows, currentPrincipal, hasAgentScope, participantIdentity, type Principal } from './access';
import { authorityError, freshAuthorityAccess, isAnonymousPrincipal, isPageOrigin, withAuthorityMutation } from './authority';
import { asBytes, blob } from './bytes';
import { canPublish, principalHasRole, principalKeys, servedRelease, type ControlState } from './control-state';
import { admittedDevices, pageAllowance } from './participant-budget';
import { readControlState } from './control-replay';
import { fileKey } from './files';
import { errorResponse, HttpError } from './http';
import { immutableObject } from './immutable-cache';
import { guessType } from './mime';
import { createTendrilBlindSyncStore } from './sync-store';
import type { Tendril } from './tendril';

const MAX_ATTESTATIONS_PER_HASH = 32;
const MAX_MIRROR_CAS_NODES = 1024;
const MAX_MIRROR_CAS_TOTAL_BYTES = 8 * 1024 * 1024;
/** Mirror CAS uploads are bounded per request so one call cannot monopolize the object. */
const MAX_SYNC_REQUEST_BYTES = 4 * 1024 * 1024;
/**
 * Sync requests waiting on one page, in total and per principal budget: a guard against runaway
 * queues, not a throttle. Requests run one at a time inside `withAuthorityMutation`, so a queued
 * request costs only memory while it waits. Each session runs a control and a mailbox round at
 * once: a page holds `pending` plus `pendingPerParticipant` per participant online (at most
 * `maxPending`), and a principal budget `perPrincipal` plus `perDevice` per device of it admitted
 * as a reader (`participant-budget.ts`), so an unadmitted principal stays at 8.
 */
export const SYNC_LIMITS = Object.freeze({ pending: 64, pendingPerParticipant: 2, maxPending: 512, perPrincipal: 8, perDevice: 2 });
/** Seconds a refused sync round waits before retrying (`Retry-After`). */
export const SYNC_BUSY_RETRY_AFTER_SECONDS = 1;
const syncSlots = new WeakMap<Tendril, Map<string, number>>();

export const CAS_MIRROR_ROUTE = /^(?:cas\/(?:batch|(?:sha256-)?[0-9a-f]{64})|(?:derivations|audits)\/(?:sha256-)?[0-9a-f]{64}|trees\/(?:sha256-)?[0-9a-f]{64}(?:\/.*)?|sync\/(?:control|mailbox))$/u;

const SAFE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': 'sandbox',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

/** Owner, or a principal holding a `$publications` publisher/administrator key. */
function principalCanPublish(t: Tendril, state: ControlState | null, principal: Principal): boolean {
  const current = currentPrincipal(t, principal);
  if (!current) return false;
  if (current.kind === 'page') {
    if (current.openPublic || !current.accountId) return false;
    if (current.accountId === t.db.get<string | null>('owner_account', null)) return true;
  } else if (!hasAgentScope(current, 'publication:write')) {
    return false;
  }
  return state !== null && principalKeys(t, principal).some(key => canPublish(state, key));
}

/** Whether a published file may be read: the owner always; others only from a version that passed owner review. */
function publishedFileReadable(t: Tendril, principal: Principal, hash: string): boolean {
  const current = currentPrincipal(t, principal);
  if (current?.kind === 'page' && current.role === 'owner') {
    return Boolean(t.db.one("SELECT 1 AS x FROM stored_files WHERE hash = ? AND status = 'ready'", hash));
  }
  return Boolean(t.db.one(`SELECT 1 AS x FROM version_files f JOIN versions v ON v.version = f.version
    JOIN stored_files s ON s.hash = f.hash WHERE f.hash = ? AND v.risk_score < 5 AND s.status = 'ready' LIMIT 1`, hash));
}

function createTendrilMirrorStore(t: Tendril, state: ControlState | null, principal: Principal): CasMirrorStore {
  const mailboxCas = state !== null && !state.genesis.privateLog && principalHasRole(t, state, principal, 'read');
  const lookup = async (hash: string): Promise<Uint8Array | null> => {
    const control = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM control_cas WHERE hash = ?', hash);
    if (control) return asBytes(control.bytes);
    if (mailboxCas) {
      const row = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM mailbox_cas WHERE hash = ?', hash);
      if (row) return asBytes(row.bytes);
    }
    if (t.env.FILES && publishedFileReadable(t, principal, hash)) {
      const resp = await immutableObject(t.env, fileKey(t, hash), { context: t.ctx });
      if (resp) return new Uint8Array(await resp.arrayBuffer());
    }
    return null;
  };
  return {
    async hasNode(hash) {
      if (t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)) return true;
      if (mailboxCas && t.db.one('SELECT 1 AS x FROM mailbox_cas WHERE hash = ?', hash)) return true;
      return publishedFileReadable(t, principal, hash);
    },
    getNode: lookup,

    async putNode(hash, encodedNode) {
      if (t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', hash)) return;
      const stats = t.db.one<{ n: number; total: number }>('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(bytes)), 0) AS total FROM control_cas');
      if ((stats?.n ?? 0) >= MAX_MIRROR_CAS_NODES || (stats?.total ?? 0) + encodedNode.byteLength > MAX_MIRROR_CAS_TOTAL_BYTES) {
        throw new Error('MIRROR_CAS_QUOTA_EXCEEDED');
      }
      t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', hash, blob(encodedNode));
    },

    async listAttestations(drvHash) {
      return t.db.get<MirrorBuildAttestation[]>(`cas_drv:${drvHash}`, []);
    },
    async putAttestation(drvHash, attestation) {
      const key = `cas_drv:${drvHash}`;
      const existing = t.db.get<MirrorBuildAttestation[]>(key, []);
      if (existing.some(a => a.signer === attestation.signer && a.payload.outputRef === attestation.payload.outputRef && a.payload.runtime === attestation.payload.runtime)) return;
      t.db.set(key, [...existing, attestation].slice(-MAX_ATTESTATIONS_PER_HASH));
    },
    async listAudits(pkgHash) {
      return t.db.get<MirrorAuditAttestation[]>(`cas_audit:${pkgHash}`, []);
    },
    async putAudit(pkgHash, audit) {
      const key = `cas_audit:${pkgHash}`;
      const existing = t.db.get<MirrorAuditAttestation[]>(key, []);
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

/** The served release's `treeRoot` hash, if any. */
function servedTreeHash(state: ControlState | null): string | null {
  const release = state ? servedRelease(state) as ({ treeRoot?: unknown } | null) : null;
  const match = typeof release?.treeRoot === 'string' ? /^cas:sha256-([0-9a-f]{64})$/.exec(release.treeRoot) : null;
  return match ? match[1]! : null;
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
    // Anonymous viewers share a per-page budget. Reserve the regular sync slots for participants.
    const pid = participantIdentity(t, principal);
    const budget = pid.budget;
    const active = syncSlots.get(t) ?? new Map<string, number>();
    syncSlots.set(t, active);
    // Within the base allowance the slot is taken synchronously; past it, the page and principal
    // allowances that scale with participants online and admitted devices decide.
    const mine = active.get(budget) ?? 0;
    const publicBudget = `public:${t.tid}`;
    const publicPending = active.get(publicBudget) ?? 0;
    const pageCap = () => pageAllowance(t, SYNC_LIMITS.pending, SYNC_LIMITS.pendingPerParticipant, SYNC_LIMITS.maxPending);
    const deviceExtra = !pid.openPublic && mine >= SYNC_LIMITS.perPrincipal
      ? await admittedDevices(t, budget) * SYNC_LIMITS.perDevice : 0;
    const regularPending = [...active.values()].reduce((sum, n) => sum + n, 0) - (active.get(publicBudget) ?? 0);
    const busy = pid.openPublic ? publicPending >= SYNC_LIMITS.pending
      : (regularPending >= SYNC_LIMITS.pending && regularPending >= pageCap()) ||
        (active.get(budget) ?? 0) >= SYNC_LIMITS.perPrincipal + deviceExtra;
    if (busy) {
      const response = errorResponse(429, 'sync_busy', 'This page is busy syncing; retry shortly.');
      response.headers.set('Retry-After', String(SYNC_BUSY_RETRY_AFTER_SECONDS));
      return hardened(response, 'private, no-store');
    }
    active.set(budget, (active.get(budget) ?? 0) + 1);
    const release = () => { const n = (active.get(budget) ?? 1) - 1; if (n) active.set(budget, n); else active.delete(budget); };
    // Authorize against the same control state used by reconciliation.
    return withAuthorityMutation(t, async () => {
      await freshAuthorityAccess(t, principal);
      const current = await readControlState(t);
      if (!current) throw new HttpError(409, 'application_uninitialized');
      if (sub === 'sync/mailbox' && !principalHasRole(t, current, principal, 'read')) {
        throw new HttpError(403, 'participant_member_required', 'Only admitted readers can reconcile the mailbox');
      }
      const handler = createHttpSyncHandler({ store: createTendrilBlindSyncStore(t, current, principal), maxRequestBytes: MAX_SYNC_REQUEST_BYTES });
      return hardened(await handler(forwarded), 'private, no-store');
    }).catch(authorityError).finally(release);
  }

  const state = await readControlState(t);
  const servedTree = servedTreeHash(state);
  const handler = createCasMirrorHandler({
    store: createTendrilMirrorStore(t, state, principal),
    resolveMediaType: path => guessType(path),
    // Only the served `$publications` release tree renders as web content; others stay inert.
    isServableTree: treeHash => treeHash === servedTree,
    authorizeWrite: (_r, kind) => kind === 'cas'
      ? principalCanPublish(t, state, principal)
      // Build and audit attestations are self-verifying signed records.
      : allows(principal, 'page.write') && !isAnonymousPrincipal(t, principal),
  });
  const response = await handler(forwarded);
  const isPublicRead = Boolean(state && !state.genesis.privateLog && state.control.roster.openRead);
  if (sub.startsWith('trees/')) return hardened(response, response.headers.get('Cache-Control') === 'no-store' ? 'no-store' : (isPublicRead ? 'public, max-age=5, stale-while-revalidate=30' : 'private, no-cache'));
  return hardened(response, req.method !== 'GET' && req.method !== 'HEAD' ? 'private, no-cache' : (isPublicRead ? 'public, max-age=31536000, immutable' : 'private, max-age=31536000, immutable'));
}
