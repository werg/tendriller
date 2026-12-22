// Executors: the real side effects of each action in actions.mjs, against an
// opened world (environment.mjs). Executors return a JSON-serializable result
// that feeds the action's model effect, and may return `violations` they observe
// directly (for example a draft lost across reload).
import { measureDetailNavigation } from '../../scripts/harness/detail-navigation.mjs';
import { join } from 'node:path';
import { expectedRetainedText } from './text.mjs';
import { ACCOUNTS, launchProfile, markUiVersion, uiMarker, OWNER_PROFILE } from './environment.mjs';
import { HISTORY_BY_EMPTY_STATE, leftoverLocalData } from './invariants.mjs';

/** @typedef {{ invariant: string, [detail: string]: unknown }} Violation A broken invariant, with what shows it. */
/** What a tab action reports; each action adds its own members.
 * @typedef {{ skipped?: string, operationId?: string | null, violations?: Violation[], status?: string | null, usableMs?: number | null, [detail: string]: unknown }} TabResult */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// `reducer.slow`: the agent program installs this topic on a page on first use. One call spins
// `payload.spin` iterations (5,000 per fuel tick: deterministic) under the binding's own budget,
// 6-10 s of QuickJS at 60-90% of SLOW_FUEL on a laptop core.
const SLOW_FUEL = 40_000, SLOW_SPIN_PER_FUEL = 5_000;
const SLOW_SOURCE = `export default {
  reduce(state, tx) {
    const spin = Math.max(0, Math.min(1e9, Number(tx.payload && tx.payload.spin) || 0));
    let s = 0;
    for (let i = 0; i < spin; i++) s = (s + i) % 9973;
    return { ok: true, state: { n: ((state && state.n) || 0) + 1, last: s } };
  },
};
`;
// Responsiveness limits while devices replay a slow call (`responsive-during-long-reducer`).
const SLOW_TAB_MS = 5_000, SLOW_AGENT_MS = 10_000;

/**
 * Install the slow topic on a page once. Application reducers on private logs live in encrypted
 * `chronolog.reducers.default` with inline module source (`updatePrivateReducers`), so every peer
 * — even without a direct P2P link to the agent — materializes the module immediately.
 */
async function installSlowReducer(world, runtime, model, params) {
  const slug = params.slug;
  world.slowReducers ??= new Set();
  if (world.slowReducers.has(slug)) return;
  const { computeCasHash } = await import('@chronolog/peer-session/kernel');
  const casUri = `cas:sha256-${computeCasHash(new TextEncoder().encode(SLOW_SOURCE), [])}`;
  const input = {
    imports: { '@chaos/slow': casUri },
    topics: { slow: { module: '@chaos/slow', fuel: { mode: 'metered', max: SLOW_FUEL } } },
    modules: { [casUri]: SLOW_SOURCE },
  };
  const bind = page => page.evaluate(async ({ input, operationId }) => {
    const backend = window.tendril.application.backend;
    const operation = await backend.submit({ operationId, updates: [{ topic: 'chronolog.reducers.default', input }] });
    const outcome = await operation.materialized();
    return { outcome: outcome?.outcome ?? null, rejectionCode: outcome?.rejectionCode ?? null };
  }, { input, operationId: `chaos-${slug}-slow-topic-${Date.now()}` });
  // The submitting tab when it is an owner device (administrators by default), else the harness owner.
  const profile = model.profiles.find(item => item.id === params.profile);
  const admin = (profile?.account ?? 'owner') === 'owner' ? { profile: params.profile, tab: params.tab } : null;
  let bound = await withAdminTab(world, runtime, admin, slug, bind);
  if (bound.outcome !== 'accepted' && admin) bound = await withAdminTab(world, runtime, null, slug, bind);
  if (bound.outcome !== 'accepted') throw Error(`Binding the slow topic on ${slug} was not accepted: ${JSON.stringify(bound)}`);
  world.slowReducers.add(slug);
}

/** Time `work` (ms), or `limit` when it did not finish by then (it keeps running). */
async function timed(work, limit) {
  const started = Date.now();
  const outcome = await Promise.race([work().then(value => ({ value }), error => ({ error: String(error?.message ?? error).slice(0, 300) })), sleep(limit).then(() => ({ timeout: true }))]);
  return { ms: Date.now() - started, ...outcome };
}
// Notes and inventory templates: #connection-status / #session-status [data-ready|data-peers|data-database] and
// #count / #summary [data-snapshot|data-current] carry the machine state (people read friendly prose). notesLines() renders them in the line format the
// predicates below match.
// Line format: #connection-status ≙
// `Local signing and storage ready · N connected peers · database X`, and #count
// reports the rendered live materialized snapshot (`… · local snapshot <digest> · revisable`,
// or `— not current` when the live view failed). There is no #data-status/#peer-status.
// A device invited read-only reports `Read-only access (admitted) · …` instead (features preset).
const AUTHOR_READY = /^(?:Local signing(?: and |\/)storage ready|Read-only access \(admitted\)) · /;
export const CONNECTED = /^(?:Local signing(?: and |\/)storage ready|Read-only access \(admitted\)) · [1-9]\d* (?:connected )?peers/;
const SNAPSHOT_CURRENT = /local snapshot [0-9a-f]{12} (?:· revisable|\(revisable\))/;
/** Heal liveness: local author+storage ready, at least one connected peer, current rendered snapshot, and not stuck syncing/catching up. */
export const isConnectedAndReady = view => !view.error && CONNECTED.test(view.peer ?? '') && SNAPSHOT_CURRENT.test(view.data ?? '') && !view.viewError && (view.pendingOperations ?? 0) === 0 && view.syncPillKind !== 'syncing';
/** Ready without the peer requirement: local signing and storage, current rendered snapshot, and no stuck pending operations/syncing pill. */
export const isLocallyReady = view => !view.error && AUTHOR_READY.test(view.peer ?? '') && SNAPSHOT_CURRENT.test(view.data ?? '') && !view.viewError && (view.pendingOperations ?? 0) === 0 && view.syncPillKind !== 'syncing';
/** At least one connected peer (only the profile's network leader tab participates). */
export const hasConnectedPeers = view => !view?.error && CONNECTED.test(view?.peer ?? '');
/**
 * A stuck tab after a reload (a failed heal's `recoversOnReload`): recovered only once it is locally
 * ready and, when the heal expects peers (`peers`, as it does of every tab), linked to at least one.
 * A tab that comes back ready but links to nobody is not recovered: it is stuck the same way.
 */
export function reloadRecovery(view, { peers = true } = {}) {
  if (!view || !isLocallyReady(view)) return { recovered: false, reason: 'not-ready', peer: view?.peer ?? null, data: view?.data ?? null, error: view?.error ?? null };
  if (peers && !hasConnectedPeers(view)) return { recovered: false, reason: 'no-peer', peer: view.peer ?? null };
  return { recovered: true };
}
const isSqlWorld = world => world?.golden?.profile === 'sql';

export async function poll(read, done, { timeoutMs, intervalMs = 250 }) {
  const deadline = Date.now() + timeoutMs;
  let value;
  for (;;) {
    value = await read().catch(error => ({ error: error.message }));
    if (done(value)) return { ok: true, value };
    if (Date.now() >= deadline) return { ok: false, value };
    await sleep(intervalMs);
  }
}

/** Runtime handles beside the model: contexts, pages, device keys and collected messages. */
export function createRuntime() {
  return { profiles: new Map(), knownDevices: new Set(), deviceOf: new Map(), messages: [], recoveries: [], admissions: [], step: 0, traces: [],
    // Multi-account: device keys of waiting guests (`profile/slug` -> key), stranger keys,
    // approvals still to complete, and removals ({ profile, slug, device, at, marginMs }).
    pendingOf: new Map(), strangerDevices: new Set(), unapproved: new Map(), removals: [], entryUrl: new Map(),
    // Last main-frame navigation per tab, and when each page first had a live note applied (no-false-empty).
    loadedAt: new Map(), heldSince: new Map(),
    // Per-action latency samples (ms) and periodic resource samples for the report's metrics.
    samples: {}, resources: [] };
}

/** Record a latency sample under `name` (metrics, comparable with bench:compare). */
export function sample(runtime, name, ms) { if (Number.isFinite(ms)) (runtime.samples[name] ??= []).push(Math.round(ms)); }

/**
 * A top-level navigation as a person does it: a document that answers 5xx (or a navigation that
 * fails outright) is loaded again, up to `attempts` more times with jittered backoff (1 s doubling),
 * before the caller judges the page. A first visit has no service worker and runs no page code, so
 * nothing in the page can recover an injected 5xx on the document itself; every entry navigation of
 * the harness goes through this. Returns the last response (null when the navigation failed).
 */
