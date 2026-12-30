// Removing one of the person's own devices from Home and from every page of theirs.
//
// Order (each step is safe to do again, so an interruption goes on where it stopped):
// 1. Home keeps what is under way in its private directory (`access`, `removals`).
// 2. The host ends that browser's sign-ins and refuses its keys, on Home and on every page: a bridge
//    until the logs have followed. The logs decide.
// 3. Home hands its list's signature on to the devices that stay, removes the device, and renews its
//    own secret (the inbox key the pages' Home keyrings are sealed to).
// 4. Each page, a few at a time: Home's new list first, then the device and the invitations it made
//    leave, and the page's Home keyring is replaced. A page counts as done by what its own log says.
//    Where several approve, the old keyring goes at once and the new one waits for them
//    (session/log-home-relink.ts).
//
// Which entry of a page is which device, the host tells (`browser`, server/src/device-browsers.ts):
// each page origin has its own device key. The host may be wrong or say nothing, so an entry it names
// no browser for, or one Home does not know, is never passed over: it stays open until the person says
// whose it is. A page that approves each device has no Home keyring: the person removes it there. Where
// a page takes the sign-in service's word and Home holds no keyring (a public page, or the keyring is
// gone), Home joins as a device of the owner for the moment of the removal, with a key made for that.
import { LogApplicationSession, MemoryBytesStore, connectLogService, createLogIdentity, deriveLogPrincipal, deviceSubjectOf } from '@chronolog/peer-session/log-service';
import type { LogServiceApi } from '@chronolog/peer-session/log-service';
import type { BuiltinRuntime } from './log-builtins.ts';
import { bytesToHex, hexToBytes, principalOfSubject, signHostRequest } from '@chronolog/peer-session';
import { HOME_VISIT_GROUP, registersOf, submitAssertions } from './log-grants.ts';
import { governed } from './log-governance.ts';
import { relinkByApproval } from './log-home-relink.ts';
import type { ProposedKeyring } from './log-home-relink.ts';
import { isQuorumRequired } from './log-primitives.ts';
import { HOME_DELEGATION_VIEW, followHomeDelegation, homeDelegationOf, signsHomeList } from './log-home-delegation.ts';
import type { DeviceNote } from './log-home-delegation.ts';
import { confirmMemberKeys } from './log-member-keys.ts';
import { homeKeyringIdentity, homeSealRoute, renewHomeKeyring, retireHomeKeyrings } from './log-home-keyring.ts';
import type { HomeSeal } from './log-home-keyring.ts';
import { cameThroughCodes, madeBy, takeBackCode, takeBackInvites } from './log-made-by.ts';
import { homeInboxId } from '../contract/keyring.ts';
import { ownRecoveryCodes } from './log-approval.ts';
import { removeDevice } from './log-removal.ts';
import type { LogPrincipalIdentity, OwnerAccess } from './log-primitives.ts';
import type { HomePageRoutes, PageAccessSummary } from './log-home.ts';
import type { ListedPage, OpenReason, RemovalPage, RemovalView, UnclearEntry } from './log-home-types.d.mts';

export type { OpenReason, UnclearEntry, RemovalPage, RemovalView, ListedPage };

type NotedMember = NonNullable<PageAccessSummary['members']>[number];

export interface OpenPage extends ListedPage {
  readonly reason: OpenReason;
}

/** A removal under way, as Home's private directory keeps it. */
export interface RemovalRecord {
  /** The key it has on Home. */
  readonly device: string;
  readonly label: string;
  /** The host's id of its browser; null when the host noted none. */
  readonly browser: string | null;
  /** The seed of the keys Home joins pages with for the moment of the removal (hex): Home's program takes it only once the device is out, and the first one stays. */
  readonly visit: string | null;
  /** Home's inbox seed as `visit` was taken (hex): the last one the device can know. */
  readonly inbox: string | null;
  /** Browsers and device keys the person said are not this device. */
  readonly keep: readonly string[];
  /** The pages that still had it when every page was gone through; null until then, so the next opening of Home goes on. */
  readonly open: readonly OpenPage[] | null;
  readonly startedAtMs: number;
}

/** Ends the sign-ins of the browser that holds a Home device (server/src/home-account-api.ts), and names the person's pages and those of others they are on. */
export type SignOut = (device: string) => Promise<{
  readonly browser: string | null;
  readonly pages: readonly ListedPage[];
  readonly others: readonly ListedPage[];
}>;

interface RemovalWork {
  running: { readonly done: Promise<void>; readonly only: ReadonlySet<string> | null; readonly again: boolean } | null;
  home: RemovalView['home'];
  pages: Map<string, RemovalPage>;
  summaries: Map<string, PageAccessSummary>;
  everyBrowser: boolean;
  others: readonly ListedPage[];
  skipped: Set<string>;
  homeBrowsers: ReadonlySet<string>;
}

