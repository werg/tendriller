import { sharedContentSource } from './shared-content';
import {
  contentOfLog,
  createLogAuthorityCache,
  guestLimitsOf,
  opensWrites,
  deriveLogPrincipal,
  LOG_SERVICE_METHODS,
  openLogServiceHost,
  type LogPrincipalIdentity,
  type LogServiceHost,
  type LogServiceMethod,
} from '@chronolog/peer-session/log-service';
import type { BytesStore } from '@chronolog/peer-session/kernel';
import type { Env } from './env';
import { logServiceOriginRule } from './urls';
import { HttpError, withHeaders } from './http';
import { transact, createPureR2LogStore, createReadOnlyR2LogStore, notaryLogBytes, type R2TransactStats } from './log-r2-store';
import { cachedAccountEntitlements, type AccountEntitlements } from './billing/entitlements';
import { PLANS } from './billing/plans';
import { MB } from './limits';
import { runQuotaCheck } from './page-lifecycle';
export { createPureR2LogStore } from './log-r2-store';
// The Chronolog log types the host's own modules use (log-anchors.ts), from this adapter only
export type { DomainLogGenesis, SettlementPolicy } from '@chronolog/peer-session/log-service';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

const encoder = new TextEncoder();
const identities = new Map<string, LogPrincipalIdentity>();
// Isolate-scoped cache of immutable `(logId, authorityRoot)` register + Datalog evaluation snapshots.
const authorityCache = createLogAuthorityCache(64);
/**
 * The page's service key: it signs the host's sign-in (join) attestations, which a page log trusts
 * (`trustedIssuers`), and anchor statements only for a log whose settlement names it (a page that
 * opted in to host finality, log-anchors.ts). It signs no receipts. Derived from the operator secret
 * per page, so it survives a host copy's deletion.
 */
export function serviceIdentityForPage(env: Env, pageId: string): LogPrincipalIdentity {
  const hostname = new URL(env.PUBLIC_BASE).hostname;
  const secret =
    env.NOTARY_SECRET ||
    env.HOST_ATTESTATION_KEY ||
    (/^(?:localhost|127\.0\.0\.1|[\w.-]+\.localhost)$/u.test(hostname) ? 'tendriller-dev-notary' : '');
  if (!secret) throw new HttpError(503, 'notary_unconfigured');
  const info = 'tendriller/notary/v1:' + pageId;
  const seed = hmac(sha256, encoder.encode(secret), encoder.encode(info));
  const key = btoa(String.fromCharCode(...sha256(seed)));
  let id = identities.get(key);
  if (!id) id = deriveLogPrincipal(seed, info);
  seed.fill(0);
  identities.delete(key);
  if (identities.size === 256) identities.delete(identities.keys().next().value!);
  identities.set(key, id);
  return id;
}

// Chronolog validates signatures and freshness. A successful signed read must also consume
// its nonce across the otherwise independent LogService instances on this isolate.
const readNonces = new Map<string, number>();
type Proof = { signer?: Uint8Array; principal?: Uint8Array; issuedAtMs: number; nonce: string };
/** The proof a signed read carries, if it is one. */
function readProof(method: string, args: readonly unknown[]): Proof | undefined {
  const last = args.at(-1) as { reader?: Proof; authProof?: Proof } | undefined;
  return method === 'boot'
    ? last?.authProof
    : ['listLockboxes', 'lockboxPresence', 'fetchLockbox'].includes(method)
      ? (args[1] as Proof)
      : method === 'authorizeSignalWatch'
        ? (args[0] as Proof)
        : ['pullAfter', 'newsSince', 'compareCopies', 'entriesNamed'].includes(method)
          ? last?.reader
          : undefined;
}
function rememberSignedRead(method: string, args: unknown[], tid: string, clock: () => number) {
  const now = clock();
  if (method === 'relaySignalFrame' && args[1] instanceof Uint8Array) {
    // A frame a signal socket relays (the object's host call) authenticates itself; the same bytes again inside its freshness are a replay
    rememberNonce(tid + ':SIGNAL_FRAME:' + btoa(String.fromCharCode(...sha256(args[1]))), now, now + 300_000, 'SIGNAL_REQUEST');
    return;
  }
  // Chronolog 0.4 reuses fresh read proofs across pulls and lockbox reads (READS[action] === true);
  // only single-use signal watch authorizations consume their nonce on the stateless Worker.
  if (method !== 'authorizeSignalWatch') return;
  const proof = readProof(method, args);
  if (!proof) return;
  const domain = 'SIGNAL_REQUEST';
  const key =
    tid +
    ':' +
    domain +
    ':' +
    encodeLogWire([
      typeof args[0] === 'string' ? args[0] : (args[0] as { logId: string }).logId,
      proof.principal ?? proof.signer,
      proof.nonce,
    ]);
  rememberNonce(btoa(String.fromCharCode(...sha256(encoder.encode(key)))), now, proof.issuedAtMs + 300_000, domain);
}
function rememberNonce(digest: string, now: number, until: number, domain: string) {
  if ((readNonces.get(digest) ?? -Infinity) >= now) throw Error(domain + '_REPLAYED');
  if (readNonces.size >= 8192) for (const [k, kept] of readNonces) if (kept < now) readNonces.delete(k);
  if (readNonces.size >= 8192) throw Error(domain + '_NONCE_CAPACITY');
  readNonces.set(digest, until);
}

type Service = LogServiceHost['service'];
type SubmitResult = Awaited<ReturnType<Service['submitEntries']>>[number];
type Upload = Parameters<Service['putContent']>[0];

