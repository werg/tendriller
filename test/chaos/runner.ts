// Executes a chaos plan (generated from a seed, or replayed from a log) against
// an opened world, checking safety after every action and liveness at heals.
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { ACTIONS, applyEntry, paramsStillValid, type ChaosAction } from './actions.ts';
import { createModel, liveTabs, requiredNotes, parkedNotes, allNotes, revokedTabs, pendingTabs, callTabs, joinedParticipants, profileById } from './model.ts';
import {
  checkViewSafety, checkRevocation, checkMembership, compareSnapshots, snapshotDigest, createAppliedTracker,
  missingFrom, classifyMessages, INJECTED_FAULTS, checkFalseEmpty, checkHistoryWhilePending, leftoverLocalData,
  checkCallViews, checkExercised, checkViewerWrites, EXERCISED, type CallExpectedView, type CallTabView, type Violation,
} from './invariants.ts';
export { INJECTED_FAULTS };
import {
  EXECUTORS, isLocallyReady, hasConnectedPeers, reloadRecovery, createRuntime, completeApprovals, entryUrl,
  watchPage, openTabOn, poll, readAgentRows, readTabRows, readTabState, readExcludedFacts, readLocalData, sample, waitReady,
} from './driver.ts';
import { summarizeRequests } from '../../scripts/harness/front-worker.ts';
import { uiMarker } from './environment.ts';
import type { Planner } from './planner.ts';
import { callPage, participantKey, readCallView, MEDIA_EXECUTORS } from './media.ts';
import { tokenOf } from './text.ts';
import { openHeal, openSweep } from './open.ts';
import { hostedHeal } from './hosted.ts';
import { forksHeal } from './forks.ts';
import { diagnoseAgentKeys, readDeviceKey } from './agent-keys.ts';
import type { RuntimePerf } from '../../contract/index.ts';
import type { ChaosWorld } from './types.ts';

interface ChaosRunEntry {
  index: number;
  name: string;
  params: Record<string, unknown>;
  status?: string;
  result?: Record<string, unknown> | null;
  error?: string;
  at?: string;
  offsetMs?: number;
  durationMs?: number;
  final?: boolean;
  notes?: string[];
}

interface ChaosHealState {
  agentMissing: Record<string, string[]>;
  tabMissing: Record<string, string[]>;
  notConnected: Record<string, { peer?: string | null; data?: string | null; viewError?: string | null; error?: string }>;
  staleUi: Record<string, { want: string; have?: string[]; publicationUpdate?: unknown }>;
}
import './history.ts';
import './unified.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const clip = (value: unknown, limit = 4_000): unknown => { const text = JSON.stringify(value); return text && text.length > limit ? `${text.slice(0, limit)}…` : value; };

export interface Entry {
  name: string;
  params?: Record<string, unknown>;
}

export interface Config {
  browsers: number;
  pages?: number;
  healEvery?: number;
  steps?: number;
  durationMs?: number;
  healDeadlineMs: number;
  network?: boolean;
  hostRestart?: boolean;
  accounts?: unknown;
  shaping?: unknown;
  skew?: unknown;
  failFast?: boolean;
  heapSnapshots?: boolean;
  allowlist?: Parameters<typeof classifyMessages>[1];
}