const RESUME_IDLE_MS = 2_000;
const MAX_OPEN = 500;
const PAGES_AT_ONCE = 5;
const HOLDS_AT_ONCE = 10;
const PAGE_ID = /^[a-z2-7]{12}$/u;
const VISIT_INFO = 'tendriller/home-visit/v1';
const VISIT_KEYS = 8;
const refused = (code: string, message: string): Error & { code: string } => Object.assign(Error(message), { code });
const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '');
const wipe = (identity: LogPrincipalIdentity): void => {
  identity.signingSeed.fill(0);
  identity.wrapSecretKey.fill(0);
};

/** Run `work` on each item, at most `width` at a time. */
async function pool<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(width, queue.length) }, async () => {
      for (let item: T | undefined; (item = queue.shift()) !== undefined;) await work(item);
    }),
  );
}

/** Whether `secret` is that of the page's Home keyring `keyring`. */
async function opensAs(secret: Uint8Array, logId: string, keyring: string): Promise<boolean> {
  const identity = await homeKeyringIdentity(secret, logId);
  try { return identity.id === principalOfSubject(deviceSubjectOf(keyring)); } finally { secret.fill(0); wipe(identity); }
}

function reasonOf(error: unknown): { reason: OpenReason; message?: string } {
  const code = codeOf(error);
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  if ((error as { madeThePage?: boolean } | null)?.madeThePage) return { reason: 'made-here' };
  if (code === 'HOME_PAGE_PARANOID') return { reason: 'approves' };
  if (code === 'VIEW_SIGNER_REQUIRED') return { reason: 'new-here' };
  if (code === 'HOME_REMOVAL_FIRST') return { reason: 'home-first' };
  if (code === 'HOME_PAGE_QUORUM') return { reason: 'unkeyed' };
  if (code === 'HOME_PAGE_UNLINKED' || code === 'HOME_SEAL_UNKNOWN') return { reason: 'unlinked' };
  if (code.startsWith('AUTHORITY_')) return { reason: 'refused', message };
  return { reason: 'unreachable', message };
}

/** What the log answers somebody who may not remove the device that made it. */
const MAKER_STAYS = new Set(['AUTHORITY_UNAUTHORIZED', 'AUTHORITY_UNCONFIRMED']);

/** What the log answers when another device changed the same keys, or replaced the page's Home keyring, in the same moment. */
const OVERTAKEN = new Set(['AUTHORITY_MALFORMED', 'AUTHORITY_UNAUTHORIZED', 'HOME_PAGE_UNLINKED', 'HOME_SEAL_UNKNOWN']);

/** Act; when another device was faster, take in what it did and act again. */
async function inStep<T>(act: () => Promise<T>, catchUp: () => Promise<unknown>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try { return await act(); } catch (error) {
      if (!OVERTAKEN.has(codeOf(error)) || tries === 3) throw error;
      await catchUp();
    }
  }
}

export interface HomeRemovalOptions {
  /** For the programs of each page's log opened here; default Chronolog's own. */
  builtins?: BuiltinRuntime;
  ready: Promise<unknown>;
  pages: HomePageRoutes | null;
  signOut: SignOut | null;
  /** Refuses unless this device holds Home's private directory. */
  accessHolder: () => void;
  records: () => Record<string, RemovalRecord>;
  /** Home's inbox seed now. */
  inboxSeed: () => string | null;
  /** The public half of Home's present inbox key, published to the account. */
  inboxKey: () => Promise<string>;
  /** Makes and publishes a new inbox key. */
  renewInbox: () => Promise<unknown>;
  /** A page's keyring secret from its seal, by the present inbox key or one before it. */
  openSeal: (logId: string, seal: HomeSeal) => Promise<Uint8Array>;
  linkOf: (logId: string) => { readonly secret: string; readonly origin: string; readonly pageId: string } | undefined;
  /** The keyring that waits for a page's approvers, if one does. */
  proposedOf: (logId: string) => ProposedKeyring | undefined;
  /** Closes what Home holds open of a page. */
  forget: (pageId: string) => void;
  publishList: () => Promise<unknown>;
  /** Has the account forget its copy of the recovery code. */
  forgetCode: () => Promise<unknown>;
  /** `'1'` since this device came back with a recovery code. */
  cameBack: DeviceNote;
}

/**
 * Home's `homeRemoval.*` methods.
 */
