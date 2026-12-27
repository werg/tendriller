// Executors: the real side effects of each action in actions.ts, against an
// opened world (environment.ts). Executors return a JSON-serializable result
// that feeds the action's model effect, and may return `violations` they observe
// directly (for example a draft lost across reload).
import type { Page, Response } from '@playwright/test';
import type { ExecException } from 'node:child_process';
import { join } from 'node:path';
import type { RuntimePerf } from '../../contract/index.ts';
import { ACCOUNTS, launchProfile, markUiVersion, uiMarker, OWNER_PROFILE } from './environment.ts';
import { measureDetailNavigation } from '../../scripts/harness/detail-navigation.ts';
import { HISTORY_BY_EMPTY_STATE, leftoverLocalData, type Violation } from './invariants.ts';
import { expectedRetainedText } from './text.ts';
import type { Model } from './model.ts';
import type { ChaosExecutor, ChaosProfileHandle, ChaosRemoval, ChaosRuntime, ChaosStorageProbe, ChaosWorld } from './types.ts';

/** What a tab action reports; each action adds its own members. */
export interface TabResult {
  skipped?: string;
  operationId?: string | null;
  violations?: Violation[];
  status?: string | null;
  usableMs?: number | null;
  [detail: string]: unknown;
}

export type { Violation };

export interface ChaosTabState {
  publicationUpdate?: unknown;
  peer: string | null;
  data: string | null;
  pendingOperations: number | null;
  syncPillKind: string | null;
  syncPillText: string | null;
  viewError: string | null;
  submission: string | null;
  connection: string | null;
  draft: string | null;
  operation: string | null;
  recovery: string | null;
  html: string[];
  url: string;
  emptyState: string | null;
  emptyShown: boolean;
  history: string | null;
  error?: string;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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
 * Install the slow topic on a page once through the owner's `log.bind` extension (storing the
 * module as public log content and binding the `slow` topic in the page's default domain).
 */
async function installSlowReducer(world: ChaosWorld, runtime: ChaosRuntime, model: Model, params: { slug: string; profile: string; tab: string }): Promise<void> {
  const slug = params.slug;
  world.slowReducers ??= new Set();
  if (world.slowReducers.has(slug)) return;
  const bind = (page: Page) => page.evaluate(async ({ source }) => {
    const win = window as unknown as { __chaosSession?: { extensions?: { call?: (name: string, args: unknown[]) => Promise<unknown> } } };
    const ext = (win.__chaosSession ?? (window.tendril?.application?.backend as { extensions?: { call?: (name: string, args: unknown[]) => Promise<unknown> } } | undefined))?.extensions;
    if (typeof ext?.call !== 'function') return { ok: false, error: 'NO_EXTENSIONS' };
    try {
      const bound = await ext.call('log.bind', [{
        sources: { '@chaos/slow': source },
        topics: { slow: { module: '@chaos/slow' } },
      }]) as { topics?: Record<string, unknown> } | null | undefined;
      return { ok: true, topics: Object.keys(bound?.topics ?? {}) };
    } catch (error) {
      const err = error as { code?: unknown; message?: unknown } | null;
      return { ok: false, error: String(err?.code || err?.message || error) };
    }
  }, { source: SLOW_SOURCE });
  // The submitting tab when it is an owner device (administrators by default), else the harness owner.
  const profile = model.profiles.find(item => item.id === params.profile);
  const admin = (profile?.account ?? 'owner') === 'owner' ? { profile: params.profile, tab: params.tab } : null;
  let bound = await withAdminTab(world, runtime, admin, slug, bind);
  if (!bound.ok && admin) bound = await withAdminTab(world, runtime, null, slug, bind);
  if (!bound.ok) throw Error(`Binding the slow topic on ${slug} was not accepted: ${JSON.stringify(bound)}`);
  world.slowReducers.add(slug);
}

/** Time `work` (ms), or `limit` when it did not finish by then (it keeps running). */
async function timed<T>(work: () => Promise<T>, limit: number): Promise<{ ms: number; value?: T; error?: string; timeout?: boolean }> {
  const started = Date.now();
  const outcome = await Promise.race([
    work().then(value => ({ value }), (error: unknown) => ({ error: String((error as Error)?.message ?? error).slice(0, 300) })),
    sleep(limit).then(() => ({ timeout: true })),
  ]);
  return { ms: Date.now() - started, ...outcome };
}

const AUTHOR_READY = /^(?:Local signing(?: and |\/)storage ready|Read-only access \(admitted\)) · /;
export const CONNECTED = /^(?:Local signing(?: and |\/)storage ready|Read-only access \(admitted\)) · [1-9]\d* (?:connected )?peers/;
const SNAPSHOT_CURRENT = /local snapshot [0-9a-f]{12} (?:· revisable|\(revisable\))/;
/** Heal liveness: local author+storage ready, at least one connected peer, current rendered snapshot, and not stuck syncing/catching up. */
export const isConnectedAndReady = (view: Partial<ChaosTabState> | null | undefined): boolean =>
  Boolean(view && !view.error && CONNECTED.test(view.peer ?? '') && SNAPSHOT_CURRENT.test(view.data ?? '') && !view.viewError && (view.pendingOperations ?? 0) === 0 && view.syncPillKind !== 'syncing');
/** Ready without the peer requirement: local signing and storage, current rendered snapshot, and no stuck pending operations/syncing pill. */
export const isLocallyReady = (view: Partial<ChaosTabState> | null | undefined): boolean =>
  Boolean(view && !view.error && AUTHOR_READY.test(view.peer ?? '') && SNAPSHOT_CURRENT.test(view.data ?? '') && !view.viewError && (view.pendingOperations ?? 0) === 0 && view.syncPillKind !== 'syncing');
/** At least one connected peer (only the profile's network leader tab participates). */
export const hasConnectedPeers = (view: Partial<ChaosTabState> | null | undefined): boolean =>
  Boolean(view && !view.error && CONNECTED.test(view.peer ?? ''));

/**
 * A stuck tab after a reload (a failed heal's `recoversOnReload`): recovered only once it is locally
 * ready and, when the heal expects peers (`peers`, as it does of every tab), linked to at least one.
 */
export function reloadRecovery(view: Partial<ChaosTabState> | null | undefined, { peers = true } = {}) {
  if (!view || !isLocallyReady(view)) return { recovered: false, reason: 'not-ready', peer: view?.peer ?? null, data: view?.data ?? null, error: view?.error ?? null };
  if (peers && !hasConnectedPeers(view)) return { recovered: false, reason: 'no-peer', peer: view.peer ?? null };
  return { recovered: true };
}
const isSqlWorld = (world: ChaosWorld): boolean => world?.golden?.profile === 'sql';

export async function poll<T>(read: () => Promise<T>, done: (value: T | { error: string }) => boolean, { timeoutMs, intervalMs = 250 }: { timeoutMs: number; intervalMs?: number }): Promise<{ ok: boolean; value: T | { error: string } }> {
  const deadline = Date.now() + timeoutMs;
  let value: T | { error: string };
  for (;;) {
    value = await read().catch((error: Error) => ({ error: error.message }));
    if (done(value)) return { ok: true, value };
    if (Date.now() >= deadline) return { ok: false, value };
    await sleep(intervalMs);
  }
}

/** Runtime handles beside the model: contexts, pages, device keys and collected messages. */
export function createRuntime(): ChaosRuntime {
  return {
    profiles: new Map(), knownDevices: new Set(), deviceOf: new Map(), messages: [], recoveries: [], admissions: [], step: 0, traces: [],
    pendingOf: new Map(), strangerDevices: new Set(), unapproved: new Map(), removals: [], entryUrl: new Map(),
    loadedAt: new Map(), heldSince: new Map(),
    samples: {}, resources: [],
  };
}

/** Record a latency sample under `name` (metrics, comparable with bench:compare). */
export function sample(runtime: ChaosRuntime, name: string, ms: number | null | undefined): void {
  if (typeof ms === 'number' && Number.isFinite(ms)) (runtime.samples[name] ??= []).push(Math.round(ms));
}

/**
 * A top-level navigation as a person does it: a document that answers 5xx (or a navigation that
 * fails outright) is loaded again, up to `attempts` more times with jittered backoff (1 s doubling).
 */
export async function gotoLikeAPerson(
  runtime: ChaosRuntime,
  page: Page,
  url: string,
  { timeout = 60_000, attempts = 4, settleMs = 45_000 } = {},
): Promise<Response | null> {
  const nav: { lastDocument: Response | null } = { lastDocument: null };
  const onResponse = (response: Response) => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) nav.lastDocument = response;
  };
  page.on('response', onResponse);
  try {
    for (let retry = 0; ; retry++) {
      let response: Response | null = null, error: unknown = null;
      try {
        response = retry > 0 && nav.lastDocument && nav.lastDocument.status() >= 500 && page.url() !== 'about:blank'
          ? await page.reload({ timeout }) : await page.goto(url, { timeout });
        await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
        await sleep(500);
        await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
        await settled(page, () => (nav.lastDocument?.status() ?? 0) >= 500, settleMs);
      } catch (caught) { error = caught; }
      const shown = nav.lastDocument ?? response;
      const failed = error !== null || (shown !== null && shown.status() >= 500);
      if (!failed || retry >= attempts) { if (error && retry >= attempts) throw error; return response; }
      runtime.navigationRetries = (runtime.navigationRetries ?? 0) + 1;
      await sleep(Math.round(1_000 * 2 ** retry * (0.5 + Math.random() * 0.5)));
    }
  } finally { page.off('response', onResponse); }
}

