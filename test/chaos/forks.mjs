// Executors and heal check of the fork and merge actions (forks-actions.mjs), all through the agent
// program's CLI: `page fork`, `branches enable|include`, `page merge [--dry-run]`, commands and queries.
import { EXECUTORS, poll, readAgentRows, sample } from './driver.mjs';
import { checkForkBootstrap, checkMerge, requiredForkNotes } from './forks-actions.mjs';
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
      forked = await world.tendril(['page', 'fork', params.parent, params.slug, '--announce', '--no-publish'], { timeoutMs: 180_000 });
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
