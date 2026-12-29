// The in-process page host the page log tests run against (scripts/test/log-page*.test.ts):
// Chronolog's log service handler under `_tendril/log/*`, plus the host's `page` and `attest`
// routes, with a signed-in account per request.
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, decodeLogValue, encodeLogWire } from '@chronolog/peer-session/log-service';
import { openLogPage as openPage, type OpenedLogPage } from '../../../session/log-page.ts';
import { findSourceCommit } from '../../../contract/source-commits.ts';
import { homeSealSlot, type HomeSeal, type HomeSealRoute } from './home-seal.ts';
import type { PageLogInfo, JoinAttestation } from '../../../session/log-page.ts';

// Windows short enough for finality within a test, long enough that a write pushed after its
// local fold still reaches the host's signer in time (a shorter window refuses it as late).
export type Opened = OpenedLogPage;

/**
 * A device as the tests read it: its session is `any`, as topic state, query answers and extension
 * results are whatever the page's reducers and extensions return.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TestPage = Omit<Opened, 'app'> & { app: any };

export const openLogPage = (options: Parameters<typeof openPage>[0]): Promise<TestPage> =>
  openPage({ settlement: { quietMs: 3_000, intervalMs: 20 }, ...options }) as Promise<TestPage>;

// A device that may admit seals the page keys to new members as soon as it folds their admission
// (Chronolog's delivery takes provisional admissions); syncing twice brings the keys back to the host
export const handKeys = async (page: TestPage): Promise<void> => {
  await page.app.sync();
  await page.app.sync();
};

export const BASE = 'https://page.test/';

/** The log service's store, keeping its keys so a test can read everything the host holds. */
export class RecordingStore extends MemoryBytesStore {
  seen = new Set<string>();
  override async put(key: string, bytes: Uint8Array): Promise<void> {
    this.seen.add(key);
    return super.put(key, bytes);
  }
  override async conditionalBatch(
    condition: Parameters<MemoryBytesStore['conditionalBatch']>[0],
    changes: Parameters<MemoryBytesStore['conditionalBatch']>[1],
    options?: Parameters<MemoryBytesStore['conditionalBatch']>[2],
  ): Promise<boolean> {
    const ok = await super.conditionalBatch(condition, changes, options);
    if (ok) {
      for (const change of changes) {
        if (change.value) this.seen.add(change.key);
      }
    }
    return ok;
  }
  /** Whether any value the host holds contains `text`. */
  async holds(text: string): Promise<boolean> {
    const needle = new TextEncoder().encode(text);
    for (const key of this.seen) {
      const value = await this.get(key);
      if (!value) continue;
      outer: for (let i = 0; i + needle.length <= value.length; i++) {
        for (let j = 0; j < needle.length; j++) if (value[i + j] !== needle[j]) continue outer;
        return true;
      }
    }
    return false;
  }
  /** Whether the host keeps anything under, or naming, the hash `hex` (a CAS node of it, or a reference to it). */
  async names(hex: string): Promise<boolean> {
    for (const key of this.seen) if (String(key).includes(hex)) return true;
    return this.holds(hex);
  }
}

export interface PageHostOptions {
  owner?: string;
}