async function settled(page: Page, failedDocument: () => boolean, ms: number): Promise<void> {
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

const pageUrl = (world: ChaosWorld, slug: string): string => world.golden.pages[slug].page_url;

export function watchPage(runtime: ChaosRuntime, page: Page, label: string): void {
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) runtime.loadedAt?.set(label, Date.now()); });
  page.on('pageerror', error => runtime.messages.push({ type: 'pageerror', text: String(error?.stack ?? error?.message ?? error).slice(0, 2_000), tab: label, step: runtime.step, at: new Date().toISOString() }));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    if (runtime.messages.length < 5_000) runtime.messages.push({ type: 'console', text: message.text().slice(0, 1_000), tab: label, step: runtime.step, at: new Date().toISOString() });
  });
  page.on('crash', () => runtime.messages.push({ type: 'pageerror', text: 'PAGE_CRASHED', tab: label, step: runtime.step, at: new Date().toISOString() }));
}

const readyState = (page: Page) => page.evaluate(() => {
  const isSql = Boolean(document.getElementById('session-status'));
  const notesLines = (sql = false) => {
    const c = document.getElementById(sql ? 'session-status' : 'connection-status');
    const n = document.getElementById(sql ? 'summary' : 'count');
    const ready = c?.dataset.ready === 'author' ? 'Local signing and storage ready' : c?.dataset.ready === 'read' ? 'Read-only access (admitted)' : 'Not ready';
    return {
      peer: c ? `${ready} · ${c.dataset.peers ?? 0} connected peers · database ${c.dataset.database ?? ''}` : null,
      data: n?.dataset.snapshot ? `${n.textContent} · local snapshot ${n.dataset.snapshot} · ${n.dataset.current === 'true' ? 'revisable' : '— not current'}` : n?.textContent ?? null,
    };
  };
  const lines = notesLines(isSql);
  const addBtn = document.querySelector<HTMLButtonElement>('#bin-form button[value="add"]');
  const submitBtn = document.getElementById('submit') as HTMLButtonElement | null;
  return {
    connection: lines.peer,
    count: lines.data,
    submit: isSql ? Boolean(addBtn && !addBtn.disabled) : (submitBtn ? !submitBtn.disabled : null),
    submission: document.getElementById('submission-status')?.textContent ?? null,
  };
});

/** Ready = this device can author locally and its live view rendered a current snapshot (no peer requirement). */
export async function waitReady(page: Page, timeoutMs = 60_000): Promise<void> {
  const result = await poll(() => readyState(page), value => !('error' in value) && AUTHOR_READY.test(value.connection ?? '') && SNAPSHOT_CURRENT.test(value.count ?? ''), { timeoutMs });
  if (!result.ok) throw Error(`Tab not ready: ${JSON.stringify(result.value)}`);
}

const DEVICE_ID = /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/;

export async function recordDevice(runtime: ChaosRuntime, page: Page, profileId: string, slug: string): Promise<string> {
  const key = await page.locator('#public-key').inputValue({ timeout: 5_000 }).catch(() => '');
  if (DEVICE_ID.test(key)) {
    runtime.knownDevices.add(key);
    runtime.deviceOf.set(`${profileId}/${slug}`, key);
  }
  return key;
}

async function admitFromOnlineMember(world: ChaosWorld, runtime: ChaosRuntime, page: Page, slug: string): Promise<void> {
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
      if (!ready.ok) throw Error(`Owner device not ready to admit on ${slug}: ${JSON.stringify(await readyState(member).catch((error: Error) => error.message))}`);
      const enabled = await poll(() => page.locator(submitSelector).isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: 60_000 });
      if (!enabled.ok) throw Error(`Automatic admission did not enable Save on ${slug}: ${await page.locator('#devices').textContent().catch(() => '')}`);
    } finally { await owner.close().catch(() => {}); }
  }
  runtime.admissions.push({ slug, recipient: recipientKey, via, step: runtime.step, ms: Date.now() - started });
}

async function openSlug(world: ChaosWorld, runtime: ChaosRuntime, page: Page, profileId: string, slug: string, { enrollMs = 90_000, readyMs = 60_000 } = {}): Promise<{ violation?: Violation; error?: string }> {
  await gotoLikeAPerson(runtime, page, entryUrl(world, runtime, profileId, slug));
  const known = runtime.deviceOf.has(`${profileId}/${slug}`);
  if (!known) {
    const key = await poll(() => page.locator('#public-key').inputValue({ timeout: 2_000 }), value => typeof value === 'string' && DEVICE_ID.test(value), { timeoutMs: 30_000 });
    if (!key.ok) throw Error('Browser device key did not appear');
    const authorized = await poll(() => readyState(page), value => !('error' in value) && AUTHOR_READY.test(value.connection ?? ''), { timeoutMs: 5_000 });
    if (!authorized.ok) await admitFromOnlineMember(world, runtime, page, slug);
  }
  await waitReady(page, known ? readyMs : enrollMs);
  const key = await recordDevice(runtime, page, profileId, slug);
  if (known && key !== runtime.deviceOf.get(`${profileId}/${slug}`)) {
    return { violation: { invariant: 'known-authors', profile: profileId, slug, detail: 'Browser device key changed for an existing profile', before: runtime.deviceOf.get(`${profileId}/${slug}`), after: key } };
  }
  return {};
}