export async function gotoLikeAPerson(runtime, page, url, { timeout = 60_000, attempts = 4, settleMs = 45_000 } = {}) {
  // The document a person ends up looking at: a page's own redirect (an invite link forwarding to
  // its page) is a second main-frame navigation that `goto` does not report. A failed one (an
  // injected 503) is what a person sees and reloads.
  let lastDocument = null;
  const onResponse = response => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) lastDocument = response;
  };
  page.on('response', onResponse);
  try {
    for (let retry = 0; ; retry++) {
      let response = null, error = null;
      try {
        response = retry > 0 && lastDocument && lastDocument.status() >= 500 && page.url() !== 'about:blank'
          ? await page.reload({ timeout }) : await page.goto(url, { timeout });
        // Let a client-side redirect start and its document arrive.
        await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
        await sleep(500);
        await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
        // A person waits while the page says it is retrying: its runtime retry reloads the
        // document itself once a probe answers, and that reload can still meet a 5xx.
        await settled(page, () => lastDocument?.status() >= 500, settleMs);
      } catch (caught) { error = caught; }
      const shown = lastDocument ?? response;
      const failed = error !== null || (shown !== null && shown.status() >= 500);
      if (!failed || retry >= attempts) { if (error && retry >= attempts) throw error; return response; }
      runtime.navigationRetries = (runtime.navigationRetries ?? 0) + 1;
      await sleep(Math.round(1_000 * 2 ** retry * (0.5 + Math.random() * 0.5)));
    }
  } finally { page.off('response', onResponse); }
}

/**
 * Until the document a person sees is settled: its runtime loaded (or it carries none, like a
 * host page) and no boot-retry notice is up; or it is a failed document (`failedDocument()`),
 * which only a person reloads. Gives up quietly after `ms`; the caller judges what is shown.
 */
async function settled(page, failedDocument, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !failedDocument()) {
    const state = await page.evaluate(() => ({
      runtime: Boolean(window.tendril) || !document.querySelector('script[data-tendril-runtime]'),
      retrying: Boolean(document.querySelector('tendril-boot-retry')),
    })).catch(() => null);
    if (state?.runtime && !state.retrying) return;
    await sleep(500);
  }
}

const pageUrl = (world, slug) => world.golden.pages[slug].page_url;

export function watchPage(runtime, page, label) {
  // The tab's last main-frame navigation: the start of its converging round (no-false-empty).
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) runtime.loadedAt?.set(label, Date.now()); });
  page.on('pageerror', error => runtime.messages.push({ type: 'pageerror', text: String(error?.stack ?? error?.message ?? error).slice(0, 2_000), tab: label, step: runtime.step, at: new Date().toISOString() }));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    if (runtime.messages.length < 5_000) runtime.messages.push({ type: 'console', text: message.text().slice(0, 1_000), tab: label, step: runtime.step, at: new Date().toISOString() });
  });
  page.on('crash', () => runtime.messages.push({ type: 'pageerror', text: 'PAGE_CRASHED', tab: label, step: runtime.step, at: new Date().toISOString() }));
}

const readyState = page => page.evaluate(() => {
  const isSql = Boolean(document.getElementById('session-status'));
  const notesLines = (isSql = false) => { const c = document.getElementById(isSql ? 'session-status' : 'connection-status'), n = document.getElementById(isSql ? 'summary' : 'count');
    const ready = c?.dataset.ready === 'author' ? 'Local signing and storage ready' : c?.dataset.ready === 'read' ? 'Read-only access (admitted)' : 'Not ready';
    return { peer: c ? `${ready} · ${c.dataset.peers ?? 0} connected peers · database ${c.dataset.database ?? ''}` : null,
      data: n?.dataset.snapshot ? `${n.textContent} · local snapshot ${n.dataset.snapshot} · ${n.dataset.current === 'true' ? 'revisable' : '— not current'}` : n?.textContent ?? null }; };
  const lines = notesLines(isSql);
  return {
    connection: lines.peer,
    count: lines.data,
    submit: isSql
      ? Boolean(document.querySelector('#bin-form button[value="add"]') && !document.querySelector('#bin-form button[value="add"]').disabled)
      : (document.getElementById('submit') ? !document.getElementById('submit').disabled : null),
    submission: document.getElementById('submission-status')?.textContent ?? null,
  };
});

/** Ready = this device can author locally and its live view rendered a current snapshot (no peer requirement). */
export async function waitReady(page, timeoutMs = 60_000) {
  const result = await poll(() => readyState(page), value => AUTHOR_READY.test(value.connection ?? '') && SNAPSHOT_CURRENT.test(value.count ?? ''), { timeoutMs });
  if (!result.ok) throw Error(`Tab not ready: ${JSON.stringify(result.value)}`);
}

export async function recordDevice(runtime, page, profileId, slug) {
  const key = await page.locator('#public-key').inputValue({ timeout: 5_000 }).catch(() => '');
  if (/^[a-f0-9]{3904}$/.test(key)) {
    runtime.knownDevices.add(key);
    runtime.deviceOf.set(`${profileId}/${slug}`, key);
  }
  return key;
}

/**
 * A new owner-account browser is admitted automatically: any online member (the
 * agent program or another open profile) verifies its host attestation, signs the
 * admission and wraps the page keys. Nothing is copied. When no member is online
 * the harness owner profile (the page creator) is opened until it has admitted the
 * newcomer, then closed again.
 */
async function admitFromOnlineMember(world, runtime, page, slug) {
  const started = Date.now();
  const recipientKey = await page.locator('#public-key').inputValue();
  const submitSelector = isSqlWorld(world) ? '#bin-form button[value="add"]' : '#submit';
  let via = 'online-member';
  const admitted = await poll(() => page.locator(submitSelector).isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: 20_000 });
  if (!admitted.ok) {
    via = 'owner-profile';
    const owner = await launchProfile(world, OWNER_PROFILE, { trace: false });
    try {
      const member = owner.pages()[0] ?? await owner.newPage();
      watchPage(runtime, member, `${OWNER_PROFILE}/${slug}`);
      await member.goto(pageUrl(world, slug), { timeout: 60_000 });
      const ready = await poll(() => member.locator(submitSelector).isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: 60_000 });
      if (!ready.ok) throw Error(`Owner device not ready to admit on ${slug}: ${JSON.stringify(await readyState(member).catch(error => error.message))}`);
      const enabled = await poll(() => page.locator(submitSelector).isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: 60_000 });
      if (!enabled.ok) throw Error(`Automatic admission did not enable Save on ${slug}: ${await page.locator('#devices').textContent().catch(() => '')}`);
    } finally { await owner.close().catch(() => {}); }
  }
  runtime.admissions.push({ slug, recipient: recipientKey, via, step: runtime.step, ms: Date.now() - started });
}

/** Navigate a page to a slug; a browser not yet admitted there is admitted automatically by an online member. */
/** @returns {Promise<{ violation?: Violation, error?: string }>} */
async function openSlug(world, runtime, page, profileId, slug, { enrollMs = 90_000, readyMs = 60_000 } = {}) {
  await gotoLikeAPerson(runtime, page, entryUrl(world, runtime, profileId, slug));
  const known = runtime.deviceOf.has(`${profileId}/${slug}`);
  if (!known) {
    const key = await poll(() => page.locator('#public-key').inputValue({ timeout: 2_000 }), value => /^[a-f0-9]{3904}$/.test(value ?? ''), { timeoutMs: 30_000 });
    if (!key.ok) throw Error('Browser device key did not appear');
    // A brand-new device on this page origin cannot author until an online member admits it.
    const authorized = await poll(() => readyState(page), value => AUTHOR_READY.test(value.connection ?? ''), { timeoutMs: 5_000 });
    if (!authorized.ok) await admitFromOnlineMember(world, runtime, page, slug);
  }
  await waitReady(page, known ? readyMs : enrollMs);
  const key = await recordDevice(runtime, page, profileId, slug);
  if (known && key !== runtime.deviceOf.get(`${profileId}/${slug}`))
    return { violation: { invariant: 'known-authors', profile: profileId, slug, detail: 'Browser device key changed for an existing profile', before: runtime.deviceOf.get(`${profileId}/${slug}`), after: key } };
  return {};
}

function profileHandle(runtime, id) {
  const handle = runtime.profiles.get(id);
  if (!handle?.context) throw Error(`Profile ${id} is not open`);
  return handle;
}
function tabPage(runtime, profileId, tabId) {
  const page = profileHandle(runtime, profileId).tabs.get(tabId);
  if (!page || page.isClosed()) throw Error(`Tab ${profileId}/${tabId} is not open`);
  return page;
}
async function newTab(runtime, profileId, tabId) {
  const handle = profileHandle(runtime, profileId);
  const spare = handle.context.pages().find(page => ![...handle.tabs.values()].includes(page) && page.url() === 'about:blank');
  const page = spare ?? await handle.context.newPage();
  watchPage(runtime, page, `${profileId}/${tabId}`);
  handle.tabs.set(tabId, page);
  return page;
}

/** Open a new tab of an open profile on a page (used by heal to deliver parked work). */
export { entryUrl };
export async function openTabOn(world, runtime, profileId, tabId, slug) {
  const page = await newTab(runtime, profileId, tabId);
  return openSlug(world, runtime, page, profileId, slug);
}

/** Where a profile enters a page: its guest link for another account, else the owner's page link. */
const entryUrl = (world, runtime, profileId, slug) => runtime.entryUrl.get(`${profileId}/${slug}`) ?? pageUrl(world, slug);

/**
 * Open a page on which this profile's device is not (or no longer) a member: record the
 * device key it shows and do not wait for admission. Returns the key ('' if none).
 */
async function openPending(world, runtime, page, profileId, slug, url = entryUrl(world, runtime, profileId, slug)) {
  await gotoLikeAPerson(runtime, page, url);
  const key = await poll(() => page.locator('#public-key').inputValue({ timeout: 2_000 }), value => /^[a-f0-9]{3904}$/.test(value ?? ''), { timeoutMs: 30_000 });
  if (!key.ok) return '';
  const id = `${profileId}/${slug}`;
  if (!runtime.pendingOf.get(id) && !runtime.deviceOf.get(id)) runtime.pendingOf.set(id, key.value);
  return key.value;
}