export interface PageHost {
  fetchAs(account: string | null, options?: { role?: string }): (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  agents: Set<string>;
  managers: Set<string>;
  agentRoutes(agentId: string): {
    pageInfo(): Promise<PageLogInfo>;
    homeSeal: HomeSealRoute;
    attest(deviceHex: string): Promise<JoinAttestation>;
    openLog(param: Parameters<LogService['openLog']>[0] & { homeSeal?: HomeSeal | null }): ReturnType<LogService['openLog']>;
  };
  emailBindings: Map<string, string>;
  invitedGuests: Map<string, unknown>;
  service: LogService;
  serviceStore: RecordingStore;
  claim(account: string): void;
  readonly logId: string | null;
  setHomeInbox(key: string | null): void;
  setHomeComing(coming: boolean): void;
  readonly homeSeal: HomeSeal | null;
}

export function pageHost({ owner = 'acct:owner' }: PageHostOptions = {}): PageHost {
  const identity = createLogIdentity();
  const serviceStore = new RecordingStore();
  const service = new LogService({ identity, origins: (origin: string) => origin.endsWith('.test'), store: serviceStore });
  const serviceRecord = service as unknown as Record<string, (...args: unknown[]) => unknown>;
  const host = { service, call: (method: string, args: unknown[]) => serviceRecord[method](...args) };
  const handler = createLogServiceHandler(host as unknown as Parameters<typeof createLogServiceHandler>[0], { prefix: '/_tendril/log' });
  let logId: string | null = null;
  const agents = new Set<string>();
  // Agents granted `host:manage`: the host names them admins, every other agent a key courier
  const managers = new Set<string>();
  // Email bindings of invites, and the invite a guest account came through (the service's invite route)
  const emailBindings = new Map<string, string>();
  const invitedGuests = new Map<string, unknown>();
  // The owner's Home inbox key (set by a test) and the page's Home seal the host keeps
  let homeInbox: string | null = null;
  // Whether the host says that the owner's Home is on its way (server/src/host-keys.ts `homeComing`)
  let homeComing = false;
  const homeSeal = homeSealSlot();
  const commitIndex = new Map<string, unknown>();
  const fetchAs = (account: string | null, { role }: { role?: string } = {}) => async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    if (url.pathname === '/_tendril/log/page') {
      // As server/src/log-service.ts: the genesis inline when the service holds the log
      let genesisWire: string | undefined;
      if (logId) {
        try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost: the device asks */ }
      }
      return Response.json({
        logId,
        ...(genesisWire ? { genesisWire } : {}),
        issuerPublicKeyHex: identity.publicKeyHex,
        anchorKeyHex: identity.publicKeyHex,
        finality: 'host' as const,
        accountId: account,
        role: role ?? (account === owner ? 'owner' : account ? 'guest' : null),
        ...(account === owner ? { agents: [...agents].map(accountId => ({ accountId, role: managers.has(accountId) ? 'admin' : 'courier' })), homeInbox, homeSeal: homeSeal.hint(), ...(homeComing ? { homeComing } : {}) } : {}),
        ...(account && invitedGuests.has(account) ? { invite: invitedGuests.get(account) } : {}),
      });
    }
    if (url.pathname === '/_tendril/log/source-commit') {
      // As server/src/log-service.ts: one commit object of a public page's log
      const began = logId && await service.heldGenesis(logId) ? (await service.authorityRegisters(logId)).began : null;
      const found = began && logId
        ? await findSourceCommit({
            sha: url.searchParams.get('sha'),
            state: commitIndex as unknown as Parameters<typeof findSourceCommit>[0]['state'],
            domains: began.records.filter(d => d.privacy.content === 'public').map(d => d.domain),
            pull: (domain: string, cursor: string | null, limit: number) => service.pullAfter(logId!, domain, cursor ?? '', { limit }),
            entry: async (domain: string, factId: string) => (await service.entriesNamed(logId!, domain, [factId])).entries[0],
          })
        : { status: 'missing' as const };
      if (found.status === 'found') return Response.json({ logId, sha: url.searchParams.get('sha'), raw: found.raw });
      return Response.json({ error: found.status }, { status: found.status === 'reading' ? 202 : 404 });
    }
    if (url.pathname === '/_tendril/log/home-seal') {
      if (request.method !== 'GET' && account !== owner) return Response.json({ error: 'forbidden' }, { status: 403 });
      return homeSeal.respond(request);
    }
    if (url.pathname === '/_tendril/log/invite-email') {
      if (account !== owner) return Response.json({ error: 'forbidden' }, { status: 403 });
      const { inviteId, email } = await request.json() as { inviteId: string; email: string };
      emailBindings.set(inviteId, email);
      return Response.json({ inviteId, email, link: `https://service.test/invite/page/${inviteId}` });
    }
    if (url.pathname === '/_tendril/log/attest') {
      if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
      const { deviceHex } = await request.json() as { deviceHex: string };
      return Response.json(service.issueJoinAttestation(logId!, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
    }
    if (url.pathname === '/_tendril/log/openLog' && account !== owner) return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
    const res = await handler(await homeSeal.request(request));
    if (!res) return new Response(null, { status: 404 });
    if (url.pathname === '/_tendril/log/openLog' && res.ok) {
      const body = decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } };
      logId = body.result?.logId ?? logId;
    }
    return res;
  };
  // A granted agent asks through its page API: the same answers for account `agent:<id>`
  let claimedBy: string | null = null;
  const agentRoutes = (agentId: string) => ({
    pageInfo: async (): Promise<PageLogInfo> => {
      let genesisWire: string | undefined;
      if (logId) {
        try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost: the device asks */ }
      }
      return {
        logId,
        ...(genesisWire ? { genesisWire } : {}),
        issuerPublicKeyHex: identity.publicKeyHex,
        anchorKeyHex: identity.publicKeyHex,
        finality: 'host' as const,
        accountId: `agent:${agentId}`,
        role: 'agent',
        mayCreate: logId === null,
        ...(claimedBy ? { owner: claimedBy, homeInbox, homeSeal: homeSeal.hint() } : {}),
      };
    },
    homeSeal: homeSeal.route,
    attest: async (deviceHex: string): Promise<JoinAttestation> => service.issueJoinAttestation(logId!, { deviceHex, accountId: `agent:${agentId}`, issuedAtMs: Date.now() }),
    openLog: async (param: Parameters<LogService['openLog']>[0] & { homeSeal?: HomeSeal | null }) => {
      if (param.genesis?.creatorAccountId !== `agent:${agentId}`) throw Error('FORBIDDEN');
      const result = await service.openLog(homeSeal.opened(param as unknown as Record<string, unknown> & { homeSeal?: HomeSeal | null }) as unknown as Parameters<LogService['openLog']>[0]);
      logId = result.logId;
      return result;
    },
  });
  return {
    fetchAs,
    agents,
    managers,
    agentRoutes,
    emailBindings,
    invitedGuests,
    service,
    serviceStore,
    claim: (account: string) => { claimedBy = account; },
    get logId() { return logId; },
    setHomeInbox: (key: string | null) => { homeInbox = key; },
    setHomeComing: (coming: boolean) => { homeComing = coming; },
    get homeSeal() { return homeSeal.seal; },
  };
}

export const imports = {
  'app/notes': `export default {
    reduce(state, tx, ctx) {
      if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
      const notes = Array.isArray(state) ? state : [];
      if (tx.payload?.command !== 'add') return { ok: false, code: 'unknown_command' };
      return { ok: true, state: [...notes, { text: String(tx.payload.arguments.text), by: tx.author.slice(0, 8) }] };
    },
    query(state, input) { return input?.query === 'count' ? (Array.isArray(state) ? state.length : 0) : state; },
  };`,
};
export const topics = { notes: { module: 'app/notes', initialState: [] } };