function profileHandle(runtime: ChaosRuntime, id: string): Omit<ChaosProfileHandle, 'context'> & { context: NonNullable<ChaosProfileHandle['context']> } {
  const handle = runtime.profiles.get(id);
  if (!handle?.context) throw Error(`Profile ${id} is not open`);
  return { ...handle, context: handle.context };
}
function tabPage(runtime: ChaosRuntime, profileId: string, tabId: string): Page {
  const page = profileHandle(runtime, profileId).tabs.get(tabId);
  if (!page || page.isClosed()) throw Error(`Tab ${profileId}/${tabId} is not open`);
  return page;
}
async function newTab(runtime: ChaosRuntime, profileId: string, tabId: string): Promise<Page> {
  const handle = profileHandle(runtime, profileId);
  const spare = handle.context!.pages().find((page: Page) => ![...handle.tabs.values()].includes(page) && page.url() === 'about:blank');
  const page = spare ?? await handle.context!.newPage();
  watchPage(runtime, page, `${profileId}/${tabId}`);
  handle.tabs.set(tabId, page);
  return page;
}

/** Where a profile enters a page: its guest link for another account, else the owner's page link. */
export const entryUrl = (world: ChaosWorld, runtime: ChaosRuntime, profileId: string, slug: string): string =>
  runtime.entryUrl.get(`${profileId}/${slug}`) ?? pageUrl(world, slug);

export async function openTabOn(world: ChaosWorld, runtime: ChaosRuntime, profileId: string, tabId: string, slug: string) {
  const page = await newTab(runtime, profileId, tabId);
  return openSlug(world, runtime, page, profileId, slug);
}

async function openPending(world: ChaosWorld, runtime: ChaosRuntime, page: Page, profileId: string, slug: string, url = entryUrl(world, runtime, profileId, slug)): Promise<string> {
  await gotoLikeAPerson(runtime, page, url);
  const key = await poll(() => page.locator('#public-key').inputValue({ timeout: 2_000 }), value => typeof value === 'string' && DEVICE_ID.test(value), { timeoutMs: 30_000 });
  if (!key.ok || typeof key.value !== 'string') return '';
  const id = `${profileId}/${slug}`;
  if (!runtime.pendingOf.get(id) && !runtime.deviceOf.get(id)) runtime.pendingOf.set(id, key.value);
  return key.value;
}

