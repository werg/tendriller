// A page's application session over its log service (`/_tendril/log/*` on the page origin): the
// Worker-side opener every browser page, native owner and agent uses. It finds the page's log
// (or, as the page's signed-in owner, creates it), keeps the device's state in its store, joins
// with the host's sign-in attestation when the device is not a member yet, and binds the app's
// topics to its pinned modules on-log.
import {
  LogApplicationSession,
  connectLogService,
  createLog,
  createLogIdentity,
  decodeLogWire,
  encodeLogWire,
  generateEpochKey,
  groupAdmits,
  groupEpoch,
  seedStandardModules,
} from '@chronolog/peer-session/log-service';
import { declaredGroups, groupDomainName, groupedTopics, logGroupPolicy } from './log-groups.mjs';
import { forkOrigin, keepFollowPlace, layoutTopics, seedForkLog } from './log-forks.mjs';
import { linkPageToHome } from './log-home-keyring.mjs';
import { followHomeDelegation, followRosterDelegation, homeDelegationSource, rosterDelegationSource } from './log-home-delegation.mjs';
import { syncCentralAccess } from './log-central-access.mjs';
import { retireInviteKeyrings } from './log-invite-keyring.mjs';
import { pageNames } from './log-names.mjs';
import { createIcePolicy, pageIceFetch } from './ice-policy.mjs';

const IDENTITY_KEY = 'tendriller/log-identity';
const PAGE_GROUP_KEY = 'tendriller/log-page-group';
/** What the last open learned (the host's page info and the log's genesis), to open offline. */
const PAGE_OPENED_KEY = 'tendriller/log-page-opened';
const textEncoder = new TextEncoder();

/** The device's log identity in its store: made once, kept with the device's other state. */
export async function deviceLogIdentity(store, { accountId } = {}) {
  const stored = await store.get(IDENTITY_KEY);
  if (stored) {
    const identity = decodeLogWire(new TextDecoder().decode(stored));
    return accountId && identity.accountId !== accountId ? { ...identity, accountId } : identity;
  }
  const identity = createLogIdentity(accountId ? { accountId } : undefined);
  await store.put(IDENTITY_KEY, textEncoder.encode(encodeLogWire(identity)));
  return identity;
}

/** A fetch that never reached the host (offline, DNS, reset), as opposed to a host's refusal. */
const unreachable = error => error?.name === 'TypeError' || error?.name === 'NetworkError'
  || /^LOG_SERVICE_UNREACHABLE/u.test(String(error?.message ?? '')) || [502, 503, 504].includes(error?.status)
  || (typeof navigator !== 'undefined' && navigator.onLine === false);

/** The host answered that it does not hold the log (its copy deleted, or its store lost). */
const hostLost = error => /^LOG_NOT_FOUND/u.test(String(error?.message ?? ''));

/** Whether a session can link peers: a link factory was given, or the realm has WebRTC. */
const meshes = peers => peers !== false && Boolean(peers?.endpoint || peers?.createPeerConnection || typeof globalThis.RTCPeerConnection === 'function');

/** The page waits for a device that holds its log's whole history to give the host its log back. */
const awaitingRestore = logId => Object.assign(
  Error("This page's host lost its log. It is waiting for a device or agent of an administrator that holds the page's history to open it and restore it."),
  { code: 'PAGE_LOG_AWAITING_RESTORE', logId });

async function readJson(response) {
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!response.ok) {
    const error = Object.assign(Error(body?.message ?? body?.error ?? `The page host answered ${response.status}`), {
      code: body?.code ?? (response.status >= 500 ? 'host_unavailable' : `http_${response.status}`),
      status: response.status,
    });
    throw error;
  }
  return body;
}

/**
 * Whom a page device believes about derivations (machine runs, `chronolog:derive`), as
 * `LogApplicationSession.open({ derive })` takes it:
 * - `'execute'` (and when unset): it runs every derivation itself.
 * - `'submitters'`: the device that submits a command runs it and signs the result; every device
 *   takes a result some signer claimed, and runs it itself when none did or two disagree (a
 *   dispute). A false claim only stands when a command's own submitter lies about it, so it reaches
 *   no further than what that person may write anyway: the topics' own rules still check every
 *   write. Nothing has to stay on: no device runs commands for others.
 * Anything else is passed on as Chronolog's own `{ policy, attest? }`.
 */
/**
 * How this device runs derivations, added to whom it believes (`pageDerive`): a run lane stops an
 * aborted one-shot run at once (`createBrowserWasiRunLane` in a Worker, `createNodeWasiRunLane` in
 * Node), and `processProofs` checks process proofs (its `loadVerifier` is called when a proof is
 * first checked, never at open).
 */
export function pageRunOptions(derive, { runLane, processProofs } = {}) {
  if (!runLane && !processProofs) return derive;
  return { ...(derive ?? { policy: { mode: 'execute' } }), ...(runLane ? { runLane } : {}), ...(processProofs ? { processProofs } : {}) };
}

export function pageDerive(derive) {
  if (derive === undefined || derive === null || derive === 'execute') return null;
  if (derive === 'submitters') return { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 }, attest: true };
  if (typeof derive === 'object' && derive.policy && typeof derive.policy.mode === 'string') return derive;
  throw Object.assign(Error(`derive must be 'execute', 'submitters' or { policy }, not ${JSON.stringify(derive)}`), { code: 'PAGE_LOG_DERIVE_INVALID' });
}

/** The page's log as its host knows it, and who the caller is to the page. */
export async function fetchPageLog(base, { fetch: doFetch = fetch, signal } = {}) {
  return readJson(await doFetch(new URL('_tendril/log/page', base), { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) }));
}

// The log service does not inject a kernel replay verdict. A writer must
// never supply that verdict. Check proofs locally and resolve disputes
// through the standard reducer's independently signed verifier quorum.
const PAGE_BUILDERS_PROGRAM = `import { attestedBuilders } from 'chronolog/builders';
export default {
  reduce(state, tx, ctx) {
    if (tx.payload?.action === 'prove') return { ok: false, code: 'builder_quorum_required' };
    return attestedBuilders.reduce(state, tx, ctx);
  },
  query(state, input) { return attestedBuilders.query(state, input); },
};`;

