// History actions (the `history` preset): drive a page's history into the host's history archive
// and let a device seal a checkpoint (an app state snapshot), then make brand-new devices join and
// boot from that checkpoint, reload, and receive a late operation stamped before it.
//
// Nothing here forces sealing or archiving: the checkpoint writer of an administrator tab seals a
// snapshot once 16 or more operations are uncovered (and at most every 5 minutes), and the host
// archives the snapshot's covered envelopes into history segments when it stores it. `history.fill`
// writes enough operations; `history.seal` waits for the host's history head to name a newer
// snapshot. Observations read the head (`_tendril/history/head`, sync-v3 CBOR with a
// `tendril-history-manifest/v1` record) from an open member tab and decode it here.
import { decodeRecord } from '@chronolog/peer-session';
import { decodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { isOwnerProfile, liveTabs } from './model.mjs';
import { tokenOf } from './text.mjs';
import { checkCoveredDownloads, compareBigState, coveredSegments, summarizeManifest } from './history-actions.mjs';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EXECUTORS, openTabOn, poll, readTabRows, sample, waitReady, withAdminTab } from './driver.mjs';
import { liveTabs as liveTabsOf } from './model.mjs';
import { launchProfile } from './environment.mjs';

/** The decoded history manifest of a page as one of its tabs fetches it, or { error }. */
export async function readHistoryManifest(page) {
  const fetched = await page.evaluate(async () => {
    const response = await fetch(new URL('_tendril/history/head', location.href), { cache: 'no-store' });
    if (!response.ok) return { status: response.status };
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = ''; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { status: response.status, base64: btoa(binary) };
  }).catch(error => ({ error: String(error?.message ?? error).slice(0, 300) }));
  if (!fetched.base64) return { error: fetched.error ?? `history head HTTP ${fetched.status}` };
  return summarizeManifest(decodeHead(Buffer.from(fetched.base64, 'base64')));
}

function decodeHead(bytes) {
  const payload = decodeHttpSyncPayload(new Uint8Array(bytes));
  const meta = payload.meta ?? {};
  const field = key => meta instanceof Map ? meta.get(key) : meta?.[key];
  const manifest = field('manifest');
  return manifest instanceof Uint8Array ? decodeRecord(manifest) : null;
}

/**
 * Poll the history head through `page` until `accept(manifest)` holds for a manifest naming a snapshot
 * (or `timeoutMs` passes). Every 12 s the agent saves one of `params.pokes`: a checkpoint writer whose
 * random delay ran out during a quiet spell writes only after the next completed host sync.
 */
async function waitForSeal(world, page, params, accept, timeoutMs) {
  const pokes = [];
  let nextPoke = Date.now() + 12_000;
  const sealed = await poll(async () => {
    if (Date.now() >= nextPoke && pokes.length < (params.pokes ?? []).length && world.agentAlive) {
      nextPoke = Date.now() + 12_000;
      const item = params.pokes[pokes.length], at = Date.now();
      const reply = await world.tendril(['--page', params.slug, 'command', 'putNote', JSON.stringify({ noteId: item.operation, text: item.text }),
        '--operation', item.operation, '--wait', 'materialized'], { timeoutMs: 30_000 }).catch(error => ({ error: String(error.stderr || error.message).slice(-200) }));
      pokes.push({ operation: item.operation, operationId: reply.operationId ?? null, outcome: reply.materialized?.outcome ?? (reply.error ? null : 'unknown'), at, ...(reply.error ? { error: reply.error } : {}) });
    }
    return readHistoryManifest(page);
  }, manifest => !manifest.error && Boolean(manifest.snapshot?.outputRef) && accept(manifest), { timeoutMs, intervalMs: 2_000 });
  return { sealed, pokes };
}

/** Snapshot status of a tab's application session: 'trusted' | 'provisional' | null, plus pending dependency counts. */
async function sessionFacts(page) {
  return page.evaluate(() => {
    const status = window.tendril?.application?.backend?.status ?? null;
    if (!status) return null;
    const pending = Array.isArray(status.pendingDependencies) ? status.pendingDependencies : [];
    return { snapshot: status.snapshot ?? null, history: status.extensions?.history ?? null, canAuthor: status.canAuthor ?? null,
      pending: pending.length, waitingHistory: pending.filter(item => String(item).startsWith('history/')).length,
      excluded: pending.filter(item => String(item).startsWith('excluded/')).length };
  }).catch(() => null);
}