async function openRefused(_world: ChaosWorld, runtime: ChaosRuntime, page: Page, url: string) {
  const response = await page.goto(url, { timeout: 60_000 }).catch(error => ({ status: () => null, error }));
  await sleep(2_000);
  const loaded = await page.evaluate(() => Boolean(window.tendril?.application)).catch(() => false);
  const text = (await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
  const key = await page.locator('#public-key').inputValue({ timeout: 1_000 }).catch(() => '');
  if (DEVICE_ID.test(key)) runtime.strangerDevices.add(key);
  return { loaded, status: response?.status?.() ?? null, text };
}

export async function withAdminTab<T>(world: ChaosWorld, runtime: ChaosRuntime, admin: { profile: string; tab: string } | null, slug: string, fn: (page: Page) => Promise<T>): Promise<T> {
  const page = admin ? runtime.profiles.get(admin.profile)?.tabs.get(admin.tab) as Page | undefined : undefined;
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

export async function createInvite(page: Page, email: string, role = 'writer'): Promise<string> {
  const form = page.locator('#devices .admission-invite');
  await form.waitFor({ state: 'attached', timeout: 60_000 });
  await form.locator('input[type="radio"][value="email"]').evaluate(input => (input as HTMLInputElement).click());
  await form.locator('input[type="email"]').fill(email);
  await form.locator(`[aria-label="Invite role"] input[value="${role}"]`).evaluate(input => (input as HTMLInputElement).click());
  await form.locator('button[type="submit"]').evaluate(button => (button as HTMLButtonElement).click());
  const field = page.locator('#devices input[aria-label="Invite link"]');
  await field.waitFor({ state: 'attached', timeout: 60_000 });
  return field.inputValue();
}

function admitted(runtime: ChaosRuntime, profileId: string, slug: string, key: string, via: string, ms: number): void {
  const id = `${profileId}/${slug}`;
  runtime.knownDevices.add(key);
  runtime.deviceOf.set(id, key);
  runtime.pendingOf.delete(id);
  runtime.unapproved.delete(id);
  sample(runtime, `admission.${via}ToReady`, ms);
  runtime.admissions.push({ slug, recipient: key, via, step: runtime.step, ms });
}

async function approveGuest(world: ChaosWorld, runtime: ChaosRuntime, params: Record<string, unknown>) {
  const profile = String(params.profile), slug = String(params.slug);
  const admin = (params.admin ?? null) as { profile: string; tab: string } | null;
  const method = String(params.method);
  const id = `${profile}/${slug}`, key = runtime.pendingOf.get(id) ?? runtime.deviceOf.get(id);
  if (!key) return { approved: false, reason: 'device key unknown (the guest tab never showed it)' };
  const started = Date.now();
  await withAdminTab(world, runtime, admin, slug, async page => {
    if (method === 'qr') {
      const scanner = await page.context().newPage();
      try {
        const link = new URL(pageUrl(world, slug)); link.hash = `admit=${key}`;
        await scanner.goto(link.href, { timeout: 60_000 });
        void scanner.locator('#devices [data-action="confirm-admit"]').evaluate(button => (button as HTMLButtonElement).click(), null, { timeout: 90_000 }).catch(() => {});
        await poll(() => scanner.locator('#devices .admission-banner').textContent({ timeout: 2_000 }), text => typeof text === 'string' && (/is in|already/i.test(text) || /did not arrive|not in yet|Could not/i.test(text)), { timeoutMs: 90_000 });
      } finally { await scanner.close().catch(() => {}); }
      return;
    }
    const approve = page.locator(`.admission-pending li[data-key="${key}"] button[data-action="approve"]`);
    const member = page.locator(`.admission-members li[data-key="${key}"]`);
    const shown = await poll(async () => (await approve.count()) > 0 || (await member.count()) > 0, Boolean, { timeoutMs: 60_000, intervalMs: 500 });
    if (!shown.ok) throw Error('The waiting device never appeared in the owner tab\'s pending list');
    if (await approve.count()) await approve.evaluate(button => (button as HTMLButtonElement).click());
    await member.waitFor({ state: 'attached', timeout: 60_000 });
  });
  const approvedMs = Date.now() - started;
  sample(runtime, `admission.approve${method === 'qr' ? 'Qr' : ''}`, approvedMs);
  const handle = runtime.profiles.get(profile);
  const origin = new URL(pageUrl(world, slug)).origin;
  let ready: boolean | null = null;
  for (const page of handle?.tabs.values() ?? []) {
    if (page.isClosed() || !page.url().startsWith(origin)) continue;
    ready = await waitReady(page, 90_000).then(() => true, () => false);
    if (ready) break;
  }
  if (ready !== false) admitted(runtime, profile, slug, key, 'approve', Date.now() - started);
  return { approved: ready !== false, method, ms: approvedMs, readyMs: ready ? Date.now() - started : null };
}

export async function completeApprovals(world: ChaosWorld, runtime: ChaosRuntime) {
  const out = [];
  for (const [id, params] of [...runtime.unapproved]) {
    const result = await approveGuest(world, runtime, { ...params, admin: null, method: 'button' }).catch((error: Error) => ({ approved: false, reason: error.message.slice(0, 300) }));
    out.push({ id, ok: result.approved, ...(result.approved ? {} : { error: result.reason ?? 'the guest tab did not become ready' }) });
  }
  return out;
}

async function stopTrace(world: ChaosWorld, runtime: ChaosRuntime, profileId: string, reason: string): Promise<void> {
  const handle = runtime.profiles.get(profileId);
  if (!world.trace || !handle?.context) return;
  const path = join(world.logs, `trace-${profileId}-${runtime.traces.length}.zip`);
  await handle.context.tracing.stop({ path }).then(() => runtime.traces.push({ profile: profileId, path, reason }), () => {});
}

export const EXECUTORS: Record<string, ChaosExecutor<any>> = {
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
    const result = await addNoteIn(world, page, {
      waitMs: typeof params.waitMs === 'number' ? params.waitMs : undefined,
      token: String(params.token),
      n: Number(params.n),
      text: String(params.text),
    });
    sample(runtime, 'composer.usable', result.usableMs ?? params.waitMs ?? 20_000);
    if (result.operationId) sample(runtime, result.saved ? 'save.stored' : 'save.uncertain', result.storedMs as number);
    if (result.operationId && !runtime.deviceOf.has(`${params.profile}/${params.slug}`)) await recordDevice(runtime, page, params.profile, params.slug);
    return { ...result, at: startedAt };
  },

  async 'guest.join'(world, runtime, params, model) {
    const id = `${params.profile}/${params.slug}`;
    let url = pageUrl(world, params.slug), invite: string | null = null;
    if (params.via !== 'invite' && (params.account === 'friend' || params.target === 'friend-link')) {
      const link = await world.tendril<{ url: string }>(['--page', params.slug, 'link', 'create', JSON.stringify({ role: 'guest', email: ACCOUNTS.friend.email, label: `chaos ${params.profile}` })]);
      url = link.url;
    }
    if (params.via === 'invite') invite = await withAdminTab(world, runtime, params.admin, params.slug, page => createInvite(page, ACCOUNTS.friend.email));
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
    const started = Date.now();
    const ready = await waitReady(page, 90_000).then(() => true as const, (error: Error) => error.message.slice(0, 300));
    if (ready === true) {
      admitted(runtime, params.profile, params.slug, key, 'invite', Date.now() - started);
      const entered = new URL(page.url()); entered.hash = ''; runtime.entryUrl.set(id, entered.href);
    }
    const violations = ready === true || model?.shaping ? [] : [{ invariant: 'invite-admits', profile: params.profile, slug: params.slug, device: key, detail: String(ready).slice(0, 400) }];
    return { device: key, via: 'invite', ready, ms: Date.now() - started, violations };
  },

  async 'guest.approve'(world, runtime, params) {
    runtime.unapproved.set(`${params.profile}/${params.slug}`, params);
    return approveGuest(world, runtime, params);
  },

  async 'guest.remove'(world, runtime, params, model) {
    const unfinished = runtime.unapproved.get(`${params.profile}/${params.slug}`);
    if (unfinished) {
      const approved = await approveGuest(world, runtime, { ...unfinished, admin: null, method: 'button' })
        .catch((error: Error) => ({ approved: false, reason: String(error?.message ?? error).slice(0, 300) }));
      if (!approved.approved) throw Error(`The device to remove could not be admitted first: ${approved.reason ?? 'not ready'}`);
    }
    const key = runtime.deviceOf.get(`${params.profile}/${params.slug}`) ?? runtime.pendingOf.get(`${params.profile}/${params.slug}`);
    if (!key) return { removed: false, reason: 'device key unknown' };
    const started = Date.now();
    runtime.unapproved.delete(`${params.profile}/${params.slug}`);
    await withAdminTab(world, runtime, params.admin, params.slug, async page => {
      const remove = page.locator(`.admission-members li[data-key="${key}"] button[data-action="remove"]`);
      await remove.waitFor({ state: 'attached', timeout: 60_000 });
      await remove.evaluate(button => (button as HTMLButtonElement).click());
      await page.locator(`.admission-members li[data-key="${key}"] [data-action="confirm-remove"]`).evaluate(button => (button as HTMLButtonElement).click());
      await page.locator(`.admission-members li[data-key="${key}"]`).waitFor({ state: 'detached', timeout: 60_000 });
    });
    const removal = { profile: params.profile, slug: params.slug, device: key, at: Date.now(), marginMs: 10_000 + Math.abs(model?.agentSkewMs ?? 0), step: runtime.step };
    runtime.removals.push(removal);
    watchRemovalWipe(runtime, removal, model);
    sample(runtime, 'admission.remove', Date.now() - started);
    return { removed: true, ms: Date.now() - started };
  },

  async 'revoked.write'(world, runtime, params) {
    const page = tabPage(runtime, params.profile, params.tab);
    return {
      ...await addNoteIn(world, page, {
        waitMs: typeof params.waitMs === 'number' ? params.waitMs : undefined,
        token: String(params.token),
        n: Number(params.n),
        text: String(params.text),
      }),
      at: Date.now(),
    };
  },

  async 'browser.burst'(world, runtime, params) {
    const started = Date.now();
    const [items, native] = await Promise.all([
      Promise.all((params.items as Array<Record<string, unknown>>).map(item => EXECUTORS['browser.addNote'](world, runtime, item).catch((error: Error) => ({ error: String(error.message).slice(0, 300) })))),
      params.native ? EXECUTORS['agent.command'](world, runtime, params.native) : null,
    ]);
    sample(runtime, 'burst', Date.now() - started);
    return {
      items: items.map(({ violations: _v, ...rest }) => rest),
      native,
      violations: items.flatMap(item => (item as TabResult).violations ?? []),
    };
  },

  async 'reducer.slow'(world, runtime, params, model) {
    const page = runtime.profiles.get(params.profile)?.tabs.get(params.tab) as Page | undefined;
    if (!page || page.isClosed()) return { skipped: 'tab-closed' };
    try { await installSlowReducer(world, runtime, model!, { slug: String(params.slug), profile: String(params.profile), tab: String(params.tab) }); }
    catch (error) { throw Error(`Slow reducer not installed: ${String((error as ExecException).stderr || (error as Error).message).slice(-800)}`); }
    const spin = Math.round(params.burn * SLOW_FUEL * SLOW_SPIN_PER_FUEL);
    const operationId = `chaos-slow-${params.slug}-${params.seq}`;
    const tabs = model!.profiles.filter(profile => profile.open && profile.online).flatMap(profile => profile.tabs
      .filter(tab => tab.slug && profile.enrolled.includes(tab.slug)).map(tab => ({ label: `${profile.id}/${tab.id}`, slug: tab.slug, page: runtime.profiles.get(profile.id)?.tabs.get(tab.id) as Page | undefined })))
      .filter((tab): tab is typeof tab & { page: Page } => Boolean(tab.page && !tab.page.isClosed()));
    const ready = await Promise.all(tabs.map(tab => tab.page.evaluate(() => { try { return Boolean(window.tendril.application.backend); } catch { return false; } }).catch(() => false)));
    tabs.splice(0, tabs.length, ...tabs.filter((_, i) => ready[i]));
    const connectedAtStart = new Set<string>();
    for (const tab of tabs) if (hasConnectedPeers(await readTabState(tab.page).catch(() => null))) connectedAtStart.add(tab.label);
    const started = Date.now();
    const submitted = await page.evaluate(async ({ spin, operationId }) => {
      const operation = await window.tendril.application.backend.submit({ operationId, updates: [{ topic: 'slow', input: { spin } }] });
      return { id: operation.id };
    }, { spin, operationId }).catch((error: Error) => ({ error: String(error.message).slice(0, 300) }));
    if ('error' in submitted) return { installed: true, submitted: false, error: submitted.error };
    const done = page.evaluate(async ({ id }) => {
      const operation = await window.tendril.application.backend.operations.get(id);
      const outcome = await operation?.materialized({ timeoutMs: 120_000 });
      return { outcome: outcome?.outcome ?? null, rejectionCode: outcome?.rejectionCode ?? null };
    }, { id: submitted.id }).then(outcome => ({ ...outcome, ms: Date.now() - started }), (error: Error) => ({ error: String(error.message).slice(0, 300), ms: Date.now() - started }));
    let finished: { ms: number; outcome?: string | null; rejectionCode?: string | null; error?: string } | null = null;
    void done.then(value => { finished = value; });

    const worst: Record<string, { ms: number; error?: string; timeout?: boolean }> = {};
    const drops: Record<string, number> = {};
    const violations: Violation[] = [];
    const note = (label: string, kind: string, result: { ms: number; error?: string; timeout?: boolean }) => {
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
        if (round % 3 === 1 && tab.slug === params.slug) {
          note(tab.label, 'save', await timed(() => tab.page.evaluate(async opId => {
            await window.tendril.application.backend.submit({ operationId: opId, updates: [{ topic: 'slow', input: { spin: 0 } }] });
          }, `${operationId}-probe-${tab.label.replace('/', '-')}-${round}`), SLOW_TAB_MS * 3));
        }
        const state = await readTabState(tab.page).catch(() => null);
        if (connectedAtStart.has(tab.label)) drops[tab.label] = hasConnectedPeers(state) ? 0 : (drops[tab.label] ?? 0) + 1;
        if ((drops[tab.label] ?? 0) >= 3) violations.push({ invariant: 'responsive-during-long-reducer', tab: tab.label, detail: 'lost its peer connection', peer: state?.peer ?? null });
      }));
      if (round % 3 === 1 && world.agentAlive) note('agent', 'status', await timed(() => world.tendril(['--page', params.slug, 'status'], { timeoutMs: SLOW_AGENT_MS * 3 }), SLOW_AGENT_MS * 3));
      await sleep(500);
    }
    const replay: { ms: number; outcome?: string | null; rejectionCode?: string | null; error?: string; timeout?: boolean } =
      finished ?? await Promise.race([done, sleep(60_000).then(() => ({ timeout: true, ms: Date.now() - started }))]);
    for (const [key, result] of Object.entries(worst)) {
      const limit = key.startsWith('agent ') ? SLOW_AGENT_MS : SLOW_TAB_MS;
      if (result.ms > limit || result.error || result.timeout) violations.push({ invariant: 'responsive-during-long-reducer', probe: key, limitMs: limit, ...result, replayMs: replay.ms ?? null });
    }
    if (replay.outcome !== 'accepted') {
      const diagnosis = await page.evaluate(async ({ id }) => {
        const operation = await Promise.resolve(window.tendril.application.backend.operations.get(id)).catch((error: Error) => ({ error: String(error?.message ?? error), inspect: undefined }));
        const inspected = operation?.inspect ? await Promise.resolve(operation.inspect()).catch((error: Error) => ({ error: String(error?.message ?? error) })) : operation;
        const perf = window.tendril?.perf?.() as RuntimePerf | undefined;
        return {
          inspected: JSON.parse(JSON.stringify(inspected ?? null, (_k, v) => typeof v === 'bigint' ? String(v) : v)),
          perf: perf?.entries?.slice(-25).map(e => ({
            t: Math.round(e.t),
            name: e.name,
            ...(e.ms !== undefined ? { ms: Math.round(e.ms) } : {}),
            ...((e.detail as { error?: unknown } | undefined)?.error ? { error: (e.detail as { error?: unknown }).error } : {}),
          })) ?? null,
        };
      }, { id: submitted.id }).catch((error: Error) => ({ error: String(error?.message ?? error).slice(0, 300) }));
      const agent = await world.tendril(['--page', params.slug, 'operation', operationId], { timeoutMs: 30_000 }).catch((error: ExecException) => ({ error: String(error.stderr || error.message).slice(-300) }));
      throw Error(`The slow operation was not accepted: ${JSON.stringify(replay)} diagnosis: ${JSON.stringify({ tab: diagnosis, agent }).slice(0, 3_000)}`);
    }
    sample(runtime, 'slow.replay', replay.ms);
    for (const [key, result] of Object.entries(worst)) sample(runtime, `slow.${key.split(' ')[1]}`, result.ms);
    const seen = new Set<string>();
    return {
      installed: true, submitted: true, spin, replay, rounds: round, probed: tabs.map(tab => tab.label), worst,
      violations: violations.filter(item => { const key = `${String(item.tab ?? item.probe)}:${String(item.detail ?? '')}`; if (seen.has(key)) return false; seen.add(key); return true; }),
    };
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
    catch (error) { return { exit, ms: Date.now() - started, violations: [{ invariant: 'agent-restarts', skewMs: params.skewMs, error: (error as Error).message.slice(0, 2_000) }] }; }
    return { exit, ms: Date.now() - started };
  },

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
    const ready = await waitReady(page, 60_000).then(() => true as const, (error: Error) => error.message);
    return {
      kept: kept.ok, ready,
      violations: kept.ok ? [] : [{
        invariant: 'draft-survives-reload', profile: params.profile, tab: params.tab, slug: params.slug,
        expected: draftText.slice(0, 120), actual: typeof kept.value === 'string' ? kept.value.slice(0, 120) : kept.value,
      }],
    };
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

  async 'browser.tabChurn'(world, runtime, params) {
    const handle = profileHandle(runtime, params.profile);
    const early = new Map((params.closeEarly as Array<{ id: string; afterMs: number }>).map(item => [item.id, item.afterMs]));
    const violations: Violation[] = [];
    const opened = await Promise.all((params.open as string[]).map(async id => {
      const page = await newTab(runtime, params.profile, id);
      if (!early.has(id)) {
        const result = await openSlug(world, runtime, page, params.profile, params.slug)
          .catch((error: Error): { violation?: Violation; error?: string } => ({ error: error.message }));
        if (result.violation) violations.push(result.violation);
        return { id, ...(result.error ? { error: result.error.slice(0, 200) } : {}) };
      }
      const navigation = page.goto(entryUrl(world, runtime, params.profile, params.slug), { timeout: 60_000, waitUntil: 'commit' }).catch(() => {});
      await navigation;
      await sleep(early.get(id)!);
      await page.close({ runBeforeUnload: false }).catch(() => {});
      handle.tabs.delete(id);
      return { id, closedAfterMs: early.get(id) };
    }));
    for (const id of params.close) {
      await handle.tabs.get(id)?.close({ runBeforeUnload: false }).catch(() => {});
      handle.tabs.delete(id);
    }
    for (const id of params.hide) {
      const page = handle.tabs.get(id) as Page | undefined;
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
    const profile = model!.profiles.find(item => item.id === params.profile)!;
    const context = await launchProfile(world, params.profile, { account: profile.account ?? 'owner' });
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const violations: Violation[] = [];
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
      const reply = await nativeCommand(world, {
        slug: String(params.slug),
        token: String(params.token),
        n: Number(params.n),
        operation: String(params.operation),
        text: String(params.text),
      });
      sample(runtime, 'native.command', Date.now() - at);
      return { ...reply, at };
    } catch (error) { return { uncertain: true, at, error: String((error as ExecException).stderr || (error as Error).message).slice(-800) }; }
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
      return { ms: Date.now() - started, violations: [{ invariant: 'agent-restarts', error: (error as Error).message.slice(0, 2_000) }] };
    }
  },
  async 'agent.pause'(world) { world.signalAgent('SIGSTOP'); return {}; },
  async 'agent.resume'(world) { world.signalAgent('SIGCONT'); return {}; },

  async 'publish'(world, _runtime, params) {
    await markUiVersion(join(world.app, 'pages', params.slug), params.version);
    try {
      const reply = await world.tendril(['page', 'publish', params.slug], { timeoutMs: 120_000 });
      const id = reply.treeRoot ?? null;
      return { published: Boolean(id), id, marker: uiMarker(params.version), ...(id ? {} : { reply: JSON.stringify(reply).slice(0, 600) }) };
    } catch (error) { return { published: false, error: String((error as ExecException).stderr || (error as Error).message).slice(-800) }; }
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
    if (model!.network === 'udp-blocked') await world.faults.restoreUdp(); else await world.faults.restoreImpairment();
    return {};
  },

  async 'wait'(_world, _runtime, params) { await sleep(params.ms); return {}; },
};

