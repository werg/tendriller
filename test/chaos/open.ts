// Executors and heal checks of the open-write actions (open-actions.ts): anonymous visitors on the
// fixture's open page, agent (member) writes there, and the agent closing its history.
import type { Page } from '@playwright/test';
import type { ExecException } from 'node:child_process';
import type { PageStatus } from '../../session/page-session.ts';
import { EXECUTORS, gotoLikeAPerson, poll, readAgentRows, readTabRows, readTabState, isLocallyReady, sample, watchPage } from './driver.ts';
import { launchProfile } from './environment.ts';
import type { Violation } from './invariants.ts';
import type { Model } from './model.ts';
import { checkClosedExcluded, closedOpenNotes, compareTokenSets, openState, requiredOpenNotes } from './open-actions.ts';
import { tokenOf } from './text.ts';
import type { ChaosExecutor, ChaosOpenObservation, ChaosRuntime, ChaosWorld } from './types.ts';

// Anonymous visitors use the page's bare origin (no owner share link): the host serves an open-read page there to anyone.
const openUrl = (world: ChaosWorld, slug: string): string => new URL('/', world.golden.open![slug].page_url).href;
const visitorPage = (runtime: ChaosRuntime, profileId: string, tabId: string): Page | null => {
  const page = runtime.profiles.get(profileId)?.tabs.get(tabId);
  return page && !page.isClosed() ? page : null;
};