/** Tabs of the model on `slug` (open profile, live), with their page handles. */
function tabsOn(model, runtime, slug) {
  return liveTabs(model).filter(({ tab }) => tab.slug === slug).map(({ profile, tab }) => ({ id: `${profile.id}/${tab.id}`, profile, tab, page: runtime.profiles.get(profile.id)?.tabs.get(tab.id) }))
    .filter(item => item.page && !item.page.isClosed());
}

/** Any open member tab on `slug` to read the history head through (owner tabs first). */
function headReader(model, runtime, slug) {
  const tabs = tabsOn(model, runtime, slug).filter(item => item.profile.online);
  return (tabs.find(item => isOwnerProfile(item.profile)) ?? tabs[0])?.page ?? null;
}

/** Wait until every listed tab shows every token in `tokens`; returns the tabs still missing some. */
async function waitTokens(tabs, tokens, timeoutMs) {
  const result = await poll(async () => {
    const missing = {};
    for (const item of tabs) {
      if (item.page.isClosed()) continue;
      const shown = new Set((await readTabRows(item.page).catch(() => [])).map(row => tokenOf(row.text ?? '')));
      const gap = tokens.filter(token => !shown.has(token));
      if (gap.length) missing[item.id] = gap;
    }
    return missing;
  }, missing => !Object.keys(missing).length, { timeoutMs, intervalMs: 1_000 });
  return result.ok ? {} : result.value;
}

/** A brand-new profile whose every page-origin request is recorded (`runtime.requestLog`). */
async function launchRecorded(world, runtime, profileId) {
  const context = await launchProfile(world, profileId);
  const log = { segments: [], syncBytes: 0, since: Date.now() };
  context.on('requestfinished', request => {
    const url = request.url();
    const segment = /\/_tendril\/history\/segment\/([0-9a-f]{64})/.exec(url)?.[1];
    if (segment) log.segments.push({ hash: segment, t: Date.now() });
    else if (/\/sync\/(control|mailbox)$/.test(new URL(url).pathname)) request.sizes().then(sizes => { log.syncBytes += sizes.responseBodySize ?? 0; }, () => {});
  });
  (runtime.requestLogs ??= new Map()).set(profileId, log);
  runtime.profiles.set(profileId, { context, tabs: new Map() });
  return context;
}

// `history.bigState`: a JSON topic whose every operation appends `repeat` copies of a short seed to
// its state, so operations stay small while the state (and every snapshot) grows by megabytes.
const BIG_SOURCE = `export default {
  reduce(state, tx) {
    const input = tx.payload || {};
    const repeat = Math.max(1, Math.min(4194304, Number(input.repeat) || 1));
    const chunks = Array.isArray(state && state.chunks) ? state.chunks.slice() : [];
    chunks.push(String(input.seed || 'x').slice(0, 16).repeat(repeat));
    return { ok: true, state: { n: ((state && state.n) || 0) + 1, chunks } };
  },
};
`;

/**
 * Install the `big` topic on a page once. `$reducers` is an administrator decision and the agent
 * program is only a writer there: the agent places the module bytes (`reducers publish` stores the
 * CAS node), then an administrator tab (the acting owner tab, else the harness owner) binds the topic.
 */