/** A stranger opens a link: the host must refuse it before any application code runs. */
async function openRefused(_world, runtime, page, url) {
  const response = await page.goto(url, { timeout: 60_000 }).catch(error => ({ status: () => null, error }));
  await sleep(2_000);
  const loaded = await page.evaluate(() => Boolean(window.tendril?.application)).catch(() => false);
  const text = (await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
  const key = await page.locator('#public-key').inputValue({ timeout: 1_000 }).catch(() => '');
  if (/^[a-f0-9]{3904}$/.test(key)) runtime.strangerDevices.add(key);
  return { loaded, status: response?.status?.() ?? null, text };
}

/** Run `fn(page)` in the planned administrator tab, or (heal, or when it is gone) in the harness owner profile on that page. */
export async function withAdminTab(world, runtime, admin, slug, fn) {
  const page = admin ? runtime.profiles.get(admin.profile)?.tabs.get(admin.tab) : null;
  if (page && !page.isClosed()) return fn(page);
  const owner = await launchProfile(world, OWNER_PROFILE, { trace: false });
  try {
    const member = owner.pages()[0] ?? await owner.newPage();
    watchPage(runtime, member, `${OWNER_PROFILE}/${slug}`);
    await member.goto(pageUrl(world, slug), { timeout: 60_000 });
    await waitReady(member, 90_000);
    return await fn(member);
  } finally { await owner.close().catch(() => {}); }
}

/** Create an on-log email invite with the devices view's form; returns the invite link it shows. */
export async function createInvite(page, email, role = 'writer') {
  const form = page.locator('#devices .admission-invite');
  await form.waitFor({ state: 'attached', timeout: 60_000 });
  // Kind, role and expiry are segmented radio groups.
  await form.locator('input[type="radio"][value="email"]').evaluate(input => input.click());
  await form.locator('input[type="email"]').fill(email);
  await form.locator(`[aria-label="Invite role"] input[value="${role}"]`).evaluate(input => input.click());
  await form.locator('button[type="submit"]').evaluate(button => button.click());
  const field = page.locator('#devices input[aria-label="Invite link"]');
  await field.waitFor({ state: 'attached', timeout: 60_000 });
  return field.inputValue();
}

function admitted(runtime, profileId, slug, key, via, ms) {
  const id = `${profileId}/${slug}`;
  runtime.knownDevices.add(key);
  runtime.deviceOf.set(id, key);
  runtime.pendingOf.delete(id);
  runtime.unapproved.delete(id);
  sample(runtime, `admission.${via}ToReady`, ms);
  runtime.admissions.push({ slug, recipient: key, via, step: runtime.step, ms });
}

/**
 * An owner tab lets the waiting device in: its "Approve this device" button, or (`qr`) a new
 * tab opening the waiting device's `#admit=<key>` code and confirming the check prompt. Then
 * the guest's open tabs on that page must become able to author.
 */
async function approveGuest(world, runtime, params) {
  const id = `${params.profile}/${params.slug}`, key = runtime.pendingOf.get(id) ?? runtime.deviceOf.get(id);
  if (!key) return { approved: false, reason: 'device key unknown (the guest tab never showed it)' };
  const started = Date.now();
  await withAdminTab(world, runtime, params.admin, params.slug, async page => {
    if (params.method === 'qr') {
      const scanner = await page.context().newPage();
      try {
        const link = new URL(pageUrl(world, params.slug)); link.hash = `admit=${key}`;
        await scanner.goto(link.href, { timeout: 60_000 });
        // The devices view asks in place ("Let in …? Only if its screen shows check code …").
        void scanner.locator('#devices [data-action="confirm-admit"]').evaluate(button => button.click(), null, { timeout: 90_000 }).catch(() => {});
        await poll(() => scanner.locator('#devices .admission-banner').textContent({ timeout: 2_000 }), text => /is in|already/i.test(text ?? '') || /did not arrive|not in yet|Could not/i.test(text ?? ''), { timeoutMs: 90_000 });
      } finally { await scanner.close().catch(() => {}); }
      return;
    }
    const approve = page.locator(`.admission-pending li[data-key="${key}"] button[data-action="approve"]`);
    const member = page.locator(`.admission-members li[data-key="${key}"]`);
    const shown = await poll(async () => (await approve.count()) > 0 || (await member.count()) > 0, Boolean, { timeoutMs: 60_000, intervalMs: 500 });
    if (!shown.ok) throw Error('The waiting device never appeared in the owner tab\'s pending list');
    if (await approve.count()) await approve.evaluate(button => button.click());
    await member.waitFor({ state: 'attached', timeout: 60_000 });
  });
  const approvedMs = Date.now() - started;
  sample(runtime, `admission.approve${params.method === 'qr' ? 'Qr' : ''}`, approvedMs);
  const handle = runtime.profiles.get(params.profile);
  const origin = new URL(pageUrl(world, params.slug)).origin;
  let ready = null;
  for (const page of handle?.tabs.values() ?? []) {
    if (page.isClosed() || !page.url().startsWith(origin)) continue;
    // An offline guest tab becomes ready later; heal's liveness check covers it.
    ready = await waitReady(page, 90_000).then(() => true, () => false);
    if (ready) break;
  }
  if (ready !== false) admitted(runtime, params.profile, params.slug, key, 'approve', Date.now() - started);
  return { approved: ready !== false, method: params.method, ms: approvedMs, readyMs: ready ? Date.now() - started : null };
}

/** Complete approvals and invites that did not finish (heal, with the harness owner profile). Returns [{ id, ok, error? }]. */
export async function completeApprovals(world, runtime) {
  const out = [];
  for (const [id, params] of [...runtime.unapproved]) {
    const result = await approveGuest(world, runtime, { ...params, admin: null, method: 'button' }).catch(error => ({ approved: false, reason: error.message.slice(0, 300) }));
    out.push({ id, ok: result.approved, ...(result.approved ? {} : { error: result.reason ?? 'the guest tab did not become ready' }) });
  }
  return out;
}

async function stopTrace(world, runtime, profileId, reason) {
  const handle = runtime.profiles.get(profileId);
  if (!world.trace || !handle?.context) return;
  const path = join(world.logs, `trace-${profileId}-${runtime.traces.length}.zip`);
  await handle.context.tracing.stop({ path }).then(() => runtime.traces.push({ profile: profileId, path, reason }), () => {});
}

export const EXECUTORS = {
  async 'browser.enroll'(world, runtime, params) {
    const context = await launchProfile(world, params.profile);
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const page = await newTab(runtime, params.profile, params.tab);
    const opened = await openSlug(world, runtime, page, params.profile, params.slug);
    return { device: runtime.deviceOf.get(`${params.profile}/${params.slug}`), violations: opened.violation ? [opened.violation] : [] };
  },

  async 'browser.addNote'(world, runtime, params) {
    const page = tabPage(runtime, params.profile, params.tab);
    const startedAt = Date.now();
    const result = await addNoteIn(world, page, params);
    // Stored is timed from the click; how long the composer took to take the save is its own metric
    sample(runtime, 'composer.usable', result.usableMs ?? params.waitMs ?? 20_000);
    if (result.operationId) sample(runtime, result.saved ? 'save.stored' : 'save.uncertain', result.storedMs);
    // A device whose enrollment the harness did not see complete (for example under faults) still signs its saves.
    if (result.operationId && !runtime.deviceOf.has(`${params.profile}/${params.slug}`)) await recordDevice(runtime, page, params.profile, params.slug);
    return { ...result, at: startedAt };
  },

  // Another person opens a page: a friend through an email-bound host guest link or through an
  // on-log invite link alone (either way it joins on the host's sign-in attestation); a stranger opens the owner's link or
  // a guest link bound to the friend's email, and must be turned away.
  async 'guest.join'(world, runtime, params, model) {
    const id = `${params.profile}/${params.slug}`;
    let url = pageUrl(world, params.slug), invite = null;
    // An invited friend opens only the invite link (`<service>/invite/<page>/<invite>#invite=<secret>`):
    // the host opens the page to that account when the invite is redeemed. Otherwise a friend
    // opens an email-bound host guest link and joins on the host's attestation.
    if (params.via !== 'invite' && (params.account === 'friend' || params.target === 'friend-link')) {
      const link = await world.tendril(['--page', params.slug, 'link', 'create', JSON.stringify({ role: 'guest', email: ACCOUNTS.friend.email, label: `chaos ${params.profile}` })]);
      url = link.url;
    }
    if (params.via === 'invite') invite = await withAdminTab(world, runtime, params.admin, params.slug, page => createInvite(page, ACCOUNTS.friend.email));
    // Until it is admitted, an invited device re-enters through its invite link (never the owner's).
    if (params.account === 'friend') runtime.entryUrl.set(id, invite ?? url);
    const context = await launchProfile(world, params.profile, { account: params.account });
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const page = await newTab(runtime, params.profile, params.tab);
    if (params.account === 'stranger') {
      const refused = await openRefused(world, runtime, page, url);
      return { target: params.target, ...refused, violations: refused.loaded ? [{ invariant: 'stranger-never-admitted', profile: params.profile, slug: params.slug, target: params.target, detail: 'The application loaded for an account nobody let in' }] : [] };
    }
    if (invite) runtime.unapproved.set(id, { profile: params.profile, slug: params.slug, admin: params.admin, method: 'invite' });
    const key = await openPending(world, runtime, page, params.profile, params.slug, invite ?? url);
    if (!invite) return { device: key, via: 'approve' };
    // The invitee's device is admitted automatically by an online member once it presents the invite.
    const started = Date.now();
    const ready = await waitReady(page, 90_000).then(() => true, error => error.message.slice(0, 300));
    if (ready === true) {
      admitted(runtime, params.profile, params.slug, key, 'invite', Date.now() - started);
      // Later visits (reopen, navigate) enter through the page link the invite opened.
      const entered = new URL(page.url()); entered.hash = ''; runtime.entryUrl.set(id, entered.href);
    }
    // Under active traffic shaping a slow admission is expected; otherwise an invited device must get in on its own.
    const violations = ready === true || model?.shaping ? [] : [{ invariant: 'invite-admits', profile: params.profile, slug: params.slug, device: key, detail: String(ready).slice(0, 400) }];
    return { device: key, via: 'invite', ready, ms: Date.now() - started, violations };
  },

  async 'guest.approve'(world, runtime, params) {
    runtime.unapproved.set(`${params.profile}/${params.slug}`, params);
    return approveGuest(world, runtime, params);
  },

  async 'guest.remove'(world, runtime, params, model) {
    // An approval that did not finish is completed first (heal would complete it later, which
    // would admit a device the model already counts as removed).
    const unfinished = runtime.unapproved.get(`${params.profile}/${params.slug}`);
    if (unfinished) {
      const approved = await approveGuest(world, runtime, { ...unfinished, admin: null, method: 'button' })
        .catch(error => ({ approved: false, reason: String(error?.message ?? error).slice(0, 300) }));
      if (!approved.approved) throw Error(`The device to remove could not be admitted first: ${approved.reason ?? 'not ready'}`);
    }
    const key = runtime.deviceOf.get(`${params.profile}/${params.slug}`) ?? runtime.pendingOf.get(`${params.profile}/${params.slug}`);
    if (!key) return { removed: false, reason: 'device key unknown' };
    const started = Date.now();
    runtime.unapproved.delete(`${params.profile}/${params.slug}`);
    await withAdminTab(world, runtime, params.admin, params.slug, async page => {
      const remove = page.locator(`.admission-members li[data-key="${key}"] button[data-action="remove"]`);
      await remove.waitFor({ state: 'attached', timeout: 60_000 });
      await remove.evaluate(button => button.click());
      // Removing asks in place first.
      await page.locator(`.admission-members li[data-key="${key}"] [data-action="confirm-remove"]`).evaluate(button => button.click());
      // The member list drops the device once the removal is applied locally.
      await page.locator(`.admission-members li[data-key="${key}"]`).waitFor({ state: 'detached', timeout: 60_000 });
    });
    // Operations of other devices count as "after the removal" only beyond the agent's
    // clock skew plus a delivery margin (canonical order is by author timestamp).
    const removal = { profile: params.profile, slug: params.slug, device: key, at: Date.now(), marginMs: 10_000 + Math.abs(model?.agentSkewMs ?? 0), step: runtime.step };
    runtime.removals.push(removal);
    watchRemovalWipe(runtime, removal, model);
    sample(runtime, 'admission.remove', Date.now() - started);
    return { removed: true, ms: Date.now() - started };
  },

  async 'revoked.write'(world, runtime, params) {
    const page = tabPage(runtime, params.profile, params.tab);
    return { ...await addNoteIn(world, page, params), at: Date.now() };
  },

  async 'browser.burst'(world, runtime, params) {
    const started = Date.now();
    const [items, native] = await Promise.all([
      Promise.all(params.items.map(item => EXECUTORS['browser.addNote'](world, runtime, item).catch(error => ({ error: String(error.message).slice(0, 300) })))),
      params.native ? EXECUTORS['agent.command'](world, runtime, params.native) : null,
    ]);
    sample(runtime, 'burst', Date.now() - started);
    return { items: items.map(({ violations: _v, ...rest }) => rest), native, violations: items.flatMap(item => item.violations ?? []) };
  },

  async 'reducer.slow'(world, runtime, params, model) {
    const page = runtime.profiles.get(params.profile)?.tabs.get(params.tab);
    if (!page || page.isClosed()) return { skipped: 'tab-closed' };
    try { await installSlowReducer(world, runtime, model, params); }
    catch (error) { throw Error(`Slow reducer not installed: ${String(/** @type {import('node:child_process').ExecException} */ (error).stderr || /** @type {Error} */ (error).message).slice(-800)}`); }
    const spin = Math.round(params.burn * SLOW_FUEL * SLOW_SPIN_PER_FUEL);
    const operationId = `chaos-slow-${params.slug}-${params.seq}`;
    // Every open, online tab (of any page: all share their hosts' and the agent program's load) and the agent.
    const tabs = model.profiles.filter(profile => profile.open && profile.online).flatMap(profile => profile.tabs
      .filter(tab => tab.slug && profile.enrolled.includes(tab.slug)).map(tab => ({ label: `${profile.id}/${tab.id}`, slug: tab.slug, page: runtime.profiles.get(profile.id)?.tabs.get(tab.id) })))
      .filter(tab => tab.page && !tab.page.isClosed());
    // Only tabs that are open and serving their application when the call starts are probed.
    const ready = await Promise.all(tabs.map(tab => tab.page.evaluate(() => { try { return Boolean(window.tendril.application.backend); } catch { return false; } }).catch(() => false)));
    tabs.splice(0, tabs.length, ...tabs.filter((_, i) => ready[i]));
    const connectedAtStart = new Set();
    for (const tab of tabs) if (hasConnectedPeers(await readTabState(tab.page).catch(() => null))) connectedAtStart.add(tab.label);
    const started = Date.now();
    const submitted = await page.evaluate(async ({ spin, operationId }) => {
      const operation = await window.tendril.application.backend.submit({ operationId, updates: [{ topic: 'slow', input: { spin } }] });
      return { id: operation.id };
    }, { spin, operationId }).catch(error => ({ error: String(error.message).slice(0, 300) }));
    if (submitted.error) return { installed: true, submitted: false, error: submitted.error };
    const done = page.evaluate(async ({ id }) => {
      const operation = await window.tendril.application.backend.operations.get(id);
      const outcome = await operation?.materialized({ timeoutMs: 120_000 });
      return { outcome: outcome?.outcome ?? null, rejectionCode: outcome?.rejectionCode ?? null };
    }, { id: submitted.id }).then(outcome => ({ ...outcome, ms: Date.now() - started }), error => ({ error: String(error.message).slice(0, 300), ms: Date.now() - started }));
    let finished = null;
    void done.then(value => { finished = value; });

    // While the devices replay the call: reads, saves (spin 0: no fuel) and connection, per tab; the agent's attach CLI.
    const worst = {}, drops = {}, violations = [];
    const note = (label, kind, result) => {
      const key = `${label} ${kind}`;
      if (!worst[key] || result.ms > worst[key].ms) worst[key] = { ms: result.ms, ...(result.error ? { error: result.error } : {}), ...(result.timeout ? { timeout: true } : {}) };
    };
    let round = 0;
    const deadline = started + 120_000;
    while (!finished && Date.now() < deadline) {
      round++;
      await Promise.all(tabs.map(async tab => {
        if (tab.page.isClosed()) return;
        note(tab.label, 'read', await timed(() => tab.page.evaluate(async () => {
          const view = await window.tendril.application.backend.readView();
          await view.release();
        }), SLOW_TAB_MS * 3));
        // Saves only where the slow topic exists (the probe is a cheap spin-0 call on it).
        if (round % 3 === 1 && tab.slug === params.slug) note(tab.label, 'save', await timed(() => tab.page.evaluate(async operationId => {
          await window.tendril.application.backend.submit({ operationId, updates: [{ topic: 'slow', input: { spin: 0 } }] });
        }, `${operationId}-probe-${tab.label.replace('/', '-')}-${round}`), SLOW_TAB_MS * 3));
        const state = await readTabState(tab.page).catch(() => null);
        if (connectedAtStart.has(tab.label)) drops[tab.label] = hasConnectedPeers(state) ? 0 : (drops[tab.label] ?? 0) + 1;
        if ((drops[tab.label] ?? 0) >= 3) violations.push({ invariant: 'responsive-during-long-reducer', tab: tab.label, detail: 'lost its peer connection', peer: state?.peer ?? null });
      }));
      if (round % 3 === 1 && world.agentAlive) note('agent', 'status', await timed(() => world.tendril(['--page', params.slug, 'status'], { timeoutMs: SLOW_AGENT_MS * 3 }), SLOW_AGENT_MS * 3));
      await sleep(500);
    }
    const replay = finished ?? await Promise.race([done, sleep(60_000).then(() => ({ timeout: true, ms: Date.now() - started }))]);
    for (const [key, result] of Object.entries(worst)) {
      const limit = key.startsWith('agent ') ? SLOW_AGENT_MS : SLOW_TAB_MS;
      if (result.ms > limit || result.error || result.timeout) violations.push({ invariant: 'responsive-during-long-reducer', probe: key, limitMs: limit, ...result, replayMs: replay.ms ?? null });
    }
    // A call that did not run its spin (rejected, fuel exhausted) exercised nothing: an action error.
    if (replay.outcome !== 'accepted') {
      // Where the call stands on the submitting device and in the agent program, and the tab's last boot/fold steps.
      const diagnosis = await page.evaluate(async ({ id }) => {
        const operation = await Promise.resolve(window.tendril.application.backend.operations.get(id)).catch(error => /** @type {{ error: string, inspect?: never }} */ ({ error: String(error?.message ?? error) }));
        const inspected = operation?.inspect ? await Promise.resolve(operation.inspect()).catch(error => ({ error: String(error?.message ?? error) })) : operation;
        const perf = /** @type {import('../../contract/index.mjs').RuntimePerf | undefined} */ (window.tendril?.perf?.());
        return { inspected: JSON.parse(JSON.stringify(inspected ?? null, (_k, v) => typeof v === 'bigint' ? String(v) : v)),
          perf: perf?.entries?.slice(-25).map(e => ({ t: Math.round(e.t), name: e.name, ...(e.ms !== undefined ? { ms: Math.round(e.ms) } : {}), ...(/** @type {{ error?: unknown, scopes?: unknown } | undefined} */ (e.detail)?.error ? { error: /** @type {{ error?: unknown }} */ (e.detail).error } : {}) })) ?? null };
      }, { id: submitted.id }).catch(error => ({ error: String(error?.message ?? error).slice(0, 300) }));
      const agent = await world.tendril(['--page', params.slug, 'operation', operationId], { timeoutMs: 30_000 }).catch(error => ({ error: String(error.stderr || error.message).slice(-300) }));
      throw Error(`The slow operation was not accepted: ${JSON.stringify(replay)} diagnosis: ${JSON.stringify({ tab: diagnosis, agent }).slice(0, 3_000)}`);
    }
    sample(runtime, 'slow.replay', replay.ms);
    for (const [key, result] of Object.entries(worst)) sample(runtime, `slow.${key.split(' ')[1]}`, result.ms);
    // One violation per probe and tab is enough.
    const seen = new Set();
    return { installed: true, submitted: true, spin, replay, rounds: round, probed: tabs.map(tab => tab.label), worst,
      violations: violations.filter(item => { const key = `${item.tab ?? item.probe}:${item.detail ?? ''}`; if (seen.has(key)) return false; seen.add(key); return true; }) };
  },

  async 'net.shape'(world, _runtime, params) {
    const { kind: _kind, ...config } = params;
    const active = await world.control.shape(config);
    return { active: { latencyMs: active.latencyMs, jitterMs: active.jitterMs, failRate: active.failRate, truncateRate: active.truncateRate, routes: active.routes } };
  },
  async 'net.clear'(world) { const active = await world.control.clear(); return { faults: active.faults }; },
  async 'net.dropSockets'(world) { return world.control.dropSockets(); },

  async 'agent.skew'(world, _runtime, params) {
    const started = Date.now();
    world.agentSkewMs = params.skewMs;
    const exit = await world.killAgent('SIGTERM');
    try { await world.startAgent(); }
    catch (error) { return { exit, ms: Date.now() - started, violations: [{ invariant: 'agent-restarts', skewMs: params.skewMs, error: /** @type {Error} */ (error).message.slice(0, 2_000) }] }; }
    return { exit, ms: Date.now() - started };
  },
};

// Membership actions can leave a modal open on the same tab. Dismiss it
// before typing so Chromium sends input to the editor behind it.
async function dismissComposerOverlay(page) {
  const modal = page.locator('dialog[open]:modal');
  if (await modal.count()) {
    await page.keyboard.press('Escape');
    await modal.first().waitFor({ state: 'hidden' });
  }
}

/**
 * What a tab shows when its composer would not take a save: its submission status, and enough of
 * the page to tell an app that is still running (offline, deferring a newer release) from a tab
 * that left it (reloaded into an error or "Opening this page" document: `navigation` says when
 * and how this document was opened, on the tab's clock).
 */
export async function composerUnusable(page, { timeoutMs = 5_000 } = {}) {
  const submission = await page.locator('#submission-status').textContent({ timeout: 1_000 }).catch(() => null);
  const shown = page.evaluate(() => {
    const navigation = /** @type {PerformanceNavigationTiming | undefined} */ (performance.getEntriesByType('navigation')[0]);
    const publication = window.tendril?.publication;
    const submit = document.querySelector('#submit');
    return {
      url: location.href.replace(/\/s\/[^/]+\//, '/s/:token/'), title: document.title, onLine: navigator.onLine,
      text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
      navigation: navigation ? { type: navigation.type, openedAt: Math.round(performance.timeOrigin), ms: Math.round(performance.now()) } : null,
      app: Boolean(window.tendril), release: publication?.current?.id?.slice(0, 16) ?? null, updateAvailable: publication?.updateAvailable ?? null,
      serviceWorker: Boolean(navigator.serviceWorker?.controller),
      submit: submit ? { disabled: submit.disabled } : null,
      status: document.querySelector('#connection-status')?.textContent?.trim().slice(0, 200) ?? null,
      // What a private page's boot tried (docs/tutorial/shared/helpers/private-app-loader.mjs)
      ...(window.__TENDRIL_PRIVATE_BOOT__ ? { privateBoot: JSON.parse(JSON.stringify(window.__TENDRIL_PRIVATE_BOOT__)) } : {}),
    };
  }).catch(error => ({ error: String(error?.message ?? error).split('\n')[0].slice(0, 200) }));
  let timer;
  const tab = await Promise.race([shown, new Promise(resolve => { timer = setTimeout(() => resolve({ error: 'page did not answer' }), timeoutMs); })]);
  clearTimeout(timer);
  return { submission, tab };
}

/** Type and save one note in a tab (the notes or SQL inventory template). */
/**
 * Times of one save, apart: `usableMs` from the action's start until the composer takes a save (an
 * overlay dismissed, a reload into a new release, the page still opening), and `storedMs` from the
 * click until the page shows the save stored on this device.
 */
/** @returns {Promise<TabResult>} */
async function addNoteIn(world, page, params) {
  const startedAt = Date.now();
  await dismissComposerOverlay(page);
  if (isSqlWorld(world)) {
    const addBtn = page.locator('#bin-form button[value="add"]');
    const enabled = await poll(() => addBtn.isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: params.waitMs ?? 20_000 });
    if (!enabled.ok) return { skipped: 'submit-disabled', usableMs: null, ...await composerUnusable(page) };
    const usableMs = Date.now() - startedAt;
    const before = await page.locator('#op-id').inputValue();
    const binId = params.token;
    const units = String((params.n % 99) + 1);
    await page.locator('#bin-id').fill(binId);
    await page.locator('#bin-units').fill(units);
    const clickedAt = Date.now();
    await addBtn.click();
    const storedOperation = id => page.evaluate(async id => {
      const operation = await window.tendril.application.backend.operations.get(id);
      return operation ? (await operation.inspect()).stored === true : false;
    }, id).catch(() => false);
    const settled = await poll(async () => ({
      id: await page.locator('#op-id').inputValue(),
      status: await page.locator('#result').textContent(),
    }), value => value.id && value.id !== before && /^[0-9a-f-]{36}$/.test(value.id) && (value.status ?? '').includes(value.id)
      && (/Stored locally: (true|false)/.test(value.status ?? '') || /Inspect or retry/.test(value.status ?? '')), { timeoutMs: 30_000 });
    const storedMs = Date.now() - clickedAt;
    const { id, status } = settled.value;
    const operationId = id && id !== before ? id : null;
    const shown = Boolean(operationId) && (status ?? '').includes('Stored locally: true');
    const saved = shown || (Boolean(operationId) && await storedOperation(operationId));
    return { operationId, saved, savedShown: shown, retained: binId, retainedLength: binId.length, typedLength: binId.length, status: status?.slice(0, 300), settled: settled.ok, usableMs, storedMs };
  }
  const enabled = await poll(() => page.locator('#submit').isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: params.waitMs ?? 20_000 });
  if (!enabled.ok) return { skipped: 'submit-disabled', usableMs: null, ...await composerUnusable(page) };
  const usableMs = Date.now() - startedAt;
  // The composer names each save it sends on #form[data-last-operation] before dispatch; whether an
  // operation was actually created is the local journal's answer. A save that could not be stored is
  // listed under "Needs attention" (#outbox) by that same ID.
  const lastOperation = () => page.locator('#form').getAttribute('data-last-operation').then(value => value ?? '');
  const before = await lastOperation();
  if (await page.locator('#new').isVisible()) await page.locator('#new').click();
  await page.locator('#note').fill(params.text);
  const typed = await page.locator('#note').inputValue();
  const retained = expectedRetainedText(typed);
  const clickedAt = Date.now();
  await page.locator('#submit').click();
  const storedOperation = id => page.evaluate(async id => {
    const operation = await window.tendril.application.backend.operations.get(id);
    return operation ? (await operation.inspect()).stored === true : false;
  }, id).catch(() => false);
  const facts = id => page.evaluate(async id => {
    const pending = document.querySelector(`#outbox li[data-operation-id="${CSS.escape(id)}"]`);
    const operation = await Promise.resolve(window.tendril.application.backend.operations.get(id)).catch(() => null);
    const inspection = operation ? await operation.inspect() : null;
    return `Operation: ${id}\nStored locally: ${inspection?.stored ? 'yes' : 'no'}\nMaterialized: ${inspection?.materialized?.outcome ?? 'none'}\nExcluded: ${inspection?.excluded ? 'yes' : 'no'}`
      + (pending ? `\nNeeds attention (${pending.dataset.state}): ${pending.querySelector('.why')?.textContent ?? ''}` : '');
  }, id).catch(error => `Operation: ${id}\nunreadable: ${error.message}`);
  if (retained === null) {
    await sleep(2_000);
    const after = await lastOperation();
    const created = after !== before && Boolean(after) && await storedOperation(after);
    return { refused: !created, usableMs, typedLength: typed.length, operationId: null, status: after && after !== before ? (await facts(after)).slice(0, 300) : await page.locator('#submission-status').textContent().catch(() => null),
      violations: created ? [{ invariant: 'text-integrity', detail: 'An over-length or empty note created an operation', operationId: after }] : [] };
  }
  const settled = await poll(async () => {
    const id = await lastOperation();
    return { id, status: id && id !== before ? await facts(id) : null, submission: await page.locator('#submission-status').textContent() };
  },
  // Only facts naming this attempt's operation ID count: stored, or retained in Needs attention.
  value => value.id && value.id !== before && /^[0-9a-f-]{36}$/.test(value.id) && /Stored locally: yes|Needs attention/.test(value.status ?? ''), { timeoutMs: 30_000 });
  const storedMs = Date.now() - clickedAt;
  const { id, status } = settled.value;
  const operationId = id && id !== before ? id : null;
  // "Shown" = the page itself agrees: the composer cleared this exact text and nothing waits in Needs attention.
  const shown = Boolean(operationId) && /Stored locally: yes/.test(status ?? '') && !/Needs attention/.test(status ?? '')
    && await page.locator('#note').inputValue() !== typed;
  const saved = shown || (Boolean(operationId) && await storedOperation(operationId));
  return { operationId, saved, savedShown: shown, retained, retainedLength: retained.length, typedLength: typed.length, status: status?.slice(0, 300), settled: settled.ok, usableMs, storedMs };
}

