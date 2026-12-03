// Executors and heal check of the fork and merge actions (forks-actions.mjs), all through the agent
// program's CLI: `page fork`, `branches enable|include`, `page merge [--dry-run]`, commands and queries.
import { EXECUTORS, poll, readAgentRows, sample } from './driver.mjs';
import { checkDerivedRelease, checkForkBootstrap, checkMerge, requiredForkNotes } from './forks-actions.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenOf } from './text.mjs';

const tokensOf = rows => rows.map(row => tokenOf(row.text ?? '')).filter(Boolean);
const failure = error => String(error?.stderr || error?.message || error).slice(-800);

export const FORK_EXECUTORS = {
  async 'fork.create'(world, runtime, params) {
    runtime.forks ??= new Map();
    // Branching enabled once on the parent (idempotent per operation ID).
    await world.tendril(['--page', params.parent, 'branches', 'enable', '--operation', `chaos-branches-${params.parent}`, '--wait', 'materialized'], { timeoutMs: 60_000 })
      .catch(error => { if (!/already|enabled/i.test(failure(error))) throw error; });
    const parentTokens = tokensOf(await readAgentRows(world, params.parent));
    const started = Date.now();
    let forked;
    try {
      forked = await world.tendril(['page', 'fork', params.parent, params.slug, '--announce', '--no-publish', ...(params.mode === 'open' ? ['--follow-parent'] : [])], { timeoutMs: 180_000 });
    } catch (error) {
      const message = failure(error);
      return { error: message, violations: checkForkBootstrap({ fork: params.slug, error: /PAGE_FORK|history|excluded|dependency/i.test(message) ? message : null, forkTokens: [], parentTokens }) };
    }
    sample(runtime, 'fork.create', Date.now() - started);
    // The parent includes the announced fork so its operations may merge back.
    const included = await world.tendril(['--page', params.parent, 'branches', 'include', forked.logId, '--operation', `chaos-include-${params.slug}`, '--wait', 'materialized'], { timeoutMs: 60_000 })
      .then(reply => reply.materialized?.outcome ?? 'unknown', error => `error: ${failure(error).slice(-300)}`);
    runtime.forks.set(params.slug, { logId: forked.logId, parent: params.parent });
    // The running agent program opens the initialized fork by itself.
    const opened = await poll(() => readAgentRows(world, params.slug), rows => Array.isArray(rows), { timeoutMs: 90_000, intervalMs: 2_000 });
    const forkTokens = opened.ok ? tokensOf(opened.value) : [];
    return { logId: forked.logId, notice: forked.notice?.status ?? null, included, opened: opened.ok, forkNotes: forkTokens.length, parentNotes: parentTokens.length,
      violations: checkForkBootstrap({ fork: params.slug, error: opened.ok ? null : `the fork never answered a query: ${JSON.stringify(opened.value).slice(0, 300)}`, forkTokens, parentTokens }) };
  },

  async 'fork.edit'(world, runtime, params) {
    try {
      const reply = await world.tendril(['--page', params.slug, 'command', 'putNote', JSON.stringify({ noteId: params.operation, text: params.text }),
        '--operation', params.operation, '--wait', 'materialized'], { timeoutMs: 60_000 });
      return { outcome: reply.materialized?.outcome ?? null, operationId: reply.operationId ?? params.operation };
    } catch (error) { return { uncertain: true, error: failure(error) }; }
  },

  async 'fork.merge'(world, runtime, params, model) {
    const notes = requiredForkNotes(model, params.slug);
    if (params.mode === 'closed') {
      // A private fork's history must not enter the public parent.
      const refused = await world.tendril(['page', 'merge', params.slug, params.parent, '--operation', `chaos-merge-${params.slug}-${params.seq}`], { timeoutMs: 120_000 })
        .then(reply => ({ merged: reply }), error => ({ code: /"code":"([A-Z_a-z]+)"/.exec(failure(error))?.[1] ?? failure(error).slice(-200) }));
      const parent = new Set(tokensOf(await readAgentRows(world, params.parent)));
      const leaked = notes.map(note => note.token).filter(token => parent.has(token));
      return { refused: refused.code ?? null, violations: refused.merged || leaked.length ? [{ invariant: 'merge-matches-model', fork: params.slug,
        detail: 'a closed fork\'s history entered the public parent', leaked, result: refused.merged ? JSON.stringify(refused.merged).slice(0, 300) : null }] : [] };
    }
    const preview = await world.tendril(['page', 'merge', params.slug, params.parent, '--dry-run'], { timeoutMs: 120_000 });
    // Fork bookkeeping operations (`fork-key-…`) are the branch's own, not application writes.
    const previewed = (preview.operations ?? []).map(row => row.operationId).filter(id => !String(id).startsWith('fork-'));
    if (!previewed.length) return { previewed: 0, violations: checkMerge({ fork: params.slug, expected: notes.map(note => note.operationId), previewed }) };
    const started = Date.now();
    const merged = await world.tendril(['page', 'merge', params.slug, params.parent, '--operation', `chaos-merge-${params.slug}-${params.seq}`], { timeoutMs: 180_000 });
    const outcomes = Object.groupBy(merged.result ?? [], item => item.outcome ?? 'unknown');
    const want = notes.map(note => note.token);
    const shown = await poll(async () => new Set(tokensOf(await readAgentRows(world, params.parent))), have => want.every(token => have.has(token)), { timeoutMs: 60_000, intervalMs: 2_000 });
    if (shown.ok) sample(runtime, 'fork.merge', Date.now() - started);
    const missingAfter = shown.value instanceof Set ? want.filter(token => !shown.value.has(token)) : want;
    return { previewed: previewed.length, simulation: preview.preview?.simulation?.ok ?? null, outcomes: Object.fromEntries(Object.entries(outcomes).map(([key, list]) => [key, list.length])),
      mergedTokens: want.filter(token => !missingAfter.includes(token)),
      violations: checkMerge({ fork: params.slug, expected: notes.map(note => note.operationId), previewed, missingAfter }) };
  },

  async 'source.publish'(world, runtime, params) {
    const dir = join(world.app, 'pages', params.slug);
    await writeFile(join(dir, 'chaos-source.txt'), `chaos source publication ${params.seq}\n`);
    const started = Date.now();
    let published;
    // `--from-dir=true`: the CLI's parser does not list from-dir among its boolean flags, so a bare `--from-dir` before another flag is refused.
    try { published = await world.tendril(['source', 'publish', params.slug, dir, '--from-dir=true', '--message', `chaos ${params.seq}`], { timeoutMs: 300_000 }); }
    catch (error) { throw Error(`source publish: ${failure(error)}`); }
    sample(runtime, 'source.publish', Date.now() - started);
    const served = await poll(() => world.tendril(['--page', params.slug, 'publication'], { timeoutMs: 60_000 }),
      reply => reply?.release?.treeRoot === published.treeRoot, { timeoutMs: 60_000, intervalMs: 2_000 });
    const release = served.value?.release ?? null;
    let derived;
    if (release?.derivation) {
      const reply = await world.tendril(['--page', params.slug, 'derive', typeof release.derivation === 'string' ? release.derivation : JSON.stringify(release.derivation)], { timeoutMs: 300_000 })
        .catch(error => ({ error: failure(error) }));
      // An agent-attached session may not offer derivation evaluation; record that, keep the other checks.
      if (reply.error && !/Derivation evaluation is unavailable/.test(reply.error)) throw Error(`derive: ${reply.error}`);
      if (reply.error) runtime.derivations = [...(runtime.derivations ?? []), { slug: params.slug, unavailable: true }];
      derived = reply.error ? undefined : reply.outputRef ?? null;
      runtime.derivations = [...(runtime.derivations ?? []), { slug: params.slug, fromCache: reply.fromCache ?? null }];
    }
    return { commitSha: published.commitSha ?? null, treeRoot: published.treeRoot ?? null, build: published.build ?? null, served: release?.treeRoot ?? null,
      derivation: release?.derivation ? String(typeof release.derivation === 'string' ? release.derivation : 'object').slice(0, 80) : null, derived: derived ?? null,
      violations: checkDerivedRelease({ slug: params.slug, published: published.treeRoot, served: release?.treeRoot, derived }) };
  },
};
Object.assign(EXECUTORS, FORK_EXECUTORS);

/** Heal: the agent program shows every note it saved on each fork. */
export async function forksHeal({ world, model, deadlineMs, count }) {
  const violations = [];
  for (const fork of model.forks ?? []) {
    const want = requiredForkNotes(model, fork.slug).map(note => note.token);
    count('fork-converges');
    const shown = await poll(async () => new Set(tokensOf(await readAgentRows(world, fork.slug))), have => want.every(token => have.has(token)), { timeoutMs: Math.min(deadlineMs, 60_000), intervalMs: 2_000 });
    if (!shown.ok) violations.push({ invariant: 'fork-converges', fork: fork.slug, missing: shown.value instanceof Set ? want.filter(token => !shown.value.has(token)).slice(0, 20) : shown.value });
  }
  return { violations };
}