export async function runChaos({
  world,
  config,
  planner,
  replay,
  injectFault,
  log = console.log,
}: {
  world: ChaosWorld;
  config: Config;
  planner?: Planner;
  replay?: Entry[];
  injectFault?: keyof typeof INJECTED_FAULTS;
  log?: (line: string) => void;
}) {
  const model = createModel({
    pages: Object.keys(world.golden.pages),
    browsers: config.browsers,
    network: config.network,
    hostRestart: config.hostRestart,
    accounts: Boolean(config.accounts),
    shaping: Boolean(config.shaping),
    skew: Boolean(config.skew),
    media: Object.keys(world.golden.media ?? {}),
    open: Object.keys(world.golden.open ?? {}),
  });
  const runtime = createRuntime();
  Object.assign(runtime, { callDevices: new Map(), callKeys: new Map(), callEntry: new Map(), callRemovals: [], departures: [], viewers: new Set() });
  const principalOf = (key: string | undefined): string | undefined =>
    typeof key === 'string' && key.length === 3904 ? principalOfSubject(deviceSubjectOf(key)) : key;
  const addKnown = (key: string | undefined): void => {
    if (!key) return;
    runtime.knownDevices.add(key);
    const principal = principalOf(key);
    if (principal) runtime.knownDevices.add(principal);
  };
  for (const page of [...Object.values(world.golden.media ?? {}), ...Object.values(world.golden.open ?? {})] as Array<{ nativeDeviceId: string; ownerDeviceId?: string }>) {
    addKnown(page.nativeDeviceId);
    addKnown(page.ownerDeviceId);
  }
  for (const page of Object.values(world.golden.pages) as Array<{ nativeDeviceId: string; ownerDeviceId?: string }>) {
    addKnown(page.nativeDeviceId);
    addKnown(page.ownerDeviceId);
  }
  const tracker = createAppliedTracker();
  const entries: ChaosRunEntry[] = [];
  const violations: Violation[] = [];
  const convergence: Array<Record<string, unknown>> = [];
  const snapshots: Record<string, unknown> = {};
  const started = Date.now();
  const invariantChecks: Record<string, number> = {};
  const count = (name: string): void => { invariantChecks[name] = (invariantChecks[name] ?? 0) + 1; };
  const fail = (list: Violation[], entry?: { index?: number; name?: string }): void => {
    for (const violation of list) {
      violation.step = entry?.index ?? null; violation.action = entry?.name ?? null;
      violations.push(violation);
      log(`chaos VIOLATION ${violation.invariant} at #${String(violation.step)} ${String(violation.action)}: ${JSON.stringify(violation).slice(0, 400)}`);
    }
  };
  const expectedMap = () => {
    const map = new Map<string, { slug?: string; text?: string; author?: string }>();
    for (const note of allNotes(model)) {
      const author = note.origin === 'native' ? principalOf(world.golden.pages[note.slug].nativeDeviceId) : principalOf(runtime.deviceOf.get(`${note.profile}/${note.slug}`));
      map.set(note.token, { slug: note.slug, text: note.text, author });
    }
    return map;
  };

  const notesByToken = () => new Map(allNotes(model).map(note => [note.token, note]));
  const revocation = (view: { kind: 'agent' | 'tab'; id: string; slug: string; rows: Array<{ text?: string; operationId?: string | null; author?: string | null }> }, notes: ReturnType<typeof notesByToken>) => [
    ...(runtime.removals.length ? (count('revoked-writes-refused'), checkRevocation(view, { notes, removals: runtime.removals })) : []),
    ...(model.profiles.some(profile => profile.role === 'reader') ? (count('viewer-never-writes'), checkViewerWrites(view, notes)) : []),
  ];

  async function sweep(entry: ChaosRunEntry): Promise<void> {
    const expected = expectedMap();
    const notes = notesByToken();
    const context = { expected, knownDevices: runtime.knownDevices };
    const found: Violation[] = [];
    for (const { profile, tab } of liveTabs(model)) {
      const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
      if (!page || page.isClosed()) continue;
      const rows = await readTabRows(page).catch(() => null);
      if (!rows) continue;
      const state = await readTabState(page).catch(() => null);
      const recovery = state?.recovery ?? null;
      const key = `${profile.id}/${tab.id}`;
      if (state && !(profile.revoked ?? []).includes(tab.slug!)) {
        count('no-false-empty');
        found.push(...checkFalseEmpty({ id: key, slug: tab.slug!, state, rows, heldSince: runtime.heldSince.get(tab.slug!) ?? null, loadedAt: runtime.loadedAt.get(key) ?? null }));
      }
      if (recovery && runtime.recoveries.findLast(item => item.tab === key)?.text !== recovery.slice(0, 400))
        runtime.recoveries.push({ tab: key, slug: tab.slug, step: entry.index, text: recovery.slice(0, 400) });
      count('unique-operation-ids'); count('single-application-per-intent'); count('known-authors'); count('page-isolation'); count('text-integrity');
      found.push(...checkViewSafety({ kind: 'tab', id: key, slug: tab.slug!, rows }, context));
      found.push(...revocation({ kind: 'tab', id: key, slug: tab.slug!, rows }, notes));
    }
    for (const { profile, tab } of pendingTabs(model)) {
      if (profile.account && model.profiles.some(other => other.account === profile.account && other.enrolled.includes(tab.slug!))) continue;
      const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
      if (!page || page.isClosed()) continue;
      const state = await readTabState(page).catch(() => null);
      if (!state) continue;
      count('history-current');
      found.push(...checkHistoryWhilePending({ id: `${profile.id}/${tab.id}`, slug: tab.slug!, state }));
    }
    if (model.agent === 'running') for (const slug of model.config.pages) {
      const rows = await readAgentRows(world, slug).catch((error: Error) => { entry.notes = [...(entry.notes ?? []), `agent query ${slug}: ${error.message.slice(0, 200)}`]; return null; });
      if (!rows) continue;
      count('applied-never-disappears'); count('single-application-per-intent');
      found.push(...checkViewSafety({ kind: 'agent', id: `agent/${slug}`, slug, rows }, context));
      found.push(...tracker.observe(slug, rows, entry.index));
      markApplied(slug);
      found.push(...authorship(slug, rows, expected));
      found.push(...revocation({ kind: 'agent', id: `agent/${slug}`, slug, rows }, notes));
    }
    if (model.config.open?.length) found.push(...await openSweep({ world, model, count }).catch(() => []));
    count('agent-stays-up');
    for (const exit of world.unexpectedExits.splice(0)) found.push({ invariant: 'agent-stays-up', ...exit });
    const errors = runtime.messages.filter((message: { type: string; reported?: boolean }) => message.type === 'pageerror' && !message.reported);
    for (const message of errors) message.reported = true;
    const classified = classifyMessages(errors, config.allowlist);
    count('no-page-errors');
    found.push(...classified.failures.map(message => ({ invariant: 'no-page-errors', tab: message.tab, message: message.text.slice(0, 600) })));
    fail(found, entry);
  }

  function markApplied(slug: string): void {
    for (const note of model.notes[slug]) if (note.operationId && tracker.has(slug, note.operationId)) note.applied = true;
    if (!runtime.heldSince.has(slug) && model.notes[slug].some(note => note.applied)) runtime.heldSince.set(slug, Date.now());
  }

  function authorship(slug: string, rows: Array<{ text?: string; author?: string }>, expected: ReturnType<typeof expectedMap>): Violation[] {
    const out: Violation[] = [];
    for (const row of rows) {
      const token = tokenOf(row.text ?? '');
      const known = token ? expected.get(token) : undefined;
      count('author-matches-submitter');
      if (known?.author && known.slug === slug && row.author !== known.author)
        out.push({ invariant: 'author-matches-submitter', slug, token, expected: known.author, actual: row.author });
    }
    return out;
  }

  async function agentKeysAtHeal(state: Pick<ChaosHealState, 'notConnected' | 'tabMissing'>): Promise<Record<string, unknown>> {
    const stuck = new Set([...Object.keys(state.notConnected ?? {}), ...Object.keys(state.tabMissing ?? {})]);
    const bySlug: Record<string, Record<string, string | null>> = {};
    for (const { profile, tab } of liveTabs(model)) {
      const id = `${profile.id}/${tab.id}`;
      if (!stuck.has(id)) continue;
      const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
      (bySlug[tab.slug!] ??= {})[id] = page && !page.isClosed() ? await readDeviceKey(page) : null;
    }
    const out: Record<string, unknown> = {};
    for (const [slug, devices] of Object.entries(bySlug)) out[slug] = await diagnoseAgentKeys(world, slug, devices);
    log(`chaos heal: agent keys ${JSON.stringify(out).slice(0, 4_000)}`);
    return out;
  }

  async function heal(entry: ChaosRunEntry): Promise<Record<string, unknown>> {
    const result: { restored: string[]; approvals?: Array<{ ok: boolean }>; reopenedTabs?: Array<Record<string, unknown>>; media?: unknown; open?: unknown; mcp?: unknown; timing?: unknown } = { restored: [] };
    if (model.network && world.faults) { await EXECUTORS['net.restore'](world, runtime, {}, model); result.restored.push('network'); }
    if (model.shaping) { await world.control.clear(); result.restored.push('shaping'); }
    if (model.agent === 'paused') { world.signalAgent('SIGCONT'); result.restored.push('agent-resumed'); }
    if (model.agent === 'running' && world.agentAlive === false) model.agent = 'stopped';
    if (model.agent === 'stopped') {
      count('agent-restarts');
      const startedRes = await EXECUTORS['agent.start'](world, runtime, {});
      result.restored.push('agent-started');
      if (startedRes.violations?.length) { fail(startedRes.violations, entry); return result; }
    }
    for (const profile of model.profiles) {
      if (!profile.open) { await EXECUTORS['browser.reopenProfile'](world, runtime, { profile: profile.id }, model); result.restored.push(`open:${profile.id}`); }
      else if (!profile.online) { await runtime.profiles.get(profile.id)?.context?.setOffline(false); result.restored.push(`online:${profile.id}`); }
    }
    if (runtime.unapproved.size) {
      const approvals = await completeApprovals(world, runtime);
      result.approvals = approvals;
      count('admission-completes');
      const failed = approvals.filter(item => !item.ok);
      if (failed.length) fail([{ invariant: 'admission-completes', approvals: failed }], entry);
    }
    if (!Array.isArray(entry.params.reopen)) entry.params = { ...entry.params, ...ACTIONS.heal.plan(planner!.rng, model) };
    ACTIONS.heal.effect(model, entry.params);
    result.reopenedTabs = [];
    if (Array.isArray(entry.params.reopen)) {
      for (const item of entry.params.reopen) {
        const opened = await openTabOn(world, runtime, item.profile, item.tab, item.slug)
          .catch((error: Error): Awaited<ReturnType<typeof openTabOn>> => ({ error: error.message }));
        result.reopenedTabs.push({ ...item, ...(opened.error ? { error: opened.error.slice(0, 300) } : {}) });
        if (opened.violation) fail([opened.violation], entry);
      }
    }
    for (const { profile, tab } of liveTabs(model)) {
      const handle = runtime.profiles.get(profile.id);
      let page = handle?.tabs.get(tab.id);
      const state = page && !page.isClosed() ? await readTabState(page).catch(() => null) : null;
      if (state?.data !== null && state?.data !== undefined && state.url.startsWith(new URL(world.golden.pages[tab.slug!].page_url).origin)) continue;
      if (!page || page.isClosed()) { page = await handle!.context!.newPage(); watchPage(runtime, page, `${profile.id}/${tab.id}`); handle!.tabs.set(tab.id, page); }
      await page.goto(entryUrl(world, runtime, profile.id, tab.slug!), { timeout: 60_000 }).catch(() => {});
      result.restored.push(`repaired:${profile.id}/${tab.id}`);
    }
    const t0 = Date.now(), deadline = config.healDeadlineMs;
    const pages = model.config.pages;
    const applied = (slug: string) => (note: { token?: string; operationId?: string | null }) => Boolean(note.operationId && tracker.has(slug, note.operationId));
    const required = Object.fromEntries(pages.map(slug => [slug, requiredNotes(model, slug, applied(slug))]));
    const parked = pages.flatMap(slug => parkedNotes(model, slug, applied(slug)).map(note => ({ slug, token: note.token, profile: note.profile })));
    let agentAt: number | null = null, tabsAt: number | null = null, connectedAt: number | null = null, uiAt: number | null = null;
    let last: ChaosHealState = { agentMissing: {}, tabMissing: {}, notConnected: {}, staleUi: {} };
    const check = async (): Promise<ChaosHealState> => {
      const state: ChaosHealState = { agentMissing: {}, tabMissing: {}, notConnected: {}, staleUi: {} };
      for (const slug of pages) {
        const rows = await readAgentRows(world, slug).catch((error: { stderr?: unknown; message?: unknown }) => ({ error: String(error.stderr || error.message) }));
        state.agentMissing[slug] = 'error' in rows ? [`query failed: ${rows.error.slice(0, 600)}`] : missingFrom({ kind: 'agent', id: `agent/${slug}`, slug, rows }, required[slug]);
      }
      for (const { profile, tab } of liveTabs(model)) {
        const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
        const id = `${profile.id}/${tab.id}`;
        if (!page || page.isClosed()) { state.tabMissing[id] = ['tab closed']; continue; }
        const rows = await readTabRows(page).catch((error: Error) => ({ error: String(error?.message ?? error).slice(0, 600) }));
        const missing = 'error' in rows ? [`read failed: ${rows.error}`] : missingFrom({ kind: 'tab', id, slug: tab.slug!, rows: rows.map(r => ({ text: r.text, operationId: r.operationId, author: r.author ?? undefined })) }, required[tab.slug!]);
        if (missing.length) state.tabMissing[id] = missing;
        const view = await readTabState(page).catch((error: Error) => ({ error: error.message }));
        if (!isLocallyReady(view) || !hasConnectedPeers(view)) state.notConnected[id] = { peer: 'peer' in view ? view.peer : undefined, data: 'data' in view ? view.data : undefined, viewError: 'viewError' in view ? view.viewError : undefined, error: view.error };
        const want = uiMarker(model.confirmedPublication[tab.slug!]);
        if (!view.error && 'draft' in view && !view.draft && !('html' in view && (view.html ?? []).includes(want))) {
          state.staleUi[id] = { want, have: 'html' in view ? view.html : undefined, publicationUpdate: 'publicationUpdate' in view ? view.publicationUpdate : undefined };
        }
      }
      const now = Date.now() - t0;
      if (agentAt === null && Object.values(state.agentMissing).every(list => !list.length)) agentAt = now;
      if (tabsAt === null && !Object.keys(state.tabMissing).length) tabsAt = now;
      if (connectedAt === null && !Object.keys(state.notConnected).length) connectedAt = now;
      if (uiAt === null && !Object.keys(state.staleUi).length) uiAt = now;
      return state;
    };
    const settled = (state: ChaosHealState) => Object.values(state.agentMissing).every(list => !list.length) && !Object.keys(state.tabMissing).length
      && !Object.keys(state.notConnected).length && !Object.keys(state.staleUi).length;
    const converged = await poll(async () => (last = await check()), state => !('error' in state) && settled(state), { timeoutMs: deadline, intervalMs: 1_000 });
    const convergedAt = converged.ok ? Date.now() - t0 : null;
    count('converges'); count('not-stuck-connecting'); count('live-update');
    const found: Violation[] = [];
    const agentKeys = converged.ok ? null : await agentKeysAtHeal(last);
    if (!converged.ok && (Object.values(last.agentMissing).some(list => list.length) || Object.keys(last.tabMissing).length)) {
      found.push({ invariant: 'converges', deadlineMs: deadline, agentMissing: clip(last.agentMissing), tabMissing: clip(last.tabMissing), required: Object.fromEntries(pages.map(slug => [slug, required[slug].length])), agentKeys });
    }
    if (!converged.ok && Object.keys(last.notConnected ?? {}).length) {
      const afterReload: Record<string, unknown> = {};
      const stuckTimeline: Record<string, unknown> = {};
      for (const { profile, tab } of liveTabs(model)) {
        const id = `${profile.id}/${tab.id}`, page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
        if (!last.notConnected[id] || !page || page.isClosed()) continue;
        stuckTimeline[id] = await page.evaluate(async () => {
          const perf = window.tendril?.perf?.() as RuntimePerf | undefined;
          let transport: Record<string, unknown> | null = null;
          try {
            const api = window.tendril?.transport;
            const report = api ? await Promise.race([Promise.resolve(api.refresh?.() ?? api.status?.()), new Promise(done => setTimeout(() => done(api.status?.() ?? null), 5_000))]) as Awaited<ReturnType<NonNullable<typeof api>['refresh']>> | null : null;
            transport = report ? {
              state: report.state ?? null, phase: report.phase ?? null, error: report.error ?? null,
              authenticatedPeers: report.authenticatedPeers ?? null,
              connections: (report.connections ?? []).map(link => ({ via: link.via, role: link.peer?.role ?? null })),
            } : { available: false };
          } catch (error) { transport = { error: String((error as Error)?.message ?? error).slice(0, 200) }; }
          const lastFailed = perf?.entries?.slice().reverse().find(e => (e.detail as { error?: unknown } | undefined)?.error);
          const lastError = (lastFailed?.detail as { error?: unknown } | undefined)?.error ?? null;
          if (!perf) return { perf: null, loaded: Boolean(window.tendril), url: location.href, transport };
          return {
            transport, lastError,
            entries: perf.entries.slice(-60).map(e => ({
              t: Math.round(e.t), name: e.name,
              ...(e.ms !== undefined ? { ms: Math.round(e.ms) } : {}),
              ...((e.detail as { error?: unknown } | undefined)?.error ? { error: (e.detail as { error?: unknown }).error } : {}),
            })),
          };
        }).catch((error: Error) => ({ error: String(error?.message ?? error).slice(0, 200) }));
        await page.reload({ timeout: 60_000 }).catch(() => {});
        const recovered = await poll(() => readTabState(page), view => !('error' in view) && reloadRecovery(view).recovered, { timeoutMs: 60_000, intervalMs: 1_000 });
        afterReload[id] = recovered.ok ? 'recovered' : ('error' in recovered.value ? { recovered: false, reason: 'error', error: recovered.value.error } : reloadRecovery(recovered.value));
      }
      found.push({ invariant: 'not-stuck-connecting', deadlineMs: deadline, tabs: clip(last.notConnected), recoversOnReload: clip(afterReload), stuckTimeline, agentKeys });
    }
    if (!converged.ok && Object.keys(last.staleUi ?? {}).length) found.push({ invariant: 'live-update', deadlineMs: deadline, tabs: clip(last.staleUi) });
    if (!converged.ok && !found.length) found.push({ invariant: 'converges', deadlineMs: deadline, observation: clip(last), agentKeys });
    fail(found, entry);
    let persistedAt: number | null = null;
    if (converged.ok) {
      const p0 = Date.now();
      for (const { profile, tab } of liveTabs(model)) {
        const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
        await page?.reload({ timeout: 60_000 }).catch(() => {});
      }
      const persisted = await poll(async () => {
        const missing: Record<string, string[]> = {};
        for (const { profile, tab } of liveTabs(model)) {
          const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
          const rows = page && !page.isClosed() ? await readTabRows(page).catch(() => []) : [];
          const gap = missingFrom({ kind: 'tab', id: `${profile.id}/${tab.id}`, slug: tab.slug!, rows: rows.map(r => ({ text: r.text, operationId: r.operationId, author: r.author ?? undefined })) }, required[tab.slug!]);
          if (gap.length) missing[`${profile.id}/${tab.id}`] = gap;
        }
        return missing;
      }, missing => !('error' in missing) && !Object.keys(missing).length, { timeoutMs: Math.min(deadline, 60_000), intervalMs: 1_000 });
      count('persists-across-reload');
      if (!persisted.ok) fail([{ invariant: 'persists-across-reload', tabs: clip(persisted.value) }], entry);
      else persistedAt = Date.now() - p0;
      for (const { profile, tab } of liveTabs(model)) {
        const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
        if (page && !page.isClosed()) await waitReady(page, 30_000).catch(() => {});
      }
    }
    if (converged.ok) fail(await membershipAndViews(), entry);
    if (model.config.media?.length && model.profiles.some(profile => profile.callMember)) result.media = await mediaHeal(entry);
    if (model.config.open?.length) {
      const open = await openHeal({ world, runtime, model, deadlineMs: config.healDeadlineMs, count });
      fail(open.violations, entry);
      result.open = open.results;
    }
    if (model.forks?.length) fail((await forksHeal({ world, model, deadlineMs: config.healDeadlineMs, count })).violations, entry);
    if (model.mcp?.connected) {
      const hosted = await hostedHeal({ world, runtime, model, deadlineMs: config.healDeadlineMs, count });
      fail(hosted.violations, entry);
      result.mcp = { ok: hosted.ok };
    }
    if (injectFault) {
      count('injected-fault');
      const hit = INJECTED_FAULTS[injectFault](entries);
      if (hit) fail([{ invariant: 'injected-fault', fault: injectFault, ...hit }], entry);
    }
    const uncertain = allNotes(model).filter(note => note.status === 'uncertain');
    const timing = {
      step: entry.index, ok: converged.ok, ms: convergedAt, msAgent: agentAt, msTabs: tabsAt, msConnected: connectedAt, msUi: uiAt,
      msReloadPersist: persistedAt, ...(result.media ? { media: result.media } : {}), required: Object.fromEntries(pages.map(slug => [slug, required[slug].length])),
      uncertainNotes: uncertain.length, parkedNotes: parked, tabs: liveTabs(model).length,
      requests: await requestSlice(), agentRssKiB: await world.agentRssKiB?.().catch(() => null) ?? null, agentMemory: await world.agentMemory?.().catch(() => null) ?? null,
    };
    sample(runtime, 'heal.converge', convergedAt);
    if (config.heapSnapshots) world.agentHeapSnapshot?.();
    if (timing.agentRssKiB) runtime.resources.push({ step: entry.index, at: Date.now() - started, agentRssKiB: timing.agentRssKiB, ...(timing.agentMemory ? { agentMemory: timing.agentMemory } : {}), tabs: timing.tabs, profiles: model.profiles.filter(item => item.open).length });
    convergence.push(timing);
    log(`chaos heal at #${String(entry.index)}: ${converged.ok ? `converged in ${convergedAt}ms` : 'NOT converged'} agent=${agentAt}ms tabs=${tabsAt}ms connected=${connectedAt}ms ui=${uiAt}ms reload=${persistedAt}ms`);
    return { ...result, timing };
  }

  async function mediaHeal(entry: ChaosRunEntry) {
    const t0 = Date.now(), found: Violation[] = [];
    for (const { profile, call } of callTabs(model)) {
      if (callPage(runtime, profile.id) || profile.callRevoked) continue;
      await MEDIA_EXECUTORS['media.open'](world, runtime, { profile: profile.id, tab: call.tab, slug: call.slug, rtc: call.rtc }).catch(() => {});
      if (call.joined) await MEDIA_EXECUTORS['media.join'](world, runtime, { profile: profile.id, slug: call.slug }).catch(() => {});
    }
    const expected: Record<string, CallExpectedView> = {};
    for (const { profile, call } of callTabs(model)) {
      const joined = joinedParticipants(model, call.slug);
      const everyone = model.profiles.filter(item => item.callMember || item.callRevoked);
      expected[profile.id] = {
        name: participantKey(runtime, profile.id, call.slug),
        joined: call.joined,
        revoked: Boolean(profile.callRevoked),
        rtc: call.rtc,
        others: joined.filter(item => item.id !== profile.id).map(item => ({ name: participantKey(runtime, item.id, call.slug), rtc: item.call!.rtc, camera: item.call!.camera, mic: item.call!.mic, screen: item.call!.screen })),
        gone: everyone.filter(item => item.id !== profile.id && !joined.includes(item)).map(item => participantKey(runtime, item.id, call.slug)),
        removedNames: everyone.filter(item => item.callRevoked).map(item => participantKey(runtime, item.id, call.slug)),
      };
    }
    count('participants-visible'); count('media-flows'); count('call-stays-joined');
    if (Object.values(expected).some(item => item.revoked)) count('removed-cannot-join');
    let last: Violation[] = [];
    let views: Record<string, CallTabView & Record<string, unknown>> = {};
    const observe = async () => {
      views = Object.fromEntries(await Promise.all(Object.keys(expected).map(async id => {
        const page = callPage(runtime, id);
        return [id, page ? await readCallView(page).catch((error: Error) => ({ error: String(error?.message ?? error).slice(0, 300), tiles: [] })) : { error: 'call tab closed', tiles: [] }];
      })));
      return (last = checkCallViews(expected, views));
    };
    const settled = await poll(observe, list => Array.isArray(list) && !list.length, { timeoutMs: config.healDeadlineMs, intervalMs: 500 });
    const ms = settled.ok ? Date.now() - t0 : null;
    for (const name of new Set(last.map(item => item.invariant))) count(name);
    if (!settled.ok) {
      found.push(...last.map(item => {
        const obs = views[String(item.observer)];
        return {
          ...item, deadlineMs: config.healDeadlineMs,
          view: clip(Object.fromEntries(Object.entries(obs ?? {}).filter(([key]) => key !== 'tiles')), 1_200),
          tiles: clip((obs?.tiles ?? []).map(({ label, framesRendered, decodedDelta, audioPacketsDelta, audioEnergyDelta, liveVideo, width, luminance }) =>
            ({ label, framesRendered, decodedDelta, audioPacketsDelta, audioEnergyDelta, liveVideo, width, luminance })), 1_500),
        };
      }));
    }
    for (const id of Object.keys(expected)) {
      for (const other of expected[id].others) {
        count('mute-state-shown');
        if (expected[id].rtc === 'direct' && other.rtc === 'direct') { count('camera-state-shown'); count('screen-share-delivered'); if (!other.mic) count('muted-is-silent'); }
        else count('relay-honest');
      }
      if (expected[id].gone.length) count('left-disappears');
    }
    for (const departure of runtime.departures ?? []) {
      if (departure.reported) continue;
      if (departure.watch) await Promise.race([departure.watch, sleep(5_000)]);
      if (departure.how !== 'leave' || !departure.observers.length || departure.superseded) { departure.reported = true; continue; }
      count('left-disappears');
      const lingered = departure.goneAt ? departure.goneAt - departure.at : null;
      if (departure.timedOut || (lingered !== null && lingered > 15_000)) found.push({ invariant: 'left-disappears', profile: departure.profile, how: departure.how, lingeredMs: lingered, timedOut: Boolean(departure.timedOut), observers: departure.observers, leftAtStep: departure.step });
      if (departure.goneAt || departure.timedOut) departure.reported = true;
    }
    for (const slug of model.config.media) {
      const removals = (runtime.callRemovals ?? []).filter(item => item.slug === slug);
      if (!removals.length) continue;
      const state = await world.tendril(['page', 'devices', slug], { timeoutMs: 30_000 }).catch(() => null);
      if (!state) continue;
      count('removed-cannot-join');
      found.push(...checkMembership(slug, state, { strangerDevices: new Set(), removals }).map(item => ({ ...item, invariant: 'removed-cannot-join' })));
    }
    for (const [id, want] of Object.entries(expected)) {
      if (!want.joined || views[id]?.joined) continue;
      const call = profileById(model, id)?.call;
      if (!callPage(runtime, id) && call) await MEDIA_EXECUTORS['media.open'](world, runtime, { profile: id, tab: call.tab, slug: call.slug, rtc: call.rtc }).catch(() => {});
      await MEDIA_EXECUTORS['media.join'](world, runtime, { profile: id, slug: call?.slug }).catch(() => {});
    }
    sample(runtime, 'heal.media', ms);
    fail(found, entry);
    log(`chaos media heal at #${String(entry.index)}: ${settled.ok ? `converged in ${ms}ms` : 'NOT converged'} (${Object.keys(expected).length} call tabs, ${Object.values(expected).filter(item => item.joined).length} joined)`);
    return { ok: settled.ok, ms, tabs: Object.keys(expected).length, joined: Object.values(expected).filter(item => item.joined).length };
  }

  let requestSeq = 0;
  async function requestSlice() {
    if (!world.control) return null;
    const logRes = await world.control.log(requestSeq).catch(() => null);
    if (!logRes) return null;
    requestSeq = logRes.seq;
    return summarizeRequests(logRes.items);
  }

  async function membershipAndViews(): Promise<Violation[]> {
    const found: Violation[] = [];
    if (model.config.accounts) for (const slug of model.config.pages) {
      const state = await world.tendril(['page', 'devices', slug], { timeoutMs: 30_000 }).catch(() => null);
      if (!state) continue;
      count('stranger-never-admitted'); count('removed-stays-removed');
      found.push(...checkMembership(slug, state, { strangerDevices: runtime.strangerDevices, removals: runtime.removals }));
    }
    for (const slug of model.config.pages) {
      const tabs = liveTabs(model).filter(({ tab }) => tab.slug === slug);
      if (tabs.length < 2) continue;
      count('same-snapshot');
      const observe = async () => Promise.all(tabs.map(async ({ profile, tab }) => {
        const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
        const state = page && !page.isClosed() ? await readTabState(page).catch(() => null) : null;
        return { tab: `${profile.id}/${tab.id}`, digest: snapshotDigest(state?.data) };
      }));
      const settled = await poll(observe, list => Array.isArray(list) && !compareSnapshots(list).outliers.length, { timeoutMs: 15_000, intervalMs: 500 });
      if (!settled.ok && Array.isArray(settled.value)) found.push({ invariant: 'same-snapshot', slug, ...compareSnapshots(settled.value) });
    }
    {
      const tabs = liveTabs(model).filter(({ profile, tab }) => !(profile.revoked ?? []).includes(tab.slug!));
      const observe = async () => Promise.all(tabs.map(async ({ profile, tab }) => {
        const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
        const state = page && !page.isClosed() ? await readTabState(page).catch(() => null) : null;
        return { tab: `${profile.id}/${tab.id}`, history: state?.history ?? null, template: state?.emptyState !== null && state?.emptyState !== undefined };
      }));
      if (tabs.length) {
        count('history-current');
        const settled = await poll(observe, list => Array.isArray(list) && list.every((item: { template: boolean; history: string | null }) => !item.template || item.history === 'current'), { timeoutMs: 30_000, intervalMs: 500 });
        if (!settled.ok && Array.isArray(settled.value)) found.push({ invariant: 'history-current', deadlineMs: 30_000, tabs: settled.value.filter((item: { template: boolean; history: string | null }) => item.template && item.history !== 'current') });
      }
    }
    for (const { profile, tab } of revokedTabs(model)) {
      const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
      if (!page || page.isClosed()) continue;
      count('removal-wipes-device');
      const settled = await poll(async () => leftoverLocalData(await readLocalData(page)), left => left !== null && !('error' in left) && !Object.keys(left).length, { timeoutMs: 30_000, intervalMs: 1_000 });
      const removal = runtime.removals.findLast((item: { profile: string; slug: string }) => item.profile === profile.id && item.slug === tab.slug);
      if (!settled.ok) {
        const where = await page.evaluate(() => ({
          url: location.href.replace(/\/s\/[^/]+\//, '/s/<link>/'), title: document.title,
          closed: Boolean(window.tendril?.local?.closed), body: document.body?.innerText?.slice(0, 160) ?? null,
        })).catch((error: Error) => ({ error: String(error?.message ?? error).slice(0, 120) }));
        const siblings = await Promise.all((profile.tabs ?? []).filter(other => other.slug === tab.slug && other.id !== tab.id).map(async other => {
          const sibling = runtime.profiles.get(profile.id)?.tabs.get(other.id);
          return { tab: other.id, open: Boolean(sibling && !sibling.isClosed()), url: sibling && !sibling.isClosed() ? sibling.url().replace(/\/s\/[^/]+\//, '/s/<link>/') : null };
        }));
        found.push({ invariant: 'removal-wipes-device', tab: `${profile.id}/${tab.id}`, slug: tab.slug, sinceRemovalMs: removal ? Date.now() - removal.at : null, leftover: settled.value, where, siblings });
      } else if (removal && !removal.wipedAt && !removal.watch) { removal.wipedAt = Date.now(); sample(runtime, 'removal.wipeAtHeal', removal.wipedAt - removal.at); }
    }
    if (runtime.removals.length) {
      const notes = notesByToken();
      for (const { profile, tab } of revokedTabs(model)) {
        const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
        if (!page || page.isClosed()) continue;
        const rows = await readTabRows(page).catch(() => []);
        count('revoked-cannot-read');
        found.push(...checkRevocation({ kind: 'tab', id: `${profile.id}/${tab.id}`, slug: tab.slug!, rows: rows.map(r => ({ text: r.text, operationId: r.operationId, author: r.author ?? undefined })) }, { notes, removals: runtime.removals, viewer: profile.id }));
      }
    }
    return found;
  }

  async function execute(entry: ChaosRunEntry): Promise<void> {
    const startedAt = Date.now();
    entry.at = new Date(startedAt).toISOString();
    entry.offsetMs = startedAt - started;
    runtime.step = entry.index;
    model.step = entry.index;
    try {
      if (entry.name === 'heal') { entry.result = await heal(entry); entry.status = 'ok'; }
      else {
        if (!ACTIONS[entry.name].pre(model) || !paramsStillValid(model, entry as ChaosAction)) { entry.status = 'skipped'; return; }
        if (entry.name === 'browser.draftReload') count('draft-survives-reload');
        if (entry.name === 'agent.start') count('agent-restarts');
        if (entry.name === 'guest.join' && entry.params.via === 'invite') count('invite-admits');
        if (entry.name === 'reducer.slow') count('responsive-during-long-reducer');
        for (const name of ACTIONS[entry.name].checks ?? []) count(name);
        const result = await EXECUTORS[entry.name](world, runtime, entry.params, model);
        const { violations: observed = [], ...rest } = result ?? {};
        entry.result = rest; entry.status = rest.skipped ? 'skipped-at-runtime' : 'ok';
        applyEntry(model, entry as ChaosAction, rest);
        fail(observed, entry);
        await sweep(entry);
      }
    } catch (error) {
      entry.status = 'error'; entry.error = String((error as Error)?.message ?? error).slice(0, 1_500);
      if (entry.name !== 'heal') applyEntry(model, entry as ChaosAction, null);
      log(`chaos action error #${String(entry.index)} ${String(entry.name)}: ${entry.error.split('\n')[0]}`);
      await sweep(entry).catch(() => {});
    } finally {
      entry.durationMs = Date.now() - startedAt;
      if (entry.status === 'ok') sample(runtime, `action.${entry.name}`, entry.durationMs);
      entries.push(entry);
    }
  }

  const stop = (): boolean => Boolean(config.failFast && violations.length > 0);
  if (replay) {
    for (const original of replay) {
      if (stop()) break;
      await execute({ index: entries.length, name: original.name, params: structuredClone(original.params ?? {}) });
      log(`chaos #${String(entries.at(-1)!.index)} ${String(entries.at(-1)!.name)} ${String(entries.at(-1)!.status)} (${String(entries.at(-1)!.durationMs)}ms)`);
    }
  } else {
    while (!stop() && planner!.actions < (config.steps ?? Infinity) && Date.now() - started < (config.durationMs ?? Infinity)) {
      const next = planner!.next(model);
      await execute({ index: entries.length, ...next });
      log(`chaos #${String(entries.at(-1)!.index)} ${String(entries.at(-1)!.name)} ${String(entries.at(-1)!.status)} (${String(entries.at(-1)!.durationMs)}ms)`);
    }
  }
  if (!stop() && entries.at(-1)?.name !== 'heal') await execute({ index: entries.length, name: 'heal', params: {}, final: true });
  if (entries.some(entry => EXERCISED[entry.name] && entry.status !== 'skipped')) count('action-exercised');
  fail(checkExercised(entries), { index: entries.length, name: 'end-of-run' });

  for (const slug of model.config.pages)
    snapshots[`agent/${slug}`] = await readAgentRows(world, slug).catch((error: Error) => ({ error: error.message }));
  for (const { profile, tab } of liveTabs(model)) {
    const page = runtime.profiles.get(profile.id)?.tabs.get(tab.id);
    if (page && !page.isClosed()) {
      snapshots[`tab/${profile.id}/${tab.id}`] = {
        slug: tab.slug,
        state: await readTabState(page).then(({ html, ...state }) => ({ ...state, ui: html })).catch((error: Error) => ({ error: error.message })),
        rows: await readTabRows(page).catch((error: Error) => ({ error: error.message })),
        ownOperations: await readExcludedFacts(page, model.notes[tab.slug!].filter(note => note.origin === 'browser' && note.profile === profile.id && note.operationId).map(note => note.operationId!)).catch((error: Error) => ({ error: error.message })),
      };
    }
  }
  const messages = classifyMessages(runtime.messages, config.allowlist);
  return {
    entries, violations, convergence, snapshots, model, runtime, invariantChecks,
    samples: runtime.samples, resources: runtime.resources, removals: runtime.removals,
    recoveries: runtime.recoveries, admissions: runtime.admissions,
    messages: {
      pageErrors: messages.failures, consoleErrors: messages.other.slice(0, 200), consoleErrorCount: messages.other.length,
      allowlisted: Object.entries(Object.groupBy(messages.allowlisted, item => item.rule)).map(([rule, items]) => ({ rule, count: items?.length ?? 0 })),
    },
    notes: allNotes(model).map(({ text, ...note }) => ({ ...note, textLength: text?.length ?? null })),
  };
}