Object.assign(EXECUTORS, {
  async 'browser.detailNavigation'(world, runtime, params) {
    const page = tabPage(runtime, params.profile, params.tab);
    const result = await measureDetailNavigation(page, { selector: isSqlWorld(world) ? '#stock a.ds-item' : '#notes a.ds-item' });
    sample(runtime, 'detail.open', result.openMs); sample(runtime, 'detail.close', result.closeMs);
    return result;
  },

  async 'browser.draftReload'(world, runtime, params) {
    const page = tabPage(runtime, params.profile, params.tab);
    const field = isSqlWorld(world) ? '#bin-id' : '#note';
    const draftText = isSqlWorld(world) ? params.text.replace(/\s+/g, ' ').slice(0, 100) : params.text;
    await dismissComposerOverlay(page);
    await page.locator(field).fill(draftText);
    if (await page.locator(field).inputValue() !== draftText) throw Error('The editor did not receive the draft before reload');
    await sleep(100);
    await page.reload({ timeout: 60_000 });
    const kept = await poll(() => page.locator(field).inputValue({ timeout: 2_000 }), value => value === draftText, { timeoutMs: 20_000 });
    const ready = await waitReady(page, 60_000).then(() => true, error => error.message);
    return { kept: kept.ok, ready, violations: kept.ok ? [] : [{ invariant: 'draft-survives-reload', profile: params.profile, tab: params.tab, slug: params.slug,
      expected: draftText.slice(0, 120), actual: typeof kept.value === 'string' ? kept.value.slice(0, 120) : kept.value }] };
  },

  async 'browser.reload'(_world, runtime, params) {
    const page = tabPage(runtime, params.profile, params.tab);
    await page.reload({ timeout: 60_000 });
    await waitReady(page);
    return {};
  },

  async 'browser.reopenTab'(world, runtime, params) {
    const handle = profileHandle(runtime, params.profile);
    const page = tabPage(runtime, params.profile, params.tab);
    await page.close({ runBeforeUnload: false });
    handle.tabs.delete(params.tab);
    const next = await newTab(runtime, params.profile, params.next);
    const opened = await openSlug(world, runtime, next, params.profile, params.slug);
    return { violations: opened.violation ? [opened.violation] : [] };
  },

  async 'browser.secondTab'(world, runtime, params) {
    const page = await newTab(runtime, params.profile, params.tab);
    const opened = await openSlug(world, runtime, page, params.profile, params.slug);
    return { violations: opened.violation ? [opened.violation] : [] };
  },

  async 'browser.closeTab'(_world, runtime, params) {
    const handle = profileHandle(runtime, params.profile);
    await handle.tabs.get(params.tab)?.close({ runBeforeUnload: false });
    handle.tabs.delete(params.tab);
    return {};
  },

  // docs/MULTI_TAB.md: open several tabs at once, close some while they boot and some old ones,
  // and leave some hidden. Each tab left open is checked at heal like any other.
  async 'browser.tabChurn'(world, runtime, params) {
    const handle = profileHandle(runtime, params.profile);
    const early = new Map(params.closeEarly.map(item => [item.id, item.afterMs]));
    const violations = [];
    const opened = await Promise.all(params.open.map(async id => {
      const page = await newTab(runtime, params.profile, id);
      if (!early.has(id)) {
        const result = await openSlug(world, runtime, page, params.profile, params.slug)
          .catch(/** @returns {Awaited<ReturnType<typeof openSlug>>} */ error => ({ error: error.message }));
        if (result.violation) violations.push(result.violation);
        return { id, ...(result.error ? { error: result.error.slice(0, 200) } : {}) };
      }
      // Closed while booting: after its document committed (scripts, Worker and sockets still
      // starting). Closing before the main response arrives trips a Playwright race ("Object with
      // guid response@… was not bound") that crashes the runner, not the page.
      const navigation = page.goto(entryUrl(world, runtime, params.profile, params.slug), { timeout: 60_000, waitUntil: 'commit' }).catch(() => {});
      await navigation;
      await sleep(early.get(id));
      await page.close({ runBeforeUnload: false }).catch(() => {});
      handle.tabs.delete(id);
      return { id, closedAfterMs: early.get(id) };
    }));
    for (const id of params.close) {
      await handle.tabs.get(id)?.close({ runBeforeUnload: false }).catch(() => {});
      handle.tabs.delete(id);
    }
    // A hidden tab (as a background tab reports it): every tab networks whether it is visible or not.
    for (const id of params.hide) {
      const page = handle.tabs.get(id);
      await page?.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      }).catch(() => {});
    }
    return { opened, violations };
  },

  async 'browser.navigate'(world, runtime, params) {
    const page = tabPage(runtime, params.profile, params.tab);
    const opened = await openSlug(world, runtime, page, params.profile, params.slug);
    return { violations: opened.violation ? [opened.violation] : [] };
  },

  async 'browser.offline'(_world, runtime, params) { await profileHandle(runtime, params.profile).context.setOffline(true); return {}; },
  async 'browser.online'(_world, runtime, params) { await profileHandle(runtime, params.profile).context.setOffline(false); return {}; },

  async 'browser.closeProfile'(world, runtime, params) {
    await stopTrace(world, runtime, params.profile, 'closed');
    const handle = profileHandle(runtime, params.profile);
    await handle.context.close();
    runtime.profiles.set(params.profile, { context: null, tabs: new Map() });
    return {};
  },

  async 'browser.reopenProfile'(world, runtime, params, model) {
    const profile = model.profiles.find(item => item.id === params.profile);
    const context = await launchProfile(world, params.profile, { account: profile.account ?? 'owner' });
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const violations = [];
    for (const tab of profile.tabs) {
      const page = await newTab(runtime, params.profile, tab.id);
      if (tab.slug && profile.account === 'stranger') {
        const refused = await openRefused(world, runtime, page, pageUrl(world, tab.slug));
        if (refused.loaded) violations.push({ invariant: 'stranger-never-admitted', profile: params.profile, slug: tab.slug, detail: 'The application loaded on reopen' });
      } else if (tab.slug && !profile.enrolled.includes(tab.slug)) await openPending(world, runtime, page, params.profile, tab.slug);
      else if (tab.slug) {
        const opened = await openSlug(world, runtime, page, params.profile, tab.slug);
        if (opened.violation) violations.push(opened.violation);
      }
    }
    return { tabs: profile.tabs.length, violations };
  },

  async 'race.saveKill'(world, runtime, params) {
    const kill = sleep(params.delayMs).then(() => world.killAgent('SIGKILL'));
    const [saved, exit] = await Promise.all([EXECUTORS['browser.addNote'](world, runtime, params), kill]);
    return { ...saved, exit };
  },

  async 'agent.command'(world, runtime, params) {
    const at = Date.now();
    try {
      const reply = await nativeCommand(world, params);
      sample(runtime, 'native.command', Date.now() - at);
      return { ...reply, at };
    } catch (error) { return { uncertain: true, at, error: String(/** @type {import('node:child_process').ExecException} */ (error).stderr || /** @type {Error} */ (error).message).slice(-800) }; }
  },
  async 'agent.kill'(world) { return { exit: await world.killAgent('SIGKILL') }; },

  async 'agent.stop'(world) {
    const exit = await world.killAgent('SIGTERM');
    return { exit, cleanExit: exit?.code === 0 && exit?.signal === null };
  },
  async 'agent.start'(world) {
    const started = Date.now();
    try { await world.startAgent(); return { ms: Date.now() - started }; }
    catch (error) {
      return { ms: Date.now() - started, violations: [{ invariant: 'agent-restarts', error: /** @type {Error} */ (error).message.slice(0, 2_000) }] };
    }
  },
  async 'agent.pause'(world) { world.signalAgent('SIGSTOP'); return {}; },
  async 'agent.resume'(world) { world.signalAgent('SIGCONT'); return {}; },

  async 'publish'(world, _runtime, params) {
    // The page source carries the version marker: `tendril page publish` rebuilds from it
    await markUiVersion(join(world.app, 'pages', params.slug), params.version);
    try {
      // A release is a fact on the page log: `tendril page publish` stores the built files with the
      // host and publishes through the running agent program. The reply names the release tree.
      const reply = await world.tendril(['page', 'publish', params.slug], { timeoutMs: 120_000 });
      const id = reply.treeRoot ?? null;
      return { published: Boolean(id), id, marker: uiMarker(params.version), ...(id ? {} : { reply: JSON.stringify(reply).slice(0, 600) }) };
    } catch (error) { return { published: false, error: String(/** @type {import('node:child_process').ExecException} */ (error).stderr || /** @type {Error} */ (error).message).slice(-800) }; }
  },

  async 'host.restart'(world) {
    const started = Date.now();
    await world.restartHost();
    return { ms: Date.now() - started };
  },

  async 'net.fault'(world, _runtime, params) {
    if (!world.faults) throw Error('Network faults are unavailable outside the Docker lab');
    if (params.kind === 'udp-blocked') await world.faults.blockUdp(); else await world.faults.impair();
    return {};
  },
  async 'net.restore'(world, _runtime, _params, model) {
    if (!world.faults) throw Error('Network faults are unavailable outside the Docker lab');
    if (model.network === 'udp-blocked') await world.faults.restoreUdp(); else await world.faults.restoreImpairment();
    return {};
  },

  async 'wait'(_world, _runtime, params) { await sleep(params.ms); return {}; },
});