// Only a settled policy under the standard governance binding may authorize
// a public cache hit. Check the live policy again before using a restored tree.
export async function readPageBuilderPolicy(app) {
  if (app.genesis.domains.some(domain => domain.label !== 'public')) throw new Error('PAGE_COMPUTE_PRIVATE');
  await app.sync();
  const topic = '$builders';
  const imports = await contentImports(app.cas, { 'page/builders': PAGE_BUILDERS_PROGRAM });
  const binding = app.session.authority?.latest().registers.bindings.get(topic);
  if (binding?.module !== imports['page/builders'] || binding.exportName !== 'default' ||
      !sameStringMap(imports, binding.imports) || !sameStringMap({}, binding.builtins)) throw new Error('PAGE_BUILDERS_BINDING');
  const result = await app.session.queryFinal(app.session.domainOfTopic(topic), topic, {});
  if (result.kind !== 'final') throw new Error('PAGE_BUILDERS_UNSETTLED');
  if (result.binding.programHash !== binding.programHash) throw new Error('PAGE_BUILDERS_BINDING');
  const { builders, auditors, threshold, distrusted, challenges, requireAudit, quorum } = result.value;
  const eligible = key => !Object.hasOwn(distrusted, key);
  const trustedSigners = new Set(builders.filter(eligible));
  const trustedAuditors = new Set(auditors.filter(eligible));
  const disputed = new Set(Object.keys(challenges).filter(id => challenges[id].status !== 'claim-upheld'));
  const disputedDerivations = new Set([...disputed].map(id => challenges[id].drvRef));
  return { trustedSigners, trustedAuditors, disputed, disputedDerivations, threshold, requireAudit, quorum };
}

/** Run the kernel verifier locally. Participants vote on the independently
 * recomputed output. Never relay an untrusted verdict as a governance command. */
export async function verifyPageBuilderStep(app, { claim, proof }) {
  const { verifyClaim, verifyReplayStep } = await import('@chronolog/peer-session/kernel');
  if (!verifyClaim(claim, 'build') || !claim.payload.steps || proof?.steps !== claim.payload.steps)
    throw new Error('PAGE_BUILD_PROOF_INVALID');
  const { drvRef, outputRef, runtime } = claim.payload;
  return verifyReplayStep({ cas: app.cas, proof, derivation: { drvRef, outputRef, runtime }, fuelBudget: 10_000_000 });
}

/** The page log's Git source topic (contract/source.mjs `SOURCE_TOPIC`). */
export const PAGE_SOURCE_TOPIC = 'source';

/**
 * The domains of a new page log: the app's topics in one domain, encrypted under one key group
 * unless the page is public, and each declared group's topics in a domain of their own
 * (`g-<label>`), encrypted under the group's key group (`groupIds[label]`).
 */
export function pageLogDomains({ topics, privateLog, group, groups = {}, groupIds = {} }) {
  const names = Object.keys(topics ?? {}).sort();
  if (names.length === 0) throw Object.assign(Error('A page log needs at least one topic'), { code: 'PAGE_LOG_NO_TOPICS' });
  const declared = Object.values(groups);
  if (declared.length && !privateLog) throw Object.assign(Error('A public page has no key groups: declare groups on a private page'), { code: 'PAGE_LOG_GROUPS_PUBLIC' });
  for (const decl of declared) {
    for (const topic of decl.topics) {
      if (topic !== PAGE_SOURCE_TOPIC && !Object.hasOwn(topics, topic)) throw Object.assign(Error(`groups.${decl.label} names topic ${topic}, which the page does not define`), { code: 'PAGE_LOG_GROUP_TOPIC_UNKNOWN' });
    }
  }
  const grouped = groupedTopics(groups);
  // A topic that names a `domain` folds apart from the app's topics: a fact it waits on (content
  // not fetched yet, a derivation awaiting attestation) stalls only that domain. It has the app
  // domain's key (none on a public page).
  const named = new Map();
  for (const name of names) {
    const domain = topics[name]?.domain;
    if (domain === undefined) continue;
    if (typeof domain !== 'string' || !TOPIC_DOMAIN_RE.test(domain) || domain === 'app') {
      throw Object.assign(Error(`Topic ${name} names domain ${JSON.stringify(domain)}: a domain is 1–16 lowercase letters and digits, starting with a letter, other than app`), { code: 'PAGE_LOG_DOMAIN_INVALID' });
    }
    if (grouped.has(name)) throw Object.assign(Error(`Topic ${name} is in a key group and names a domain: a group's topics fold in the group's domain`), { code: 'PAGE_LOG_DOMAIN_INVALID' });
    named.set(domain, [...(named.get(domain) ?? []), name]);
  }
  // Every page log has a `source` topic for its Git repository (contract/source.mjs), bound on
  // first use: public on a public page, under the page's key on a private one — unless a declared
  // group explicitly owns `source`, in which case it folds in that group's domain only.
  const defaults = [...new Set([
    ...names.filter(n => !grouped.has(n) && topics[n]?.domain === undefined),
    ...(grouped.has(PAGE_SOURCE_TOPIC) ? [] : [PAGE_SOURCE_TOPIC]),
  ])].sort();
  const label = privateLog ? group : 'public';
  return [
    { domain: 'app', label, isDefaultDomain: true, topics: defaults, order: 'authored' },
    ...[...named].sort(([a], [b]) => (a < b ? -1 : 1)).map(([domain, list]) => ({ domain, label, isDefaultDomain: false, topics: list.sort(), order: 'authored' })),
    ...declared.map(decl => ({ domain: groupDomainName(decl.label), label: groupIds[decl.label], isDefaultDomain: false, topics: decl.topics, order: 'authored' })),
  ];
}

const TOPIC_DOMAIN_RE = /^[a-z][a-z0-9]{0,15}$/u;