async function installBigTopic(world, runtime, params) {
  const slug = params.slug;
  world.bigTopics ??= new Set();
  if (world.bigTopics.has(slug)) return;
  const file = join(world.directory, 'chaos-big-reducer.mjs');
  await writeFile(file, BIG_SOURCE);
  // The agent program's own `$reducers` op is refused (it is a writer); the module bytes it pinned in CAS are what counts.
  const published = await world.tendril(['--page', slug, 'reducers', 'publish', '@chaos/big', file, '--operation', `chaos-${slug}-big-module-${Date.now()}`, '--wait', 'materialized'], { timeoutMs: 120_000 })
    .catch(error => ({ error: String(error.stderr || error.message).slice(-400) }));
  if (!/^cas:sha256-[0-9a-f]{64}$/.test(published.casUri ?? '')) {
    const { computeCasHash } = await import('@chronolog/peer-session/kernel');
    published.casUri = `cas:sha256-${computeCasHash(new TextEncoder().encode(BIG_SOURCE), [])}`;
  }
  const input = { imports: { '@chaos/big': published.casUri }, topics: { big: { module: '@chaos/big', fuel: { mode: 'metered', max: 1_000_000 } } } };
  const bind = page => page.evaluate(async ({ input, operationId }) => {
    const operation = await window.tendril.application.backend.submit({ operationId, visibility: 'public', updates: [{ topic: '$reducers', input }] });
    const outcome = await operation.materialized();
    return { outcome: outcome?.outcome ?? null, rejectionCode: outcome?.rejectionCode ?? null };
  }, { input, operationId: `chaos-${slug}-big-topic-${Date.now()}` });
  let bound = await withAdminTab(world, runtime, params.owner ? { profile: params.profile, tab: params.tab } : null, slug, bind);
  if (bound.outcome !== 'accepted' && params.owner) bound = await withAdminTab(world, runtime, null, slug, bind);
  if (bound.outcome !== 'accepted') throw Error(`Binding the big topic on ${slug} was not accepted: ${JSON.stringify(bound)}`);
  world.bigTopics.add(slug);
}

/** Summary of a `big` topic state: { n, bytes, digest } (digest over the joined chunks). */
const summarizeBig = state => {
  const chunks = Array.isArray(state?.chunks) ? state.chunks : [];
  const hash = createHash('sha256'); let bytes = 0;
  for (const chunk of chunks) { hash.update(chunk); hash.update('\u0000'); bytes += chunk.length; }
  return { n: state?.n ?? 0, bytes, digest: hash.digest('hex').slice(0, 16) };
};
async function readBigInTab(page) {
  return page.evaluate(async () => {
    const backend = window.tendril?.application?.backend;
    const topic = await backend.topic('big');
    const state = topic?.current ?? topic?.state ?? topic?.value ?? topic;
    const chunks = Array.isArray(state?.chunks) ? state.chunks : [];
    const encoder = new TextEncoder(), parts = []; let bytes = 0;
    for (const chunk of chunks) { parts.push(encoder.encode(chunk), new Uint8Array([0])); bytes += chunk.length; }
    const all = new Uint8Array(parts.reduce((total, part) => total + part.length, 0)); let offset = 0;
    for (const part of parts) { all.set(part, offset); offset += part.length; }
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', all))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
    return { n: state?.n ?? 0, bytes, digest };
  }).catch(error => ({ error: String(error?.message ?? error).slice(0, 200) }));
}
async function readBigInAgent(world, slug) {
  const reply = await world.tendril(['--page', slug, 'topic', 'big'], { timeoutMs: 60_000 });
  return summarizeBig(reply?.current ?? reply?.state ?? reply?.value ?? reply);
}

/** Heal: every member tab of a page with a `big` topic holds the agent's state. */
export async function bigStateHeal({ world, runtime, model, count }) {
  const violations = [];
  for (const slug of Object.keys(model.bigState ?? {})) {
    if (!world.bigTopics?.has(slug)) continue;
    count('large-state-converges');
    const tabs = liveTabsOf(model).filter(({ tab }) => tab.slug === slug).map(({ profile, tab }) => ({ id: `${profile.id}/${tab.id}`, page: runtime.profiles.get(profile.id)?.tabs.get(tab.id) }))
      .filter(item => item.page && !item.page.isClosed());
    let last = null;
    const settled = await poll(async () => {
      const agent = await readBigInAgent(world, slug).catch(error => ({ error: String(error.stderr || error.message).slice(0, 300) }));
      const views = Object.fromEntries(await Promise.all(tabs.map(async item => [item.id, await readBigInTab(item.page)])));
      return (last = { agent, violations: compareBigState(agent, views) });
    }, value => !value.agent.error && !value.violations.length, { timeoutMs: 90_000, intervalMs: 2_000 });
    if (!settled.ok) violations.push(...(last.agent.error ? [{ invariant: 'large-state-converges', slug, agentError: last.agent.error }] : last.violations.map(item => ({ ...item, slug }))));
  }
  return { violations };
}

