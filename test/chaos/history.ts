// History actions (the `history` preset): grow a page's log, make brand-new devices join and
// catch up on the whole history, reload, and receive a late operation stamped in the past, and
// recover older UI releases.
import type { Page } from '@playwright/test';
import type { ExecException } from 'node:child_process';
import type { PageStatus } from '../../session/page-session.ts';
import { liveTabs, type Model } from './model.ts';
import { tokenOf } from './text.ts';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { EXECUTORS, openTabOn, poll, readTabRows, sample, waitReady } from './driver.ts';
import { launchProfile } from './environment.ts';
import type { ChaosExecutor, ChaosRuntime } from './types.ts';

/** Page log status of a tab's application session (sync, unsettled writes, keys, divergence). */
async function sessionFacts(page: Page) {
  return page.evaluate(() => {
    const status = (window.tendril?.application?.backend?.status as PageStatus | undefined) ?? null;
    if (!status) return null;
    return {
      online: status.online ?? null,
      canAuthor: status.canAuthor ?? null,
      pending: status.pendingOperations ?? null,
      lastSyncAtMs: status.lastSyncAtMs ?? null,
      syncError: status.syncError ?? null,
      awaitingKeys: status.awaitingKeys ?? null,
    };
  }).catch(() => null);
}

/** Tabs of the model on `slug` (open profile, live), with their page handles. */
function tabsOn(model: Model, runtime: ChaosRuntime, slug: string) {
  return liveTabs(model).filter(({ tab }) => tab.slug === slug).map(({ profile, tab }) => ({
    id: `${profile.id}/${tab.id}`,
    profile,
    tab,
    page: runtime.profiles.get(profile.id)?.tabs.get(tab.id),
  })).filter((item): item is typeof item & { page: Page } => Boolean(item.page && !item.page.isClosed()));
}

/** Any open online member tab on `slug`, to read what the page already shows. */
function memberReader(model: Model, runtime: ChaosRuntime, slug: string): Page | null {
  return tabsOn(model, runtime, slug).find(item => item.profile.online)?.page ?? null;
}

/** Wait until every listed tab shows every token in `tokens`; returns the tabs still missing some. */
async function waitTokens(tabs: Array<{ id: string; page: Page }>, tokens: string[], timeoutMs: number): Promise<Record<string, string[]>> {
  const result = await poll(async () => {
    const missing: Record<string, string[]> = {};
    for (const item of tabs) {
      if (item.page.isClosed()) continue;
      const shown = new Set((await readTabRows(item.page).catch(() => [])).map(row => tokenOf(row.text ?? '')));
      const gap = tokens.filter(token => !shown.has(token));
      if (gap.length) missing[item.id] = gap;
    }
    return missing;
  }, missing => !('error' in missing) && !Object.keys(missing).length, { timeoutMs, intervalMs: 1_000 });
  return result.ok ? {} : (result.value as Record<string, string[]>);
}