/**
 * Read the notes a tab shows: [{ text, operationId, author }]. The candidate list
 * renders only a (180-unit truncated) label per note, so the full text, author and
 * operation ID come from the tab's own materialized snapshot (the same note.put /
 * note.deleted derivation its live view renders), and a note counts only if its
 * label is actually rendered in #notes.
 */
export async function readTabRows(page) {
  const result = await page.evaluate(async () => {
    const isSql = Boolean(document.getElementById('stock'));
    const backend = window.tendril?.application?.backend;
    if (!backend) throw Error('No installed application backend');
    if (isSql) {
      const dom = [...document.querySelectorAll('#stock a.ds-item[data-ds-item]')].map(link => link.dataset.dsItem);
      const view = await backend.readView();
      try {
        const res = await view.query('inventory', { query: 'sql', arguments: { sql: 'SELECT id, owner FROM inventory ORDER BY id' } });
        const rows = (res?.rows ?? []).map(([id, owner]) => ({ text: String(id), author: String(owner), operationId: null }));
        return { isSql: true, dom, rows };
      } catch {
        return { isSql: true, dom, rows: [] };
      } finally { await view.release(); }
    }
    // Notes render as cards (title, preview, author); each card names its note by stable ID.
    const dom = [...document.querySelectorAll('#notes a.ds-item[data-ds-item]')].map(link => link.dataset.dsItem);
    // The app's notes query, page by page by its keyset cursor (as the agent reads them)
    const notes = [];
    let before = null;
    for (;;) {
      // The app's declared notes query (a value, or a result naming it)
      const result = await backend.query('notes', { limit: 500, ...(before ? { before } : {}) });
      const page = Array.isArray(result) ? result : result?.value ?? [];
      notes.unshift(...page.map(note => ({ noteId: note.id, text: note.text, author: note.author, operationId: note.operationId })));
      if (page.length < 500) break;
      before = { authorTimestampMs: String(page[0].authorTimestampMs), id: String(page[0].id) };
    }
    // The list shows the newest page; "Show older notes" (#older) reveals the rest on demand.
    const older = document.getElementById('older');
    return { isSql: false, dom, notes, capped: Boolean(older && !older.hidden) };
  });
  if (result.isSql) {
    const rendered = new Set(result.dom);
    return result.rows.filter(row => rendered.has(row.text));
  }
  const labels = new Map();
  for (const label of result.dom) labels.set(label, (labels.get(label) ?? 0) + 1);
  const rows = [];
  // A capped list renders only the newest notes: an unrendered note then counts as shown when the
  // event log holds it and a newer note is rendered (it sits behind "Show older notes").
  const lastRendered = result.capped ? result.notes.findLastIndex(note => labels.has(note.noteId)) : -1;
  for (const [index, note] of result.notes.entries()) {
    const label = note.noteId;
    if (!labels.get(label)) {
      if (index < lastRendered) rows.push({ text: note.text, author: note.author ?? null, operationId: note.operationId ?? null });
      continue;
    }
    labels.set(label, labels.get(label) - 1);
    rows.push({ text: note.text, author: note.author ?? null, operationId: note.operationId ?? null });
  }
  return rows;
}