async function dismissComposerOverlay(page: Page): Promise<void> {
  const modal = page.locator('dialog[open]:modal');
  if (await modal.count()) {
    await page.keyboard.press('Escape');
    await modal.first().waitFor({ state: 'hidden' });
  }
}

export async function composerUnusable(page: Page, { timeoutMs = 5_000 } = {}) {
  const submission = await page.locator('#submission-status').textContent({ timeout: 1_000 }).catch(() => null);
  const shown = page.evaluate(() => {
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const publication = window.tendril?.publication as { current?: { id?: string }; updateAvailable?: unknown } | undefined;
    const submit = document.querySelector<HTMLButtonElement>('#submit');
    const win = window as unknown as { __TENDRIL_PRIVATE_BOOT__?: unknown };
    return {
      url: location.href.replace(/\/s\/[^/]+\//, '/s/:token/'),
      title: document.title,
      onLine: navigator.onLine,
      text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
      navigation: navigation ? { type: navigation.type, openedAt: Math.round(performance.timeOrigin), ms: Math.round(performance.now()) } : null,
      app: Boolean(window.tendril),
      release: publication?.current?.id?.slice(0, 16) ?? null,
      updateAvailable: publication?.updateAvailable ?? null,
      serviceWorker: Boolean(navigator.serviceWorker?.controller),
      submit: submit ? { disabled: submit.disabled } : null,
      status: document.querySelector('#connection-status')?.textContent?.trim().slice(0, 200) ?? null,
      ...(win.__TENDRIL_PRIVATE_BOOT__ ? { privateBoot: JSON.parse(JSON.stringify(win.__TENDRIL_PRIVATE_BOOT__)) } : {}),
    };
  }).catch((error: Error) => ({ error: String(error?.message ?? error).split('\n')[0].slice(0, 200) }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tab = await Promise.race([shown, new Promise(resolve => { timer = setTimeout(() => resolve({ error: 'page did not answer' }), timeoutMs); })]);
  clearTimeout(timer);
  return { submission, tab };
}

async function addNoteIn(world: ChaosWorld, page: Page, params: { waitMs?: number; token: string; n: number; text: string }): Promise<TabResult> {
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
    const storedOperation = (id: string) => page.evaluate(async opId => {
      const operation = await window.tendril.application.backend.operations.get(opId);
      return operation ? (await operation.inspect()).stored === true : false;
    }, id).catch(() => false);
    const settled = await poll(async () => ({
      id: await page.locator('#op-id').inputValue(),
      status: await page.locator('#result').textContent(),
    }), value => !('error' in value) && Boolean(value.id && value.id !== before && /^[0-9a-f-]{36}$/.test(value.id) && (value.status ?? '').includes(value.id)
      && (/Stored locally: (true|false)/.test(value.status ?? '') || /Inspect or retry/.test(value.status ?? ''))), { timeoutMs: 30_000 });
    const storedMs = Date.now() - clickedAt;
    const { id, status } = 'error' in settled.value ? { id: '', status: null as string | null } : settled.value;
    const operationId = id && id !== before ? id : null;
    const shown = Boolean(operationId) && (status ?? '').includes('Stored locally: true');
    const saved = shown || (Boolean(operationId) && await storedOperation(operationId!));
    return { operationId, saved, savedShown: shown, retained: binId, retainedLength: binId.length, typedLength: binId.length, status: status?.slice(0, 300), settled: settled.ok, usableMs, storedMs };
  }
  const enabled = await poll(() => page.locator('#submit').isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: params.waitMs ?? 20_000 });
  if (!enabled.ok) return { skipped: 'submit-disabled', usableMs: null, ...await composerUnusable(page) };
  const usableMs = Date.now() - startedAt;
  const lastOperation = () => page.locator('#form').getAttribute('data-last-operation').then(value => value ?? '');
  const before = await lastOperation();
  if (await page.locator('#new').isVisible()) await page.locator('#new').click();
  await page.locator('#note').fill(params.text);
  const typed = await page.locator('#note').inputValue();
  const retained = expectedRetainedText(typed);
  const clickedAt = Date.now();
  await page.locator('#submit').click();
  const storedOperation = (id: string) => page.evaluate(async opId => {
    const operation = await window.tendril.application.backend.operations.get(opId);
    return operation ? (await operation.inspect()).stored === true : false;
  }, id).catch(() => false);
  const facts = (id: string) => page.evaluate(async opId => {
    const pending = document.querySelector<HTMLElement>(`#outbox li[data-operation-id="${CSS.escape(opId)}"]`);
    const operation = await Promise.resolve(window.tendril.application.backend.operations.get(opId)).catch(() => null);
    const inspection = operation ? await operation.inspect() : null;
    return `Operation: ${opId}\nStored locally: ${inspection?.stored ? 'yes' : 'no'}\nMaterialized: ${inspection?.materialized?.outcome ?? 'none'}\nExcluded: ${inspection?.excluded ? 'yes' : 'no'}`
      + (pending ? `\nNeeds attention (${pending.dataset.state}): ${pending.querySelector('.why')?.textContent ?? ''}` : '');
  }, id).catch((error: Error) => `Operation: ${id}\nunreadable: ${error.message}`);
  if (retained === null) {
    await sleep(2_000);
    const after = await lastOperation();
    const created = after !== before && Boolean(after) && await storedOperation(after);
    return {
      refused: !created, usableMs, typedLength: typed.length, operationId: null,
      status: after && after !== before ? (await facts(after)).slice(0, 300) : await page.locator('#submission-status').textContent().catch(() => null),
      violations: created ? [{ invariant: 'text-integrity', detail: 'An over-length or empty note created an operation', operationId: after }] : [],
    };
  }
  const settled = await poll(async () => {
    const id = await lastOperation();
    return { id, status: id && id !== before ? await facts(id) : null, submission: await page.locator('#submission-status').textContent() };
  },
  value => !('error' in value) && Boolean(value.id && value.id !== before && /^[0-9a-f-]{36}$/.test(value.id) && /Stored locally: yes|Needs attention/.test(value.status ?? '')), { timeoutMs: 30_000 });
  const storedMs = Date.now() - clickedAt;
  const { id, status } = 'error' in settled.value ? { id: '', status: null as string | null } : settled.value;
  const operationId = id && id !== before ? id : null;
  const shown = Boolean(operationId) && /Stored locally: yes/.test(status ?? '') && !/Needs attention/.test(status ?? '')
    && await page.locator('#note').inputValue() !== typed;
  const saved = shown || (Boolean(operationId) && await storedOperation(operationId!));
  return { operationId, saved, savedShown: shown, retained, retainedLength: retained.length, typedLength: typed.length, status: status?.slice(0, 300), settled: settled.ok, usableMs, storedMs };
}

export async function readTabRows(page: Page): Promise<Array<{ text: string; author: string | null; operationId: string | null }>> {
  const result = await page.evaluate(async () => {
    const isSql = Boolean(document.getElementById('stock'));
    const backend = window.tendril?.application?.backend;
    if (!backend) throw Error('No installed application backend');
    if (isSql) {
      const dom = [...document.querySelectorAll<HTMLElement>('#stock a.ds-item[data-ds-item]')].map(link => link.dataset.dsItem ?? '');
      const view = await backend.readView();
      try {
        const res = await view.query('inventory', { query: 'sql', arguments: { sql: 'SELECT id, owner FROM inventory ORDER BY id' } }) as { rows?: Array<[unknown, unknown]> };
        const rows = (res?.rows ?? []).map(([id, owner]) => ({ text: String(id), author: String(owner), operationId: null }));
        return { isSql: true as const, dom, rows, notes: [], capped: false };
      } catch {
        return { isSql: true as const, dom, rows: [], notes: [], capped: false };
      } finally { await view.release(); }
    }
    const dom = [...document.querySelectorAll<HTMLElement>('#notes a.ds-item[data-ds-item]')].map(link => link.dataset.dsItem ?? '');
    const notes: Array<{ noteId: string; text: string; author: string | null; operationId: string | null }> = [];
    let before: { authorTimestampMs: string; id: string } | null = null;
    for (;;) {
      if (!backend.query) throw Error('Application backend has no query method');
      const res = await backend.query('notes', { limit: 500, ...(before ? { before } : {}) }) as unknown;
      const pageItems = (Array.isArray(res) ? res : (res as { value?: unknown[] })?.value ?? []) as Array<{ id: string; text: string; author?: string | null; operationId?: string | null; authorTimestampMs: unknown }>;
      notes.unshift(...pageItems.map(note => ({ noteId: note.id, text: note.text, author: note.author ?? null, operationId: note.operationId ?? null })));
      if (pageItems.length < 500) break;
      before = { authorTimestampMs: String(pageItems[0].authorTimestampMs), id: String(pageItems[0].id) };
    }
    const older = document.getElementById('older');
    return { isSql: false as const, dom, rows: [], notes, capped: Boolean(older && !older.hidden) };
  });
  if (result.isSql) {
    const rendered = new Set(result.dom);
    return result.rows.filter(row => rendered.has(row.text));
  }
  const labels = new Map<string, number>();
  for (const label of result.dom) labels.set(label, (labels.get(label) ?? 0) + 1);
  const rows: Array<{ text: string; author: string | null; operationId: string | null }> = [];
  const lastRendered = result.capped ? result.notes.findLastIndex(note => labels.has(note.noteId)) : -1;
  for (const [index, note] of result.notes.entries()) {
    const label = note.noteId;
    if (!labels.get(label)) {
      if (index < lastRendered) rows.push({ text: note.text, author: note.author ?? null, operationId: note.operationId ?? null });
      continue;
    }
    labels.set(label, labels.get(label)! - 1);
    rows.push({ text: note.text, author: note.author ?? null, operationId: note.operationId ?? null });
  }
  return rows;
}

export async function readTabState(page: Page): Promise<ChaosTabState> {
  return page.evaluate(() => {
    const isSql = Boolean(document.getElementById('session-status'));
    const viewError = document.getElementById('view-error');
    const operation = isSql ? document.getElementById('result')?.textContent ?? null
      : [...document.querySelectorAll<HTMLElement>('#outbox li[data-operation-id]')].map(li => `Operation: ${li.dataset.operationId}\n${li.dataset.state === 'late' ? 'Excluded: yes' : li.dataset.state}: ${li.querySelector('.why')?.textContent ?? ''}`).join('\n') || null;
    const notesLines = (sql = false) => {
      const c = document.getElementById(sql ? 'session-status' : 'connection-status');
      const n = document.getElementById(sql ? 'summary' : 'count');
      const ready = c?.dataset.ready === 'author' ? 'Local signing and storage ready' : c?.dataset.ready === 'read' ? 'Read-only access (admitted)' : 'Not ready';
      return {
        peer: c ? `${ready} · ${c.dataset.peers ?? 0} connected peers · database ${c.dataset.database ?? ''}` : null,
        data: n?.dataset.snapshot ? `${n.textContent} · local snapshot ${n.dataset.snapshot} · ${n.dataset.current === 'true' ? 'revisable' : '— not current'}` : n?.textContent ?? null,
      };
    };
    let publicationUpdate: unknown = null;
    const offUpdate = (window.tendril?.publication as { onUpdate?: (cb: (v: unknown) => void) => (() => void) } | undefined)?.onUpdate?.(value => { publicationUpdate = value; });
    offUpdate?.();
    const lines = notesLines(isSql);
    const peerEl = { textContent: lines.peer };
    const syncPill = (document.querySelector('.ds-sync') ?? document.getElementById('sync-chip')) as HTMLElement | null;
    const syncPillText = syncPill?.textContent?.trim() ?? null;
    const syncPillKind = syncPill?.dataset?.kind ?? (syncPillText && /catching up|syncing/i.test(syncPillText) ? 'syncing' : null);
    const pendingOperations = (window.tendril?.application?.backend?.status as { pendingOperations?: number } | undefined)?.pendingOperations ?? null;
    const emptyEl = document.getElementById('empty');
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
      draft: ((isSql ? document.getElementById('bin-id') : document.getElementById('note')) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? null,
      operation: operation?.slice(0, 400) ?? null,
      recovery: /Excluded: (yes|true)/.test(operation ?? '') ? operation!.slice(0, 400) : viewError && !viewError.hidden ? viewError.textContent : null,
      html: document.documentElement.outerHTML.match(/chaos-ui-v\d+/g) ?? [],
      url: location.href,
      emptyState: emptyEl?.dataset.state ?? null,
      emptyShown: Boolean(emptyEl && !emptyEl.hidden && emptyEl.dataset.state === 'empty'),
    };
  }).then(state => ({ ...state, history: (HISTORY_BY_EMPTY_STATE as Record<string, string>)[state.emptyState ?? ''] ?? null }));
}

export async function readExcludedFacts(page: Page, operationIds: string[]) {
  return page.evaluate(async ids => {
    const out: Record<string, unknown> = {};
    for (const id of ids) {
      const operation = await Promise.resolve(window.tendril.application.backend.operations.get(id)).catch((error: Error) => ({ error: error.message }));
      if (!operation) { out[id] = null; continue; }
      if ('error' in operation) { out[id] = { error: operation.error }; continue; }
      const facts = await operation.inspect();
      out[id] = { stored: facts.stored, excluded: facts.excluded, finalized: facts.finalized, materialized: facts.materialized?.outcome ?? null };
    }
    return out;
  }, operationIds);
}

export async function readAgentRows(world: ChaosWorld, slug: string): Promise<Array<{ text: string; author: string; operationId: string }>> {
  if (isSqlWorld(world)) {
    const reply = await world.tendril<{ value?: { rows?: Array<[unknown, unknown]> } }>(['--page', slug, 'query', 'sql', JSON.stringify({ sql: 'SELECT id, owner FROM inventory ORDER BY id' })], { timeoutMs: 30_000 });
    return (reply.value?.rows ?? []).map(([id, owner]) => ({ text: String(id), author: String(owner), operationId: String(id) }));
  }
  const notes: Array<{ text: string; author: string; operationId: string; authorTimestampMs: unknown; id: unknown }> = [];
  let before: { authorTimestampMs: string; id: string } | null = null;
  for (;;) {
    const reply: { value?: Array<{ text: string; author: string; operationId: string; authorTimestampMs: unknown; id: unknown }> } = await world.tendril(['--page', slug, 'query', 'notes', JSON.stringify({ limit: 500, ...(before ? { before } : {}) })], { timeoutMs: 30_000 });
    const pageItems = reply.value ?? [];
    notes.unshift(...pageItems);
    if (pageItems.length < 500) break;
    before = { authorTimestampMs: String(pageItems[0].authorTimestampMs), id: String(pageItems[0].id) };
  }
  return notes.map(note => ({ text: note.text, author: note.author, operationId: note.operationId }));
}

async function nativeCommand(world: ChaosWorld, params: { slug: string; token: string; n: number; operation: string; text: string }) {
  if (isSqlWorld(world)) {
    const reply = await world.tendril(['--page', params.slug, 'command', 'addBin', JSON.stringify({ id: params.token, units: (params.n % 99) + 1 }),
      '--operation', params.operation, '--wait', 'materialized'], { timeoutMs: 60_000 });
    return { outcome: reply.materialized?.outcome ?? null, stored: reply.stored ?? null, operationId: reply.operationId ?? null, opId: reply.opId ?? null, retained: params.token };
  }
  const reply = await world.tendril(['--page', params.slug, 'command', 'putNote', JSON.stringify({ noteId: params.operation, text: params.text }),
    '--operation', params.operation, '--wait', 'materialized'], { timeoutMs: 60_000 });
  return { outcome: reply.materialized?.outcome ?? null, stored: reply.stored ?? null, operationId: reply.operationId ?? null, opId: reply.opId ?? null };
}

export async function readLocalData(page: Page) {
  const viaProtocol = await readLocalDataByProtocol(page).catch(() => null);
  if (viaProtocol) return viaProtocol;
  return page.evaluate(async () => {
    const databases = indexedDB.databases ? (await indexedDB.databases()).map(db => db.name ?? '') : [];
    const cacheKeys: string[] = [];
    if (typeof caches !== 'undefined') for (const name of await caches.keys()) if ((await (await caches.open(name)).keys()).length) cacheKeys.push(name);
    const keys: string[] = []; try { for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i) ?? ''); } catch {}
    const workers = navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : 0;
    return { databases, caches: cacheKeys, localStorage: keys, serviceWorkers: workers };
  }).catch((error: Error) => ({ error: String(error?.message ?? error).slice(0, 200) }));
}