// Chronolog counts guest facts from the log itself (log-guest-quota.ts: every replica and the
// service refuse one past a limit as `quota`), but a guest's content uploads only in the service's
// RAM, which here lasts one call. The page's object counts those (never the mutable log manifest,
// so intermediate putContent batches never rewrite or contend on `manifest`).
async function guestUploadMeter(env: Env, tid: string, service: Service, id: string, now: number) {
  const regs = await service.authorityRegisters(id);
  if (!opensWrites(regs)) return null;
  const genesis = await service.heldGenesis(id),
    limits = guestLimitsOf(regs, ROOT);
  const bucket = Math.floor(now / limits.windowMs);
  return async (author: Uint8Array, credential: Upload['body']['credential'] | null | undefined, signature: Uint8Array) => {
    const hex = principalOfSubject(deviceSubjectOf(Array.from(author, (b) => b.toString(16).padStart(2, '0')).join('')));
    // A joined device uploads as itself; a key that has not joined, as a guest of its grants
    if (isJoined(regs, hex)) return;
    const standing = guestContentStanding(genesis, regs, hex, credential ?? null, now);
    if (!standing) return;
    const subjects: [string, number][] = [
      ['log', limits.perDomain],
      ['key:' + hex, limits.perKey],
    ];
    if (standing.account !== null) subjects.push(['account:' + standing.account, limits.perAccount]);
    // The page's object counts it (log-service.ts `countGuestUpload`): one at a time, so parallel
    // uploads cannot share a count, and by the signed request's id, so a retried transaction
    // counts it once. Only a guest's upload reaches the object; a member's never wakes it.
    const uploadId = (await sha256Hex(signature)).slice(0, 32);
    const res = await room(env, tid, 'guest-upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tendril-id': tid },
      body: JSON.stringify({ logId: id, uploadId, bucket, windowMs: limits.windowMs, subjects }),
    });
    if (!res.ok) throw Error(`GUEST_METER_UNAVAILABLE: ${res.status}`);
    const counted = await res.json<{ ok: boolean; subject?: string }>();
    if (counted.ok) return;
    const k = counted.subject ?? 'log';
    return {
      ok: false,
      code: 'INGRESS_RATE_LIMITED',
      principalHex: k === 'log' ? 'guests' : k,
      bucket: BigInt(bucket),
      expiredTuples: 0,
    };
  };
}

// Chronolog resolves a submit waiter inside its batch, before the queued store flush has
// necessarily finished. Drain the queue and verify the receipt index before committing R2.
async function finishSubmits(
  service: Service,
  store: BytesStore,
  logId: string,
  domain: string,
  results: readonly (SubmitResult & { readonly id?: string; readonly copy?: string; readonly entry?: { readonly domain?: string; readonly id?: string; readonly copy?: string; readonly factId?: string } })[],
) {
  await service.heldGenesis(logId);
  for (const r of results) {
    const copy = r.ok ? (r.entry?.copy ?? r.copy ?? r.id ?? r.entry?.id ?? r.entry?.factId) : undefined;
    if (copy && !(await store.get(`log/${logId}/d/${encodeURIComponent(r.entry?.domain ?? domain)}/f/${copy}`)))
      throw Error('NOTARY_RECEIPT_NOT_STORED');
  }
}