export const HISTORY_EXECUTORS = {
  async 'history.fill'(world, runtime, params) {
    const at = Date.now(), results = [];
    // command-batch takes at most 64 commands.
    for (let i = 0; i < params.items.length; i += 64) {
      const batch = params.items.slice(i, i + 64).map(item => ({ operationId: item.operation, command: 'putNote', input: { noteId: item.operation, text: item.text } }));
      try {
        const reply = await world.tendril(['--page', params.slug, 'command-batch', JSON.stringify(batch), '--wait', 'materialized'], { timeoutMs: 180_000 });
        results.push(...(reply.results ?? []).map(item => ({ operationId: item.observation?.operationId ?? item.operationId, outcome: item.observation?.materialized?.outcome ?? null,
          ...(item.error ? { error: item.error.code } : {}) })));
        if (!reply.complete) return { at, results, uncertain: true, accepted: results.filter(item => item.outcome === 'accepted').length };
      } catch (error) { return { at, results, uncertain: true, error: String(error.stderr || error.message).slice(-600) }; }
    }
    sample(runtime, 'history.fill', Date.now() - at);
    return { at, results, accepted: results.filter(item => item.outcome === 'accepted').length, complete: true };
  },

  async 'history.seal'(world, runtime, params) {
    const page = runtime.profiles.get(params.profile)?.tabs.get(params.tab);
    if (!page || page.isClosed()) return { skipped: 'tab-closed' };
    const before = runtime.manifests?.get(params.slug) ?? await readHistoryManifest(page);
    const started = Date.now();
    const { sealed, pokes } = await waitForSeal(world, page, params, manifest => manifest.snapshot.outputRef !== before?.snapshot?.outputRef, 120_000);
    const manifest = sealed.value;
    if (!manifest?.error) (runtime.manifests ??= new Map()).set(params.slug, manifest);
    if (sealed.ok) sample(runtime, 'history.seal', Date.now() - started);
    const kinds = {};
    for (const segment of manifest?.segments ?? []) { const kind = kinds[segment.kind] ??= { segments: 0, ops: 0, covered: 0 }; kind.segments++; kind.ops += segment.count ?? 0; if (segment.covered) kind.covered++; }
    (runtime.seals ??= []).push({ slug: params.slug, step: runtime.step, at: Date.now(), sealed: sealed.ok, snapshot: manifest?.snapshot ?? null, kinds });
    // Diagnosis: this tab's checkpoint uploads (participation:checkpoint-upload spans) and its readiness.
    const uploads = await page.evaluate(() => (window.tendril?.perf?.()?.entries ?? []).filter(entry => /checkpoint|snapshot/.test(entry.name))
      .slice(-12).map(entry => ({ name: entry.name, ...(entry.ms !== undefined ? { ms: Math.round(entry.ms) } : {}), ...(entry.detail?.bytes ? { bytes: entry.detail.bytes } : {}), ...(entry.detail?.error ? { error: String(entry.detail.error).slice(0, 120) } : {}) })))
      .catch(() => null);
    return { sealed: sealed.ok, ms: Date.now() - started, pokes, before: before?.snapshot ?? null, snapshot: manifest?.snapshot ?? null, kinds, error: manifest?.error ?? null,
      facts: await sessionFacts(page), uploads };
  },

  async 'history.join'(world, runtime, params, model) {
    const reader = headReader(model, runtime, params.slug);
    // Join from a sealed snapshot when one comes within 60 s (an administrator tab seals 16+ uncovered operations).
    const waited = reader ? await waitForSeal(world, reader, params, () => true, 90_000) : null;
    const manifestBefore = waited ? waited.sealed.value : { error: 'no member tab to read the history head' };
    const pokes = waited?.pokes ?? [];
    // What this device must catch up to: saved notes an online member tab already shows (delivery to
    // the host or to that peer is then done), or, with no member tab open, notes the agent query showed.
    const saved = new Set(model.notes[params.slug].filter(note => note.status === 'saved').map(note => note.token));
    const tokens = reader ? (await readTabRows(reader).catch(() => [])).map(row => tokenOf(row.text ?? '')).filter(token => saved.has(token))
      : model.notes[params.slug].filter(note => note.status === 'saved' && note.applied).map(note => note.token);
    await launchRecorded(world, runtime, params.profile);
    const started = Date.now();
    const opened = await openTabOn(world, runtime, params.profile, params.tab, params.slug);
    const page = runtime.profiles.get(params.profile).tabs.get(params.tab);
    const violations = opened.violation ? [opened.violation] : [];
    const facts = await poll(() => sessionFacts(page), value => value?.snapshot != null, { timeoutMs: 20_000, intervalMs: 500 });
    const trusted = facts.value?.snapshot === 'trusted';
    const id = `${params.profile}/${params.tab}`;
    const missing = await waitTokens([{ id, page }], tokens, 120_000);
    const convergedMs = Object.keys(missing).length ? null : Date.now() - started;
    if (convergedMs !== null) sample(runtime, 'history.bootConverge', convergedMs);
    else violations.push({ invariant: 'checkpoint-boot-converges', device: id, slug: params.slug, missing: missing[id]?.slice(0, 20), missingCount: missing[id]?.length, facts: facts.value });
    const manifestAfter = reader && !reader.isClosed() ? await readHistoryManifest(reader) : await readHistoryManifest(page);
    const log = runtime.requestLogs.get(params.profile);
    const manifests = [manifestBefore, manifestAfter].filter(item => item && !item.error);
    violations.push(...checkCoveredDownloads({ device: id, slug: params.slug, hashes: log.segments.map(item => item.hash), manifests, trusted }));
    // After a reload the device keeps working on its adopted base (no history replay needed).
    const fetchedBeforeReload = log.segments.length;
    await page.reload({ timeout: 60_000 });
    const ready = await waitReady(page, 90_000).then(() => true, error => String(error.message).slice(0, 300));
    const afterReload = ready === true ? await waitTokens([{ id, page }], tokens, 60_000) : { [id]: ['not ready'] };
    if (ready !== true || Object.keys(afterReload).length)
      violations.push({ invariant: 'checkpoint-boot-survives-reload', device: id, slug: params.slug, ready, missing: afterReload[id]?.slice(0, 20) });
    const reloadFacts = await sessionFacts(page);
    violations.push(...checkCoveredDownloads({ device: id, slug: params.slug, hashes: log.segments.slice(fetchedBeforeReload).map(item => item.hash), manifests,
      trusted: trusted || reloadFacts?.snapshot === 'trusted' }).map(item => ({ ...item, invariant: 'checkpoint-boot-survives-reload', afterReload: true })));
    return { device: runtime.deviceOf.get(`${params.profile}/${params.slug}`) ?? null, pokes, trusted, snapshotBefore: manifestBefore?.snapshot ?? null, facts: facts.value, reloadFacts, snapshot: manifestAfter?.snapshot ?? null, coveredSegments: coveredSegments(manifestAfter).length,
      segmentsFetched: log.segments.length, syncBytes: log.syncBytes, convergedMs, required: tokens.length, violations };
  },

  async 'history.lateOp'(world, runtime, params, model) {
    // Never before the fixture's setup, which admitted the agent program (an op stamped earlier is refused: writer_required).
    const admittedAt = Date.parse(world.golden.createdAt) + 1_000;
    const authorTimeMs = Math.max(Date.now() - params.backMs, Number.isFinite(admittedAt) ? admittedAt : 0);
    const lastSeal = (runtime.seals ?? []).findLast(item => item.slug === params.slug && item.sealed);
    let reply;
    try {
      reply = await world.tendril(['--page', params.slug, 'command', 'putNote', JSON.stringify({ noteId: params.operation, text: params.text }),
        '--operation', params.operation, '--author-time', String(authorTimeMs), '--wait', 'materialized'], { timeoutMs: 60_000 });
    } catch (error) { return { uncertain: true, authorTimeMs, error: String(error.stderr || error.message).slice(-600) }; }
    const outcome = reply.materialized?.outcome ?? null;
    const result = { outcome, operationId: reply.operationId ?? null, authorTimeMs, beforeSeal: lastSeal ? authorTimeMs < lastSeal.at : null, rejectionCode: reply.materialized?.rejectionCode ?? null };
    if (outcome !== 'accepted') return result;
    const tabs = tabsOn(model, runtime, params.slug).filter(item => item.profile.online);
    const started = Date.now();
    const missing = await waitTokens(tabs, [params.token], 60_000);
    if (!Object.keys(missing).length) sample(runtime, 'history.lateOp', Date.now() - started);
    return { ...result, tabs: tabs.map(item => item.id), violations: Object.keys(missing).length ? [{ invariant: 'late-earlier-op-converges', slug: params.slug, token: params.token,
      backMs: params.backMs, tabs: Object.keys(missing), facts: Object.fromEntries(await Promise.all(tabs.filter(item => missing[item.id]).map(async item => [item.id, await sessionFacts(item.page)]))) }] : [] };
  },
};
HISTORY_EXECUTORS['history.bigState'] = async function bigState(world, runtime, params, model) {
  const page = runtime.profiles.get(params.profile)?.tabs.get(params.tab);
  if (!page || page.isClosed()) return { skipped: 'tab-closed' };
  const profile = model.profiles.find(item => item.id === params.profile);
  await installBigTopic(world, runtime, { ...params, owner: (profile?.account ?? 'owner') === 'owner' });
  const started = Date.now();
  const outcome = await page.evaluate(async ({ repeat, operationId }) => {
    const backend = window.tendril.application.backend;
    const operation = await backend.submit({ operationId, updates: [{ topic: 'big', input: { seed: 'chaos-big-chunk.', repeat } }] });
    const materialized = await operation.materialized();
    return { outcome: materialized?.outcome ?? null, rejectionCode: materialized?.rejectionCode ?? null };
  }, { repeat: params.kib * 64, operationId: `chaos-big-${params.slug}-${params.seq}` }).catch(error => ({ error: String(error?.message ?? error).slice(0, 300) }));
  sample(runtime, 'history.bigState', Date.now() - started);
  const state = await readBigInTab(page);
  return { ...outcome, ms: Date.now() - started, state };
};
HISTORY_EXECUTORS['release.recover'] = async function recover(world, runtime, params) {
  const history = await world.tendril(['--page', params.slug, 'publication-history'], { timeoutMs: 60_000 });
  // Revision 1 is the fixture's setup deploy (made before the page had a session): nobody holds its
  // files as CAS blobs, so it is not recoverable this way (reported separately); the run's own releases are.
  const older = (history.releases ?? []).filter(release => release.revision !== history.currentRevision && release.revision > 1);
  if (!older.length) return { skipped: 'no older release', releases: history.releases?.length ?? 0 };
  const release = older[params.pick % older.length];
  const out = join(world.directory, `recovered-${params.slug}-${params.seq}`);
  const started = Date.now();
  let recovered;
  try { recovered = await world.tendril(['--page', params.slug, 'publication-recover', String(release.revision), out], { timeoutMs: 120_000 }); }
  catch (error) { return { revision: release.revision, violations: [{ invariant: 'pruned-release-recovers', slug: params.slug, revision: release.revision, error: String(error.stderr || error.message).slice(-500) }] }; }
  sample(runtime, 'release.recover', Date.now() - started);
  const html = recovered.complete ? await readFile(join(out, recovered.entry ?? 'index.html'), 'utf8').catch(() => '') : '';
  const marked = /chaos-ui-v\d+/.test(html);
  const violations = recovered.complete && marked ? [] : [{ invariant: 'pruned-release-recovers', slug: params.slug, revision: release.revision, complete: recovered.complete,
    missing: (recovered.missing ?? []).slice(0, 10), marked }];
  return { revision: release.revision, current: history.currentRevision, releases: history.releases.length, complete: recovered.complete, fromPeers: recovered.fromPeers,
    fromHost: recovered.fromHost, files: recovered.files?.length ?? null, violations };
};
Object.assign(EXECUTORS, HISTORY_EXECUTORS);

