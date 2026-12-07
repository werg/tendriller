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
  groupEpoch,
  seedStandardModules,
} from '@chronolog/peer-session/log-service';

const IDENTITY_KEY = 'tendriller/log-identity';
const PAGE_GROUP_KEY = 'tendriller/log-page-group';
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

/** The page's log as its host knows it, and who the caller is to the page. */
export async function fetchPageLog(base, { fetch: doFetch = fetch, signal } = {}) {
  return readJson(await doFetch(new URL('_tendril/log/page', base), { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) }));
}

/**
 * The domains of a new page log: the app's topics in one domain, encrypted under one key group
 * unless the page is public.
 */
export function pageLogDomains({ topics, privateLog, group }) {
  const names = Object.keys(topics ?? {}).sort();
  if (names.length === 0) throw Object.assign(Error('A page log needs at least one topic'), { code: 'PAGE_LOG_NO_TOPICS' });
  return [{ domain: 'app', label: privateLog ? group : 'public', isDefaultDomain: true, topics: names, order: 'authored' }];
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

/**
 * Bind every app topic whose on-log binding differs from what this build pins (the owner's or an
 * admin's device does this; others read the bindings from the log).
 */
export async function bindPageTopics(app, { cas, imports, topics }) {
  const map = await contentImports(cas, imports);
  const current = app.session.authority?.latest().registers.bindings ?? new Map();
  const domainOf = topic => app.session.domainOfTopic(topic);
  let bound = 0;
  for (const [topic, spec] of Object.entries(topics ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const module = map[spec.module];
    if (!module) throw Object.assign(Error(`Topic ${topic} names module ${spec.module}, which the page does not import`), { code: 'PAGE_LOG_MODULE_MISSING' });
    const exportName = spec.export ?? 'default';
    const have = current.get(topic);
    if (have && have.module === module && have.exportName === exportName && JSON.stringify(have.imports) === JSON.stringify(map)) continue;
    const domain = domainOf(topic);
    if (!domain) throw Object.assign(Error(`Topic ${topic} is in none of the log's domains`), { code: 'PAGE_LOG_TOPIC_UNKNOWN' });
    const res = await app.session.bindTopic({ domain, topic, module, exportName, imports: map, ...(spec.initialState !== undefined ? { initialState: spec.initialState } : {}) });
    if (!res.ok) throw Object.assign(Error(`Binding ${topic} was refused: ${res.code}`), { code: res.code });
    bound += 1;
  }
  return bound;
}

const AGENT_ACCOUNT = /^agent:/u;

/**
 * Keep the page's agents' log roles in step with the host's grants (an admin's device does
 * this): a granted agent's account is an admin, so its always-on device delivers page keys to
 * new members when no person's device is online; devices of an agent whose grant is gone are
 * removed (the host no longer attests them, so they cannot come back).
 */
export async function syncAgentRoles(app, agents) {
  if (!Array.isArray(agents) || !app.can('admin')) return { granted: 0, removed: 0 };
  const granted = new Set(agents.filter(a => typeof a === 'string' && AGENT_ACCOUNT.test(a)));
  const roles = app.session.authority?.latest().registers.accountRoles ?? new Map();
  const assertions = [...granted].sort().filter(a => roles.get(a) !== 'admin').map(accountId => ({ relation: 'account_role', accountId, role: 'admin' }));
  if (assertions.length > 0) {
    const res = await app.session.submitAuthority(assertions);
    if (!res.ok) throw Object.assign(Error(`Giving the page's agents their role was refused: ${res.code}`), { code: res.code });
  }
  let removed = 0;
  for (const member of await app.members()) {
    if (member.accountId && AGENT_ACCOUNT.test(member.accountId) && !granted.has(member.accountId)) {
      await app.removeMember(member.principalHex);
      removed += 1;
    }
  }
  return { granted: assertions.length, removed };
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
 * - `pageInfo`, `attest`: how to ask the host for the page's log and for this device's sign-in
 *   attestation (default: the page origin's `_tendril/log/page` and `_tendril/log/attest`; an agent
 *   uses its page API).
 *
 * Returns `{ app, created, joined, page, bindTopics }`. A signed-in device that is not a member yet
 * joins with the host's sign-in attestation; a visitor without an account opens outside the log
 * (`app.isMember()` false) and joins by redeeming an invite. A device that already holds the page
 * opens from its store without the host and catches up in the background.
 */
export async function openLogPage({
  base, store, imports, topics, privateLog = true, sqliteDriver, sandbox, fetch: doFetch = fetch, signal, syncIntervalMs,
  identity: givenIdentity, pageInfo, attest, webSocket,
} = {}) {
  const pageFetch = (input, init = {}) => doFetch(input, { credentials: 'same-origin', cache: 'no-store', ...init, ...(signal ? { signal } : {}) });
  const host = connectLogService(new URL('_tendril/log', base).href, { fetch: pageFetch, ...(webSocket !== undefined ? { webSocket } : {}) });
  const page = pageInfo ? await pageInfo() : await fetchPageLog(base, { fetch: doFetch, signal });
  const identity = givenIdentity
    ? (page.accountId && givenIdentity.accountId !== page.accountId ? { ...givenIdentity, accountId: page.accountId } : givenIdentity)
    : await deviceLogIdentity(store, { accountId: page.accountId ?? undefined });
  let genesis, created = false, joined = false;
  if (page.logId) {
    genesis = await host.genesisOf(page.logId);
  } else {
    if (page.role !== 'owner') throw Object.assign(Error('This page has no log yet; its owner opens it first'), { code: 'PAGE_LOG_MISSING' });
    const group = bytesHex(crypto.getRandomValues(new Uint8Array(32)));
    const key = privateLog ? generateEpochKey() : null;
    genesis = await createLog(host, {
      creator: identity,
      domains: pageLogDomains({ topics, privateLog, group }),
      admissionPreset: 'attestedAdmission',
      trustedIssuers: [page.sequencerPublicKeyHex],
      defaultSelfAdmitRole: 'writer',
      ...(key ? { initialGroups: [groupEpoch(group, key)] } : {}),
    });
    if (key) await store.put(`${PAGE_GROUP_KEY}/${genesis.logId}`, textEncoder.encode(encodeLogWire({ group, key })));
    created = true;
  }
  const app = await LogApplicationSession.open({
    genesis, identity, host, store,
    ...(sqliteDriver ? { sqliteDriver } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(syncIntervalMs !== undefined ? { syncIntervalMs } : {}),
  });
  try {
    if (created) {
      const kept = await store.get(`${PAGE_GROUP_KEY}/${genesis.logId}`);
      if (kept) { const { group, key } = decodeLogWire(new TextDecoder().decode(kept)); app.session.setGroupKey(group, 1, key); }
    }
    await app.sync();
    // A visitor without an account stays outside until it redeems an invite (`admission.redeem`)
    if (!app.isMember() && page.accountId) {
      const attestation = attest ? await attest(identity.publicKeyHex) : await readJson(await pageFetch(new URL('_tendril/log/attest', base), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceHex: identity.publicKeyHex }),
      }));
      await app.join({ accountId: page.accountId, attestation });
      joined = true;
    }
    const bindTopics = async () => { if (app.can('bind')) await bindPageTopics(app, { cas: app.cas, imports, topics }); };
    await bindTopics();
    if (page.agents) await syncAgentRoles(app, page.agents);
    return { app, created, joined, identity, page, bindTopics };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}

function bytesHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}