type PublicParentRef = { readonly tid: string; readonly logId: string };
type AuthorityChange = Parameters<NonNullable<Service['authorityListener']>>[1];
type HostOptions = Omit<Parameters<typeof openLogServiceHost>[0], 'store' | 'identity' | 'autoVote'> & {
  pageRpc?: boolean;
  /** A write reached a log this host signs votes for (log-anchors.ts): its duty is due. */
  onAnchorDue?: (genesis: DomainLogGenesis) => void;
  onR2Stats?: (stats: R2TransactStats) => void;
  /** Plan-aware byte cap enforced atomically on R2 log commits (`null` = unlimited). */
  maxLogBytes?: number | null;
  /** Whether the host refuses an account a sign-in the log has not seen yet. */
  noSignIn?: (account: string) => boolean;
  /** Awaited once a call that changed a log's authority is committed, before it answers. */
  onAuthority?: (logId: string, change: AuthorityChange) => Promise<void>;
  /** Public ancestor logs on this host whose immutable `cas/pub/` content this forked log reads through. */
  publicParents?: readonly PublicParentRef[];
};
/** Calls signed by whoever writes: the host judges their account, as it does a signed read's. */
const SIGNED_WRITES = new Set(['submitEntries', 'submitTogether', 'selfAdmit', 'putContent', 'publishCheckpoint', 'storeLockboxes']);
/** Calls that add entries to a log, after which a host that votes for the log owes a vote. */
const WRITES = new Set(['openLog', 'submitEntries', 'submitTogether', 'selfAdmit', 'giveCopy', 'restoreLog']);
/** `callFromHome`: a call through the owner's Home (`handleOwnerLogProxy`), the one way a held Home keyring still acts. */
export type PageLogHost = LogServiceHost & { callFromHome(method: LogServiceMethod, args: readonly unknown[]): Promise<unknown> };
export function openStatelessLogHost(env: Env, tid: string, opts: HostOptions = {}): PageLogHost {
  const identity = serviceIdentityForPage(env, tid);
  // Each call runs on a service built for its transaction, which ends with the call: no timer of
  // its own outlives it, so voting runs on the page object's alarm (log-anchors.ts)
  // `pageRpc` is this host's own; Chronolog refuses an option it does not know (OPTION_UNKNOWN)
  const { onAnchorDue, onR2Stats, maxLogBytes, pageRpc: _pageRpc, publicParents, noSignIn, onAuthority, ...serviceOpts } = opts;
  // Every page's service reads through to the host's one copy of its admitted OS images and kit
  // content (shared-content.ts), plus any public ancestor page's immutable public CAS for same-host
  // forks (zero-copy lineage read-through).
  const baseShared = sharedContentSource(env, Date.now, tid);
  const content = [
    baseShared,
    ...(publicParents ?? []).map(parent => contentOfLog({
      logId: parent.logId,
      store: createReadOnlyR2LogStore(env, parent.tid),
    })),
  ];
  const origins = serviceOpts.origins ?? logServiceOriginRule(env);
  const open = (store: BytesStore, suspendedAccount = opts.suspendedAccount) =>
    openLogServiceHost({ ...serviceOpts, origins, ...(suspendedAccount ? { suspendedAccount } : {}), identity, store, autoVote: false, content, authorityCache });
  const front = open(createPureR2LogStore(env, tid));
  const listeners = front.service;
  const run = async (method: keyof typeof front.service, args: unknown[], fromHome = false): Promise<unknown> => {
    let wrote = null as DomainLogGenesis | null;
    let changed: [string, AuthorityChange][] = [];
    const { value, notify } = await transact(env, tid, async ({ store }) => {
      wrote = null; changed = [];
      // Accounts an administrator removed, by the same copy of the log the call is judged by
      let removal: ReturnType<typeof removalOf> | null = null;
      const service = open(store, (logId, account) => removal?.refused(account) === true || opts.suspendedAccount?.(logId, account) === true).service;
      const notify: (() => void)[] = [];
      service.authorityListener = (...a) => {
        changed.push(a);
        notify.push(() => listeners.authorityListener?.(...a));
      };
      service.signalListener = (logId, signal) => {
        notify.push(() => listeners.signalListener?.(logId, signal));
      };
      const first = args[0] as { genesis?: { logId?: string }; logId?: string } | string | null;
      const id = typeof first === 'string' ? first : (first?.logId ?? first?.genesis?.logId);
      // Warm page state alongside the log's core header leaves in one parallel R2 wave on cold isolates.
      let state: PageState | null = null;
      if (opts.pageRpc) {
        if (id && store.getMany) {
          const [rawState] = await store.getMany([pageStateKey, `log/${id}/meta`, `log/${id}/auth`, `log/${id}/ingress`]);
          state = rawState ? JSON.parse(new TextDecoder().decode(rawState)) : null;
        } else {
          state = await readState(store);
        }
      }
      if (opts.pageRpc && restores.has(method)) {
        if (!id || state?.deleted === id || (state?.logId ?? state?.lost) !== id)
          throw new Error(
            'RESTORE_REFUSED: ' +
              (state?.lost ? 'this page lost another log' : 'this page has another log or deleted this log'),
          );
      } else if (opts.pageRpc && !['info', 'hasCasNode'].includes(method) && !(SHARED_CONTENT_METHODS.has(method as LogServiceMethod) && first === null) && (!id || state?.logId !== id))
        throw new Error(id && state?.deleted === id ? 'LOG_GONE: this log was deleted' : 'LOG_NOT_FOUND');
      const proof = readProof(method, args), reader = proof?.principal ?? proof?.signer ?? null;
      if (id && (proof || SIGNED_WRITES.has(method))) removal = removalOf(await service.authorityRegisters(id), method, args, reader, noSignIn);
      const held = [...(state?.held ?? []), ...(state?.heldHome && !fromHome ? [state.heldHome] : [])];
      if (id && held.length) {
        const refused = refuseHeldDevice(held, await service.authorityRegisters(id), method, args);
        if (refused) return { ...refused, notify };
      }
      // A device gets a private domain's checkpoint with its `boot`, and signs for its lockboxes
      if (method === 'getLatestCheckpoint' && (await service.authorityRegisters(id!)).began.get(String(args[1]))?.privacy.content !== 'public') throw Error('LOG_READ_UNAUTHORIZED: a private domain is read with a signed request');
      if (method === 'fetchLockbox' && !proof) throw Error('LOCKBOX_FETCH_UNAUTHORIZED: a lockbox is asked for with a signed request');
      const apply = async (given: readonly unknown[]) => Reflect.apply(service[method] as (...a: unknown[]) => unknown, service, given);
      const invoke = () => (removal ? removal.admit(apply) : apply(args));
      let value: unknown;
      const meter = id && (method === 'putContent' || (method === 'submitEntries' && (args[1] as { content?: unknown } | undefined)?.content !== undefined))
        ? await guestUploadMeter(env, tid, service, id, opts.now?.() ?? Date.now()) : null;
      if (meter && method === 'putContent') {
        const req = args[0] as Upload;
        value = await invoke(); // validate request, including credentials, before accounting
        if (req.body.roots.length || req.body.nodes.length)
          if (await meter(req.signer, req.body.credential, req.signature)) throw Error('CONTENT_RATE_LIMITED:INGRESS_RATE_LIMITED');
      } else if (id && method === 'submitEntries') {
        const input = args[1] as Parameters<Service['submitEntries']>[1];
        if (input.items.length > 256) throw Error('SUBMIT_BATCH_TOO_LARGE: at most 256 entries');
        value = await invoke();
        if (meter && input.content !== undefined) {
          if (input.content.body.roots.length || input.content.body.nodes.length) {
            if (await meter(input.content.signer, input.content.body.credential, input.content.signature)) throw Error('CONTENT_RATE_LIMITED:INGRESS_RATE_LIMITED');
          }
        }
        await finishSubmits(service, store, id, input.domain, value as never);
      } else {
        value = await invoke();
      }
      if (id && WRITES.has(method) && onAnchorDue) wrote = await service.heldGenesis(id).catch(() => null);
      if (state && opts.pageRpc) {
        if (method === 'deleteLog') await writeState(store, { logId: null, deleted: id });
        if (method === 'giveCopy' && (args[2] as { body?: { end?: string } } | undefined)?.body?.end === 'log') await writeState(store, { logId: id!, ...(state.held ? { held: state.held } : {}), ...(state.heldHome ? { heldHome: state.heldHome } : {}) });
        if (changed.length > 0 || (method === 'selfAdmit' && (value as { ok?: boolean }).ok) || (method === 'submitEntries' && (args[1] as { domain?: string })?.domain === 'authority'))
          await writeState(store, { ...state, authority: crypto.randomUUID() });
      }
      return { value, notify };
    }, { ...(onR2Stats ? { onStats: onR2Stats } : {}), ...(maxLogBytes !== undefined ? { maxBytes: maxLogBytes } : {}) });
    rememberSignedRead(method, args, tid, opts.now ?? Date.now);
    for (const send of notify) send();
    for (const [logId, change] of changed) await onAuthority?.(logId, change);
    if (wrote) onAnchorDue?.(wrote);
    return value;
  };
  const service = new Proxy(front.service, {
    get(target, k) {
      const v = Reflect.get(target, k, target);
      if (typeof v !== 'function') return v;
      if (['info', 'issueJoinAttestation', 'canReadLabel'].includes(String(k))) return v.bind(target);
      return (...args: unknown[]) => run(k as keyof typeof target, args);
    },
  });
  const call = (m: LogServiceMethod, args: readonly unknown[]) => {
    if (!LOG_SERVICE_METHODS.includes(m)) throw new Error('LOG_METHOD_UNKNOWN');
    return Reflect.apply(service[m], service, args);
  };
  return Object.assign(
    front,
    Object.fromEntries(LOG_SERVICE_METHODS.map((m) => [m, (...args: unknown[]) => call(m, args)])),
    { service, call, callFromHome: (method: LogServiceMethod, args: readonly unknown[]) => run(method as keyof typeof front.service, [...args], true) },
  );
}