const storageProbes = new WeakMap<Page, Promise<ChaosStorageProbe>>();
function storageProbe(page: Page) {
  let probe = storageProbes.get(page);
  if (!probe) {
    probe = (async () => {
      const cdp = await page.context().newCDPSession(page);
      const registrations = new Map<string, { origin: string; live: boolean }>();
      cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations: list }: { registrations: Array<{ registrationId: string; scopeURL: string; isDeleted: boolean }> }) => {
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

async function readLocalDataByProtocol(page: Page) {
  const origin = new URL(page.url()).origin;
  if (!/^https?:/.test(origin)) return null;
  const { cdp, registrations } = await storageProbe(page);
  const storageKey = (await cdp.send('Storage.getStorageKeyForFrame', { frameId: (await cdp.send('Page.getFrameTree')).frameTree.frame.id }).catch(() => null))?.storageKey;
  const target = storageKey ? { storageKey } : { securityOrigin: origin };
  const { databaseNames } = await cdp.send('IndexedDB.requestDatabaseNames', target);
  const { caches: cacheList } = await cdp.send('CacheStorage.requestCacheNames', target);
  const cacheKeys: string[] = [];
  for (const cache of cacheList) {
    const { cacheDataEntries } = await cdp.send('CacheStorage.requestEntries', { cacheId: cache.cacheId, skipCount: 0, pageSize: 1 });
    if (cacheDataEntries.length) cacheKeys.push(cache.cacheName);
  }
  const { entries } = await cdp.send('DOMStorage.getDOMStorageItems', { storageId: { ...target, isLocalStorage: true } });
  const workers = [...registrations.values()].filter(item => item.live && item.origin === origin).length;
  return { databases: databaseNames as string[], caches: cacheKeys, localStorage: (entries as Array<[string, string]>).map(([key]) => key), serviceWorkers: workers, via: 'protocol' };
}

function watchRemovalWipe(runtime: ChaosRuntime, removal: ChaosRemoval, model: Model | undefined): void {
  const handle = runtime.profiles.get(removal.profile);
  const profile = model?.profiles.find(item => item.id === removal.profile);
  const pages = (profile?.tabs ?? []).filter(tab => tab.slug === removal.slug).map(tab => handle?.tabs.get(tab.id) as Page | undefined).filter((page): page is Page => Boolean(page && !page.isClosed()));
  if (!pages.length) return;
  const consoleLog: Array<{ t?: number; type: string; text: string }> = [];
  removal.console = consoleLog;
  const listeners = pages.map(page => {
    const listener = (message: { type: () => string; text: () => string }) => {
      if (consoleLog.length < 60) consoleLog.push({ t: Date.now() - removal.at, type: message.type(), text: message.text().slice(0, 300) });
    };
    page.on('console', listener);
    return [page, listener] as const;
  });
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
        const leftover = data && !('error' in data) ? leftoverLocalData(data) : null;
        const wiped = leftover !== null && Object.keys(leftover).length === 0;
        if (leftover) {
          removal.gone ??= {};
          for (const kind of ['databases', 'caches', 'localStorage', 'serviceWorkers'] as const) {
            const value = leftover[kind];
            if (removal.gone[kind] === undefined && !(Array.isArray(value) ? value.length : value)) removal.gone[kind] = Date.now() - removal.at;
          }
        }
        if (wiped) {
          removal.wipedAt = Date.now(); sample(runtime, 'removal.wipe', removal.wipedAt - removal.at);
          removal.wipeMarks = await Promise.all(pages.map(item => item.isClosed() ? null : item.evaluate(at => {
            const perf = window.tendril?.perf?.() as RuntimePerf | undefined;
            return (perf?.entries ?? []).filter(e => e.name.startsWith('local:')).map(e => ({ t: Math.round(perf!.timeOrigin + e.t - at), name: e.name, ...(e.detail ? { detail: e.detail } : {}) }));
          }, removal.at).catch(() => null)));
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    removal.watchTimedOut = true;
    removal.timeline = await removedTimeline(page, removal.at).catch(() => null);
  })().catch((error: Error) => { removal.watchError = String(error?.message ?? error).slice(0, 200); })
    .finally(() => { for (const [page, listener] of listeners) page.off('console', listener); });
}

async function removedTimeline(page: Page, at: number) {
  return page.evaluate(since => {
    const perf = window.tendril?.perf?.() as RuntimePerf | undefined;
    const entries = (perf?.entries ?? []).map(e => {
      const detail = e.detail as { error?: unknown; scopes?: unknown } | undefined;
      return {
        t: Math.round(perf!.timeOrigin + e.t - since),
        name: e.name,
        ...(e.ms !== undefined ? { ms: Math.round(e.ms) } : {}),
        ...(detail?.scopes ? { scopes: detail.scopes } : {}),
        ...(detail?.error ? { error: detail.error } : {}),
      };
    }).filter(e => e.t >= -2_000);
    return { entries: entries.slice(-80), closed: Boolean(window.tendril?.local?.closed) };
  }, at);
}