export async function readTabState(page) {
  return page.evaluate(() => {
    const isSql = Boolean(document.getElementById('session-status'));
    const viewError = document.getElementById('view-error');
    // Notes: a save that needs attention (unsent, rejected, arrived too late) is listed in #outbox.
    const operation = isSql ? document.getElementById('result')?.textContent ?? null
      : [...document.querySelectorAll('#outbox li[data-operation-id]')].map(li => `Operation: ${li.dataset.operationId}\n${li.dataset.state === 'late' ? 'Excluded: yes' : li.dataset.state}: ${li.querySelector('.why')?.textContent ?? ''}`).join('\n') || null;
    const notesLines = (isSql = false) => { const c = document.getElementById(isSql ? 'session-status' : 'connection-status'), n = document.getElementById(isSql ? 'summary' : 'count');
      const ready = c?.dataset.ready === 'author' ? 'Local signing and storage ready' : c?.dataset.ready === 'read' ? 'Read-only access (admitted)' : 'Not ready';
      return { peer: c ? `${ready} · ${c.dataset.peers ?? 0} connected peers · database ${c.dataset.database ?? ''}` : null,
        data: n?.dataset.snapshot ? `${n.textContent} · local snapshot ${n.dataset.snapshot} · ${n.dataset.current === 'true' ? 'revisable' : '— not current'}` : n?.textContent ?? null }; };
    let publicationUpdate = null;
    const offUpdate = window.tendril?.publication?.onUpdate?.(value => { publicationUpdate = value; });
    offUpdate?.();
    const lines = notesLines(isSql);
    const peerEl = { textContent: lines.peer };
    const syncPill = document.querySelector('.ds-sync') ?? document.getElementById('sync-chip');
    const syncPillText = syncPill?.textContent?.trim() ?? null;
    const syncPillKind = syncPill?.dataset?.kind ?? (syncPillText && /catching up|syncing/i.test(syncPillText) ? 'syncing' : null);
    const pendingOperations = window.tendril?.application?.backend?.status?.pendingOperations ?? null;
    return {
      publicationUpdate,
      peer: lines.peer,
      data: lines.data,
      pendingOperations,
      syncPillKind,
      syncPillText,
      viewError: viewError && !viewError.hidden ? viewError.textContent : null,
      submission: document.getElementById('submission-status')?.textContent ?? null,
      connection: peerEl?.textContent?.trim().slice(0, 200) ?? null,
      draft: (isSql ? document.getElementById('bin-id') : document.getElementById('note'))?.value ?? null,
      operation: operation?.slice(0, 400) ?? null,
      recovery: /Excluded: (yes|true)/.test(operation ?? '') ? operation.slice(0, 400) : viewError && !viewError.hidden ? viewError.textContent : null,
      html: document.documentElement.outerHTML.match(/chaos-ui-v\d+/g) ?? [],
      url: location.href,
      // First-sync history: the template always writes it to #empty[data-state] (see HISTORY_BY_EMPTY_STATE).
      emptyState: document.getElementById('empty')?.dataset.state ?? null,
      emptyShown: Boolean(document.getElementById('empty') && !document.getElementById('empty').hidden && document.getElementById('empty').dataset.state === 'empty'),
    };
  }).then(state => ({ ...state, history: HISTORY_BY_EMPTY_STATE[state.emptyState] ?? null }));
}