import { createLogServiceHandler, encodeLogValue, encodeLogWire, type DomainLogGenesis, type RelayedSignal } from '@chronolog/peer-session/log-service';
import { bytesToHex } from '../../contract/codec.ts';
import { anchorDutyAfterWrite } from './log-anchors';
import { ROOT } from '../../contract/topic-readers';
import { type AuthorityRegisters, type Level, cachedGenesis, decodeAnyEntry, deviceSubjectOf, guestContentStanding, isJoined, memberAccountIds, openReads, openRolesOf, openWrites, accountOfDevice, orgGroupGrantsOf, participantStatements, principalOfSubject, registersParanoid } from './log-authority';
import { refuseHeldDevice } from './held-devices';
import { removalOf } from './removed-accounts';
import { ENDED_MEMBERS, endedFor, orgMemberStatements, type Standing } from './groups/org-members';
import { CENTRAL_KEYRING_SCOPE } from './central-access';
import { MAY_USE } from './assistant-access';
import { TtlCache } from './isolate-cache';
import { json } from './http';
import type { PageRoute } from './urls';
import type { CacheContext } from './immutable-cache';
import { LOG_SERVICE_READ_ONLY, logServiceCapabilities } from './log-service';
import { invalidateLogBoot, readLogAnswer, readLogPull } from './log-edge';
import { admitPageTraffic } from './traffic-budget';
import { requireWritesOpen } from './service-state';
import { sha256Hex } from './ids';

interface PageState {
  logId: string | null;
  lost?: string;
  deleted?: string;
  authority?: string;
  /** Device keys their person ended (`holdNotaryDevices`): their calls are refused until the log has removed them. */
  held?: readonly string[];
  /** The Home keyring those devices may know: only Home itself still acts with it, until it renewed it. */
  heldHome?: string;
}
const pageStateKey = 'tendriller/page';
const readState = async (s: BytesStore): Promise<PageState | null> => {
  const data = await s.get(pageStateKey);
  return data ? JSON.parse(new TextDecoder().decode(data)) : null;
};
const writeState = (s: BytesStore, state: PageState) => s.put(pageStateKey, encoder.encode(JSON.stringify(state)));
export const notaryPageState = (env: Env, tid: string) => readState(createPureR2LogStore(env, tid));
/** Most device keys a page holds at once. */
export const HELD_DEVICES_MAX = 32;
/** Refuse these devices' calls, and those made with the Home keyring `home` elsewhere than in Home, from now on; `waits` says which of those held earlier still wait for the log. */
export async function holdNotaryDevices(env: Env, tid: string, keys: readonly string[], home: string | null, waits: (key: string) => boolean): Promise<void> {
  await transact(env, tid, async ({ store }) => {
    const state = await readState(store);
    if (state) await writeState(store, { ...state, held: [...new Set([...(state.held ?? []).filter(waits), ...keys])].slice(-HELD_DEVICES_MAX), ...(home ? { heldHome: home } : {}) });
    return { value: null, notify: [] };
  });
}
export const setNotaryPageState = (env: Env, tid: string, state: PageState) =>
  writeState(createPureR2LogStore(env, tid), state);

interface PageIndex {
  log_id: string | null;
  open_readers: number;
  owner_account: string | null;
  log_bytes: number;
  account_reserved: number | null;
  page_url: string | null;
  parent_id: string | null;
  signal_listeners_until: number | null;
}
const pageIndex = new TtlCache<PageIndex | null>(10_000, 0);
const keyedLinks = new TtlCache<boolean>(10_000);
export const invalidateNotaryPage = (tid: string) => pageIndex.delete(tid);

const pageRows = new TtlCache<boolean>(10_000, 10_000, 4096);
/**
 * Whether no page of this id exists: it was deleted, or never was. An archived, held or suspended
 * page exists. A read that fails throws: it says nothing about the page.
 */
export async function pageGone(env: Env, tid: string): Promise<boolean> {
  return !(await pageRows.get(tid, async () => (await env.ACCOUNTS.prepare('SELECT 1 FROM tendrils WHERE id=?').bind(tid).first()) !== null, env.ACCOUNTS));
}
/**
 * The log is gone for good: a device that hears this stops asking (Chronolog `LOG_GONE`). A log the
 * host lost, which a device may restore, is `LOG_NOT_FOUND` instead.
 */
export const logGone = (what: 'page' | 'log' = 'page') => json({ error: `LOG_GONE: this ${what} was deleted` }, 410);

async function loadPageIndex(env: Env, tid: string): Promise<PageIndex | null> {
  return pageIndex.get(
    tid,
    () =>
      env.ACCOUNTS.prepare(
        `SELECT t.log_id,t.open_readers,t.signal_listeners_until,t.owner_account,t.log_bytes,
          a.reserved AS account_reserved,
          json_extract(t.summary_json,'$.page_url') AS page_url,
          json_extract(t.summary_json,'$.parent_id') AS parent_id
        FROM tendrils t LEFT JOIN accounts a ON a.id=t.owner_account
        WHERE t.id=? AND t.state='active' AND t.held=0 AND (t.owner_account IS NULL OR a.id IS NOT NULL AND a.suspended_at IS NULL AND a.deleting_at IS NULL)`,
      )
        .bind(tid)
        .first<PageIndex>(),
    env.ACCOUNTS,
  );
}

