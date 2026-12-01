/**
 * Opaque content-addressed encrypted blob store for two-layer private publications:
 *
 *   - PUT /_tendril/blobs/<sha256-hex>        Owner or `$publications` publishers only.
 *                                             Verifies `sha256(body) === hash`, enforces page &
 *                                             account storage quotas, and stores verbatim in R2
 *                                             under `t/<tid>/blobs/<hash>` with zero content
 *                                             inspection or scanning.
 *   - GET/HEAD /_tendril/blobs/<sha256-hex>   Authenticated page readers only. Immutable private
 *                                             octet-stream with sandbox CSP & nosniff.
 *
 * Metadata is tracked in the Durable Object's existing `meta` key-value table (`pblob:<hash>`)
 * so no SQLite schema revision change is required.
 */
import { RESOURCE_LIMITS } from '../../contract/limits.mjs';
import { currentPrincipal, hasAgentScope, type Principal } from './access';
import { freshAuthorityAccess, withAuthorityMutation } from './authority';
import { cachedAccountEntitlements } from './billing/entitlements';
import { readControlState } from './control-replay';
import { mayUploadPublicationContent, principalHasRole, principalKeys, type ControlState } from './control-state';
import { HttpError, json, readBody } from './http';
import { sha256Hex } from './ids';
import { immutableObject } from './immutable-cache';
import type { Tendril } from './tendril';

export const PRIVATE_BLOB_ROUTE = /^blobs\/([0-9a-f]{64})$/u;
const MAX_PRIVATE_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_PRIVATE_BLOBS_PER_PAGE = 256;

const SAFE_BLOB_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'application/octet-stream',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': 'sandbox',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'private, max-age=31536000, immutable',
});

export function privateBlobKey(t: Tendril, hash: string): string {
  return `t/${t.tid}/blobs/${hash}`;
}

interface StoredPrivateBlobMeta {
  readonly size: number;
  readonly created_at: number;
}

function canWritePrivateBlob(t: Tendril, state: ControlState | null, principal: Principal): boolean {
  const current = currentPrincipal(t, principal);
  if (!current) return false;
  if (current.kind === 'page') {
    if (current.openPublic || !current.accountId) return false;
    if (current.accountId === t.db.get<string | null>('owner_account', null)) return true;
  } else if (!hasAgentScope(current, 'publication:write')) {
    return false;
  }
  if (state === null) return true; // Pre-genesis preparation by owner/granted publisher
  const keys = principalKeys(t, principal);
  return keys.some(key => mayUploadPublicationContent(state, key));
}

function canReadPrivateBlob(t: Tendril, state: ControlState | null, principal: Principal): boolean {
  const current = currentPrincipal(t, principal);
  if (!current) return false;
  if (current.kind === 'page' && current.openPublic) return false;
  if (current.kind === 'page' && current.role === 'owner') return true;
  if (state === null) return current.kind === 'agent';
  return principalHasRole(t, state, principal, 'read');
}

function listPrivateBlobs(t: Tendril): { readonly hash: string; readonly size: number; readonly created_at: number }[] {
  const rows = t.db.all<{ k: string; v: string }>(
    "SELECT k, v FROM meta WHERE k >= 'pblob:' AND k < 'pblob;'",
  );
  const out: { readonly hash: string; readonly size: number; readonly created_at: number }[] = [];
  for (const row of rows) {
    const hash = row.k.slice('pblob:'.length);
    if (!/^[0-9a-f]{64}$/u.test(hash)) continue;
    try {
      const parsed = JSON.parse(row.v) as StoredPrivateBlobMeta;
      if (typeof parsed?.size === 'number' && typeof parsed?.created_at === 'number') {
        out.push({ hash, size: parsed.size, created_at: parsed.created_at });
      }
    } catch { /* ignore malformed entry */ }
  }
  return out;
}