/** Excluded-or-not facts for operation IDs as this tab's local journal knows them (diagnostic only). */
export async function readExcludedFacts(page, operationIds) {
  return page.evaluate(async ids => {
    const out = {};
    for (const id of ids) {
      const operation = await Promise.resolve(window.tendril.application.backend.operations.get(id)).catch(error => /** @type {{ error: string }} */ ({ error: error.message }));
      if (!operation) { out[id] = null; continue; }
      if ('error' in operation) { out[id] = { error: operation.error }; continue; }
      const facts = await operation.inspect();
      out[id] = { stored: facts.stored, excluded: facts.excluded, finalized: facts.finalized, materialized: facts.materialized?.outcome ?? null };
    }
    return out;
  }, operationIds);
}

export async function readAgentRows(world, slug) {
  if (isSqlWorld(world)) {
    const reply = await world.tendril(['--page', slug, 'query', 'sql', JSON.stringify({ sql: 'SELECT id, owner FROM inventory ORDER BY id' })], { timeoutMs: 30_000 });
    return (reply.value?.rows ?? []).map(([id, owner]) => ({ text: String(id), author: String(owner), operationId: String(id) }));
  }
  // The notes query returns one page (newest 200 by default); history fills go past that, so read
  // every page by its keyset cursor (oldest note of the previous page).
  const notes = [];
  let before = null;
  for (;;) {
    const reply = await world.tendril(['--page', slug, 'query', 'notes', JSON.stringify({ limit: 500, ...(before ? { before } : {}) })], { timeoutMs: 30_000 });
    const page = reply.value ?? [];
    notes.unshift(...page);
    if (page.length < 500) break;
    before = { authorTimestampMs: String(page[0].authorTimestampMs), id: String(page[0].id) };
  }
  return notes.map(note => ({ text: note.text, author: note.author, operationId: note.operationId }));
}