export const HISTORY_EXECUTORS: Record<string, ChaosExecutor> = {
  async 'history.fill'(world, runtime, params) {
    const at = Date.now();
    const results: Array<{ operationId?: string; outcome?: string | null; error?: string }> = [];
    // command-batch takes at most 64 commands.
    for (let i = 0; i < params.items.length; i += 64) {
      const batch = params.items.slice(i, i + 64).map((item: { operation: string; text: string }) => ({ operationId: item.operation, command: 'putNote', input: { noteId: item.operation, text: item.text } }));
      try {
        const reply = await world.tendril(['--page', params.slug, 'command-batch', JSON.stringify(batch), '--wait', 'materialized'], { timeoutMs: 180_000 });
        results.push(...((reply.results ?? []) as Array<{ observation?: { operationId?: string; materialized?: { outcome?: string } }; operationId?: string; error?: { code?: string } }>).map(item => ({
          operationId: item.observation?.operationId ?? item.operationId,
          outcome: item.observation?.materialized?.outcome ?? null,
          ...(item.error ? { error: item.error.code } : {}),
        })));
        if (!reply.complete) return { at, results, uncertain: true, accepted: results.filter(item => item.outcome === 'accepted').length };
      } catch (error) {
        return { at, results, uncertain: true, error: String((error as ExecException).stderr || (error as Error).message).slice(-600) };
      }
    }
    sample(runtime, 'history.fill', Date.now() - at);
    return { at, results, accepted: results.filter(item => item.outcome === 'accepted').length, complete: true };
  },

  async 'history.join'(world, runtime, params, model) {
    if (!model) throw Error('history.join requires a model');
    const reader = memberReader(model, runtime, params.slug);
    // What this device must catch up to: saved notes an online member tab already shows (delivery to
    // the host or to that peer is then done), or, with no member tab open, notes the agent query showed.
    const saved = new Set(model.notes[params.slug].filter(note => note.status === 'saved').map(note => note.token));
    const tokens = reader
      ? (await readTabRows(reader).catch(() => [])).map(row => tokenOf(row.text ?? '')).filter((token): token is string => Boolean(token && saved.has(token)))
      : model.notes[params.slug].filter(note => note.status === 'saved' && note.applied).map(note => note.token);
    runtime.profiles.set(params.profile, { context: await launchProfile(world, params.profile), tabs: new Map() });
    const started = Date.now();
    const opened = await openTabOn(world, runtime, params.profile, params.tab, params.slug);
    const page = runtime.profiles.get(params.profile)!.tabs.get(params.tab)!;
    const violations = opened.violation ? [opened.violation] : [];
    const id = `${params.profile}/${params.tab}`;
    const missing = await waitTokens([{ id, page }], tokens, 120_000);
    const convergedMs = Object.keys(missing).length ? null : Date.now() - started;
    const facts = await sessionFacts(page);
    if (convergedMs !== null) sample(runtime, 'history.joinConverge', convergedMs);
    else violations.push({ invariant: 'late-join-converges', device: id, slug: params.slug, missing: missing[id]?.slice(0, 20), missingCount: missing[id]?.length, facts });
    await page.reload({ timeout: 60_000 });
    const ready = await waitReady(page, 90_000).then(() => true as const, (error: Error) => String(error.message).slice(0, 300));
    const afterReload = ready === true ? await waitTokens([{ id, page }], tokens, 60_000) : { [id]: ['not ready'] };
    if (ready !== true || Object.keys(afterReload).length)
      violations.push({ invariant: 'late-join-survives-reload', device: id, slug: params.slug, ready, missing: afterReload[id]?.slice(0, 20) });
    return { device: runtime.deviceOf.get(`${params.profile}/${params.slug}`) ?? null, facts, reloadFacts: await sessionFacts(page), convergedMs, required: tokens.length, violations };
  },

  async 'history.lateOp'(world, runtime, params, model) {
    // Never before the fixture's setup, which admitted the agent program (an op stamped earlier is refused: writer_required).
    const admittedAt = Date.parse(world.golden.createdAt) + 1_000;
    const authorTimeMs = Math.max(Date.now() - params.backMs, Number.isFinite(admittedAt) ? admittedAt : 0);
    let reply: { materialized?: { outcome?: string; rejectionCode?: string }; operationId?: string };
    try {
      reply = await world.tendril(['--page', params.slug, 'command', 'putNote', JSON.stringify({ noteId: params.operation, text: params.text }),
        '--operation', params.operation, '--author-time', String(authorTimeMs), '--wait', 'materialized'], { timeoutMs: 60_000 });
    } catch (error) {
      return { uncertain: true, authorTimeMs, error: String((error as ExecException).stderr || (error as Error).message).slice(-600) };
    }
    const outcome = reply.materialized?.outcome ?? null;
    const result = { outcome, operationId: reply.operationId ?? null, authorTimeMs, rejectionCode: reply.materialized?.rejectionCode ?? null };
    if (outcome !== 'accepted') return result;
    if (!model) throw Error('history.lateOp requires a model');
    const tabs = tabsOn(model, runtime, params.slug).filter(item => item.profile.online);
    const started = Date.now();
    const missing = await waitTokens(tabs, [params.token], 60_000);
    if (!Object.keys(missing).length) sample(runtime, 'history.lateOp', Date.now() - started);
    return {
      ...result,
      tabs: tabs.map(item => item.id),
      violations: Object.keys(missing).length ? [{
        invariant: 'late-earlier-op-converges',
        slug: params.slug,
        token: params.token,
        backMs: params.backMs,
        tabs: Object.keys(missing),
        facts: Object.fromEntries(await Promise.all(tabs.filter(item => missing[item.id]).map(async item => [item.id, await sessionFacts(item.page)]))),
      }] : [],
    };
  },

  async 'release.recover'(world, runtime, params) {
    const history = await world.tendril<{ releases?: Array<{ revision: number }>; currentRevision?: number }>(['--page', params.slug, 'publication-history'], { timeoutMs: 60_000 });
    const releases = history.releases ?? [];
    // Every retained release is recoverable, the fixture's setup deploy (revision 1) included.
    const older = releases.filter(release => release.revision !== history.currentRevision);
    if (!older.length) return { skipped: 'no older release', releases: releases.length };
    const release = older[params.pick % older.length];
    const out = join(world.directory, `recovered-${params.slug}-${params.seq}`);
    const started = Date.now();
    let recovered: { complete?: boolean; entry?: string; missing?: string[]; fromPeers?: unknown; fromHost?: unknown; files?: unknown[] };
    try { recovered = await world.tendril(['--page', params.slug, 'publication-recover', String(release.revision), out], { timeoutMs: 120_000 }); }
    catch (error) {
      return { revision: release.revision, violations: [{ invariant: 'pruned-release-recovers', slug: params.slug, revision: release.revision, error: String((error as ExecException).stderr || (error as Error).message).slice(-500) }] };
    }
    sample(runtime, 'release.recover', Date.now() - started);
    const html = recovered.complete ? await readFile(join(out, recovered.entry ?? 'index.html'), 'utf8').catch(() => '') : '';
    const marked = /chaos-ui-v\d+/.test(html);
    const violations = recovered.complete && marked ? [] : [{
      invariant: 'pruned-release-recovers',
      slug: params.slug,
      revision: release.revision,
      complete: recovered.complete,
      missing: (recovered.missing ?? []).slice(0, 10),
      marked,
    }];
    return {
      revision: release.revision,
      current: history.currentRevision,
      releases: releases.length,
      complete: recovered.complete,
      fromPeers: recovered.fromPeers,
      fromHost: recovered.fromHost,
      files: recovered.files?.length ?? null,
      violations,
    };
  },
};
Object.assign(EXECUTORS, HISTORY_EXECUTORS);