export function homeRemovalExtensions(
  app: LogApplicationSession,
  { ready, pages, builtins, signOut, accessHolder, records, inboxSeed, inboxKey: presentInbox, renewInbox, openSeal, linkOf, proposedOf, forget, publishList, forgetCode, cameBack }: HomeRemovalOptions,
) {
  const work = new Map<string, RemovalWork>();
  const own = () => registersOf(app)?.accounts.get(app.id) ?? null;
  const save = async (command: string, input: object) => {
    const { outcome, rejectionCode } = await (await app.write('access', command, { command, arguments: input })).materialized();
    if (outcome !== 'accepted') throw refused('HOME_REMOVAL_REFUSED', `Home did not take this step (${rejectionCode ?? outcome}). Try again.`);
  };
  const codes = () => ownRecoveryCodes(app).map(k => k.principalHex);
  /** Whether taking this person's recovery code back waits for other approvers. */
  const codeLeaving = () => {
    const mine = codes();
    return app.proposals().some(p => p.assertions.some(a => a.relation === 'revoke_keyring' && mine.includes(a.principalHex)));
  };
  const begun = (device: string, label: string) => save('removal', { device, label: label.slice(0, 200) });
  /** Note how far a removal is; what comes back is what Home has of it then: null once another device finished it. */
  const note = async (device: string, change: Partial<RemovalRecord>): Promise<RemovalRecord | null> => {
    await save('removal-step', { device, ...change });
    return records()[device] ?? null;
  };
  /**
   * The person's recovery codes stop working, before Home has its new secrets. The devices that came in
   * through one and are not theirs (`notMine`) leave Home with it: later no device from before could
   * remove them. Where others confirm it first, the removal waits for them (`codeLeaving`).
   */
  async function dropCodes(notMine: readonly string[]): Promise<void> {
    if (!app.can('admin')) throw refused('HOME_DEVICE_MANAGER', 'Use a Home device that can manage access.');
    let waits = false;
    for (const code of codes()) {
      const outcome = await takeBackCode(app, code, notMine);
      waits ||= outcome.applied === false && !outcome.proposed.applied;
    }
    if (!waits) await forgetCode();
  }
  const onHome = (device: string) => app.members().some(m => m.principalHex === device);
  /** Keys and browsers the person said are the removed device's. */
  const said = new Map<string, Set<string>>();
  const named = (device: string) => {
    let keys = said.get(device);
    if (!keys) said.set(device, keys = new Set());
    return keys;
  };
  const progress = (device: string): RemovalWork => {
    let at = work.get(device);
    if (!at) {
      work.set(device, at = {
        running: null,
        home: { state: onHome(device) ? 'waiting' : 'done' },
        pages: new Map((records()[device]?.open ?? []).map(({ id, title, url, reason }) => [id, { pageId: id, title, url, state: 'open', reason }])),
        summaries: new Map(),
        everyBrowser: false,
        others: [],
        skipped: new Set(),
        homeBrowsers: new Set(),
      });
    }
    return at;
  };
  const view = (record: RemovalRecord): RemovalView => {
    const at = progress(record.device);
    const done = records()[record.device] === undefined;
    // Whichever device finished it, each page had removed the device
    const list = [...at.pages.values()].map(p => (done && p.state !== 'done' ? { pageId: p.pageId, url: p.url, title: p.title, state: 'done' as const } : p));
    return {
      device: record.device,
      label: record.label,
      startedAtMs: record.startedAtMs,
      running: at.running !== null,
      home: done ? { state: 'done' } : at.home,
      pages: list,
      others: at.others,
      everyBrowser: at.everyBrowser,
      done,
    };
  };

  /** What the person's other Home devices are known by: an entry elsewhere that names another browser is unclear. */
  const homeBrowsers = (home: PageAccessSummary | undefined, record: RemovalRecord) =>
    new Set((home?.members ?? []).flatMap(m => (m.browser && m.browser !== record.browser && m.publicKey !== record.device ? [m.browser] : [])));

  /**
   * Open the page's log as `identity`. What one opening read of the log serves the next (`read`): a
   * page is opened as its old Home keyring, then as the new one.
   */
  async function openAs(
    pageId: string,
    logId: string,
    identity: LogPrincipalIdentity,
    read: { store: MemoryBytesStore; genesis: Awaited<ReturnType<LogServiceApi['genesisOf']>> | null } = { store: new MemoryBytesStore(), genesis: null },
  ) {
    const routes = pages as HomePageRoutes;
    const host = connectLogService(routes.logUrl(pageId), { fetch: routes.fetch, signals: false });
    const reader = signHostRequest({ action: 'read', to: host.address, logId, body: null, issuedAtMs: Date.now(), signer: identity });
    read.genesis ??= await host.genesisOf(logId, { reader });
    const page = await LogApplicationSession.open({ genesis: read.genesis, identity, host, store: read.store, syncIntervalMs: 0, ...(builtins ? { builtins } : {}) });
    return { page, close: async () => { await page.close().catch(() => {}); wipe(identity); } };
  }

  /** The keys Home joins a page with, in the order it uses them up: each serves one visit. */
  const visitor = (record: RemovalRecord, logId: string, n: number) => {
    if (record.visit === null) throw refused('HOME_REMOVAL_FIRST', 'The device leaves Home first.');
    const seed = hexToBytes(record.visit);
    try { return deriveLogPrincipal(seed, `${VISIT_INFO}/${n}`, { salt: hexToBytes(logId) }); } finally { seed.fill(0); }
  };

  /**
   * Act on the page's log as a device of the owner, for the length of `act`. The key leaves the log in
   * every case: one an earlier visit left behind (Home closed in the middle) is the first to go.
   */
  async function visiting<T>(record: RemovalRecord, pageId: string, logId: string, act: (page: LogApplicationSession) => Promise<T>): Promise<T> {
    for (let n = 0; n < VISIT_KEYS; n += 1) {
      const { page, close } = await openAs(pageId, logId, visitor(record, logId, n));
      try {
        await page.sync().catch(() => {});
        if (registersOf(page)?.revoked.has(page.id)) continue; // used up
        if (!page.isMember()) {
          if (registersOf(page)?.quorum) throw refused('HOME_PAGE_QUORUM', 'Several people confirm changes here.');
          if (page.admissionMode === 'approval') throw refused('HOME_PAGE_PARANOID', 'This page approves every device.');
          const attestation = await (pages as HomePageRoutes).json(pageId, 'attest', { deviceHex: page.publicKeyHex });
          await page.join({ accountId: own() as string, attestation });
        }
        const mark = { relation: 'group_member' as const, group: HOME_VISIT_GROUP, member: deviceSubjectOf(page.publicKeyHex) };
        let marked = false;
        try {
          // Said on the log when this device governs, so the page's device list names it for what it is
          if (page.can('admin')) { await submitAssertions(page, [mark]); marked = true; }
          return await act(page);
        } finally {
          await submitAssertions(page, [...(marked ? [{ ...mark, remove: true }] : []), { relation: 'revoke_device', principalHex: page.id }]).catch(() => {});
        }
      } finally { await close(); }
    }
    throw refused('HOME_VISITS_USED_UP', 'Home tried this page too often. Remove the device on the page itself.');
  }

  /** Whose entry each of the person's devices on a page is: to remove, to ask about, or another of theirs. */
  function sortEntries(page: LogApplicationSession, summary: PageAccessSummary, record: RemovalRecord, known: ReadonlySet<string>) {
    const noted = new Map((summary.members ?? []).map(m => [m.publicKey, m] as [string, NotedMember]));
    const account = own();
    const theirs = page.members().filter(m => m.accountId === account && m.keyringScope === undefined && m.principalHex !== page.id);
    // One browser has one key a page: of two entries said to be the same one, neither is taken for known
    const browsers = theirs.flatMap(m => noted.get(m.principalHex)?.browser ?? []);
    const doubled = new Set(browsers.filter((b, i) => browsers.indexOf(b) !== i));
    const remove: string[] = [];
    const unclear: UnclearEntry[] = [];
    for (const m of theirs) {
      const { browser = null, notedAtMs = null } = noted.get(m.principalHex) ?? {};
      if (m.principalHex === record.device || named(record.device).has(m.principalHex) || (browser !== null && (browser === record.browser || named(record.device).has(browser)))) {
        remove.push(m.principalHex);
      } else if (!record.keep.includes(m.principalHex) && !(browser !== null && !doubled.has(browser) && (known.has(browser) || record.keep.includes(browser)))) {
        unclear.push({ publicKey: m.principalHex, browser: browser !== null && doubled.has(browser) ? null : browser, notedAtMs, label: m.displayName ?? '' });
      }
    }
    return { remove, unclear, left: theirs.length - remove.length };
  }

  /**
   * One page: what its log says at the end decides.
   * `inboxKey`: Home's present inbox key (null: the device can still know it).
   */
  async function clean(
    record: RemovalRecord,
    pageId: string,
    summary: PageAccessSummary,
    known: ReadonlySet<string>,
    inboxKey: string | null,
    again: boolean,
  ): Promise<Omit<RemovalPage, 'pageId' | 'url' | 'title'>> {
    const logId = summary.logId as string;
    const seal = summary.homeSeal ?? null;
    let invites = 0;
    /** Home's list, then the device and what it can come back with. */
    const act = async (page: LogApplicationSession) => {
      if (homeDelegationOf(page, app.logId) && app.session.host) await followHomeDelegation(page, app.session.host);
      const { remove, unclear, left } = sortEntries(page, summary, record, known);
      let waits = false;
      for (const key of remove) {
        try {
          const { applied } = await governed(page, () => page.removeDevice(key));
          waits ||= !applied;
        } catch (error) {
          // The device that made the page goes only on the word of one approved there, of no
          // keyring and no sign-in (Chronolog's AUTHORITY_MODEL.md, "The device that made the page")
          if (key === page.genesis.creator && MAKER_STAYS.has(codeOf(error))) Object.assign(error as Error, { madeThePage: true });
          throw error;
        }
      }
      const gone = [record.device, ...remove];
      invites += await takeBackInvites(page, (await madeBy(page, gone)).invites);
      return { unclear, left, waits, stays: page.members().some(m => gone.includes(m.principalHex)) };
    };
    const told = ({ unclear, left, waits, stays }: Awaited<ReturnType<typeof act>>): Omit<RemovalPage, 'pageId' | 'url' | 'title'> => ({
      ...(waits ? { state: 'open' as const, reason: 'quorum' as const } : stays ? { state: 'open' as const, reason: 'refused' as const } : unclear.length ? { state: 'open' as const, reason: 'unclear' as const, unclear } : { state: 'done' as const }),
      left,
      ...(invites ? { invites } : {}),
    });
    if (summary.admissionMode === 'approval') {
      // Nobody but its approved devices acts there; a private approval page refuses strangers from
      // reading authority, so fall back to the host's access summary when the reader cannot open it.
      const reader = await openAs(pageId, logId, createLogIdentity()).catch(() => null);
      if (reader) {
        try {
          await reader.page.sync().catch(() => {});
          const { remove, unclear, left } = sortEntries(reader.page, summary, record, known);
          return remove.length || unclear.length ? { state: 'open', reason: 'approves', unclear, left } : { state: 'done', left };
        } finally { await reader.close(); }
      }
      const account = own();
      const theirs = (summary.members ?? []).filter(m => m.accountId === account && !m.keyring);
      const browsers = new Map<string, number>();
      for (const m of theirs) if (m.browser) browsers.set(m.browser, (browsers.get(m.browser) ?? 0) + 1);
      const remove: string[] = [];
      const unclear: UnclearEntry[] = [];
      for (const m of theirs) {
        if (m.publicKey === record.device || (record.browser && m.browser === record.browser && browsers.get(m.browser) === 1)) {
          remove.push(m.publicKey);
        } else if (!known.has(m.publicKey) && (!m.browser || !known.has(m.browser) || (browsers.get(m.browser) ?? 0) > 1)) {
          unclear.push({ publicKey: m.publicKey, browser: m.browser ?? null, label: '', notedAtMs: m.notedAtMs ?? null });
        }
      }
      return remove.length || unclear.length ? { state: 'open', reason: 'approves', unclear, left: theirs.length } : { state: 'done', left: theirs.length };
    }
    if (!proposedOf(logId) && (!summary.homeLinked || !seal)) {
      // (On a private page the first device that manages it then links it to Home again)
      return told(await visiting(record, pageId, logId, act));
    }
    const inbox = inboxKey && await homeInboxId(inboxKey);
    const sealed = homeSealRoute(pages as HomePageRoutes, pageId);
    /** By the seal the host holds now; Home's directory may still have the secret of the keyring before. */
    const secretOf = async () => {
      const link = linkOf(logId);
      const stored = await sealed();
      if (!stored) throw refused('HOME_PAGE_UNLINKED', 'This page has no link to Home.');
      return openSeal(logId, stored).catch(error => { if (link) return hexToBytes(link.secret); throw error; });
    };
    const read: { store: MemoryBytesStore; genesis: Awaited<ReturnType<LogServiceApi['genesisOf']>> | null } = { store: new MemoryBytesStore(), genesis: null };
    const unauthorized = (err: unknown) =>
      /PULL_UNAUTHORIZED|REQUEST_UNAUTHORIZED|AUTHORITY_UNAUTHORIZED/u.test(`${codeOf(err)}:${String((err as { message?: unknown } | null)?.message ?? err)}`);
    /** Act as the page's Home keyring. */
    const asHome = async <T>(secret: Uint8Array, run: (page: LogApplicationSession) => Promise<T>): Promise<T> => {
      const identity = await homeKeyringIdentity(secret, logId);
      let opened: Awaited<ReturnType<typeof openAs>>;
      try {
        opened = await openAs(pageId, logId, identity, read);
      } catch (error) {
        wipe(identity);
        if (unauthorized(error)) throw refused('HOME_PAGE_UNLINKED', 'Home’s keyring is gone from this page.');
        throw error;
      }
      const { page, close } = opened;
      try {
        try {
          await page.sync();
        } catch (error) {
          if (unauthorized(error)) throw refused('HOME_PAGE_UNLINKED', 'Home’s keyring is gone from this page.');
          throw error;
        }
        if (!page.isMember()) throw refused('HOME_PAGE_UNLINKED', 'Home’s keyring is gone from this page.');
        const answer = await run(page);
        // This session goes with its keys: the keyring must find those it made for the page (one that put
        // another in its own place is gone, and its keys went with that entry)
        if (page.isMember()) await confirmMemberKeys(page, page.publicKeyHex);
        return answer;
      } finally { await close(); }
    };
    const link = linkOf(logId);
    const keepLink = async (secretHex: string) => {
      if (link && link.secret !== secretHex) await save('link', { logId, origin: link.origin, pageId: link.pageId, secret: secretHex });
    };
    /** Where several approve a new keyring. `sponsors`: what Home has of the keyrings on the page. */
    const byApproval = async (sponsors: readonly Uint8Array[]): Promise<Omit<RemovalPage, 'pageId' | 'url' | 'title'>> => {
      const { value, waits, declined } = await relinkByApproval({
        logId,
        account: own() as string,
        inboxKey,
        sponsors,
        kept: () => proposedOf(logId),
        keep: entry => save('proposed', { logId, ...(entry ? { secret: entry.secret, inbox: entry.inbox, asked: entry.asked } : { secret: null }) }),
        open: async identity => openAs(pageId, logId, identity, read).catch(error => { wipe(identity); throw error; }),
        attest: deviceHex => (pages as HomePageRoutes).json(pageId, 'attest', { deviceHex }),
        seal: sealed,
        again,
        act,
        adopt: keepLink,
      });
      const outcome = told(value);
      if (!inboxKey) return { ...outcome, state: 'open', reason: 'home-first' };
      return waits && outcome.state === 'done' ? { ...outcome, state: 'open', reason: declined ? 'turned-down' : 'relink' } : outcome;
    };
    if (proposedOf(logId)) {
      // Cut off before the proposer was confirmed, the old keyring still does it: Home has it in its directory or by the seal
      const sponsors = [...(link ? [hexToBytes(link.secret)] : []), ...await secretOf().then(s => [s], () => [])];
      try { return await byApproval(sponsors); } finally { for (const s of sponsors) s.fill(0); forget(pageId); }
    }
    if (!seal) throw refused('HOME_PAGE_UNLINKED', 'This page has no link to Home.');
    // The secret Home's directory has is the page's present one: its seal has nothing to add
    let secret = link && await opensAs(hexToBytes(link.secret), logId, seal.keyring) ? hexToBytes(link.secret) : await secretOf();
    try {
      let failed: unknown = null;
      if (seal.inbox !== inbox && inboxKey) {
        try {
          const next = await asHome(secret, page => renewHomeKeyring(page, {
            homeInbox: inboxKey,
            seal: sealed,
            keep: made => save('proposed', { logId, secret: made, ...(made === null ? {} : { inbox, asked: false }) }),
          }));
          secret.fill(0);
          // Another administrator's device renewed it first: its seal names the keyring that counts
          secret = next ?? await secretOf();
        } catch (error) {
          if (OVERTAKEN.has(codeOf(error))) throw error;
          if (!isQuorumRequired(error)) failed = error;
          else {
            try { return await byApproval([secret]); } catch (other) {
              if (OVERTAKEN.has(codeOf(other))) throw other;
              failed = other; // The device leaves the page all the same
            }
          }
        }
      }
      return await asHome<Omit<RemovalPage, 'pageId' | 'url' | 'title'>>(secret, async page => {
        const outcome = told(await act(page));
        if (failed) return { ...outcome, state: 'open' as const, ...reasonOf(failed) };
        if (!inboxKey) return { ...outcome, state: 'open' as const, reason: 'home-first' as const };
        await keepLink(bytesToHex(secret));
        await retireHomeKeyrings(page, { homeInbox: inboxKey, secret, seal: sealed });
        return outcome;
      });
    } finally { secret.fill(0); forget(pageId); }
  }

  /** The device, out of Home: what is left to do on the pages, once Home's log has removed it (null: it has not, or another device finished it all). */
  async function leaveHome(record: RemovalRecord): Promise<RemovalRecord | null> {
    const at = progress(record.device);
    if (onHome(record.device)) {
      // The list's signing first: nothing the device signs after counts. Devices of an administrator sign none
      const views = app.session.host && signsHomeList(app) ? [HOME_DELEGATION_VIEW] : [];
      const outcome = await inStep(
        () => governed(app, async () => { if (onHome(record.device)) await removeDevice(app, record.device, undefined, views); }),
        () => app.sync(),
      );
      if (!outcome.applied) { at.home = { state: 'open', reason: 'quorum' }; return null; }
    }
    await takeBackInvites(app, (await madeBy(app, [record.device])).invites);
    // A code others have to confirm the end of reads Home until then: new secrets would be no secret to it
    if (codeLeaving()) { at.home = { state: 'open', reason: 'quorum' }; return null; }
    // Home's secrets are its own again: the key of its visits, and the inbox key every page's keyring is sealed to
    const out = record.visit === null ? await note(record.device, { visit: bytesToHex(crypto.getRandomValues(new Uint8Array(32))) }) : record;
    if (out !== null && out.inbox !== null && inboxSeed() === out.inbox) await renewInbox();
    await publishList();
    at.home = { state: 'done' };
    return out;
  }

  async function run(device: string, only: ReadonlySet<string> | null, again: boolean): Promise<void> {
    let record = records()[device];
    if (!record || !pages || !signOut) return;
    const at = progress(device);
    const routes = pages;
    const set = (pageId: string, change: Partial<RemovalPage>) => {
      const { url = null, title = null } = at.pages.get(pageId) ?? {};
      at.pages.set(pageId, { pageId, url, title, state: 'waiting', ...change });
    };
    try {
      const { browser, pages: listed, others } = await signOut(device);
      Object.assign(at, { everyBrowser: browser === null, others });
      if (browser !== record.browser) {
        const noted = await note(device, { browser });
        if (noted === null) return;
        record = noted;
      }
      const mine = listed.filter(p => PAGE_ID.test(p.id) && (!only || only.has(p.id) || at.skipped.size === 0 || at.skipped.has(p.id)));
      const ids = mine.map(p => p.id);
      for (const { id: pageId, title, url } of mine) at.pages.set(pageId, { pageId, title, url, state: 'waiting' });
      await pool(ids, HOLDS_AT_ONCE, async pageId => {
        try {
          at.summaries.set(pageId, (await routes.json(pageId, 'hold-devices', { browser, keys: [device, ...[...named(device)].filter(key => key.length > 32)] })).access);
        } catch (error) { set(pageId, { state: 'open', ...reasonOf(error) }); }
      });
      let homeDone = false;
      try {
        const left = await leaveHome(record);
        homeDone = left !== null;
        record = left ?? record;
      } catch (error) {
        at.home = { state: 'open', ...(codeLeaving() ? { reason: 'quorum' as const } : reasonOf(error)) };
      }
      // Another device was at it too, and finished
      if (!records()[device]) return;
      const home = [...at.summaries.values()].find(s => s.logId === app.logId);
      if (home) at.homeBrowsers = homeBrowsers(home, record);
      const known = at.homeBrowsers;
      // Home itself, and pages without a log, have nothing more to do
      for (const [pageId, summary] of at.summaries) {
        if (summary.logId === null || summary.logId === app.logId) {
          at.skipped.add(pageId);
          at.summaries.delete(pageId);
          at.pages.delete(pageId);
        }
      }
      // Where a thief could do most first: private areas, and other people
      const weight = (id: string) => {
        const s = at.summaries.get(id);
        const hasOthers = new Set((s?.members ?? []).map(m => m.accountId)).size > 1;
        return (s?.private ? 2 : 0) + (hasOthers ? 1 : 0);
      };
      const todo = ids.filter(id => at.summaries.has(id)).sort((a, b) => weight(b) - weight(a));
      const activeRecord = record;
      if (!activeRecord) return;
      await pool(todo, PAGES_AT_ONCE, async pageId => {
        set(pageId, { state: 'working' });
        try {
          // Several of the person's devices may be at it, each with new secrets for Home: act by those Home has at this moment
          set(
            pageId,
            await inTurn(pageId, () => inStep(
              async () => clean(activeRecord, pageId, at.summaries.get(pageId) as PageAccessSummary, known, homeDone && inboxSeed() !== null ? await presentInbox() : null, again),
              async () => { await app.sync(); at.summaries.set(pageId, await routes.json(pageId, 'access')); },
            )),
          );
        } catch (error) { set(pageId, { state: 'open', ...reasonOf(error) }); }
      });
      const every = listed.every(p => !PAGE_ID.test(p.id) || at.skipped.has(p.id) || at.pages.get(p.id)?.state === 'done');
      if (homeDone && every) {
        await save('removal-done', { device });
        return;
      }
      if (only) return;
      const open = [...at.pages.values()].flatMap(p => (p.state === 'open' && p.reason ? [{ id: p.pageId, title: p.title, url: p.url ?? '', reason: p.reason }] : []));
      // Cut off from a page: the next opening of Home tries by itself, as it does when it was closed midway
      await note(device, { open: homeDone && !open.some(p => p.reason === 'unreachable') ? open.slice(0, MAX_OPEN) : null });
    } catch (error) { at.home = { state: 'open', ...reasonOf(error) }; }
  }

  // One removal's run at a page at a time: two at once would each put the same new key to its approvers
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(pageId: string, work: () => Promise<T>): Promise<T> {
    const done = (turns.get(pageId) ?? Promise.resolve()).then(work);
    turns.set(pageId, done.catch(() => {}));
    return done;
  }

  /** Go through what is left, and answer how it stands. */
  async function settle(device: string, pageId?: string): Promise<RemovalView> {
    const record = records()[device];
    if (!record) throw refused('HOME_REMOVAL_UNKNOWN', 'That removal is finished.');
    await go(device, pageId === undefined ? null : new Set([pageId]));
    return view(records()[device] ?? record);
  }

  /** Start or go on with a removal; one run a device at a time. */
  async function go(device: string, only: ReadonlySet<string> | null = null, again = true): Promise<void> {
    const at = progress(device);
    // A run under way stands in for this one only if it goes through these pages and asks as much:
    // Home's own run puts nothing to approvers again, so Try again waits for it and runs after it
    const covers = (under: NonNullable<RemovalWork['running']>) => (under.again || !again)
      && (under.only === null || (only !== null && [...only].every(id => under.only!.has(id))));
    while (at.running && !covers(at.running)) await at.running.done.catch(() => {});
    at.running ??= { done: run(device, only, again).finally(() => { at.running = null; }), only, again };
    return at.running.done;
  }

  // Closed in the middle, Home goes on when it opens again: once, after everything a person waits for
  void ready.catch(() => {}).then(() => {
    const later = setTimeout(() => {
      // One after the other: the first gives Home its new secrets
      if (app.isMember()) {
        void (async () => {
          for (const { device, open } of Object.values(records())) {
            // Also where approvers have the word: they may have said it. Nobody asked, so nothing is put to them again
            const due = open === null || open.some(p => p.reason === 'relink');
            if (due && device !== app.id && !app.signal?.aborted) await go(device, null, false).catch(() => {});
          }
        })();
      }
    }, RESUME_IDLE_MS);
    (later as { unref?: () => void }).unref?.();
    app.signal?.addEventListener('abort', () => clearTimeout(later), { once: true });
  });

  return {
    methods: {
      /** The removals not finished, and how far each page is; `cameBack`: this device came back with a recovery code, and nobody said yet whether another one was lost. */
      'homeRemoval.state': async () => ({
        removals: Object.values(records()).map(view),
        cameBack: await cameBack.get().catch(() => null) === '1',
      }),
      /** No device was lost, or it is dealt with: this device asks no more. */
      'homeRemoval.settled': async () => { await cameBack.set(''); },
      /**
       * Remove one of the person's own devices from Home and all their pages. Answers when it has gone
       * through them; `homeRemoval.state` tells how far it is meanwhile.
       * `dropCode`: somebody else could have the device or the recovery code, so the code stops working first;
       * `notMine`: devices that came in through it (`homeRemoval.code`) and are not the person's, removed as well.
       */
      'homeRemoval.start': async (
        rawDevice: string,
        label = '',
        { dropCode = false, notMine = [] }: { readonly dropCode?: boolean; readonly notMine?: readonly string[] } = {},
      ) => {
        accessHolder();
        if (!app.can('admit')) throw refused('HOME_DEVICE_MANAGER', 'Use a Home device that can manage access.');
        const device = principalOfSubject(deviceSubjectOf(rawDevice));
        const notMineIds = notMine.map(k => principalOfSubject(deviceSubjectOf(k)));
        const member = app.members().find(m => m.principalHex === device);
        if (!records()[device]) {
          if (device === app.id) throw refused('HOME_REMOVAL_SELF', 'This is the device you are using. Remove it from another one of yours.');
          if (!member || member.keyringScope !== undefined || member.accountId === undefined || member.accountId !== own()) {
            throw refused('HOME_REMOVAL_OWN', 'Only your own devices are removed from all your pages.');
          }
          const strangers = dropCode ? cameThroughCodes(app, codes()).filter(d => d.publicKey === device || notMineIds.includes(d.publicKey)) : [];
          if (dropCode) await dropCodes(strangers.map(d => d.publicKey));
          await begun(device, label);
          for (const { publicKey, label: name } of strangers) if (!records()[publicKey]) await begun(publicKey, name);
          await cameBack.set('').catch(() => {});
          const outcome = await settle(device);
          for (const { publicKey } of strangers) if (publicKey !== device) await go(publicKey);
          return outcome;
        }
        return settle(device);
      },
      /** Whether this person has a recovery code, and their devices that came in through it: `homeRemoval.start` with `dropCode` is the moment to remove one that is not theirs. */
      'homeRemoval.code': async () => ({ code: codes().length > 0, through: cameThroughCodes(app, codes()) }),
      /** Go on with a removal that stopped or left pages open; `pageId`: with that page alone. */
      'homeRemoval.continue': async (rawDevice: string, pageId?: string) => {
        accessHolder();
        const device = principalOfSubject(deviceSubjectOf(rawDevice));
        if (!records()[device]) throw refused('HOME_REMOVAL_UNKNOWN', 'That removal is finished.');
        return settle(device, pageId);
      },
      /**
       * Say whose the entries are that nobody could match, by their keys: `mine`, other devices of the
       * person; `gone`, the removed one. The same browser's entries on other pages follow. Then go on.
       */
      'homeRemoval.sort': async (
        rawDevice: string,
        { mine = [], gone = [] }: { readonly mine?: readonly string[]; readonly gone?: readonly string[] },
      ) => {
        accessHolder();
        const device = principalOfSubject(deviceSubjectOf(rawDevice));
        if (!records()[device]) throw refused('HOME_REMOVAL_UNKNOWN', 'That removal is finished.');
        const normKey = (k: string) => (/^[0-9a-f]{128,}$/iu.test(k) ? principalOfSubject(deviceSubjectOf(k)) : k);
        const mineNorm = mine.map(normKey);
        const goneNorm = gone.map(normKey);
        const entries = [...progress(device).pages.values()].flatMap(p => p.unclear ?? []);
        const withBrowsers = (keys: readonly string[]) => [...keys, ...entries.flatMap(e => (keys.includes(e.publicKey) && e.browser !== null ? [e.browser] : []))];
        for (const key of withBrowsers(goneNorm)) named(device).add(key);
        if (mineNorm.length) await note(device, { keep: [...new Set(withBrowsers(mineNorm))] });
        return settle(device);
      },
    },
    access: {
      'homeRemoval.state': 'read',
      'homeRemoval.settled': 'write',
      'homeRemoval.start': 'write',
      'homeRemoval.code': 'read',
      'homeRemoval.continue': 'write',
      'homeRemoval.sort': 'write',
    } satisfies OwnerAccess,
  };
}
