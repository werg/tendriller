// Executors and heal check of the fork actions (forks-actions.ts), all through the agent
// program's CLI: `page fork` (an independent copy), commands and queries.
import { EXECUTORS, poll, readAgentRows, sample } from './driver.ts';
import { checkDerivedRelease, checkForkBootstrap, requiredForkNotes } from './forks-actions.ts';
import type { Model } from './model.ts';
import type { Violation } from './invariants.ts';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenOf } from './text.ts';
import type { ChaosExecutor, ChaosWorld } from './types.ts';

const tokensOf = (rows: Array<{ text?: string }>) => rows.map(row => tokenOf(row.text ?? '')).filter((t): t is string => Boolean(t));
const failure = (error: unknown): string => {
  const err = error as { stderr?: unknown; message?: unknown } | undefined;
  return String(err?.stderr || err?.message || error).slice(-800);
};

export const FORK_EXECUTORS: Record<string, ChaosExecutor> = {
  async 'fork.create'(world, runtime, params) {
    runtime.forks ??= new Map();
    const parentTokens = tokensOf(await readAgentRows(world, params.parent));
    const started = Date.now();
    let forked: { slug?: string };
    try {
      forked = await world.tendril(['page', 'fork', params.parent, params.slug, '--no-publish'], { timeoutMs: 180_000 });
    } catch (error) {
      const message = failure(error);
      return { error: message, violations: checkForkBootstrap({ fork: params.slug, error: /PAGE_FORK|fork_/i.test(message) ? message : null, forkTokens: [], parentTokens }) };
    }
    sample(runtime, 'fork.create', Date.now() - started);
    runtime.forks.set(params.slug, { parent: params.parent });
    // The running agent program opens the copy, creating its log from the sealed copy
    const opened = await poll(() => readAgentRows(world, params.slug), rows => Array.isArray(rows), { timeoutMs: 90_000, intervalMs: 2_000 });
    const forkTokens = opened.ok ? tokensOf(opened.value as Array<{ text?: string }>) : [];
    return {
      slug: forked.slug,
      opened: opened.ok,
      forkNotes: forkTokens.length,
      parentNotes: parentTokens.length,
      violations: checkForkBootstrap({
        fork: params.slug,
        error: opened.ok ? null : `the fork never answered a query: ${JSON.stringify(opened.value).slice(0, 300)}`,
        forkTokens,
        parentTokens,
      }),
    };
  },

  async 'fork.edit'(world, _runtime, params) {
    try {
      const reply = await world.tendril(['--page', params.slug, 'data', 'run', 'putNote', JSON.stringify({ noteId: params.operation, text: params.text }),
        '--operation-id', params.operation], { timeoutMs: 60_000 });
      return { outcome: reply.materialized?.outcome ?? null, operationId: reply.operationId ?? params.operation };
    } catch (error) { return { uncertain: true, error: failure(error) }; }
  },

  async 'source.publish'(world, runtime, params) {
    const dir = join(world.app, 'pages', params.slug);
    await writeFile(join(dir, 'chaos-source.txt'), `chaos source publication ${params.seq}\n`);
    const started = Date.now();
    let published: { commitSha?: string; treeRoot?: string; build?: unknown };
    // `--from-dir=true`: the CLI's parser does not list from-dir among its boolean flags, so a bare `--from-dir` before another flag is refused.
    try { published = await world.tendril(['source', 'publish', params.slug, dir, '--from-dir=true', '--message', `chaos ${params.seq}`], { timeoutMs: 300_000 }); }
    catch (error) { throw Error(`source publish: ${failure(error)}`); }
    sample(runtime, 'source.publish', Date.now() - started);
    const served = await poll(() => world.tendril<{ releases?: { treeRoot?: string; derivation?: unknown }[] }>(['--page', params.slug, 'page', 'releases'], { timeoutMs: 60_000 }),
      reply => reply !== null && !('error' in reply) && reply.releases?.[0]?.treeRoot === published.treeRoot, { timeoutMs: 60_000, intervalMs: 2_000 });
    const release = served.value && !('error' in served.value) ? served.value.releases?.[0] ?? null : null;
    let derived: unknown;
    if (release?.derivation) {
      const reply = await world.tendril(['--page', params.slug, 'derive', typeof release.derivation === 'string' ? release.derivation : JSON.stringify(release.derivation)], { timeoutMs: 300_000 })
        .catch((error: unknown) => ({ error: failure(error) }));
      // An agent-attached session may not offer derivation evaluation; record that, keep the other checks.
      if (reply.error && !/Derivation evaluation is unavailable/.test(reply.error)) throw Error(`derive: ${reply.error}`);
      if (reply.error) runtime.derivations = [...(runtime.derivations ?? []), { slug: params.slug, unavailable: true }];
      derived = 'error' in reply && reply.error ? undefined : ('outputRef' in reply ? reply.outputRef ?? null : null);
      runtime.derivations = [...(runtime.derivations ?? []), { slug: params.slug, fromCache: 'fromCache' in reply ? reply.fromCache ?? null : null }];
    }
    return {
      commitSha: published.commitSha ?? null,
      treeRoot: published.treeRoot ?? null,
      build: published.build ?? null,
      served: release?.treeRoot ?? null,
      derivation: release?.derivation ? String(typeof release.derivation === 'string' ? release.derivation : 'object').slice(0, 80) : null,
      derived: derived ?? null,
      violations: checkDerivedRelease({ slug: params.slug, published: published.treeRoot, served: release?.treeRoot, derived }),
    };
  },
};
Object.assign(EXECUTORS, FORK_EXECUTORS);

/** Heal: the agent program shows every note it saved on each fork. */
export async function forksHeal({
  world,
  model,
  deadlineMs,
  count,
}: {
  world: ChaosWorld;
  model: Model;
  deadlineMs: number;
  count: (invariant: string) => void;
}): Promise<{ violations: Violation[] }> {
  const violations: Violation[] = [];
  for (const fork of model.forks ?? []) {
    const want = requiredForkNotes(model, fork.slug).map(note => note.token);
    count('fork-converges');
    const shown = await poll(async () => new Set(tokensOf(await readAgentRows(world, fork.slug))), have => have instanceof Set && want.every(token => have.has(token)), { timeoutMs: Math.min(deadlineMs, 60_000), intervalMs: 2_000 });
    const missing = shown.value instanceof Set ? want.filter(token => !(shown.value as Set<string>).has(token)).slice(0, 20) : shown.value;
    if (!shown.ok) violations.push({ invariant: 'fork-converges', fork: fork.slug, missing });
  }
  return { violations };
}