async function openVisitor(world: ChaosWorld, runtime: ChaosRuntime, { profile, tab, slug }: { profile: string; tab: string; slug: string }) {
  let handle = runtime.profiles.get(profile);
  if (!handle?.context) {
    handle = { context: await launchProfile(world, profile, { account: 'anonymous' }), tabs: new Map() };
    runtime.profiles.set(profile, handle);
  }
  const page = handle.context!.pages().find((item: Page) => item.url() === 'about:blank') ?? await handle.context!.newPage();
  watchPage(runtime, page, `${profile}/${tab}`);
  handle.tabs.set(tab, page);
  const started = Date.now();
  const response = await gotoLikeAPerson(runtime, page, openUrl(world, slug));
  const ready = await poll(() => page.locator('#submit').isEnabled({ timeout: 2_000 }), value => value === true, { timeoutMs: 90_000 });
  if (!ready.ok) {
    const body = (await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw Error(`The open page did not let an anonymous visitor write (HTTP ${response?.status() ?? '?'}, ${page.url()}): ${body} ${JSON.stringify(await readTabState(page).then(({ html: _h, ...state }) => state).catch((error: Error) => error.message)).slice(0, 300)}`);
  }
  const key = await page.locator('#public-key').inputValue({ timeout: 5_000 }).catch(() => '');
  if (/^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(key)) runtime.knownDevices.add(key);
  sample(runtime, 'open.visitReady', Date.now() - started);
  return { device: key || null, ms: Date.now() - started };
}

export const OPEN_EXECUTORS: Record<string, ChaosExecutor> = {
  async 'open.visit'(world, runtime, params) { return openVisitor(world, runtime, params as { profile: string; tab: string; slug: string }); },
  async 'open.anonWrite'(world, runtime, params) { return EXECUTORS['browser.addNote'](world, runtime, { ...params, waitMs: 10_000 }); },
  async 'open.anonOffline'(_world, runtime, params) { await runtime.profiles.get(params.profile)?.context?.setOffline(true); return {}; },
  async 'open.anonOnline'(_world, runtime, params) { await runtime.profiles.get(params.profile)?.context?.setOffline(false); return {}; },
  async 'open.memberWrite'(world, _runtime, params) {
    const at = Date.now();
    try {
      const reply = await world.tendril(['--page', params.slug, 'command', 'putNote', JSON.stringify({ noteId: params.operation, text: params.text }),
        '--operation', params.operation, '--wait', 'materialized'], { timeoutMs: 60_000 });
      return { outcome: reply.materialized?.outcome ?? null, operationId: reply.operationId ?? null, at };
    } catch (error) { return { uncertain: true, at, error: String((error as ExecException).stderr || (error as Error).message).slice(-600) }; }
  },
  async 'open.close'(world, _runtime, params) {
    const ids = async () => (await readAgentRows(world, params.slug)).map(row => row.operationId);
    const seenBefore = await ids();
    const through = Date.now() - params.lagMs;
    const closed = await world.tendril(['--page', params.slug, 'admission', 'close', '--through', String(through)], { timeoutMs: 60_000 });
    // Nothing new to close (the frontier is already at or past `through`, e.g. setup's own close).
    if (!closed.checkpoint) return { skipped: 'nothing to close', requestedThroughMs: through, closedThroughMs: closed.closedThroughMs ?? null };
    // `admission submit` may print a bare `undefined` (no JSON) when it has nothing to report.
    const submitted = await world.tendril(['--page', params.slug, 'admission', 'submit', JSON.stringify(closed.checkpoint)], { timeoutMs: 60_000 })
      .catch((error: Error) => { if (/is not valid JSON/.test(String(error.message))) return null; throw error; });
    const seenAfter = await ids();
    const status = await world.tendril(['--page', params.slug, 'admission', 'status'], { timeoutMs: 30_000 }).catch((error: Error) => ({ error: error.message.slice(0, 200) }));
    return { closedThroughMs: Number(closed.closedThroughMs), requestedThroughMs: through, submitted: JSON.stringify(submitted).slice(0, 300), status, seenBefore, seenAfter };
  },
};
Object.assign(EXECUTORS, OPEN_EXECUTORS);

/**
 * Heal for the open page: visitors back online with their tab open, then (within the deadline)
 * every required note in the agent query and every visitor tab, the same note set everywhere,
 * every visitor tab locally ready, and no closed anonymous operation applied.
 */
export async function openHeal({
  world,
  runtime,
  model,
  deadlineMs,
  count,
}: {
  world: ChaosWorld;
  runtime: ChaosRuntime;
  model: Model;
  deadlineMs: number;
  count: (invariant: string) => void;
}): Promise<{ violations: Violation[]; results?: Record<string, unknown> }> {
  const state = model.open;
  if (!state) return { violations: [] };
  for (const visitor of state.visitors) {
    const handle = runtime.profiles.get(String(visitor.id));
    await handle?.context?.setOffline(false).catch(() => {});
    if (!visitorPage(runtime, String(visitor.id), String(visitor.tab))) {
      await openVisitor(world, runtime, { profile: String(visitor.id), tab: String(visitor.tab), slug: String(visitor.slug) }).catch(() => {});
    }
  }
  const violations: Violation[] = [];
  const results: Record<string, unknown> = {};
  for (const slug of model.config.open ?? []) {
    const required = requiredOpenNotes(model, slug).map(note => String(note.token));
    const closed = closedOpenNotes(model, slug);
    const visitors = state.visitors.filter(item => item.slug === slug);
    const started = Date.now();
    const observed: { last: ChaosOpenObservation | null } = { last: null };
    const observe = async (): Promise<ChaosOpenObservation> => {
      const agentRows = await readAgentRows(world, slug).catch((error: { stderr?: unknown; message?: unknown }) => ({ error: String(error.stderr || error.message).slice(0, 300) }));
      const views: Array<{ id: string; rows: Array<{ text?: string; operationId?: string | null }>; error?: unknown }> = [
        { id: `agent/${slug}`, rows: 'error' in agentRows ? [] : agentRows, error: 'error' in agentRows ? agentRows.error : null },
      ];
      const readiness: Record<string, unknown> = {};
      for (const visitor of visitors) {
        const page = visitorPage(runtime, String(visitor.id), String(visitor.tab));
        const id = `${String(visitor.id)}/${String(visitor.tab)}`;
        if (!page) { views.push({ id, rows: [], error: 'tab closed' }); continue; }
        views.push({ id, rows: await readTabRows(page).catch(() => []) });
        const view = await readTabState(page).catch((error: Error) => ({ error: error.message }));
        const pending = await page.evaluate(() => {
          const status = window.tendril?.application?.backend?.status as PageStatus | undefined;
          // Why a tab is not ready: its catch-up state (`extensions.history`).
          return { history: status?.extensions?.history ?? null };
        }).catch(() => null);
        readiness[id] = { ready: isLocallyReady(view), peer: 'peer' in view ? view.peer ?? null : null, data: 'data' in view ? view.data ?? null : null, ...(pending ?? {}) };
      }
      const tokenViews = views.map(view => ({ id: view.id, tokens: view.rows.map(row => tokenOf(row.text ?? '')).filter((t): t is string => Boolean(t)) }));
      const current: ChaosOpenObservation = {
        views: views.map(({ rows, ...view }) => ({ ...view, rows: rows.length })),
        missing: Object.fromEntries(tokenViews.map(view => [view.id, required.filter(token => !view.tokens.includes(token))]).filter(([, list]) => list.length)),
        disagree: compareTokenSets(tokenViews),
        notReady: Object.fromEntries(Object.entries(readiness).filter(([, item]) => !(item as { ready?: boolean }).ready)),
        readiness,
        closedApplied: views.flatMap(view => checkClosedExcluded({ kind: view.id.startsWith('agent/') ? 'agent' : 'tab', id: view.id, slug, rows: view.rows }, closed)),
      };
      observed.last = current;
      return current;
    };
    const settled = await poll(observe, value => !('error' in value) && !Object.keys(value.missing).length && !value.disagree.length && !Object.keys(value.notReady).length && !value.views.some((view: { error?: unknown }) => view.error),
      { timeoutMs: deadlineMs, intervalMs: 1_000 });
    count('open-member-writes-kept'); count('open-peers-agree'); if (visitors.length) count('open-readiness-settles'); if (closed.length) count('closed-anon-excluded');
    const last = observed.last;
    if (last) {
      if (Object.keys(last.missing).length) violations.push({ invariant: 'open-member-writes-kept', slug, missing: last.missing, required: required.length });
      if (last.disagree.length) violations.push({ invariant: 'open-peers-agree', slug, disagree: last.disagree.slice(0, 6) });
      if (Object.keys(last.notReady).length) violations.push({ invariant: 'open-readiness-settles', slug, tabs: last.notReady });
      violations.push(...last.closedApplied);
      results[slug] = { ok: settled.ok, ms: settled.ok ? Date.now() - started : null, required: required.length, closed: closed.length, visitors: visitors.length, readiness: last.readiness };
    }
    if (settled.ok) sample(runtime, 'heal.open', Date.now() - started);
  }
  return { violations, results };
}

/** After every action: no view of the open page may hold a closed anonymous operation once the agent applied its close. */
export async function openSweep({ world, model, count }: { world: ChaosWorld; model: Model; count: (invariant: string) => void }): Promise<Violation[]> {
  const out: Violation[] = [];
  for (const slug of model.config.open ?? []) {
    const closed = closedOpenNotes(model, slug);
    if (!closed.length || model.agent !== 'running') continue;
    const rows = await readAgentRows(world, slug).catch(() => null);
    if (!rows) continue;
    count('closed-anon-excluded');
    out.push(...checkClosedExcluded({ kind: 'agent', id: `agent/${slug}`, slug, rows }, closed));
  }
  return out;
}

export { openState };
