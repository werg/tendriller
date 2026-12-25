// Removing one of the person's own devices from Home and from every page of theirs.
//
// Order (each step is safe to do again, so an interruption goes on where it stopped):
// 1. Home keeps what is under way in its private directory (`homeAccess`, `removals`).
// 2. The host ends that browser's sign-ins and refuses its keys, on Home and on every page: a bridge
//    until the logs have followed. The logs decide.
// 3. Home hands its list's signature on to the devices that stay, removes the device, and renews its
//    own secret (the inbox key the pages' Home keyrings are sealed to).
// 4. Each page, a few at a time: Home's new list first, then the device and the invitations it made
//    leave, and the page's Home keyring is replaced. A page counts as done by what its own log says.
//
// Which entry of a page is which device, the host tells (`browser`, server/src/device-browsers.ts):
// each page origin has its own device key. The host may be wrong or say nothing, so an entry it names
// no browser for, or one Home does not know, is never passed over: it stays open until the person says
// whose it is. A page that approves each device has no Home keyring: the person removes it there. Where
// a page takes the sign-in service's word and Home holds no keyring (a public page, or the keyring is
// gone), Home joins as a device of the owner for the moment of the removal, with a key made for that.
import { LogApplicationSession, MemoryBytesStore, connectLogService, createLogIdentity, deriveLogPrincipal } from '@chronolog/peer-session/log-service';
import { bytesToHex, hexToBytes, principalOfSubject, signHostRequest } from '@chronolog/peer-session';
import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import { HOME_VISIT_GROUP, registersOf, submitAssertions } from './log-grants.mjs';
import { governed } from './log-governance.mjs';
import { HOME_DELEGATION_VIEW, followHomeDelegation, homeDelegationOf, signsHomeList } from './log-home-delegation.mjs';
import { confirmMemberKeys } from './log-member-keys.mjs';
import { homeKeyringIdentity, homeSealRoute, renewHomeKeyring, retireHomeKeyrings } from './log-home-keyring.mjs';
import { cameThroughCodes, madeBy, takeBackCode, takeBackInvites } from './log-made-by.mjs';
import { homeInboxId } from '../contract/keyring.mjs';
import { ownRecoveryCodes } from './log-approval.mjs';
import { removeDevice } from './log-removal.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} App */
/** @typedef {import('./log-primitives.mjs').LogPrincipalIdentity} LogPrincipalIdentity */
/** @typedef {import('./log-home.mjs').PageAccessSummary} PageAccessSummary */
/** @typedef {import('./log-home.mjs').HomePageRoutes} HomePageRoutes */
/** @typedef {NonNullable<PageAccessSummary['members']>[number]} NotedMember */
/**
 * A removal under way, as Home's private directory keeps it.
 * @typedef {object} RemovalRecord
 * @property {string} device The key it has on Home.
 * @property {string} label
 * @property {string | null} browser The host's id of its browser; null when the host noted none.
 * @property {string | null} visit The seed of the keys Home joins pages with for the moment of the removal (hex): Home's program takes it only once the device is out, and the first one stays.
 * @property {string | null} inbox Home's inbox seed as `visit` was taken (hex): the last one the device can know.
 * @property {readonly string[]} keep Browsers and device keys the person said are not this device.
 * @property {readonly OpenPage[] | null} open The pages that still had it when every page was gone through; null until then, so the next opening of Home goes on.
 * @property {number} startedAtMs
 */
/** @typedef {import('./log-home-types.mjs').OpenReason} OpenReason */
/** @typedef {import('./log-home-types.mjs').UnclearEntry} UnclearEntry */
/** @typedef {import('./log-home-types.mjs').RemovalPage} RemovalPage */
/** @typedef {import('./log-home-types.mjs').RemovalView} RemovalView */
/** @typedef {import('./log-home-types.mjs').ListedPage} ListedPage */
/** @typedef {ListedPage & { readonly reason: OpenReason }} OpenPage */
/** @typedef {(device: string) => Promise<{ readonly browser: string | null, readonly pages: readonly ListedPage[], readonly others: readonly ListedPage[] }>} SignOut Ends the sign-ins of the browser that holds a Home device (server/src/home-account-api.ts), and names the person's pages and those of others they are on. */