/** The bytes the page's log may hold: its plan's limit for a page, and no more than its account has left. `null`: no limit. */
function logByteCap(ent: AccountEntitlements | null, index: Pick<PageIndex, 'account_reserved' | 'log_bytes'> | null): number | null {
  if (ent?.unlimitedHost) return null;
  const pageLimit = ent?.quotas.pageStorageBytes ?? PLANS.free.quotas.pageStorageBytes;
  if (!ent || ent.quotas.storageBytes === null || !index) return pageLimit;
  const others = Math.max(0, (index.account_reserved ?? 0) - (index.log_bytes ?? 0));
  return Math.min(pageLimit, Math.max(0, ent.quotas.storageBytes - others));
}
export const pageLogByteCap = async (env: Env, tid: string, ent: AccountEntitlements | null): Promise<number | null> => logByteCap(ent, await loadPageIndex(env, tid));

/**
 * Tell the accounts what the page's log holds after a write, in whole MiB: an ordinary small write
 * costs no D1 write, and growth counts towards the account's storage. Never fails the write.
 */
export async function syncLogBytes(env: Env, tid: string): Promise<void> {
  try {
    const [index, actual] = await Promise.all([loadPageIndex(env, tid), notaryLogBytes(env, tid)]);
    const bucket = Math.floor(actual / MB) * MB, before = index?.log_bytes ?? 0;
    if (!index || bucket === before) return;
    const note = () => env.ACCOUNTS.prepare('UPDATE tendrils SET log_bytes = ? WHERE id = ? AND log_bytes != ?').bind(bucket, tid, bucket).run();
    try { await note(); }
    catch (err) {
      if (!String(err).includes('account_full') || !index.owner_account || bucket <= before) throw err;
      const freed = await runQuotaCheck(env, index.owner_account, { needBytes: bucket - before });
      if (freed.deleted.length === 0) return;
      await note();
    }
    invalidateNotaryPage(tid);
  } catch (err) { console.error('log size not noted', tid, err); }
}

/** Resolve up to 4 active public (`open_readers = 1`) ancestor logs for zero-copy public CAS read-through. */
export async function resolvePublicParents(env: Env, tid: string, firstParentId: string | null): Promise<PublicParentRef[]> {
  const out: PublicParentRef[] = [];
  const seen = new Set<string>([tid]);
  let cur = firstParentId;
  while (cur && out.length < 4 && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(cur) && !seen.has(cur)) {
    seen.add(cur);
    const parent = await loadPageIndex(env, cur);
    if (!parent || !parent.open_readers || !parent.log_id) break;
    out.push({ tid: cur, logId: parent.log_id });
    cur = parent.parent_id;
  }
  return out;
}
/**
 * The page log's authority version as the Worker last committed it (D1 `authority_mark`; '' before
 * any change). The router sends it with each relay call to the page's object, which reloads its copy
 * of the log's head when it differs, so a removed member is refused on its next call.
 */
export async function relayAuthorityMark(env: Env, tid: string): Promise<string> {
  return (await relayPage(env, tid)) ?? '';
}
/** The same read for the router: null when no page of this id exists, so its object is not woken. */
export async function relayPage(env: Env, tid: string): Promise<string | null> {
  const row = await env.ACCOUNTS.prepare(`SELECT ${RELAY_MARK} FROM tendrils WHERE id=?1`).bind(tid, Date.now()).first<RelayMark>();
  return row && relayMark(row);
}
interface RelayMark { authority_mark: string | null; ended: string | null }
/** The mark, and the accounts whose membership of an organization ended with nothing left on the page (org-members.ts). */
const RELAY_MARK = `authority_mark,(SELECT group_concat(account_id,' ') FROM (${ENDED_MEMBERS}) WHERE holds=0 AND held>0) AS ended`;
/** One line for the page's object (`noteAuthorityMark`): the mark, then those accounts. */
const relayMark = (row: RelayMark) => `${row.authority_mark ?? ''}${row.ended ? ` ${row.ended}` : ''}`;
export async function setSignalLease(env: Env, tid: string, until: number) {
  await env.ACCOUNTS.prepare('UPDATE tendrils SET signal_listeners_until=? WHERE id=?').bind(until, tid).run();
  invalidateNotaryPage(tid);
}
function room(env: Env, tid: string, path: string, init: RequestInit) {
  return env.TENDRIL.get(env.TENDRIL.idFromName(tid)).fetch(`https://tendril.internal/log/${path}`, init);
}
export async function notaryAccounts(env: Env, tid: string) {
  const { results } = await env.ACCOUNTS.prepare(
    `SELECT 'agent:'||g.agent_id AS id,NULL AS held,NULL AS holds FROM agent_grants g JOIN agents a ON a.id=g.agent_id WHERE g.page_id=?1 AND a.revoked_at IS NULL
    UNION ALL SELECT 'mcp:'||c.grant_id,NULL,NULL FROM mcp_connections c JOIN integration_oauth_grants g ON g.id=c.grant_id JOIN tendrils t ON t.id=c.page_id WHERE c.page_id=?1 AND g.revoked_at IS NULL AND g.expires_at>?2 AND ${MAY_USE}
    UNION ALL SELECT * FROM (${ENDED_MEMBERS})`,
  )
    .bind(tid, Date.now())
    .all<{ id: string; held: Level | null; holds: Level | null }>();
  const allowed = new Set(results.filter((r) => r.held === null).map((r) => r.id));
  const ended = new Map<string, Standing>();
  for (const { id, held, holds } of results) if (held !== null && holds !== null) ended.set(id, { held, holds });
  return {
    /** An agent or connection the page no longer grants, or an account whose membership gave it what `method` asks for and ended. */
    refused: (method: string, id: string) => (/^(?:agent|mcp):/.test(id) ? !allowed.has(id) : endedFor(ended.get(id), method)),
    /** Whether a membership this account had ended. */
    ended: (id: string) => ended.has(id),
    /** Whether any account of the page is refused something. */
    anyEnded: ended.size > 0,
  };
}
const internalOnly = new Set(['push-signal', 'sync-authority', 'check-link', 'check-session', 'anchor-due', 'guest-upload']);
// Opening a log goes through the page's object (signals travel over its sockets, not log calls)
const onObject = new Set(['openLog']);
const notaryMethods = LOG_SERVICE_METHODS.filter((m) => !onObject.has(m));
const restores = new Set(['giveCopy']);
const SHARED_CONTENT_METHODS = new Set<LogServiceMethod>(['getContent', 'holdsContent']);
const CONTENT_AWARE_METHODS = new Set<LogServiceMethod>([
  'getContent', 'holdsContent', 'putContent', 'submitEntries', 'submitTogether', 'publishCheckpoint',
]);

