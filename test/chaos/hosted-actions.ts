// Pure parts of the hosted MCP actions (the `hosted` preset; executors in hosted.ts). The hosted
// participant joins the fixture's open page (a public log: no on-log membership is needed, and the
// agent program is its administrator and history signer), so it reads and writes beside anonymous
// visitors and the agent. Its notes live in the open page's notes (`model.open.notes`, origin `mcp`).
import type { Violation } from './invariants.ts';
import type { Model } from './model.ts';
import type { Rng } from './prng.ts';
import { generateNoteText, noteToken, tokenOf } from './text.ts';
import { openState } from './open-actions.ts';

const hasOpen = (model: Model): boolean => (model.config.open ?? []).length > 0;
const connected = (model: Model): boolean => Boolean(model.mcp?.connected);

/**
 * mcp-reads-consistent over one hosted MCP read of the open page (`rows`: [{ text, operationId }]):
 * every token is a note the model knows on that page, no closed anonymous operation is applied under
 * its original ID, no token appears twice, and every hosted write MCP confirmed before this read is in it.
 */
export function checkMcpRead({
  slug,
  rows,
  known,
  closedOperationIds,
  confirmed,
}: {
  slug: string;
  rows: Array<{ text?: string; operationId?: string | null }>;
  known: Set<string>;
  closedOperationIds: Set<unknown>;
  confirmed: Iterable<string>;
}): Violation[] {
  const out: Violation[] = [], seen = new Map<string, unknown>();
  for (const row of rows) {
    const token = tokenOf(row.text ?? '') || null;
    if (token && seen.has(token)) out.push({ invariant: 'mcp-reads-consistent', slug, detail: 'token twice', token });
    if (token) seen.set(token, row);
    if (token && !known.has(token)) out.push({ invariant: 'mcp-reads-consistent', slug, detail: 'unknown note', token });
    if (row.operationId && closedOperationIds.has(row.operationId)) out.push({ invariant: 'mcp-reads-consistent', slug, detail: 'closed anonymous operation applied', operationId: row.operationId });
  }
  for (const token of confirmed) if (!seen.has(token)) out.push({ invariant: 'mcp-reads-consistent', slug, detail: 'a confirmed hosted write is missing', token });
  return out;
}

/** hosted-cpu-budget-clean over one MCP reply: a hosted_cpu_budget refusal is an error result with its code, never a value. */
export function checkCpuBudgetReply(reply: unknown): Violation[] {
  const text = JSON.stringify(reply ?? null);
  if (!text.includes('hosted_cpu_budget')) return [];
  const result = (reply as { result?: { isError?: boolean; structuredContent?: { code?: string } } } | null)?.result;
  const clean = result?.isError === true && result?.structuredContent?.code === 'hosted_cpu_budget';
  return clean ? [] : [{ invariant: 'hosted-cpu-budget-clean', detail: 'hosted_cpu_budget without a clean error result', reply: text.slice(0, 600) }];
}