const RESUME_IDLE_MS = 2_000, MAX_OPEN = 500, PAGES_AT_ONCE = 5, HOLDS_AT_ONCE = 10, PAGE_ID = /^[a-z2-7]{12}$/u;
const VISIT_INFO = 'tendriller/home-visit/v1', VISIT_KEYS = 8;
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const codeOf = (/** @type {unknown} */ error) => String(/** @type {{ code?: unknown } | null} */ (error)?.code ?? '');
const wipe = (/** @type {LogPrincipalIdentity} */ identity) => { identity.signingSeed.fill(0); identity.wrapSecretKey.fill(0); };

/** Run `work` on each item, at most `width` at a time. @template T @param {readonly T[]} items @param {number} width @param {(item: T) => Promise<void>} work */
async function pool(items, width, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(width, queue.length) }, async () => { for (let item; (item = queue.shift()) !== undefined;) await work(item); }));
}

/** Whether `secret` is that of the page's Home keyring `keyring`. @param {Uint8Array} secret @param {string} logId @param {string} keyring */
async function opensAs(secret, logId, keyring) {
  const identity = await homeKeyringIdentity(secret, logId);
  try { return identity.id === principalOfSubject(deviceSubjectOf(keyring)); } finally { secret.fill(0); wipe(identity); }
}

/** @returns {{ reason: OpenReason, message?: string }} */
function reasonOf(/** @type {unknown} */ error) {
  const code = codeOf(error), message = String(/** @type {{ message?: unknown } | null} */ (error)?.message ?? error);
  // Home's list says so before the device's removal is tried
  if (/only the creator|only a confirmed device of whoever made the page|EXPORT_SIGNERS_INVALID/u.test(message)) return { reason: 'made-here' };
  if (code === 'HOME_PAGE_PARANOID') return { reason: 'approves' };
  if (code === 'VIEW_SIGNER_REQUIRED') return { reason: 'new-here' };
  if (code === 'HOME_REMOVAL_FIRST') return { reason: 'home-first' };
  if (code === 'HOME_PAGE_QUORUM') return { reason: 'quorum' };
  if (code === 'HOME_PAGE_UNLINKED' || code === 'HOME_SEAL_UNKNOWN') return { reason: 'unlinked' };
  if (code.startsWith('AUTHORITY_')) return { reason: 'refused', message };
  return { reason: 'unreachable', message };
}

/** What the log answers when another device changed the same keys, or replaced the page's Home keyring, in the same moment. */
const OVERTAKEN = new Set(['AUTHORITY_MALFORMED', 'AUTHORITY_UNAUTHORIZED', 'HOME_PAGE_UNLINKED', 'HOME_SEAL_UNKNOWN']);
/** Act; when another device was faster, take in what it did and act again. @template T @param {() => Promise<T>} act @param {() => Promise<unknown>} catchUp @returns {Promise<T>} */
async function inStep(act, catchUp) {
  for (let tries = 1; ; tries += 1) {
    try { return await act(); } catch (error) {
      if (!OVERTAKEN.has(codeOf(error)) || tries === 3) throw error;
      await catchUp();
    }
  }
}

/**
 * Home's `homeRemoval.*` methods.
 * @param {App} app Home's log.
 * @param {object} options
 * @param {Promise<unknown>} options.ready
 * @param {HomePageRoutes | null} options.pages
 * @param {() => NonNullable<import('@chronolog/peer-session/log-service').OpenLogApplicationOptions['sandbox']>} [options.sandbox] Makes the sandbox of each page's log opened here.
 * @param {SignOut | null} options.signOut
 * @param {() => void} options.accessHolder Refuses unless this device holds Home's private directory.
 * @param {() => Record<string, RemovalRecord>} options.records
 * @param {() => string | null} options.inboxSeed Home's inbox seed now.
 * @param {() => Promise<string>} options.inboxKey The public half of Home's present inbox key, published to the account.
 * @param {() => Promise<unknown>} options.renewInbox Makes and publishes a new inbox key.
 * @param {(logId: string, seal: import('./log-home-keyring.mjs').HomeSeal) => Promise<Uint8Array>} options.openSeal A page's keyring secret from its seal, by the present inbox key or one before it.
 * @param {(logId: string) => { readonly secret: string, readonly origin: string, readonly pageId: string } | undefined} options.linkOf
 * @param {(pageId: string) => void} options.forget Closes what Home holds open of a page.
 * @param {() => Promise<unknown>} options.publishList
 * @param {() => Promise<unknown>} options.forgetCode Has the account forget its copy of the recovery code.
 * @param {import('./log-home-delegation.mjs').DeviceNote} options.cameBack `'1'` since this device came back with a recovery code.
 */