/** Null means a page-owner/control route (or the ephemeral room), not a public log RPC. */
export async function handleStatelessLogRoute(
  req: Request,
  env: Env,
  page: PageRoute,
  subPath: string,
  context?: CacheContext,
  /** The caller's agent grant on this page was checked, which stands where the page key does in a keyed address. */
  granted = false,
): Promise<Response | null> {
  const method = subPath.slice(1) as LogServiceMethod,
    isBlob = subPath === '/getBlob',
    tid = page.id;
  if (internalOnly.has(method)) throw new HttpError(404, 'not_found');
  if (subPath !== '/capabilities' && !isBlob && !notaryMethods.includes(method)) return null;
  const isWriteMethod = !isBlob && subPath !== '/capabilities' && !LOG_SERVICE_READ_ONLY.has(method);
  const asksAccounts = !isBlob && subPath !== '/capabilities' && method !== 'getContent' && method !== 'holdsContent';
  // An agent's own call (never answered from a cache) reads what it needs of the accounts database together.
  // Anybody else's waits for the page's traffic limit first
  const together = granted && req.method !== 'GET';
  const early = together && asksAccounts ? notaryAccounts(env, tid) : null;
  const writable = together && isWriteMethod ? requireWritesOpen(env) : null;
  early?.catch(() => {}); // Both are awaited below, unless the page refuses the call before
  writable?.catch(() => {});
  const index = await loadPageIndex(env, tid);
  if (!index) {
    if (await pageGone(env, tid)) return logGone();
    throw new HttpError(403, 'disabled');
  }
  const headers = new Headers({
    'x-tendril-id': tid,
    'x-tendril-key': page.key,
    ...(!page.key ? { 'x-tendril-bare': '1' } : {}),
  });
  if (page.key && !(index.page_url && new URL(index.page_url).pathname === `/s/${page.key}/`)) {
    const valid = await keyedLinks.get(
      `${tid}:${await sha256Hex(page.key)}`,
      async () => (await room(env, tid, 'check-link', { headers })).ok,
      env.ACCOUNTS,
    );
    if (!valid) throw new HttpError(404, 'not_found');
  }
  if (method === 'holdsContent' && !page.key && !granted && !index.open_readers) {
    const checkHeaders = new Headers(headers);
    const cookie = req.headers.get('cookie');
    if (cookie) checkHeaders.set('cookie', cookie);
    if (!cookie || !(await room(env, tid, 'check-session', { headers: checkHeaders })).ok) {
      throw new HttpError(403, 'forbidden');
    }
  }
  await admitPageTraffic(env, tid, null);
  if (subPath === '/capabilities')
    return req.method === 'GET' ? json(logServiceCapabilities()) : json({ error: 'LOG_METHOD_NOT_ALLOWED' }, 405);
  if (isWriteMethod) await (writable ?? requireWritesOpen(env));
  const url = new URL(req.url),
    cacheable = req.method === 'GET' && (method === 'pullAfter' || method === 'getContent' || isBlob || (method === 'boot' && Boolean(index.open_readers)));
  const accept = req.headers.get('accept') ?? '';
  const load = async (): Promise<Response> => {
    const tStart = performance.now();
    const [accounts, publicParents, ownerEnt] = await Promise.all([
      asksAccounts ? early ?? notaryAccounts(env, tid) : Promise.resolve(null),
      index.parent_id && (isBlob || CONTENT_AWARE_METHODS.has(method))
        ? resolvePublicParents(env, tid, index.parent_id)
        : Promise.resolve([] as PublicParentRef[]),
      isWriteMethod && index.owner_account
        ? cachedAccountEntitlements(env, index.owner_account).catch(() => null)
        : Promise.resolve(null),
    ]);
    const maxLogBytes = isWriteMethod ? logByteCap(ownerEnt, index) : undefined;
    const tD1 = performance.now() - tStart;
    const serviceKey = serviceIdentityForPage(env, tid).publicKeyHex;
    let r2: R2TransactStats | null = null;
    let waits = false;
    const host = openStatelessLogHost(env, tid, {
      origins: logServiceOriginRule(env, [url.origin]),
      suspendedAccount: (_logId, id) => {
        const refused = accounts?.refused(method, id) ?? false;
        waits ||= refused && accounts!.ended(id);
        return refused;
      },
      // The standing a join needs is the one its account has now
      noSignIn: (id) => accounts?.refused('selfAdmit', id) ?? false,
      pageRpc: true,
      ...(maxLogBytes !== undefined ? { maxLogBytes } : {}),
      ...(publicParents.length > 0 ? { publicParents } : {}),
      onR2Stats: (s) => { r2 = s; },
      // A page whose log the host anchors (host finality): its object runs the duty, debounced
      onAnchorDue: (genesis) => anchorDutyAfterWrite(env, tid, genesis, serviceKey, context ? (p) => context.waitUntil(p) : undefined),
    });
    let notify: RelayedSignal | null = null,
      authority: Parameters<NonNullable<typeof host.service.authorityListener>>[1] | null = null;
    host.service.signalListener = (_id, s) => {
      notify = s;
    };
    host.service.authorityListener = (_id, c) => {
      authority = c;
    };
    let denied: Response | null = null;
    let effectiveLogId = index.log_id;
    // The device a successful join (`selfAdmit`) admitted: its answer carries the keys sealed to it
    let joiner: string | null = null;
    const handler = createLogServiceHandler(
      {
        async call(m, args) {
          const first = args[0] as { logId?: unknown; genesis?: { logId?: unknown } } | string | null;
          const id = typeof first === 'string' ? first : (first?.logId ?? first?.genesis?.logId);
          if (!['info', 'hasCasNode'].includes(m) && !(SHARED_CONTENT_METHODS.has(m) && first === null) && !restores.has(m) && id !== effectiveLogId) {
            const state = await notaryPageState(env, tid);
            if (typeof id === 'string' && state?.logId === id) {
              effectiveLogId = state.logId;
              invalidateNotaryPage(tid);
            } else {
              denied = typeof id === 'string' && state?.deleted === id ? logGone('log')
                : typeof id === 'string' && state?.lost === id ? json({ error: 'LOG_NOT_FOUND' }, 404)
                : json({ error: 'FORBIDDEN: not the page log' }, 403);
              return null;
            }
          }
          // Chronolog asks for the accounts of requests and entries; authority entries it judges by the log alone
          if (m === 'submitEntries' && (args[1] as { domain?: string } | undefined)?.domain === 'authority' && accounts?.anyEnded) {
            const regs = await host.service.authorityRegisters(id as string);
            const items = (args[1] as { items?: readonly { entry?: unknown }[] }).items ?? [];
            const blocked = items.some(item => {
              if (!(item?.entry instanceof Uint8Array)) return false;
              try {
                const account = accountOfDevice(regs, bytesToHex(decodeAnyEntry(item.entry).head.by));
                return account !== undefined && accounts.refused('submitAuthorityEntry', account);
              } catch { return false; }
            });
            if (blocked)
              return items.map(() => ({ ok: false, code: 'PRINCIPAL_SUSPENDED', reason: 'PRINCIPAL_SUSPENDED: the membership this account administers the page by has ended' }));
          }
          const out = await host.call(m, args);
          // A device drops a write the log refuses for good. One refused for an ended membership goes out
          // again once the membership is back, so here the request fails and the device keeps its writes
          if (waits && m === 'submitEntries') {
            const results = (Array.isArray(out) ? out : [out]) as { ok: boolean; code?: string; reason?: string }[];
            if (results.length && results.every((r) => !r.ok && r.code === 'PRINCIPAL_SUSPENDED')) throw Error(`PRINCIPAL_SUSPENDED: ${results[0]!.reason ?? 'the membership this account had on the page has ended'}`);
          }
          const selfEntry = m === 'selfAdmit' ? (args[1] as { entry?: unknown } | undefined)?.entry : undefined;
          if (selfEntry instanceof Uint8Array && (out as { ok?: boolean })?.ok === true) {
            try { joiner = bytesToHex(decodeAnyEntry(selfEntry).head.by); } catch { /* ignore */ }
          }
          if (m === 'deleteLog' || (m === 'giveCopy' && (args[2] as { body?: { end?: string } } | undefined)?.body?.end === 'log')) {
            await env.ACCOUNTS.prepare(m === 'deleteLog' ? 'UPDATE tendrils SET log_id=NULL, log_bytes=0 WHERE id=?' : 'UPDATE tendrils SET log_id=? WHERE id=?')
              .bind(...(m === 'deleteLog' ? [tid] : [id, tid]))
              .run();
            if (m === 'deleteLog') await env.ACCOUNTS.prepare('DELETE FROM page_org_members WHERE page_id=?').bind(tid).run();
            invalidateNotaryPage(tid);
          }
          return out;
        },
      },
      { methods: notaryMethods },
    );
    const tRpcStart = performance.now();
    const res = await handler(new Request(`https://notary.internal/log/${method}${url.search}`, req));
    const tRpc = performance.now() - tRpcStart;
    if (denied) return denied;
    if (!res) throw new HttpError(404, 'not_found');
    let authorityMark: string | null = null;
    let answer = res;
    if (authority) {
      const { before, after } = authority as Parameters<NonNullable<typeof host.service.authorityListener>>[1];
      authorityMark = crypto.randomUUID();
      // The Worker that committed the change is authoritative for these columns (a lagging page
      // object never writes them): open reads and writes, paranoid mode, and who takes part.
      // Batch authority + participant mirrors into one D1 round trip when possible.
      const authStmt = authorityStatement(env, tid, after, authorityMark);
      let extraStatements: D1PreparedStatement[] = [];
      if (effectiveLogId) {
        try {
          extraStatements = memberStatements(env, tid, await cachedGenesis(host.service, effectiveLogId), before, after);
        } catch (err) {
          console.error('page participants mirror failed', tid, err);
        }
      }
      if (extraStatements.length) {
        try {
          await env.ACCOUNTS.batch([authStmt, ...extraStatements]);
        } catch (err) {
          console.error('page participants mirror failed', tid, err);
          await authStmt.run();
        }
      } else {
        await authStmt.run();
      }
      invalidateNotaryPage(tid);
      const changed = (a: unknown, b: unknown) => encodeLogWire(a) !== encodeLogWire(b);
      const central = [...after.keyringScopes.values(), ...before.keyringScopes.values()].includes(CENTRAL_KEYRING_SCOPE);
      const bindingsChanged = changed(before.bindings, after.bindings);
      if (
        bindingsChanged ||
        changed(before.sources, after.sources) ||
        changed(orgGroupGrantsOf(before), orgGroupGrantsOf(after)) ||
        changed(before.routes, after.routes) ||
        changed(before.releases, after.releases) ||
        changed(before.guardians, after.guardians) ||
        changed(before.recoveryRequests, after.recoveryRequests) ||
        central
      ) {
        // On a page with central access, a join's answer waits for the keys the host's keyring seals
        // the new device (central-access.ts `centralKeysForJoin`): it reads at once, with nobody else online
        const keysFor = central && joiner !== null && res.ok ? joiner : null;
        const sync = await room(env, tid, 'sync-authority', {
          method: 'POST',
          body: JSON.stringify({
            previousRequests: [...before.recoveryRequests.keys()],
            ...(keysFor ? { keysFor } : {}),
            ...(bindingsChanged ? { bindingsChanged: true } : {}),
          }),
        });
        if (!sync.ok) throw new HttpError(503, 'authority_sync_failed');
        if (keysFor) answer = await withJoinKeys(res, sync);
      }
    }
    // The page's object serves the relay from its memory. Every relay call the router forwards, and
    // every push, names the authority mark committed above (`relayAuthorityMark`): after a change (a
    // member removed, a role changed) the object reads the log's head again before it relays, answers
    // or pushes anything more. Nothing else is sent to it: an ordinary log RPC never wakes it
    if (notify !== null) {
      const deliverNotice = async () => {
        const row = await env.ACCOUNTS.prepare(`SELECT signal_listeners_until,event_watch_until,${RELAY_MARK} FROM tendrils WHERE id=?1`)
          .bind(tid, Date.now())
          .first<{ signal_listeners_until: number | null; event_watch_until: number | null } & RelayMark>();
        // Someone has the page open, or an assistant waits to hear of messages (mcp-events.ts)
        if (Math.max(row?.signal_listeners_until ?? 0, row?.event_watch_until ?? 0) <= Date.now()) return;
        const mark = relayMark({ authority_mark: authorityMark ?? row?.authority_mark ?? null, ended: row?.ended ?? null });
        await room(env, tid, 'push-signal', {
          method: 'POST',
          headers: { 'x-tendril-id': tid, ...(mark !== '' ? { 'x-tendril-authority': mark } : {}) },
          body: encodeLogWire({ logId: effectiveLogId, signal: notify }),
        });
      };
      if (context) context.waitUntil(deliverNotice());
      else await deliverNotice();
    }
    if (!isBlob && !LOG_SERVICE_READ_ONLY.has(method) && res.ok) {
      if (index.open_readers) {
        const clearBoot = invalidateLogBoot(env.PUBLIC_BASE, tid, effectiveLogId);
        if (context) context.waitUntil(clearBoot);
        else await clearBoot;
      }
      if (method !== 'deleteLog') {
        const syncing = syncLogBytes(env, tid);
        if (context) context.waitUntil(syncing);
        else await syncing;
      }
    }
    const tTotal = performance.now() - tStart;
    const r2Parts = r2
      ? `, mget;dur=${(r2 as R2TransactStats).mgetMs.toFixed(1)}, lget;dur=${(r2 as R2TransactStats).lgetMs.toFixed(1)};desc="n=${(r2 as R2TransactStats).lgetN}", bget;dur=${(r2 as R2TransactStats).bgetMs.toFixed(1)};desc="n=${(r2 as R2TransactStats).bgetN}", sput;dur=${(r2 as R2TransactStats).sputMs.toFixed(1)};desc="n=${(r2 as R2TransactStats).sputN}", mput;dur=${(r2 as R2TransactStats).mputMs.toFixed(1)};desc="t=${(r2 as R2TransactStats).tries}"`
      : '';
    const timedHeaders = new Headers(answer.headers);
    timedHeaders.set('Server-Timing', `d1;dur=${tD1.toFixed(1)}, rpc;dur=${tRpc.toFixed(1)}${r2Parts}, total;dur=${tTotal.toFixed(1)}`);
    return withHeaders(answer, timedHeaders);
  };
  const gz = /\bgzip\b/iu.test(req.headers.get('Accept-Encoding') ?? '');
  return cacheable ? readLogPull(env.PUBLIC_BASE, tid, page.key, url, accept, context, load, index.open_readers ? index.log_id : null, gz) : load();
}