/** Whether a log's creator is one of the members a group policy admits (else it leaves the group unkeyed). */
function creatorHolds(identity, policy) {
  const account = identity.accountId;
  const regs = {
    roles: new Map([[identity.publicKeyHex, 'owner']]),
    accounts: new Map(account ? [[identity.publicKeyHex, account]] : []),
    accountRoles: new Map(account ? [[account, 'owner']] : []),
    openJoins: new Map(), settledJoins: new Map(), revoked: new Set(), ownerGrant: 'owner',
    groupPolicies: new Map([['g', policy]]),
  };
  return groupAdmits(regs, { defaultSelfAdmitRole: 'writer', creatorPublicKeyHex: identity.publicKeyHex }, 'g', identity.publicKeyHex);
}

/**
 * Put the app's module sources and the standard modules into the content store and return the
 * import map (specifier -> `cas:sha256-…`) its bindings resolve through.
 */
export async function contentImports(cas, imports) {
  const map = { ...(await seedStandardModules(cas)) };
  for (const [specifier, source] of Object.entries(imports ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (typeof source !== 'string') throw Object.assign(Error(`Import ${specifier} must be module source text`), { code: 'PAGE_LOG_IMPORT_INVALID' });
    map[specifier] = source.startsWith('cas:sha256-') ? source : `cas:sha256-${await cas.put(textEncoder.encode(source), [], 'public')}`;
  }
  return map;
}

/** Two string maps hold the same entries, whatever their key order (the log's register keeps its own order). */
export function sameStringMap(a, b) {
  const entries = r => Object.entries(r ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const left = entries(a), right = entries(b);
  return left.length === right.length && left.every(([k, v], i) => right[i][0] === k && right[i][1] === v);
}

/** JSON text with object keys sorted: equal configs, equal text. */
const configText = value => JSON.stringify(value ?? null, (_key, v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);

/**
 * Bind every app topic whose on-log binding differs from what this build pins (the owner's or an
 * admin's device does this; others read the bindings from the log). A binding with the same
 * module, export, imports, builtins and config is left alone, so opening the page again writes
 * nothing. A topic's `config` is signed into its binding and is its program's `ctx.config`.
 */
export async function bindPageTopics(app, { cas, imports, topics }) {
  const map = await contentImports(cas, imports);
  const current = app.session.authority?.latest().registers.bindings ?? new Map();
  // New topics follow the declared domain. Preserve existing placements on upgrades.
  const fallback = app.genesis.domains.find(d => d.isDefaultDomain)?.domain ?? null;
  const domainOf = topic => app.session.domainOfTopic(topic) ?? topics[topic]?.domain ?? fallback;
  let bound = 0;
  for (const [topic, spec] of Object.entries(topics ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // Provisioners can reserve a domain slot for a package they bind after log creation.
    if (spec.module === null) continue;
    const module = map[spec.module];
    if (!module) throw Object.assign(Error(`Topic ${topic} names module ${spec.module}, which the page does not import`), { code: 'PAGE_LOG_MODULE_MISSING' });
    const exportName = spec.export ?? 'default';
    const have = current.get(topic);
    if (have && have.module === module && have.exportName === exportName && sameStringMap(have.imports, map) && sameStringMap(have.builtins, {}) &&
      configText(have.config) === configText(spec.config)) continue;
    const domain = domainOf(topic);
    if (!domain) throw Object.assign(Error(`Topic ${topic} is in none of the log's domains`), { code: 'PAGE_LOG_TOPIC_UNKNOWN' });
    const res = await app.session.bindTopic({ domain, topic, module, exportName, imports: map,
      ...(spec.initialState !== undefined ? { initialState: spec.initialState } : {}), ...(spec.config != null ? { config: spec.config } : {}) });
    if (!res.ok) throw Object.assign(Error(`Binding ${topic} was refused: ${res.code}`), { code: res.code });
    bound += 1;
  }
  return bound;
}

const AGENT_ACCOUNT = /^agent:/u;
const HOSTED_ACCOUNT = /^mcp:/u;

/**
 * Give the page's owner account the owner role on a log an agent opened before anyone claimed
 * the page (the host names the owner to the agent once someone claims it).
 */
export async function syncOwnerRole(app, owner) {
  if (typeof owner !== 'string' || !owner || !app.can('admin')) return false;
  const roles = app.session.authority?.latest().registers.accountRoles ?? new Map();
  if (roles.get(owner) === 'owner') return false;
  const res = await app.session.submitAuthority([{ relation: 'account_role', accountId: owner, role: 'owner' }]);
  if (!res.ok) throw Object.assign(Error(`Giving the page's owner the owner role was refused: ${res.code}`), { code: res.code });
  return true;
}

/**
 * Keep the page's agents' log roles in step with the host's grants (an admin's device does
 * this). An agent's role follows its scopes: `host:manage` makes it an admin, any other grant a
 * key courier (it writes, and its always-on device delivers page keys to new members when no
 * person's device is online). A hosted MCP connection's account is a writer or a reader. Devices
 * of an agent or connection that is gone are removed (the host no longer attests them, so they
 * cannot come back) — except the log's creator, which only the creator can remove.
 */
export async function syncAgentRoles(app, agents, hosted = []) {
  if (!Array.isArray(agents) || !app.can('admin')) return { granted: 0, removed: 0 };
  const want = new Map();
  for (const a of agents) {
    // `{ accountId, role }` from the host: a member's own (sponsored) agent is a writer
    if (typeof a?.accountId === 'string' && AGENT_ACCOUNT.test(a.accountId) && ['admin', 'key-courier', 'writer'].includes(a.role)) want.set(a.accountId, a.role);
  }
  for (const h of Array.isArray(hosted) ? hosted : []) {
    if (typeof h?.accountId === 'string' && HOSTED_ACCOUNT.test(h.accountId) && (h.role === 'writer' || h.role === 'reader')) want.set(h.accountId, h.role);
  }
  const roles = app.session.authority?.latest().registers.accountRoles ?? new Map();
  // An agent that created the log keeps the owner role its genesis gave it
  const assertions = [...want].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .filter(([a, role]) => roles.get(a) !== role && a !== app.genesis.creatorAccountId).map(([accountId, role]) => ({ relation: 'account_role', accountId, role }));
  if (assertions.length > 0) {
    const res = await app.session.submitAuthority(assertions);
    if (!res.ok) throw Object.assign(Error(`Giving the page's agents their role was refused: ${res.code}`), { code: res.code });
  }
  let removed = 0;
  for (const member of await app.members()) {
    if (!member.accountId || want.has(member.accountId) || member.accountId === app.genesis.creatorAccountId) continue;
    if (!AGENT_ACCOUNT.test(member.accountId) && !HOSTED_ACCOUNT.test(member.accountId)) continue;
    // One removal the log refuses (say, a device of a higher role) does not stop the others
    await app.removeMember(member.principalHex).then(() => { removed += 1; }, () => {});
  }
  return { granted: assertions.length, removed };
}

/**
 * Keep account roles in step while the page runs (an admin's device does this): when a member's
 * account has no on-log role yet (a newly granted agent, or the owner of a page that was just
 * claimed), ask the host again (`refreshRoles`). Returns a stop function.
 */
export function watchAccountRoles(app, refreshRoles, { delayMs = 2_000, onError = () => {} } = {}) {
  let timer = null, stopped = false;
  // Each account without a role is asked about once (a guest's account keeps the default role)
  const asked = new Set();
  const unroled = async () => {
    const roles = app.session.authority?.latest().registers.accountRoles ?? new Map();
    const fresh = (await app.members()).filter(m => m.accountId && !roles.has(m.accountId) && !asked.has(m.accountId));
    for (const m of fresh) asked.add(m.accountId);
    return fresh.length > 0;
  };
  const schedule = () => {
    if (stopped || timer || !app.can('admin')) return;
    timer = setTimeout(() => {
      void unroled().then(some => (some && !stopped ? refreshRoles() : undefined)).catch(onError).finally(() => { timer = null; });
    }, delayMs);
    timer.unref?.();
  };
  const stopChange = app.onChange(schedule);
  const stopStatus = app.onStatus(schedule);
  schedule();
  return () => { stopped = true; clearTimeout(timer); stopChange(); stopStatus(); };
}

/**
 * Keep this device's settled view current on a log the host's notary settles by watermark. A fact
 * settles once the notary signs a watermark past the time it received the fact, one lag after it.
 * The host announces new facts to a device that it pushes to, but no signal comes when the
 * watermark passes them, and a device that is pushed to does not poll. So the device's settled
 * history (`history`, an attached `watch --events`) and its view of others' writes stayed behind
 * until the next write anywhere on the log. Here the device pulls once, one lag after the latest
 * fact it holds that is not settled yet, plus `marginMs`: past the second the host keeps a pull's
 * last page (server/src/log-edge.ts). Nothing waits on this: it only brings the settled view up to
 * date, and an idle page makes no request.
 *
 * - A domain whose pull did not move its mark (a domain this device cannot decrypt keeps its
 *   cursor; a refused or failed pull too) is left until its mark changes another way.
 * - A watermark that moved but stays behind (another clock) is pulled again with back-off, at most
 *   `maxRetries` times for the same fact.
 *
 * Returns a stop function.
 */
export function followNotaryFinality(app, { marginMs = 1_250, maxRetries = 3 } = {}) {
  const lag = app.genesis?.watermarkLagMs;
  if (!(lag > 0) || typeof app.session?.watermarkOf !== 'function') return () => {};
  const domains = ['authority', ...app.genesis.domains.map(d => d.domain)];
  const now = () => (typeof app.session.serviceNowMs === 'function' ? app.session.serviceNowMs() : Date.now());
  const markOf = domain => app.session.watermarkOf(domain);
  const markKey = mark => `${mark.lastReceivedAtMs}/${mark.throughMs}`;
  // Per domain: the mark a pull left unchanged, and the retries for its latest fact
  const stalled = new Map(), retries = new Map();
  let timer = null, dueAt = Infinity, stopped = false, pulling = false;
  const waiting = () => domains.filter(domain => {
    const mark = markOf(domain);
    return mark && mark.lastReceivedAtMs > mark.throughMs && stalled.get(domain) !== markKey(mark);
  });
  const dueOf = domain => {
    const mark = markOf(domain);
    const tries = retries.get(domain)?.atMs === mark.lastReceivedAtMs ? retries.get(domain).count : 0;
    return tries > maxRetries ? Infinity : mark.lastReceivedAtMs + lag + marginMs * 2 ** tries;
  };
  const stop = () => { stopped = true; clearTimeout(timer); timer = null; stopChange(); stopStatus(); };
  const check = () => {
    if (stopped || pulling) return;
    if (app.status?.phase === 'closed') { stop(); return; }
    const due = Math.min(Infinity, ...waiting().map(dueOf));
    if (due === Infinity || due >= dueAt) return;
    clearTimeout(timer);
    dueAt = due;
    timer = setTimeout(() => {
      timer = null; dueAt = Infinity; pulling = true;
      const before = new Map(waiting().map(domain => [domain, markOf(domain).throughMs]));
      void app.sync().catch(() => {}).finally(() => {
        pulling = false;
        for (const [domain, throughMs] of before) {
          const mark = markOf(domain);
          if (!mark || mark.lastReceivedAtMs <= mark.throughMs) { retries.delete(domain); continue; }
          if (mark.throughMs <= throughMs) { stalled.set(domain, markKey(mark)); continue; }
          const kept = retries.get(domain);
          retries.set(domain, { atMs: mark.lastReceivedAtMs, count: kept?.atMs === mark.lastReceivedAtMs ? kept.count + 1 : 1 });
        }
        check();
      });
    }, Math.max(0, due - now()));
    timer.unref?.();
  };
  const stopChange = app.onChange(check);
  const stopStatus = app.onStatus(check);
  check();
  return stop;
}

/**
 * Open the page's application session.
 *
 * - `base`: the page's own URL (its `_tendril/` routes are relative to it).
 * - `store`: the device's durable `BytesStore` (IndexedDB in a browser, files natively).
 * - `imports`, `topics`: the app's pinned modules and topic bindings (`domain.mjs`).
 * - `privateLog`: encrypt the app's domain under a key group (default true).
 * - `identity`: the device's log identity (default: one kept in `store`); an agent passes the one
 *   it derives from its shared signing and wrap keys.
 * - `pageInfo`, `attest`, `openLog`: how to ask the host for the page's log, for this device's
 *   sign-in attestation, and to open the page's log (default: the page origin's
 *   `_tendril/log/page`, `_tendril/log/attest` and the log service's `openLog`; an agent uses its
 *   page API, and opens the log of a page it prepares before anyone claims it).
 *
 * - `definition`, `stateDefinition`: the app's commands and queries, which the owner's device (or
 *   an agent that manages the page) states to the host for hosted MCP (default route: the page
 *   origin's `_tendril/log/definition`).
 * - `homeSeal(body?)`: reads (no body) or replaces the page's Home seal (`{ keyring, inbox, box,
 *   replaces }`, answering `{ stored, seal }`; session/log-home-keyring.mjs; default route: the
 *   page origin's `_tendril/log/home-seal`). An administrator links a private
 *   page to the owner's Home with it when the host names the Home's inbox key (`homeInbox`).
 * - `homeSource`: the route to the Home log whose list of people the page follows (`homeLogId` in
 *   `log/page`; default: the page origin's `_tendril/log/home/*`; an agent passes its page API's
 *   `log/home/*`). An administrator's device (or a managing agent) sets following up.
 * - `rosterSource`: the route to the team's roster log a team's page (or the team's Home) follows
 *   (`rosterLogId` in `log/page`; default: the page origin's `_tendril/log/roster/*`; an agent
 *   passes its page API's `log/roster/*`), set up the same way.
 *
 * - Central access: when the host offers its keyring (`centralAccess` in `log/page`), an
 *   administrator admits it as a key courier (session/log-central-access.mjs); `null` removes it.
 *
 * - Names: `log/page` names the signed-in person's name for the page (`name`, server/src/page-names.ts);
 *   the join carries it, a member's device puts a changed choice on the log once per change, and a
 *   guest's writes carry it once kept (session/log-names.mjs; `names` in the result, `fetchName`
 *   overrides the `_tendril/log/name` route).
 *
 * - Peers: the session runs Chronolog's peer mesh (direct links carry facts and signed signals,
 *   docs/PEER_CONNECTIONS.md). `peers` adds the link factory: `{ endpoint }` in a page Worker (the
 *   tab holds the connections), `{ createPeerConnection }` natively; `peers: false` keeps the
 *   session on the log service alone. Every dial takes the page's one ICE policy (`ice` in the
 *   result; `fetchIce` overrides the page origin's `_tendril/peers/ice`). `presenceTtlMs` sets how
 *   long a published presence lives (`app.presence`).
 *
 * Returns `{ app, ice, created, joined, page, bindTopics, names }`. A signed-in device that is not a member yet
 * joins with the host's sign-in attestation (and its name); a visitor without an account opens outside the log
 * (`app.isMember()` false) and joins by redeeming an invite. A device that already holds the page
 * opens from its store without the host and catches up in the background.
 *
 * - Host loss: when the host no longer holds the page's log (its host copy was deleted, so `log/page`
 *   names it as `restoreLogId`, or it answers `LOG_NOT_FOUND`), the page never starts another log.
 *   A device that kept the log opens it from its store; an administrator's device (or the agent)
 *   holding the whole verified history gives the host its log back (`app.restoreHost()`, then
 *   `restored` in the result). Any other device that kept it opens offline with `awaitingRestore`
 *   (and `restoreError` when its restore failed); one that did not throws `PAGE_LOG_AWAITING_RESTORE`.
 */
export async function openLogPage({
  base, store, imports, topics, privateLog = true, builtins, prefetch, sandbox, jetRegistry, fetch: doFetch = fetch, signal, syncIntervalMs, watermarkLagMs,
  identity: givenIdentity, pageInfo, attest, openLog, webSocket, definition, stateDefinition, inviteEmail: givenInviteEmail, homeSeal: givenHomeSeal,
  homeSource: givenHomeSource, rosterSource: givenRosterSource, groups: givenGroups, forkSeed, fetchName: givenFetchName, derive: givenDerive, builders, compute, checkpoints,
  peers = {}, fetchIce, presenceTtlMs, runLane, processProofs,
} = {}) {
  // Whom this device believes about machine runs (`chronolog:derive`)
  // An opt-in worker executes locally and publishes its own deferred claims.
  // An auditor recomputes without trusting a checkpoint or native accelerator.
  if (compute !== undefined && (givenDerive !== undefined || !['worker', 'audit'].includes(compute)))
    throw Object.assign(Error('Choose compute worker or audit, or an explicit derive policy.'), { code: 'PAGE_COMPUTE_INVALID' });
  if (builders !== undefined && (!Array.isArray(builders?.builders) || !builders.builders.length ||
      Object.keys(builders).some(key => !['builders', 'verifiers', 'auditors', 'threshold', 'requireAudit'].includes(key)) ||
      ![builders.builders, builders.verifiers ?? [], builders.auditors ?? []].every(keys =>
        Array.isArray(keys) && keys.every(key => typeof key === 'string' && /^[0-9a-f]{3904}$/u.test(key))) ||
      (builders.requireAudit !== undefined && typeof builders.requireAudit !== 'boolean') ||
      !Number.isSafeInteger(builders.threshold ?? 1) || (builders.threshold ?? 1) < 1 ||
      (builders.threshold ?? 1) > new Set(builders.builders).size))
    throw Object.assign(Error('Choose a quorum of distinct builder signing keys.'), { code: 'PAGE_BUILDERS_INVALID' });
  const namesNoTopics = Object.keys(topics ?? {}).length === 0;
  const policy = compute === undefined ? pageDerive(givenDerive) :
    { policy: { mode: 'execute' }, attest: compute === 'worker' ? 'deferred' : false };
  const derive = pageRunOptions(policy, { runLane, processProofs });
  // Declared key groups (`tendril.json` "groups"): fixed when the log is created
  const groups = givenGroups ? declaredGroups({ groups: givenGroups }) : {};
  const pageFetch = (input, init = {}) => doFetch(input, { credentials: 'same-origin', cache: 'no-store', ...init, ...(signal ? { signal } : {}) });
  // Bind a log invite to an email address on the host (`admission.invite` with an email binding)
  const inviteEmail = givenInviteEmail ?? (async body => readJson(await pageFetch(new URL('_tendril/log/invite-email', base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })));
  // Public pulls go as GETs the page's router answers from its edge cache (server/src/log-edge.ts)
  const host = connectLogService(new URL('_tendril/log', base).href, { fetch: pageFetch, pullByGet: true, ...(webSocket !== undefined ? { webSocket } : {}) });
  // Offline, the page opens from what its last open kept, and syncs once the host is back
  const retained = async () => {
    const kept = await store.get(PAGE_OPENED_KEY);
    return kept ? decodeLogWire(new TextDecoder().decode(kept)) : null;
  };
  let page, offlineGenesis = null;
  try {
    page = pageInfo ? await pageInfo() : await fetchPageLog(base, { fetch: doFetch, signal });
  } catch (error) {
    const kept = unreachable(error) ? await retained() : null;
    if (!kept) throw error;
    ({ page, genesis: offlineGenesis } = kept);
  }
  const identity = givenIdentity
    ? (page.accountId && givenIdentity.accountId !== page.accountId ? { ...givenIdentity, accountId: page.accountId } : givenIdentity)
    : await deviceLogIdentity(store, { accountId: page.accountId ?? undefined });
  // `restoring`: the host lost the page's log (its host copy deleted, or its store lost) and this
  // device kept it: an administrator's device that holds the whole history gives it back
  let genesis, created = false, joined = false, seed = null, restoring = false, restored = null, restoreError = null;
  // The log this device kept for the page, if the page's sequencer (its host) made it
  const keptLog = async logId => {
    const kept = (await retained())?.genesis ?? null;
    return kept && (logId === undefined || kept.logId === logId) && kept.logId !== page.deletedLogId
      && kept.notaryPublicKeyHex === page.notaryPublicKeyHex ? kept : null;
  };
  if (offlineGenesis) {
    genesis = offlineGenesis;
  } else if (page.logId) {
    if (typeof page.genesisWire === 'string' && page.genesisWire.length > 0) {
      try {
        const inline = decodeLogWire(page.genesisWire);
        if (inline && typeof inline === 'object' && inline.logId === page.logId) genesis = inline;
      } catch { /* fall back to genesisOf RPC */ }
    }
    if (!genesis) {
      try { genesis = await host.genesisOf(page.logId); } catch (error) {
        const lost = hostLost(error);
        const kept = unreachable(error) || lost ? await retained() : null;
        if (kept?.genesis?.logId !== page.logId) throw lost ? awaitingRestore(page.logId) : error;
        genesis = kept.genesis;
        if (lost) restoring = true;
        else offlineGenesis = genesis;
      }
    }
  } else if (page.restoreLogId || await keptLog()) {
    // The host's page record lost its log (a deleted host copy names it as `restoreLogId`): never
    // start another log over it. A log this device kept is restored when the host holds none.
    const kept = await keptLog(page.restoreLogId);
    if (!kept) throw awaitingRestore(page.restoreLogId);
    try {
      genesis = await host.genesisOf(kept.logId);
    } catch (error) {
      if (!hostLost(error)) throw error;
      genesis = kept;
      restoring = true;
    }
    page = { ...page, logId: genesis.logId };
  } else {
    if (page.role !== 'owner' && page.mayCreate !== true) throw Object.assign(Error('This page has no log yet; its owner opens it first'), { code: 'PAGE_LOG_MISSING' });
    // A copy of another page (session/log-forks.mjs): its data arrives before the log exists
    seed = forkSeed ? await forkSeed({ identity }) : null;
    const group = bytesHex(crypto.getRandomValues(new Uint8Array(32)));
    const groupIds = Object.fromEntries(Object.keys(groups).map(label => [label, bytesHex(crypto.getRandomValues(new Uint8Array(32)))]));
    const policies = Object.values(groups).map(decl => ({ relation: 'group_policy', group: groupIds[decl.label], policy: logGroupPolicy(decl) }));
    // The creator keys the page's group and each declared group it is a member of; an excluded
    // creator (an agent, for an `agents: false` group) leaves that group to the owner's device
    const keys = privateLog ? [
      { group, key: generateEpochKey() },
      ...policies.filter(p => creatorHolds(identity, p.policy)).map(p => ({ group: p.group, key: generateEpochKey() })),
    ] : [];
    if (privateLog && (compute || builders)) throw Object.assign(Error('Compute pools require public domains.'), { code: 'PAGE_COMPUTE_PRIVATE' });
    const opener = openLog ? { info: () => host.info(), openLog } : host;
    genesis = await createLog(opener, {
      creator: identity, watermarkLagMs,
      // A Worker that names no topics (a private release's generic Worker) creates a copy with its parent's
      domains: pageLogDomains({ topics: namesNoTopics && seed?.layout ? layoutTopics(seed.layout) : topics, privateLog, group, groups, groupIds }),
      admissionPreset: 'attestedAdmission',
      trustedIssuers: [page.notaryPublicKeyHex],
      defaultSelfAdmitRole: 'writer',
      ...(seed ? { origin: await forkOrigin(seed) } : {}),
      ...(policies.length ? { initialAuthority: policies } : {}),
      ...(keys.length ? { initialGroups: keys.map(k => groupEpoch(k.group, k.key)) } : {}),
    });
    if (keys.length) await store.put(`${PAGE_GROUP_KEY}/${genesis.logId}`, textEncoder.encode(encodeLogWire(keys)));
    // Where the parent stood when it was copied: a copy that follows takes what came after
    if (seed?.familyPlace) await keepFollowPlace(store, genesis.logId, seed.familyPlace);
    created = true;
  }
  if ((compute || builders) && genesis.domains.some(domain => domain.label !== 'public'))
    throw Object.assign(Error('Compute pools require public domains.'), { code: 'PAGE_COMPUTE_PRIVATE' });
  // The page's one ICE policy (`_tendril/peers/ice`, cached under its credentials' lifetime): every
  // link the mesh dials takes its configuration, call media links included
  const ice = createIcePolicy({ fetchIce: fetchIce ?? pageIceFetch(base, pageFetch) });
  const app = await LogApplicationSession.open({
    genesis, identity, host, store,
    // Public writes target the page's fork family: its copies can follow it and merge back
    writeTarget: 'family',
    // The peer mesh: facts and signed signals between members over direct links, the log service
    // notarizing and relaying what no link reaches. A Worker passes the tab's RTC `endpoint`, Node
    // a `createPeerConnection` (Werift), a window has RTCPeerConnection; a process with none of
    // them has no way to link, and `peers: false` keeps a session on the service alone
    ...(meshes(peers) ? { peers: { ...peers, ice: ice.ice } } : {}),
    ...(presenceTtlMs !== undefined ? { presence: { ttlMs: presenceTtlMs } } : {}),
    ...(builtins ? { builtins } : {}),
    ...(prefetch !== undefined ? { prefetch } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(jetRegistry !== undefined ? {jetRegistry} : {}),
    ...(derive ? { derive } : {}),
    ...(compute === 'audit'
      ? { auditMode: true, checkpoints: { trust: 'none', publishEvery: 0 } }
      : checkpoints
        ? { checkpoints: checkpoints.publishEvery === undefined && checkpoints.minIntervalMs === undefined ? { minIntervalMs: 5 * 60_000, ...checkpoints } : checkpoints }
        : { checkpoints: { minIntervalMs: 5 * 60_000 } }),
    ...(syncIntervalMs !== undefined ? { syncIntervalMs } : {}),
  });
  // Facts others wrote settle once the notary's watermark passes them, and nothing announces that
  followNotaryFinality(app);
  try {
    if (created) {
      const kept = await store.get(`${PAGE_GROUP_KEY}/${genesis.logId}`);
      if (kept) for (const { group, key } of decodeLogWire(new TextDecoder().decode(kept))) app.session.setGroupKey(group, 1, key);
    }
    if (restoring) {
      // Only an administrator opens a restored log (Chronolog `completeRestore`); a device that does
      // not hold the whole history, or is no administrator, opens from its store and waits
      if (app.status.canRestoreHost && app.isAdministrator()) {
        try {
          restored = await app.restoreHost();
          page = { ...page, logId: genesis.logId };
          delete page.restoreLogId;
        } catch (error) {
          // The device keeps the page; the next open tries again
          restoreError = { code: String(error?.code ?? error?.message ?? 'restore_failed').split(':')[0].slice(0, 80), message: String(error?.message ?? error).slice(0, 300) };
          offlineGenesis = genesis;
        }
      } else {
        offlineGenesis = genesis;
      }
    }
    // The name this person shows here (session/log-names.mjs): joins carry it, guests keep it
    const fetchName = givenFetchName ?? (async body => readJson(await pageFetch(new URL('_tendril/log/name', base), body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })));
    let renewGuest = async () => {};
    const names = pageNames({ app, page, store, fetchName, renewGuest: () => renewGuest() });
    if (offlineGenesis) {
      // Opened from the device: its state is here; the background sync catches up once online
      await app.sync().catch(() => {});
      const noop = async () => {};
      return { app, ice, created, joined, identity, page, offline: true, ...(restoring ? { awaitingRestore: true, ...(restoreError ? { restoreError } : {}) } : {}),
        bindTopics: noop, refreshRoles: noop, inviteEmail, names };
    }
    await app.sync();
    await store.put(PAGE_OPENED_KEY, textEncoder.encode(encodeLogWire({ page, genesis })));
    // The host's fresh sign-in attestation of this device for the signed-in account (a join, or a
    // guardian recovery request, session/log-recovery.mjs)
    const signIn = async () => (attest ? attest(identity.publicKeyHex) : readJson(await pageFetch(new URL('_tendril/log/attest', base), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceHex: identity.publicKeyHex }),
    })));
    // A visitor without an account stays outside until it redeems an invite (`admission.redeem`)
    // A guest who came through an invite redeems it on the log instead (`admission.redeem`): its role holds
    // On a page that takes guest writes (`write`, `write-anonymous` access), a signed-in visitor the
    // page names nowhere writes as a guest under its account and never joins: no device record on the
    // log per visitor. Its credential is the host's short-lived sign-in attestation, renewed while open.
    let guestRenewal = null;
    const writesAsGuest = () => {
      const regs = app.session.authority?.latest().registers;
      return app.guestWrites() !== null && !regs?.accountRoles?.has(page.accountId) && !(regs?.orgGroupRoles?.size > 0);
    };
    renewGuest = async () => {
      if (app.status.phase === 'closed' || app.isMember() || !writesAsGuest()) return;
      const attestation = await signIn().catch(() => null);
      if (!attestation) return;
      // A guest's writes carry a name only once it kept one here; otherwise it writes anonymously
      const displayName = await names.guestName();
      clearTimeout(guestRenewal);
      app.writeAsGuest({ accountId: page.accountId, attestation, ...(displayName !== undefined ? { displayName } : {}) });
      const left = attestation.expiresAtMs - Date.now();
      guestRenewal = setTimeout(() => { renewGuest(); }, Math.max(30_000, left - 120_000));
      guestRenewal.unref?.();
    };
    if (!app.isMember() && page.accountId && !page.invite) {
      if (writesAsGuest()) {
        await renewGuest();
        // A guest whose account an administrator gives a role (say, the page's agent, for something
        // only members reach) joins at once, as its next open would: live signals and tunnels
        // carry members only
        let joining = false;
        let stopNamed = () => {};
        const joinOnceNamed = () => {
          if (app.status.phase === 'closed') { stopNamed(); clearTimeout(guestRenewal); return; }
          if (joining || app.isMember() || writesAsGuest()) return;
          joining = true;
          void (async () => {
            const displayName = await names.joinName();
            await app.join({ accountId: page.accountId, attestation: await signIn(), ...(displayName !== undefined ? { displayName } : {}) });
          })().catch(() => {}).finally(() => { joining = false; if (app.isMember() || app.status.phase === 'closed') { stopNamed(); clearTimeout(guestRenewal); } });
        };
        const stopChange = app.onChange(joinOnceNamed), stopStatus = app.onStatus(joinOnceNamed);
        stopNamed = () => { stopChange(); stopStatus(); };
      } else {
        // The join carries the name this person shows here (none when they stay anonymous)
        const displayName = await names.joinName();
        await app.join({ accountId: page.accountId, attestation: await signIn(), ...(displayName !== undefined ? { displayName } : {}) });
        // A page that requires approval keeps the device as a join request until an admitter lets it in
        joined = app.isMember();
      }
    }
    // A member whose chosen name changed (here, on another page, in Home) puts it on the log, once per change
    await names.sync().catch(() => {});
    const bindTopics = async () => {
      if (!app.can('bind')) return;
      if (builders && Object.hasOwn(topics ?? {}, '$builders')) throw new Error('PAGE_BUILDERS_RESERVED');
      await bindPageTopics(app, { cas: app.cas, imports, topics });
      // Keep an existing policy and sanctions. Resolve the governance program
      // exclusively from the shipped standard library, never page imports.
      if (builders && !app.session.authority?.latest().registers.bindings.has('$builders')) {
        await bindPageTopics(app, { cas: app.cas, imports: { 'page/builders': PAGE_BUILDERS_PROGRAM }, topics: {
          $builders: { module: 'page/builders', initialState: builders },
        } });
      }
    };
    // Seed a copy (or finish seeding one) before the app's own programs are bound
    const seeding = app.can('bind') ? await seedForkLog(app, store, seed, { contentImports, programs: namesNoTopics }) : null;
    await bindTopics();
    await seeding?.finish?.();
    // Keeping roles in step is housekeeping: a refusal (a role only the creator may change) never
    // keeps the page from opening; the next open, or `refreshRoles`, tries again
    if (page.agents) await syncAgentRoles(app, page.agents, page.hosted).catch(() => {});
    if (page.owner) await syncOwnerRole(app, page.owner).catch(() => {});
    // Link a private page to the owner's Home, so a new device of the account opens it through Home.
    // The host's `log/page` answer names the stored seal's keyring and inbox (`homeSeal`): when the
    // log agrees with it, linking needs no request of its own
    const homeSeal = givenHomeSeal ?? (async body => {
      const res = await pageFetch(new URL('_tendril/log/home-seal', base), body === undefined ? {} : {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) throw Object.assign(Error(`The page's Home seal failed (${res.status})`), { code: 'PAGE_HOME_SEAL_FAILED' });
      const answer = await res.json();
      return body === undefined ? answer.seal ?? null : answer;
    });
    // The owner's Home log through the page's host (`_tendril/log/home/*`; an agent's own route to
    // it, `homeSource`): the page follows its list. A team's page and the team's Home follow the
    // team's roster log too (`_tendril/log/roster/*`, `rosterSource`)
    const homeSource = givenHomeSource ?? homeDelegationSource(base, pageFetch);
    const rosterSource = givenRosterSource ?? rosterDelegationSource(base, pageFetch);
    // A device that joined a moment ago links once its own keys arrive (it seals them to Home's keyring)
    let linkRetry = null;
    const linkHome = async info => {
      if (!info?.homeInbox && !info?.homeLogId && !info?.rosterLogId) return;
      const home = info.homeLogId ? { logId: info.homeLogId, source: homeSource } : null;
      const roster = info.rosterLogId ? { logId: info.rosterLogId, source: rosterSource } : null;
      const expectAdmin = info.role === 'owner' || info.role === 'agent';
      const link = () => linkPageToHome(app, { homeInbox: info.homeInbox, seal: homeSeal, sealHint: info.homeSeal, home, roster, expectAdmin }).catch(() => null);
      if ((await link())?.pending !== true || linkRetry) return;
      linkRetry = (async () => {
        for (let tries = 0; tries < 200 && app.status.phase !== 'closed'; tries++) {
          await new Promise(resolve => setTimeout(resolve, 3_000));
          if (app.status.phase === 'closed' || (await link())?.pending !== true) break;
        }
        linkRetry = null;
      })();
    };
    await linkHome(page);
    // Any member moves the page to Home's latest list and its team's latest roster (the host does
    // too, as the page's central access keyring; on a paranoid page, or with central access off,
    // only members do)
    const followHome = async () => {
      await followHomeDelegation(app, homeSource).catch(() => null);
      await followRosterDelegation(app, rosterSource).catch(() => null);
    };
    await followHome();
    // Central access: admit the host's keyring the owner is offered (or remove a withdrawn one)
    await syncCentralAccess(app, page.centralAccess).catch(() => null);
    // Invites that were withdrawn, expired or used up no longer carry the page keys
    await retireInviteKeyrings(app).catch(() => {});
    if (definition && (page.role === 'owner' || page.role === 'agent')) {
      // Best effort: an agent without the manage scope is refused, and hosted MCP then has none.
      // The host names the digest of the definition it holds (`definitionDigest`): the same one is not sent again
      const plain = interfaceOf(definition);
      const state = stateDefinition ?? (async body => {
        const res = await pageFetch(new URL('_tendril/log/definition', base), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) throw Object.assign(Error(`Stating the application definition failed (${res.status})`), { code: 'PAGE_DEFINITION_REFUSED' });
      });
      if (!page.definitionDigest || page.definitionDigest !== await definitionDigest(plain)) await state({ definition: plain }).catch(() => {});
    }
    // Ask the host again whom the page's roles belong to (after a claim, or a change of grants)
    const refreshRoles = async () => {
      if (!app.can('admin')) return;
      const now = pageInfo ? await pageInfo() : await fetchPageLog(base, { fetch: doFetch, signal });
      if (now.agents) await syncAgentRoles(app, now.agents, now.hosted);
      if (now.owner) await syncOwnerRole(app, now.owner);
      await linkHome(now);
      await followHome();
      await syncCentralAccess(app, now.centralAccess).catch(() => null);
      await retireInviteKeyrings(app).catch(() => {});
    };
    return { app, ice, created, joined, identity, page, ...(restored ? { restored } : {}), bindTopics, refreshRoles, inviteEmail, names, ...(page.accountId ? { signIn } : {}) };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}

/**
 * The digest the host keeps of a stated definition (server/src/log-definition.ts): SHA-256 of its
 * JSON, in hex, as the device sends it.
 */
async function definitionDigest(plain) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(JSON.stringify(plain))));
  return bytesHex(bytes);
}

/** The serializable interface of an application definition: its id, version, commands and queries. */
export function interfaceOf(definition) {
  const { id, version, commands, queries } = definition;
  return JSON.parse(JSON.stringify({ id, version, commands, queries }));
}

function bytesHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}
