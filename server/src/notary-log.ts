import {
  credentialPart,
  credentialOf,
  effectiveRole,
  guestStanding,
  guestLimitsOf,
  deriveLogPrincipal,
  LOG_SERVICE_METHODS,
  openLogServiceHost,
  type LogPrincipalIdentity,
  type LogServiceHost,
  type LogServiceMethod,
} from '@chronolog/peer-session/log-service';
import type { BytesStore } from '@chronolog/peer-session/kernel';
import type { Env } from './env';
import { HttpError } from './http';
import { transact, createPureR2LogStore } from './log-r2-store';
export { createPureR2LogStore } from './log-r2-store';
// The Chronolog log types the host's own modules use (log-anchors.ts), from this adapter only
export type { AnchorStatement, DomainLogGenesis, SettlementPolicy } from '@chronolog/peer-session/log-service';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

const encoder = new TextEncoder();
const identities = new Map<string, LogPrincipalIdentity>();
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
  if (!id) id = deriveLogPrincipal(seed, info, { accountId: 'tendriller-notary' });
  seed.fill(0);
  identities.delete(key);
  if (identities.size === 256) identities.delete(identities.keys().next().value!);
  identities.set(key, id);
  return id;
}

// Chronolog validates signatures and freshness. A successful signed read must also consume
// its nonce across the otherwise independent LogService instances on this isolate.
const readNonces = new Map<string, number>();
function rememberSignedRead(method: string, args: unknown[], tid: string, clock: () => number) {
  type Proof = { signer?: Uint8Array; principal?: Uint8Array; issuedAtMs: number; nonce: string };
  const last = args.at(-1) as { reader?: Proof; authProof?: Proof } | undefined;
  const proof =
    method === 'boot'
      ? last?.authProof
      : ['listLockboxes', 'lockboxPresence'].includes(method)
        ? (args[1] as Proof)
        : ['readSignals', 'authorizeSignalWatch'].includes(method)
          ? (args[0] as Proof)
          : ['pullAfter', 'anchorsAfter', 'reconcileUnsequenced', 'getEntriesByFactIds', 'fetchLockbox'].includes(method)
            ? last?.reader
            : undefined;
  const now = clock();
  if (method === 'relaySignalFrame' && args[1] instanceof Uint8Array) {
    // A signed frame authenticates itself; the same bytes again inside its freshness are a replay
    rememberNonce(tid + ':SIGNAL_FRAME:' + btoa(String.fromCharCode(...sha256(args[1]))), now, now + 300_000, 'SIGNAL_REQUEST');
    return;
  }
  if (!proof) return;
  const domain =
    method === 'boot' ? 'BOOT_AUTH_PROOF' : method.toLowerCase().includes('signal') ? 'SIGNAL_REQUEST' : 'REQUEST';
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
type FactInput = Parameters<Service['submitEntry']>[1];
type Upload = Parameters<Service['putContent']>[0];

// The protocol library meters guests in RAM. Mirror its window in the manifest transaction,
// counting only newly notarized guest facts and non-empty authenticated guest uploads.
async function guestMeter(service: Service, store: BytesStore, id: string, now: number) {
  const regs = await service.authorityRegisters(id);
  if (!regs.guestWrites) return null;
  const genesis = await service.genesisOf(id),
    limits = guestLimitsOf(regs.guestWrites);
  const bucket = Math.floor(now / limits.windowMs),
    key = `tendriller/guest-writes/${id}`;
  const saved = await store.get(key);
  let w: { bucket: number; windowMs: number; counts: Record<string, number> } = saved
    ? JSON.parse(new TextDecoder().decode(saved))
    : null;
  if (!w || w.bucket !== bucket || w.windowMs !== limits.windowMs) w = { bucket, windowMs: limits.windowMs, counts: {} };
  return async (author: Uint8Array, credential: Upload['body']['credential'] | null | undefined, charge: boolean) => {
    const hex = Array.from(author, (b) => b.toString(16).padStart(2, '0')).join('');
    const role = effectiveRole(regs, genesis, hex);
    if (role && role !== 'reader') return;
    // Guest content, including deferred claims, uses the same credential checks but no topic restriction.
    const standing = guestStanding(
      genesis,
      { guestWrites: { ...regs.guestWrites!, topics: null }, banned: regs.banned },
      {
        author,
        parts: credential ? [credentialPart(credential.accountId, credential)] : [],
        target: { kind: 'log', logId: id },
      },
      '',
      now,
    );
    if (!standing) return;
    const subjects: [string, number][] = [
      ['log', limits.perLog],
      ['key:' + hex, limits.perKey],
    ];
    if (standing.account !== null) subjects.push(['account:' + standing.account, limits.perAccount]);
    for (const [k, max] of subjects)
      if ((w.counts[k] ?? 0) >= max)
        return {
          ok: false,
          code: 'INGRESS_RATE_LIMITED',
          principalHex: k === 'log' ? 'guests' : k,
          bucket: BigInt(bucket),
          expiredTuples: 0,
        };
    if (charge) {
      for (const [k] of subjects) w.counts[k] = (w.counts[k] ?? 0) + 1;
      await store.put(key, encoder.encode(JSON.stringify(w)));
    }
  };
}

// Chronolog resolves a submit waiter inside its batch, before the queued store flush has
// necessarily finished. Drain the queue and verify the receipt index before committing R2.
async function finishSubmits(
  service: Service,
  store: BytesStore,
  logId: string,
  results: readonly Awaited<ReturnType<Service['submitEntry']>>[],
) {
  await service.genesisOf(logId);
  for (const r of results)
    if (r.ok && !(await store.get(`log/${logId}/d/${encodeURIComponent(r.entry.domain)}/f/${r.entry.factId}`)))
      throw Error('NOTARY_RECEIPT_NOT_STORED');
}

type HostOptions = Omit<Parameters<typeof openLogServiceHost>[0], 'store' | 'casStore' | 'identity' | 'autoAnchor'> & {
  pageRpc?: boolean;
  /** A write reached a log this host signs anchors for (log-anchors.ts): its duty is due. */
  onAnchorDue?: (genesis: DomainLogGenesis) => void;
};
/** Calls that add facts to a log, after which a host that anchors the log owes a statement. */
const WRITES = new Set(['openLog', 'submitEntry', 'submitEntries', 'submitAuthorityFact', 'selfAdmit', 'completeRestore']);
export function openStatelessLogHost(env: Env, tid: string, opts: HostOptions = {}): LogServiceHost {
  const identity = serviceIdentityForPage(env, tid);
  // Each call runs on a service built for its transaction, which ends with the call: no timer of
  // its own outlives it, so anchoring runs on the page object's alarm (log-anchors.ts)
  const { onAnchorDue, ...serviceOpts } = opts;
  const open = (store: BytesStore, casStore: BytesStore) => openLogServiceHost({ ...serviceOpts, identity, store, casStore, autoAnchor: false });
  const front = open(createPureR2LogStore(env, tid), createPureR2LogStore(env, tid, 'casStore'));
  const listeners = front.service;
  const run = async (method: keyof typeof front.service, args: unknown[]): Promise<unknown> => {
    let wrote = null as DomainLogGenesis | null;
    const { value, notify } = await transact(env, tid, async ({ store, casStore, dirty }) => {
      wrote = null;
      const service = open(store, casStore).service;
      const notify: (() => void)[] = [];
      service.authorityListener = (...a) => {
        notify.push(() => listeners.authorityListener?.(...a));
      };
      service.signalListener = (logId, signal) => {
        notify.push(() => listeners.signalListener?.(logId, signal));
      };
      const first = args[0] as { genesis?: { logId?: string }; logId?: string } | string | null;
      const id = typeof first === 'string' ? first : (first?.logId ?? first?.genesis?.logId);
      const state = opts.pageRpc ? await readState(store) : null;
      if (opts.pageRpc && restores.has(method)) {
        if (!id || state?.deleted === id || (state?.logId ?? state?.lost) !== id)
          throw new Error(
            'RESTORE_REFUSED: ' +
              (state?.lost ? 'this page lost another log' : 'this page has another log or deleted this log'),
          );
      } else if (opts.pageRpc && !['info', 'hasCasNode'].includes(method) && (!id || state?.logId !== id))
        throw new Error('LOG_NOT_FOUND');
      const invoke = () =>
        Reflect.apply(service[method] as (...a: unknown[]) => unknown, service, args);
      let value: unknown;
      const meter =
        id && ['putContent', 'submitEntry', 'submitEntries'].includes(method)
          ? await guestMeter(service, store, id, opts.now?.() ?? Date.now())
          : null;
      if (meter && method === 'putContent') {
        const req = args[0] as Upload;
        value = await invoke(); // validate request, including credentials, before accounting
        if (req.body.roots.length || req.body.nodes.length)
          if (await meter(req.signer, req.body.credential, true)) throw Error('CONTENT_RATE_LIMITED:INGRESS_RATE_LIMITED');
      } else if (meter && id && (method === 'submitEntry' || method === 'submitEntries')) {
        const input = args[1] as FactInput & Parameters<Service['submitEntries']>[1];
        const items = method === 'submitEntry' ? [input] : input.items;
        if (items.length > 256) throw Error('SUBMIT_BATCH_TOO_LARGE: at most 256 entries');
        const results = [];
        for (const item of items) {
          const fact = item.publicFact;
          // A refusal rolls back this item, not the other valid items in the same RPC.
          const before = new Map(dirty),
            notices = notify.length;
          const memberHost = open(store, casStore).service;
          memberHost.signalListener = service.signalListener;
          const result = await memberHost.submitEntry(id, { ...item, domain: input.domain });
          await finishSubmits(memberHost, store, id, [result]);
          const entryKey = result.ok ? `l:log/${id}/d/${encodeURIComponent(input.domain)}/f/${result.entry.factId}` : '';
          if (result.ok && fact && dirty.has(entryKey) && !before.has(entryKey)) {
            const refused = await meter(fact.author, credentialOf(fact), true);
            if (refused) {
              dirty.clear();
              for (const [k, v] of before) dirty.set(k, v);
              notify.length = notices;
              results.push(refused);
              continue;
            }
          }
          results.push(result);
        }
        value = method === 'submitEntry' ? results[0] : results;
      } else {
        value = await invoke();
        if (id && (method === 'submitEntry' || method === 'submitEntries'))
          await finishSubmits(
            service,
            store,
            id,
            (method === 'submitEntries' ? value : [value]) as Awaited<ReturnType<Service['submitEntries']>>,
          );
      }
      if (id && WRITES.has(method) && onAnchorDue) wrote = await service.genesisOf(id).catch(() => null);
      if (method === 'sweepUnretainedRoots') {
        const current = await readState(store);
        if (current?.sweep) await writeState(store, { ...current, sweep: false });
      }
      if (state && opts.pageRpc) {
        if (method === 'deleteLog') await writeState(store, { logId: null, deleted: id });
        if (method === 'completeRestore') await writeState(store, { logId: id! });
        if ((method === 'submitAuthorityFact' || method === 'selfAdmit') && (value as { ok?: boolean }).ok)
          await writeState(store, { ...state, authority: crypto.randomUUID() });
        if (method === 'publishCheckpoint' && !state.sweep) await writeState(store, { ...state, sweep: true });
      }
      return { value, notify };
    });
    rememberSignedRead(method, args, tid, opts.now ?? Date.now);
    for (const send of notify) send();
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
    { service, call },
  );
}

import { createLogServiceHandler, encodeLogWire, type DomainLogGenesis, type RelayedSignal } from '@chronolog/peer-session/log-service';
import { anchorDutyAfterWrite } from './log-anchors';
import { TtlCache } from './isolate-cache';
import { json } from './http';
import type { PageRoute } from './urls';
import type { CacheContext } from './immutable-cache';
import { LOG_SERVICE_READ_ONLY, logServiceCapabilities } from './log-service';
import { cachedLogPull, keepLogPull } from './log-edge';
import { admitPageTraffic } from './traffic-budget';
import { requireWritesOpen } from './service-state';
import { sha256Hex } from './ids';

interface PageState {
  logId: string | null;
  lost?: string;
  deleted?: string;
  authority?: string;
  sweep?: boolean;
}
const pageStateKey = 'tendriller/page';
const readState = async (s: BytesStore): Promise<PageState | null> => {
  const data = await s.get(pageStateKey);
  return data ? JSON.parse(new TextDecoder().decode(data)) : null;
};
const writeState = (s: BytesStore, state: PageState) => s.put(pageStateKey, encoder.encode(JSON.stringify(state)));
export const notaryPageState = (env: Env, tid: string) => readState(createPureR2LogStore(env, tid));
export const setNotaryPageState = (env: Env, tid: string, state: PageState) =>
  writeState(createPureR2LogStore(env, tid), state);

interface PageIndex {
  log_id: string | null;
  open_readers: number;
  page_url: string | null;
  signal_listeners_until: number | null;
}
const pageIndex = new TtlCache<PageIndex | null>(10_000, 0);
const keyedLinks = new TtlCache<boolean>(10_000);
export const invalidateNotaryPage = (tid: string) => pageIndex.delete(tid);
/**
 * The page log's authority version as the Worker last committed it (D1 `authority_mark`; '' before
 * any change). The router sends it with each relay call to the page's object, which reloads its copy
 * of the log's head when it differs, so a removed member is refused on its next call.
 */
export async function relayAuthorityMark(env: Env, tid: string): Promise<string> {
  return (await env.ACCOUNTS.prepare('SELECT authority_mark FROM tendrils WHERE id=?').bind(tid).first<string | null>('authority_mark')) ?? '';
}
export async function setSignalLease(env: Env, tid: string, until: number | null) {
  await env.ACCOUNTS.prepare('UPDATE tendrils SET signal_listeners_until=? WHERE id=?').bind(until, tid).run();
  invalidateNotaryPage(tid);
}
function room(env: Env, tid: string, path: string, init: RequestInit) {
  return env.TENDRIL.get(env.TENDRIL.idFromName(tid)).fetch(`https://tendril.internal/log/${path}`, init);
}
export async function grantedNotaryAccounts(env: Env, tid: string) {
  const { results } = await env.ACCOUNTS.prepare(
    `SELECT 'agent:'||g.agent_id AS id FROM agent_grants g JOIN agents a ON a.id=g.agent_id WHERE g.page_id=?1 AND a.revoked_at IS NULL
    UNION ALL SELECT 'mcp:'||m.grant_id FROM mcp_connections m JOIN integration_oauth_grants g ON g.id=m.grant_id WHERE m.page_id=?1 AND g.revoked_at IS NULL AND g.expires_at>?2`,
  )
    .bind(tid, Date.now())
    .all<{ id: string }>();
  const allowed = new Set(results.map((r) => r.id));
  return (_logId: string, id: string) => /^(?:agent|mcp):/.test(id) && !allowed.has(id);
}
const internalOnly = new Set(['push-signal', 'sync-authority', 'check-link', 'check-session', 'anchor-due']);
// The relay goes through the page's object, which keeps the ring its listeners are pushed and read
const onObject = new Set(['openLog', 'relaySignalFrame', 'readSignals']);
const notaryMethods = LOG_SERVICE_METHODS.filter((m) => !onObject.has(m));
const restores = new Set(['beginRestore', 'restoreRecords', 'completeRestore', 'abortRestore']);

/** Null means a page-owner/control route (or the ephemeral room), not a public log RPC. */
export async function handleStatelessLogRoute(
  req: Request,
  env: Env,
  page: PageRoute,
  subPath: string,
  context?: CacheContext,
): Promise<Response | null> {
  const method = subPath.slice(1) as LogServiceMethod,
    tid = page.id;
  if (internalOnly.has(method)) throw new HttpError(404, 'not_found');
  if (subPath !== '/capabilities' && !notaryMethods.includes(method)) return null;
  const index = await pageIndex.get(
    tid,
    () =>
      env.ACCOUNTS.prepare(
        `SELECT t.log_id,t.open_readers,t.signal_listeners_until,json_extract(t.summary_json,'$.page_url') AS page_url FROM tendrils t LEFT JOIN accounts a ON a.id=t.owner_account
    WHERE t.id=? AND t.state='active' AND t.held=0 AND (t.owner_account IS NULL OR a.id IS NOT NULL AND a.suspended_at IS NULL AND a.deleting_at IS NULL)`,
      )
        .bind(tid)
        .first<PageIndex>(),
    env.ACCOUNTS,
  );
  if (!index) throw new HttpError(403, 'disabled');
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
  await admitPageTraffic(env, tid, null);
  if (subPath === '/capabilities')
    return req.method === 'GET' ? json(logServiceCapabilities()) : json({ error: 'LOG_METHOD_NOT_ALLOWED' }, 405);
  if (!LOG_SERVICE_READ_ONLY.has(method)) await requireWritesOpen(env);
  const url = new URL(req.url),
    cacheable = req.method === 'GET' && (method === 'pullAfter' || method === 'getContent');
  const accept = req.headers.get('accept') ?? '';
  if (cacheable) {
    const hit = await cachedLogPull(env.PUBLIC_BASE, tid, page.key, url, accept);
    if (hit) return hit;
  }
  const suspendedAccount = await grantedNotaryAccounts(env, tid);
  const serviceKey = serviceIdentityForPage(env, tid).publicKeyHex;
  const host = openStatelessLogHost(env, tid, {
    suspendedAccount,
    pageRpc: true,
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
  const handler = createLogServiceHandler(
    {
      async call(m, args) {
        const first = args[0] as { logId?: unknown; genesis?: { logId?: unknown } } | string | null;
        const id = typeof first === 'string' ? first : (first?.logId ?? first?.genesis?.logId);
        if (!['info', 'hasCasNode'].includes(m) && !restores.has(m) && id !== effectiveLogId) {
          const state = await notaryPageState(env, tid);
          if (typeof id === 'string' && state?.logId === id) {
            effectiveLogId = state.logId;
            invalidateNotaryPage(tid);
          } else {
            const lost = state?.lost === id || state?.deleted === id;
            denied = json({ error: lost ? 'LOG_NOT_FOUND' : 'FORBIDDEN: not the page log' }, lost ? 404 : 403);
            return null;
          }
        }
        if (
          (!page.key && m === 'hasCasNode' && !index.open_readers) ||
          (['readExportedView', 'proveExportedViewLookup'].includes(m) && args[1] === 'delegation')
        ) {
          if (!req.headers.has('cookie')) {
            denied = json({ error: 'FORBIDDEN' }, 403);
            return null;
          }
          headers.set('cookie', req.headers.get('cookie')!);
          if (
            (
              await room(env, tid, 'check-session', {
                method: 'POST',
                headers,
                body: JSON.stringify({ view: m !== 'hasCasNode', logId: effectiveLogId }),
              })
            ).status !== 200
          ) {
            denied = json({ error: 'FORBIDDEN' }, 403);
            return null;
          }
        }
        const out = await host.call(m, args);
        if (m === 'publishExportedView' && (out as { viewName?: string })?.viewName === 'delegation')
          await room(env, tid, 'sync-authority', { method: 'POST', body: JSON.stringify({ delegation: true }) });
        if (m === 'deleteLog' || m === 'completeRestore') {
          await env.ACCOUNTS.prepare('UPDATE tendrils SET log_id=? WHERE id=?')
            .bind(m === 'deleteLog' ? null : id, tid)
            .run();
          invalidateNotaryPage(tid);
        }
        return out;
      },
    },
    { methods: notaryMethods },
  );
  const res = await handler(new Request(`https://notary.internal/log/${method}${url.search}`, req));
  if (denied) return denied;
  if (!res) throw new HttpError(404, 'not_found');
  let authorityMark: string | null = null;
  if (authority) {
    const { before, after } = authority as Parameters<NonNullable<typeof host.service.authorityListener>>[1];
    authorityMark = crypto.randomUUID();
    await env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers=?,open_writers=?,authority_mark=? WHERE id=?')
      .bind(+after.openRoles.includes('reader'), +after.openRoles.includes('writer'), authorityMark, tid)
      .run();
    invalidateNotaryPage(tid);
    const changed = (a: unknown, b: unknown) => encodeLogWire(a) !== encodeLogWire(b);
    const central = [...after.accounts.values(), ...before.accounts.values()].includes('keyring:central');
    if (
      changed(before.imports, after.imports) ||
      changed(before.delegations, after.delegations) ||
      changed(before.orgGroupRoles, after.orgGroupRoles) ||
      changed(before.routes, after.routes) ||
      changed(before.releases, after.releases) ||
      changed(before.guardians, after.guardians) ||
      changed(before.recoveryRequests, after.recoveryRequests) ||
      central
    ) {
      const sync = await room(env, tid, 'sync-authority', {
        method: 'POST',
        body: JSON.stringify({ previousRequests: [...before.recoveryRequests.keys()] }),
      });
      if (!sync.ok) throw new HttpError(503, 'authority_sync_failed');
    }
  }
  // The page's object serves the relay from its memory. Every relay call the router forwards, and
  // every push, names the authority mark committed above (`relayAuthorityMark`): after a change (a
  // member removed, a role changed) the object reads the log's head again before it relays, answers
  // or pushes anything more. Nothing else is sent to it: an ordinary log RPC never wakes it
  const row =
    notify === null
      ? null
      : await env.ACCOUNTS.prepare('SELECT signal_listeners_until,authority_mark FROM tendrils WHERE id=?')
          .bind(tid)
          .first<{ signal_listeners_until: number | null; authority_mark: string | null }>();
  const listening = (row?.signal_listeners_until ?? 0) > Date.now();
  if (listening && notify !== null) {
    const mark = authorityMark ?? row?.authority_mark ?? null;
    const push = room(env, tid, 'push-signal', {
      method: 'POST',
      headers: { 'x-tendril-id': tid, ...(mark !== null ? { 'x-tendril-authority': mark } : {}) },
      body: encodeLogWire({ logId: effectiveLogId, signal: notify }),
    });
    if (context) context.waitUntil(push);
    else await push;
  }
  if (cacheable) keepLogPull(env.PUBLIC_BASE, tid, page.key, url, res, context, accept);
  return res;
}