/** What D1 says of the page after an authority change, under the mark that names the change. */
const authorityStatement = (env: Env, tid: string, after: AuthorityRegisters, mark: string) =>
  env.ACCOUNTS.prepare(
    `UPDATE tendrils SET open_readers=CASE WHEN json_extract(summary_json, '$.room_visibility')='closed' THEN 0 ELSE ? END,open_writers=?,paranoid=?,authority_mark=? WHERE id=?`,
  ).bind(+openReads(openRolesOf(after)), +openWrites(openRolesOf(after)), +registersParanoid(after), mark, tid);
/** Who takes part, and who does through an organization, as an authority change left it. */
const memberStatements = (env: Env, tid: string, genesis: DomainLogGenesis, before: AuthorityRegisters, after: AuthorityRegisters, now = Date.now()) => [
  ...participantStatements(env.ACCOUNTS, tid, memberAccountIds(genesis, before), memberAccountIds(genesis, after), now),
  ...orgMemberStatements(env.ACCOUNTS, tid, genesis, before, after, now),
];
/**
 * The same for a change the page's object committed itself (Home acting on the page, the host moving
 * it to a list it follows). Nothing is written when the change says nothing new there.
 */
export async function mirrorObjectAuthority(env: Env, tid: string, genesis: DomainLogGenesis, { before, after }: AuthorityChange): Promise<void> {
  const members = memberStatements(env, tid, genesis, before, after);
  const said = (regs: AuthorityRegisters) => [openReads(openRolesOf(regs)), openWrites(openRolesOf(regs)), registersParanoid(regs)].join();
  if (members.length || said(before) !== said(after)) await env.ACCOUNTS.batch([authorityStatement(env, tid, after, crypto.randomUUID()), ...members]);
}