export const HOSTED_ACTIONS = {
  'mcp.connect': {
    weight: 0,
    description: 'The owner opts the open page into hosted MCP: a fresh OAuth grant (applications:read/write, with its wrap key), a fresh hosted ML-DSA-65 identity sealed to it, and `_tendril/mcp/connect` from an owner tab.',
    pre: (model: Model) => hasOpen(model) && model.host === 'running' && !connected(model),
    plan: (rng: Rng, model: Model) => ({ slug: rng.pick(model.config.open) }),
    effect(model: Model, params: Record<string, unknown>) { model.mcp = { slug: String(params.slug), connected: true }; },
  },
  'mcp.write': {
    weight: 0,
    checks: ['hosted-cpu-budget-clean'],
    description: 'A hosted MCP call_application_command saves a note on the open page (optionally at the same moment as an anonymous visitor\'s Save).',
    pre: connected,
    plan(rng: Rng, model: Model, context: { runId?: string }) {
      const n = model.counters.note, token = noteToken(context.runId ?? '', n);
      const visitors = (model.open?.visitors ?? []).filter(item => item.slug === model.mcp!.slug);
      const alongside = visitors.length && rng.next() < 0.5 ? rng.pick(visitors) : null;
      const visitorNote = alongside ? {
        profile: alongside.id,
        tab: alongside.tab,
        slug: alongside.slug,
        n: n + 1,
        token: noteToken(context.runId ?? '', n + 1),
        ...generateNoteText(rng, noteToken(context.runId ?? '', n + 1), 'plain'),
        offline: !alongside.online,
      } : null;
      return { slug: model.mcp!.slug, n, token, text: generateNoteText(rng, token, rng.pick(['plain', 'unicode', 'emoji'])).text.trim(), operation: `chaos-mcp-${context.runId}-${n}`, visitorNote };
    },
    effect(model: Model, params: Record<string, unknown>, result?: Record<string, unknown>) {
      const state = openState(model);
      model.counters.note = Math.max(model.counters.note, Number(params.n) + 1);
      const slug = String(params.slug);
      if (result?.outcome || result?.uncertain) {
        state.notes[slug].push({
          token: params.token,
          text: params.text,
          origin: 'mcp',
          step: model.step,
          operationId: result.operationId ?? params.operation,
          status: result.outcome === 'accepted' ? 'saved' : 'uncertain',
          at: result.at ?? null,
        });
      }
      const visitorNote = params.visitorNote as { n: number; token: string; profile: unknown; offline: boolean } | null | undefined;
      if (visitorNote) {
        model.counters.note = Math.max(model.counters.note, visitorNote.n + 1);
        const visitor = result?.visitor as { operationId?: string; retained?: unknown; saved?: boolean; at?: unknown } | undefined;
        if (visitor?.operationId) {
          state.notes[slug].push({
            token: visitorNote.token,
            text: visitor.retained,
            origin: 'anonymous',
            profile: visitorNote.profile,
            step: model.step,
            operationId: visitor.operationId,
            status: visitor.saved ? 'saved' : 'uncertain',
            at: visitor.at ?? null,
            offline: visitorNote.offline,
          });
        }
      }
    },
  },
  'mcp.read': {
    weight: 0,
    checks: ['mcp-reads-consistent', 'hosted-cpu-budget-clean'],
    description: 'A hosted MCP query_application reads the open page\'s notes (from the hosted participant\'s snapshot or the page\'s checkpoint and archive).',
    pre: connected,
    plan: (rng: Rng, model: Model) => ({ slug: model.mcp!.slug, events: rng.next() < 0.3 }),
    effect() {},
  },
  'open.fill': {
    weight: 0,
    description: 'The agent program saves 64 notes on the open page in one command-batch (public ops toward the host\'s 256-op archive segments).',
    pre: (model: Model) => hasOpen(model) && model.agent === 'running' && model.host === 'running',
    plan(rng: Rng, model: Model, context: { runId?: string }) {
      const slug = rng.pick(model.config.open), n = model.counters.note;
      return { slug, items: Array.from({ length: 64 }, (_, i) => ({ n: n + i, token: noteToken(context.runId ?? '', n + i), text: `${noteToken(context.runId ?? '', n + i)} fill`, operation: `chaos-ofill-${context.runId}-${n + i}` })) };
    },
    effect(model: Model, params: Record<string, unknown>, result?: Record<string, unknown>) {
      const state = openState(model);
      const items = params.items as Array<{ n: number; token: string; text: string; operation: string }>;
      const results = (result?.results as Array<{ operationId?: string; outcome?: string }> | undefined) ?? [];
      model.counters.note = Math.max(model.counters.note, items.at(-1)!.n + 1);
      items.forEach((item, i) => {
        const outcome = results[i];
        if (!outcome && !result?.uncertain) return;
        state.notes[String(params.slug)].push({
          token: item.token,
          text: item.text,
          origin: 'member',
          step: model.step,
          operationId: outcome?.operationId ?? item.operation,
          status: outcome?.outcome === 'accepted' ? 'saved' : 'uncertain',
          at: result?.at ?? null,
        });
      });
    },
  },
};

export const HOSTED_INVARIANTS = Object.freeze({
  'mcp-reads-consistent': 'A hosted MCP read of the open page shows only notes the model knows, no closed anonymous operation, no note twice, and every hosted write MCP confirmed earlier.',
  'mcp-converges': 'At a heal phase a hosted MCP read of the open page shows exactly the notes the agent program shows, before the deadline.',
  'hosted-cpu-budget-clean': 'A hosted MCP call refused for the hosted CPU budget is an error result carrying code hosted_cpu_budget, never a value.',
});