export function homeRemovalExtensions(app, { ready, pages, sandbox, signOut, accessHolder, records, inboxSeed, inboxKey: presentInbox, renewInbox, openSeal, linkOf, forget, publishList, forgetCode, cameBack }) {
  /** @type {Map<string, { running: Promise<void> | null, home: RemovalView['home'], pages: Map<string, RemovalPage>, summaries: Map<string, PageAccessSummary>, everyBrowser: boolean, others: readonly ListedPage[], skipped: Set<string>, homeBrowsers: ReadonlySet<string> }>} */
  const work = new Map();
  const own = () => registersOf(app)?.accounts.get(app.id) ?? null;
  const save = async (/** @type {string} */ command, /** @type {object} */ input) => {
    const { outcome, rejectionCode } = await (await app.write('homeAccess', command, { command, arguments: input })).materialized();
    if (outcome !== 'accepted') throw refused('HOME_REMOVAL_REFUSED', `Home did not take this step (${rejectionCode ?? outcome}). Try again.`);
  };
  const codes = () => ownRecoveryCodes(app).map(k => k.principalHex);
  /** Whether taking this person's recovery code back waits for other approvers. */
  const codeLeaving = () => { const mine = codes(); return app.proposals().some(p => p.assertions.some(a => a.relation === 'revoke_keyring' && mine.includes(a.principalHex))); };
  const begun = (/** @type {string} */ device, /** @type {string} */ label) => save('removal', { device, label: label.slice(0, 200) });
  /** Note how far a removal is; what comes back is what Home has of it then: null once another device finished it. @param {string} device @param {Partial<RemovalRecord>} change @returns {Promise<RemovalRecord | null>} */
  const note = async (device, change) => { await save('removal-step', { device, ...change }); return records()[device] ?? null; };
  /**
   * The person's recovery codes stop working, before Home has its new secrets. The devices that came in
   * through one and are not theirs (`notMine`) leave Home with it: later no device from before could
   * remove them. Where others confirm it first, the removal waits for them (`codeLeaving`).
   */
  async function dropCodes(/** @type {readonly string[]} */ notMine) {
    if (!app.can('admin')) throw refused('HOME_DEVICE_MANAGER', 'Use a Home device that can manage access.');
    let waits = false;
    for (const code of codes()) { const outcome = await takeBackCode(app, code, notMine); waits ||= outcome.applied === false && !outcome.proposed.applied; }
    if (!waits) await forgetCode();
  }
  const onHome = (/** @type {string} */ device) => app.members().some(m => m.principalHex === device);
  /** Keys and browsers the person said are the removed device's. @type {Map<string, Set<string>>} */
  const said = new Map();
  const named = (/** @type {string} */ device) => { let keys = said.get(device); if (!keys) said.set(device, keys = new Set()); return keys; };
  const progress = (/** @type {string} */ device) => {
    let at = work.get(device);
    if (!at) work.set(device, at = { running: null, home: { state: onHome(device) ? 'waiting' : 'done' }, pages: new Map((records()[device]?.open ?? []).map(({ id, title, url, reason }) => [id, { pageId: id, title, url, state: 'open', reason }])), summaries: new Map(), everyBrowser: false, others: [], skipped: new Set(), homeBrowsers: new Set() });
    return at;
  };
  /** @returns {RemovalView} */
  const view = (/** @type {RemovalRecord} */ record) => {
    const at = progress(record.device), done = records()[record.device] === undefined;
    // Whichever device finished it, each page had removed the device
    const list = [...at.pages.values()].map(p => (done && p.state !== 'done' ? { pageId: p.pageId, url: p.url, title: p.title, state: /** @type {const} */ ('done') } : p));
    return { device: record.device, label: record.label, startedAtMs: record.startedAtMs, running: at.running !== null, home: done ? { state: 'done' } : at.home, pages: list, others: at.others, everyBrowser: at.everyBrowser, done };
  };

  /** What the person's other Home devices are known by: an entry elsewhere that names another browser is unclear. */
  const homeBrowsers = (/** @type {PageAccessSummary | undefined} */ home, /** @type {RemovalRecord} */ record) =>
    new Set((home?.members ?? []).flatMap(m => (m.browser && m.browser !== record.browser && m.publicKey !== record.device ? [m.browser] : [])));

  /**
   * Open the page's log as `identity`. What one opening read of the log serves the next (`read`): a
   * page is opened as its old Home keyring, then as the new one.
   * @param {string} pageId @param {string} logId @param {LogPrincipalIdentity} identity
   * @param {{ store: MemoryBytesStore, genesis: Awaited<ReturnType<import('@chronolog/peer-session/log-service').LogServiceApi['genesisOf']>> | null }} [read]
   */
  async function openAs(pageId, logId, identity, read = { store: new MemoryBytesStore(), genesis: null }) {
    const routes = /** @type {HomePageRoutes} */ (pages);
    const host = connectLogService(routes.logUrl(pageId), { fetch: routes.fetch, signals: false });
    const reader = signHostRequest({ action: 'read', to: host.address, logId, body: null, issuedAtMs: Date.now(), signer: identity });
    read.genesis ??= await host.genesisOf(logId, { reader });
    const page = await LogApplicationSession.open({ genesis: read.genesis, identity, host, store: read.store, syncIntervalMs: 0, ...(sandbox ? { sandbox: sandbox() } : {}) });
    return { page, close: async () => { await page.close().catch(() => {}); wipe(identity); } };
  }
  /** The keys Home joins a page with, in the order it uses them up: each serves one visit. */
  const visitor = (/** @type {RemovalRecord} */ record, /** @type {string} */ logId, /** @type {number} */ n) => {
    if (record.visit === null) throw refused('HOME_REMOVAL_FIRST', 'The device leaves Home first.');
    const seed = hexToBytes(record.visit);
    try { return deriveLogPrincipal(seed, `${VISIT_INFO}/${n}`, { salt: hexToBytes(logId) }); } finally { seed.fill(0); }
  };

  /**
   * Act on the page's log as a device of the owner, for the length of `act`. The key leaves the log in
   * every case: one an earlier visit left behind (Home closed in the middle) is the first to go.
   * @template T
   * @param {RemovalRecord} record @param {string} pageId @param {string} logId @param {(page: App) => Promise<T>} act
   */
  async function visiting(record, pageId, logId, act) {
    for (let n = 0; n < VISIT_KEYS; n += 1) {
      const { page, close } = await openAs(pageId, logId, visitor(record, logId, n));
      try {
        await page.sync().catch(() => {});
        if (registersOf(page)?.revoked.has(page.id)) continue; // used up
        if (!page.isMember()) {
          if (registersOf(page)?.quorum) throw refused('HOME_PAGE_QUORUM', 'Several people confirm changes here.');
          if (page.admissionMode === 'approval') throw refused('HOME_PAGE_PARANOID', 'This page approves every device.');
          const attestation = await /** @type {HomePageRoutes} */ (pages).json(pageId, 'attest', { deviceHex: page.publicKeyHex });
          await page.join({ accountId: /** @type {string} */ (own()), attestation });
        }
        const mark = { relation: /** @type {const} */ ('group_member'), group: HOME_VISIT_GROUP, member: deviceSubjectOf(page.publicKeyHex) };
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
  function sortEntries(/** @type {App} */ page, /** @type {PageAccessSummary} */ summary, /** @type {RemovalRecord} */ record, /** @type {ReadonlySet<string>} */ known) {
    const noted = new Map((summary.members ?? []).map(m => /** @type {[string, NotedMember]} */ ([m.publicKey, m]))), account = own();
    const theirs = page.members().filter(m => m.accountId === account && m.keyringScope === undefined && m.principalHex !== page.id);
    // One browser has one key a page: of two entries said to be the same one, neither is taken for known
    const browsers = theirs.flatMap(m => noted.get(m.principalHex)?.browser ?? []), doubled = new Set(browsers.filter((b, i) => browsers.indexOf(b) !== i));
    /** @type {string[]} */
    const remove = [];
    /** @type {UnclearEntry[]} */
    const unclear = [];
    for (const m of theirs) {
      const { browser = null, notedAtMs = null } = noted.get(m.principalHex) ?? {};
      if (m.principalHex === record.device || named(record.device).has(m.principalHex) || (browser !== null && (browser === record.browser || named(record.device).has(browser)))) remove.push(m.principalHex);
      else if (!record.keep.includes(m.principalHex) && !(browser !== null && !doubled.has(browser) && (known.has(browser) || record.keep.includes(browser)))) {
        unclear.push({ publicKey: m.principalHex, browser: browser !== null && doubled.has(browser) ? null : browser, notedAtMs, label: m.displayName ?? '' });
      }
    }
    return { remove, unclear, left: theirs.length - remove.length };
  }

  /**
   * One page: what its log says at the end decides.
   * @param {RemovalRecord} record @param {string} pageId @param {PageAccessSummary} summary @param {ReadonlySet<string>} known @param {string | null} inboxKey Home's present inbox key (null: the device can still know it)
   * @returns {Promise<Omit<RemovalPage, 'pageId' | 'url' | 'title'>>}
   */
  async function clean(record, pageId, summary, known, inboxKey) {
    const logId = /** @type {string} */ (summary.logId), seal = summary.homeSeal ?? null;
    let invites = 0;
    /** Home's list, then the device and what it can come back with. @param {App} page */
    const act = async page => {
      if (homeDelegationOf(page, app.logId) && app.session.host) await followHomeDelegation(page, app.session.host);
      const { remove, unclear, left } = sortEntries(page, summary, record, known);
      let waits = false;
      for (const key of remove) waits ||= !(await governed(page, () => page.removeDevice(key))).applied;
      const gone = [record.device, ...remove];
      invites += await takeBackInvites(page, (await madeBy(page, gone)).invites);
      return { unclear, left, waits, stays: page.members().some(m => gone.includes(m.principalHex)) };
    };
    /** @returns {Omit<RemovalPage, 'pageId' | 'url' | 'title'>} */
    const told = (/** @type {Awaited<ReturnType<typeof act>>} */ { unclear, left, waits, stays }) => ({
      ...(waits ? { state: 'open', reason: 'quorum' } : stays ? { state: 'open', reason: 'refused' } : unclear.length ? { state: 'open', reason: 'unclear', unclear } : { state: 'done' }),
      left, ...(invites ? { invites } : {}),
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
      const browsers = new Map();
      for (const m of theirs) if (m.browser) browsers.set(m.browser, (browsers.get(m.browser) ?? 0) + 1);
      const remove = [], unclear = [];
      for (const m of theirs) {
        if (m.publicKey === record.device || (record.browser && m.browser === record.browser && browsers.get(m.browser) === 1)) remove.push(m.publicKey);
        else if (!known.has(m.publicKey) && (!m.browser || !known.has(m.browser) || browsers.get(m.browser) > 1)) unclear.push({ publicKey: m.publicKey, browser: m.browser ?? null, label: '', notedAtMs: m.notedAtMs ?? null });
      }
      return remove.length || unclear.length ? { state: 'open', reason: 'approves', unclear, left: theirs.length } : { state: 'done', left: theirs.length };
    }
    if (!summary.homeLinked || !seal) {
      // (On a private page the first device that manages it then links it to Home again)
      return told(await visiting(record, pageId, logId, act));
    }
    const inbox = inboxKey && await homeInboxId(inboxKey);
    const sealed = homeSealRoute(/** @type {HomePageRoutes} */ (pages), pageId);
    /** By the seal the host holds now; Home's directory may still have the secret of the keyring before. */
    const secretOf = async () => {
      const link = linkOf(logId), stored = await sealed();
      if (!stored) throw refused('HOME_PAGE_UNLINKED', 'This page has no link to Home.');
      return openSeal(logId, stored).catch(error => { if (link) return hexToBytes(link.secret); throw error; });
    };
    const read = { store: new MemoryBytesStore(), genesis: null };
    /** Act as the page's Home keyring. @template T @param {Uint8Array} secret @param {(page: App) => Promise<T>} run */
    const asHome = async (secret, run) => {
      const { page, close } = await openAs(pageId, logId, await homeKeyringIdentity(secret, logId), read);
      try {
        await page.sync();
        if (!page.isMember()) throw refused('HOME_PAGE_UNLINKED', 'Home’s keyring is gone from this page.');
        const answer = await run(page);
        // This session goes with its keys: the keyring must find those it made for the page
        await confirmMemberKeys(page, page.publicKeyHex);
        return answer;
      } finally { await close(); }
    };
    const link = linkOf(logId);
    // The secret Home's directory has is the page's present one: its seal has nothing to add
    let secret = link && await opensAs(hexToBytes(link.secret), logId, seal.keyring) ? hexToBytes(link.secret) : await secretOf();
    try {
      /** @type {unknown} */
      let failed = null;
      if (seal.inbox !== inbox && inboxKey) {
        try {
          const next = await asHome(secret, page => renewHomeKeyring(page, { homeInbox: inboxKey, seal: sealed }));
          secret.fill(0);
          // Another administrator's device renewed it first: its seal names the keyring that counts
          secret = next ?? await secretOf();
        } catch (error) { if (OVERTAKEN.has(codeOf(error))) throw error; failed = error; }
      }
      return await asHome(secret, async page => {
        const outcome = told(await act(page));
        if (failed) return { ...outcome, state: 'open', ...reasonOf(failed) };
        if (!inboxKey) return { ...outcome, state: 'open', reason: 'home-first' };
        if (link && link.secret !== bytesToHex(secret)) await save('link', { logId, origin: link.origin, pageId: link.pageId, secret: bytesToHex(secret) });
        await retireHomeKeyrings(page);
        return outcome;
      });
    } finally { secret.fill(0); forget(pageId); }
  }

  /** The device, out of Home: what is left to do on the pages, once Home's log has removed it (null: it has not, or another device finished it all). @returns {Promise<RemovalRecord | null>} */
  async function leaveHome(/** @type {RemovalRecord} */ record) {
    const at = progress(record.device);
    if (onHome(record.device)) {
      // The list's signing first: nothing the device signs after counts. Devices of an administrator sign none
      const views = app.session.host && signsHomeList(app) ? [HOME_DELEGATION_VIEW] : [];
      const outcome = await inStep(() => governed(app, async () => { if (onHome(record.device)) await removeDevice(app, record.device, undefined, views); }), () => app.sync());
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

  async function run(/** @type {string} */ device, /** @type {ReadonlySet<string> | null} */ only = null) {
    let record = records()[device];
    if (!record || !pages || !signOut) return;
    const at = progress(device), routes = pages;
    const set = (/** @type {string} */ pageId, /** @type {Partial<RemovalPage>} */ change) => {
      const { url = null, title = null } = at.pages.get(pageId) ?? {};
      at.pages.set(pageId, { pageId, url, title, state: 'waiting', ...change });
    };
    try {
      const { browser, pages: listed, others } = await signOut(device);
      Object.assign(at, { everyBrowser: browser === null, others });
      if (browser !== record.browser) { const noted = await note(device, { browser }); if (noted === null) return; record = noted; }
      const mine = listed.filter(p => PAGE_ID.test(p.id) && (!only || only.has(p.id) || at.skipped.size === 0 || at.skipped.has(p.id))), ids = mine.map(p => p.id);
      for (const { id: pageId, title, url } of mine) at.pages.set(pageId, { pageId, title, url, state: 'waiting' });
      await pool(ids, HOLDS_AT_ONCE, async pageId => {
        try { at.summaries.set(pageId, (await routes.json(pageId, 'hold-devices', { browser, keys: [device, ...[...named(device)].filter(key => key.length > 32)] })).access); } catch (error) { set(pageId, { state: 'open', ...reasonOf(error) }); }
      });
      let homeDone = false;
      try { const left = await leaveHome(record); homeDone = left !== null; record = left ?? record; } catch (error) { at.home = { state: 'open', ...(codeLeaving() ? { reason: /** @type {const} */ ('quorum') } : reasonOf(error)) }; }
      // Another device was at it too, and finished
      if (!records()[device]) return;
      const home = [...at.summaries.values()].find(s => s.logId === app.logId);
      if (home) at.homeBrowsers = homeBrowsers(home, record);
      const known = at.homeBrowsers;
      // Home itself, and pages without a log, have nothing more to do
      for (const [pageId, summary] of at.summaries) if (summary.logId === null || summary.logId === app.logId) {
        at.skipped.add(pageId);
        at.summaries.delete(pageId); at.pages.delete(pageId); }
      // Where a thief could do most first: private areas, and other people
      const weight = (/** @type {string} */ id) => { const s = at.summaries.get(id), others = new Set((s?.members ?? []).map(m => m.accountId)).size > 1; return (s?.private ? 2 : 0) + (others ? 1 : 0); };
      const todo = ids.filter(id => at.summaries.has(id)).sort((a, b) => weight(b) - weight(a));
      await pool(todo, PAGES_AT_ONCE, async pageId => {
        set(pageId, { state: 'working' });
        try {
          // Several of the person's devices may be at it, each with new secrets for Home: act by those Home has at this moment
          set(pageId, await inStep(async () => clean(/** @type {RemovalRecord} */ (record), pageId, /** @type {PageAccessSummary} */ (at.summaries.get(pageId)), known, homeDone && inboxSeed() !== null ? await presentInbox() : null),
            async () => { await app.sync(); at.summaries.set(pageId, await routes.json(pageId, 'access')); }));
        } catch (error) { set(pageId, { state: 'open', ...reasonOf(error) }); }
      });
      const every = listed.every(p => !PAGE_ID.test(p.id) || at.skipped.has(p.id) || at.pages.get(p.id)?.state === 'done');
      if (homeDone && every) return await save('removal-done', { device });
      if (only) return;
      const open = [...at.pages.values()].flatMap(p => (p.state === 'open' && p.reason ? [{ id: p.pageId, title: p.title, url: p.url ?? '', reason: p.reason }] : []));
      // Cut off from a page: the next opening of Home tries by itself, as it does when it was closed midway
      await note(device, { open: homeDone && !open.some(p => p.reason === 'unreachable') ? open.slice(0, MAX_OPEN) : null });
    } catch (error) { at.home = { state: 'open', ...reasonOf(error) }; }
  }
  /** Go through what is left, and answer how it stands. @param {string} device @param {string} [pageId] */
  async function settle(device, pageId) {
    const record = records()[device];
    if (!record) throw refused('HOME_REMOVAL_UNKNOWN', 'That removal is finished.');
    await go(device, pageId === undefined ? null : new Set([pageId]));
    return view(records()[device] ?? record);
  }

  /** Start or go on with a removal; one run a device at a time. */
  async function go(/** @type {string} */ device, /** @type {ReadonlySet<string> | null} */ only = null) {
    const at = progress(device);
    at.running ??= run(device, only).finally(() => { at.running = null; });
    return at.running;
  }
  // Closed in the middle, Home goes on when it opens again: once, after everything a person waits for
  void ready.catch(() => {}).then(() => {
    const later = setTimeout(() => {
      // One after the other: the first gives Home its new secrets
      if (app.isMember()) void (async () => { for (const { device, open } of Object.values(records())) if (open === null && device !== app.id && !app.signal?.aborted) await go(device).catch(() => {}); })();
    }, RESUME_IDLE_MS);
    /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (later)).unref?.();
    app.signal?.addEventListener('abort', () => clearTimeout(later), { once: true });
  });

  return {
    methods: {
      /** The removals not finished, and how far each page is; `cameBack`: this device came back with a recovery code, and nobody said yet whether another one was lost. */
      'homeRemoval.state': async () => ({ removals: Object.values(records()).map(view), cameBack: await cameBack.get().catch(() => null) === '1' }),
      /** No device was lost, or it is dealt with: this device asks no more. */
      'homeRemoval.settled': async () => { await cameBack.set(''); },
      /**
       * Remove one of the person's own devices from Home and all their pages. Answers when it has gone
       * through them; `homeRemoval.state` tells how far it is meanwhile.
       * @param {string} rawDevice @param {string} [label]
       * @param {{ readonly dropCode?: boolean, readonly notMine?: readonly string[] }} [how] `dropCode`: somebody
       *   else could have the device or the recovery code, so the code stops working first; `notMine`: devices
       *   that came in through it (`homeRemoval.code`) and are not the person's, removed as well.
       */
      'homeRemoval.start': async (rawDevice, label = '', { dropCode = false, notMine = [] } = {}) => {
        accessHolder();
        if (!app.can('admit')) throw refused('HOME_DEVICE_MANAGER', 'Use a Home device that can manage access.');
        const device = principalOfSubject(deviceSubjectOf(rawDevice));
        const notMineIds = notMine.map(k => principalOfSubject(deviceSubjectOf(k)));
        const member = app.members().find(m => m.principalHex === device);
        if (!records()[device]) {
          if (device === app.id) throw refused('HOME_REMOVAL_SELF', 'This is the device you are using. Remove it from another one of yours.');
          if (!member || member.keyringScope !== undefined || member.accountId === undefined || member.accountId !== own()) throw refused('HOME_REMOVAL_OWN', 'Only your own devices are removed from all your pages.');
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
      /** Go on with a removal that stopped or left pages open; `pageId`: with that page alone. @param {string} rawDevice @param {string} [pageId] */
      'homeRemoval.continue': async (rawDevice, pageId) => {
        accessHolder();
        const device = principalOfSubject(deviceSubjectOf(rawDevice));
        if (!records()[device]) throw refused('HOME_REMOVAL_UNKNOWN', 'That removal is finished.');
        return settle(device, pageId);
      },
      /**
       * Say whose the entries are that nobody could match, by their keys: `mine`, other devices of the
       * person; `gone`, the removed one. The same browser's entries on other pages follow. Then go on.
       * @param {string} rawDevice @param {{ readonly mine?: readonly string[], readonly gone?: readonly string[] }} answer
       */
      'homeRemoval.sort': async (rawDevice, { mine = [], gone = [] }) => {
        accessHolder();
        const device = principalOfSubject(deviceSubjectOf(rawDevice));
        if (!records()[device]) throw refused('HOME_REMOVAL_UNKNOWN', 'That removal is finished.');
        const normKey = (/** @type {string} */ k) => (/^[0-9a-f]{128,}$/iu.test(k) ? principalOfSubject(deviceSubjectOf(k)) : k);
        const mineNorm = mine.map(normKey), goneNorm = gone.map(normKey);
        const entries = [...progress(device).pages.values()].flatMap(p => p.unclear ?? []);
        const withBrowsers = (/** @type {readonly string[]} */ keys) => [...keys, ...entries.flatMap(e => (keys.includes(e.publicKey) && e.browser !== null ? [e.browser] : []))];
        for (const key of withBrowsers(goneNorm)) named(device).add(key);
        if (mineNorm.length) await note(device, { keep: [...new Set(withBrowsers(mineNorm))] });
        return settle(device);
      },
    },
    access: /** @type {import('./log-primitives.mjs').OwnerAccess} */ ({ 'homeRemoval.state': 'read', 'homeRemoval.settled': 'write', 'homeRemoval.start': 'write', 'homeRemoval.code': 'read', 'homeRemoval.continue': 'write', 'homeRemoval.sort': 'write' }),
  };
}