type JoinLockbox = { readonly group: string; readonly epoch: string };
type JoinBoot = { readonly lockboxes?: readonly JoinLockbox[] } & Record<string, unknown>;
/**
 * A join's answer (`{ result: { ok, entry, lockboxes, boot? } }`) with the lockboxes the page's
 * object sealed the device (`sync`) added: both at top level and inside the piggybacked `boot`
 * answer so `bootFromHost` opens them before checkpoints and pictures run.
 */
async function withJoinKeys(res: Response, sync: Response): Promise<Response> {
  const sealed = (await readLogAnswer(sync) as { lockboxes?: JoinLockbox[] }).lockboxes ?? [];
  if (!sealed.length) return res;
  const body = await readLogAnswer(res) as { result: { lockboxes?: JoinLockbox[]; boot?: JoinBoot } };
  const merge = (existing: readonly JoinLockbox[] = []) => {
    const held = new Set(existing.map(lb => `${lb.group}@${lb.epoch}`));
    return [...existing, ...sealed.filter(lb => !held.has(`${lb.group}@${lb.epoch}`))];
  };
  const lockboxes = merge(body.result.lockboxes);
  const boot = body.result.boot ? { ...body.result.boot, lockboxes: merge(body.result.boot.lockboxes) } : undefined;
  const headers = new Headers(res.headers);
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  return new Response(
    encodeLogValue({ ...body, result: { ...body.result, lockboxes, ...(boot ? { boot } : {}) } }) as BodyInit,
    { status: res.status, headers },
  );
}