/** One native application command through a separate attach CLI process. */
async function nativeCommand(world, params) {
  if (isSqlWorld(world)) {
    const reply = await world.tendril(['--page', params.slug, 'command', 'addBin', JSON.stringify({ id: params.token, units: (params.n % 99) + 1 }),
      '--operation', params.operation, '--wait', 'materialized'], { timeoutMs: 60_000 });
    return { outcome: reply.materialized?.outcome ?? null, stored: reply.stored ?? null, operationId: reply.operationId ?? null, opId: reply.opId ?? null, retained: params.token };
  }
  // Candidate notes domain: putNote with a fresh stable note id (the old addNote created a new note).
  const reply = await world.tendril(['--page', params.slug, 'command', 'putNote', JSON.stringify({ noteId: params.operation, text: params.text }),
    '--operation', params.operation, '--wait', 'materialized'], { timeoutMs: 60_000 });
  return { outcome: reply.materialized?.outcome ?? null, stored: reply.stored ?? null, operationId: reply.operationId ?? null, opId: reply.opId ?? null };
}

/** What this tab's origin still stores locally: IndexedDB names, Cache Storage keys, localStorage keys, Service Workers. */
export async function readLocalData(page) {
  // Through the DevTools protocol: a removed page blocks its own storage APIs after closing, so
  // reading from page script would see nothing (or fail) even with data left on disk.
  const viaProtocol = await readLocalDataByProtocol(page).catch(() => null);
  if (viaProtocol) return viaProtocol;
  return page.evaluate(async () => {
    const databases = indexedDB.databases ? (await indexedDB.databases()).map(db => db.name) : [];
    // Caches with at least one entry (an emptied cache name holds no data).
    const cacheKeys = [];
    if (typeof caches !== 'undefined') for (const name of await caches.keys()) if ((await (await caches.open(name)).keys()).length) cacheKeys.push(name);
    const keys = []; try { for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i)); } catch {}
    const workers = navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : 0;
    return { databases, caches: cacheKeys, localStorage: keys, serviceWorkers: workers };
  }).catch(error => ({ error: String(error?.message ?? error).slice(0, 200) }));
}

// One DevTools session per tab, kept while the tab lives: service-worker registrations arrive as
// events once the domain is enabled, so a read needs no settle wait and can be polled every 50 ms.
const storageProbes = new WeakMap();
function storageProbe(page) {
  let probe = storageProbes.get(page);
  if (!probe) {
    probe = (async () => {
      const cdp = await page.context().newCDPSession(page);
      const registrations = new Map();
      cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations: list }) => {
        for (const item of list) registrations.set(item.registrationId, { origin: new URL(item.scopeURL).origin, live: !item.isDeleted });
      });
      await cdp.send('ServiceWorker.enable');
      await cdp.send('DOMStorage.enable');
      page.once('close', () => { storageProbes.delete(page); cdp.detach().catch(() => {}); });
      return { cdp, registrations };
    })();
    probe.catch(() => storageProbes.delete(page));
    storageProbes.set(page, probe);
  }
  return probe;
}

async function readLocalDataByProtocol(page) {
  const origin = new URL(page.url()).origin;
  if (!/^https?:/.test(origin)) return null;
  const { cdp, registrations } = await storageProbe(page);
  const storageKey = (await cdp.send('Storage.getStorageKeyForFrame', { frameId: (await cdp.send('Page.getFrameTree')).frameTree.frame.id }).catch(() => null))?.storageKey;
  const target = storageKey ? { storageKey } : { securityOrigin: origin };
  const { databaseNames } = await cdp.send('IndexedDB.requestDatabaseNames', target);
  const { caches: cacheList } = await cdp.send('CacheStorage.requestCacheNames', target);
  const cacheKeys = [];
  for (const cache of cacheList) {
    const { cacheDataEntries } = await cdp.send('CacheStorage.requestEntries', { cacheId: cache.cacheId, skipCount: 0, pageSize: 1 });
    if (cacheDataEntries.length) cacheKeys.push(cache.cacheName);
  }
  const { entries } = await cdp.send('DOMStorage.getDOMStorageItems', { storageId: { ...target, isLocalStorage: true } });
  const workers = [...registrations.values()].filter(item => item.live && item.origin === origin).length;
  return { databases: databaseNames, caches: cacheKeys, localStorage: entries.map(([key]) => key), serviceWorkers: workers, via: 'protocol' };
}

/**
 * Time how fast a removed device learns of its removal and wipes, in the background (the chaos
 * run continues): every 50 ms for up to 120 s, each open tab of the removed profile on that page
 * is read for `tendril.local.closed` / the removal page (`removal.closed`) and for an empty origin
 * (`removal.wipe`). The first tab's admission timeline over that window is kept for diagnosis.
 */
function watchRemovalWipe(runtime, removal, model) {
  const handle = runtime.profiles.get(removal.profile);
  const profile = model?.profiles.find(item => item.id === removal.profile);
  const pages = (profile?.tabs ?? []).filter(tab => tab.slug === removal.slug).map(tab => handle?.tabs.get(tab.id)).filter(page => page && !page.isClosed());
  if (!pages.length) return;
  // Console output of the removed profile's tabs while it learns and wipes (warnings included).
  removal.console = [];
  const listeners = pages.map(page => { const listener = message => { if (removal.console.length < 60) removal.console.push({ t: Date.now() - removal.at, type: message.type(), text: message.text().slice(0, 300) }); }; page.on('console', listener); return [page, listener]; });
  removal.watch = (async () => {
    const page = pages[0];
    for (const deadline = removal.at + 120_000; Date.now() < deadline;) {
      if (page.isClosed()) return;
      const closed = await page.evaluate(() => Boolean(window.tendril?.local?.closed) || /This device was removed/.test(document.body?.innerText?.slice(0, 2000) ?? '')).catch(() => false);
      if (closed && !removal.closedAt) {
        removal.closedAt = Date.now(); sample(runtime, 'removal.closed', removal.closedAt - removal.at);
        removal.timeline = await removedTimeline(page, removal.at).catch(() => null);
      }
      if (closed) {
        const data = await readLocalData(page);
        // The same rule as the removal-wipes-device invariant (the removal marker may stay).
        const leftover = data && !data.error ? leftoverLocalData(data) : null;
        const wiped = leftover !== null && Object.keys(leftover).length === 0;
        // When each kind of local data was first seen gone (ms after the removal), to attribute a slow wipe.
        if (leftover) {
          removal.gone ??= {};
          for (const kind of ['databases', 'caches', 'localStorage', 'serviceWorkers']) {
            const value = leftover[kind];
            if (removal.gone[kind] === undefined && !(Array.isArray(value) ? value.length : value)) removal.gone[kind] = Date.now() - removal.at;
          }
        }
        if (wiped) {
          removal.wipedAt = Date.now(); sample(runtime, 'removal.wipe', removal.wipedAt - removal.at);
          // Each tab's own wipe marks (`local:ack-window`, `local:wiped`), ms after the removal.
          removal.wipeMarks = await Promise.all(pages.map(item => item.isClosed() ? null : item.evaluate(at => {
            const perf = (window.tendril?.perf?.());
            return (perf?.entries ?? []).filter(e => e.name.startsWith('local:')).map(e => ({ t: Math.round(perf.timeOrigin + e.t - at), name: e.name, ...(e.detail ? { detail: e.detail } : {}) }));
          }, removal.at).catch(() => null)));
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    removal.watchTimedOut = true;
    removal.timeline = await removedTimeline(page, removal.at).catch(() => null);
  })().catch(error => { removal.watchError = String(error?.message ?? error).slice(0, 200); })
    .finally(() => { for (const [page, listener] of listeners) page.off('console', listener); });
}

/** The removed tab's timeline entries since the removal (ms after it), plus what is still open. */
async function removedTimeline(page, at) {
  return page.evaluate(at => {
    const perf = /** @type {import('../../contract/index.mjs').RuntimePerf | undefined} */ (window.tendril?.perf?.());
    const entries = (perf?.entries ?? []).map(e => ({ t: Math.round(perf.timeOrigin + e.t - at), name: e.name, ...(e.ms !== undefined ? { ms: Math.round(e.ms) } : {}), ...(/** @type {{ error?: unknown, scopes?: unknown } | undefined} */ (e.detail)?.scopes ? { scopes: /** @type {{ scopes?: unknown }} */ (e.detail).scopes } : {}), ...(/** @type {{ error?: unknown, scopes?: unknown } | undefined} */ (e.detail)?.error ? { error: /** @type {{ error?: unknown }} */ (e.detail).error } : {}) }))
      .filter(e => e.t >= -2_000);
    return { entries: entries.slice(-80), closed: Boolean(window.tendril?.local?.closed) };
  }, at);
}