export async function handlePrivateBlob(
  t: Tendril,
  req: Request,
  hash: string,
  principal: Principal,
): Promise<Response> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    await freshAuthorityAccess(t, principal);
    const state = await readControlState(t);
    if (!canReadPrivateBlob(t, state, principal)) {
      throw new HttpError(403, 'participant_member_required', 'Only admitted page readers may fetch encrypted blobs.');
    }
    const meta = t.db.get<StoredPrivateBlobMeta | null>(`pblob:${hash}`, null);
    if (!meta || !t.env.FILES) {
      throw new HttpError(404, 'blob_not_found', 'Encrypted blob not found.');
    }
    const resp = await immutableObject(t.env, privateBlobKey(t, hash), { context: t.ctx });
    if (!resp) throw new HttpError(404, 'blob_not_found', 'Encrypted blob not found.');
    const headers = new Headers(SAFE_BLOB_HEADERS);
    headers.set('Content-Length', String(meta.size));
    headers.set('ETag', `"${hash}"`);
    if (req.headers.get('If-None-Match') === `"${hash}"`) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(req.method === 'HEAD' ? null : resp.body, { status: 200, headers });
  }

  if (req.method === 'PUT') {
    return withAuthorityMutation(t, async () => {
      await freshAuthorityAccess(t, principal);
      const state = await readControlState(t);
      if (!canWritePrivateBlob(t, state, principal)) {
        throw new HttpError(403, 'publisher_required', 'Only page owners and publishers may store encrypted blobs.');
      }
      if (!t.env.FILES) throw new HttpError(503, 'storage_unavailable', 'Blob storage is unavailable.');
      const existing = t.db.get<StoredPrivateBlobMeta | null>(`pblob:${hash}`, null);
      if (existing) {
        return json({ ok: true, hash, size: existing.size, existing: true });
      }
      // Bounded as it arrives, with or without a Content-Length (a chunked body never buffers past the limit).
      const body = await readBody(req, MAX_PRIVATE_BLOB_BYTES).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 413) throw new HttpError(413, 'blob_too_large', 'Encrypted blob exceeds 8 MiB limit.');
        throw error;
      });
      if (body.byteLength === 0 || body.byteLength > MAX_PRIVATE_BLOB_BYTES) {
        throw new HttpError(body.byteLength === 0 ? 400 : 413, body.byteLength === 0 ? 'blob_empty' : 'blob_too_large');
      }
      if ((await sha256Hex(body)) !== hash) {
        throw new HttpError(400, 'blob_hash_mismatch', 'Encrypted blob SHA-256 does not match path hash.');
      }
      const owner = t.db.get<string | null>('owner_account', null);
      const pageLimit = (owner
        ? (await cachedAccountEntitlements(t.env, owner).catch(() => null))?.quotas.pageStorageBytes
        : undefined) ?? RESOURCE_LIMITS.page_bytes;

      // Enforce per-page blob count and total byte budget (LRU evicting oldest encrypted blobs if needed).
      const all = listPrivateBlobs(t).sort((a, b) => a.created_at - b.created_at);
      let used = all.reduce((sum, item) => sum + item.size, 0);
      const evicted: { readonly hash: string; readonly size: number }[] = [];
      while (all.length > 0 && (all.length >= MAX_PRIVATE_BLOBS_PER_PAGE || used + body.byteLength > pageLimit)) {
        const oldest = all.shift()!;
        used -= oldest.size;
        evicted.push(oldest);
      }
      if (used + body.byteLength > pageLimit) {
        throw new HttpError(413, 'page_storage_exceeded', 'Encrypted blob exceeds page storage quota.');
      }
      await t.reserveGlobalBytes(body.byteLength);
      try {
        await t.env.FILES.put(privateBlobKey(t, hash), body, {
          httpMetadata: { contentType: 'application/octet-stream' },
        });
      } catch (err) {
        await t.releaseGlobalBytes(body.byteLength).catch(() => {});
        throw err;
      }
      const now = Date.now();
      t.transaction(() => {
        for (const item of evicted) t.db.del(`pblob:${item.hash}`);
        t.db.set(`pblob:${hash}`, { size: body.byteLength, created_at: now } satisfies StoredPrivateBlobMeta);
      });
      for (const item of evicted) {
        await t.env.FILES.delete(privateBlobKey(t, item.hash)).catch(() => {});
        await t.releaseGlobalBytes(item.size).catch(() => {});
      }
      return json({ ok: true, hash, size: body.byteLength, existing: false });
    });
  }

  throw new HttpError(405, 'method_not_allowed');
}
