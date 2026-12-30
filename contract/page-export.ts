// What a page's own queries answer without an argument: a copy of its data in the page's words, for
// `tendril page export` on a computer and `tendril data export` over the connector.

/** A query's input schema, as far as choosing its default input reads it. */
export interface QuerySchema {
  type?: unknown;
  required?: unknown;
}

/** What a query entry of a session's description says. */
export interface QueryEntry {
  name?: unknown;
  inputSchema?: unknown;
  input?: unknown;
}

export interface QueryDescriptor {
  name: string;
  inputSchema: unknown;
}

/** Extract normalized query descriptors `{ name, inputSchema }` from `session.describe()`. */
export function describeQueries(value: unknown): QueryDescriptor[] {
  const description = value as { queries?: unknown; definition?: { queries?: unknown } } | null | undefined;
  const raw: unknown = description?.queries ?? description?.definition?.queries ?? [];
  if (Array.isArray(raw)) {
    return raw
      .map((q: string | QueryEntry | null | undefined): QueryDescriptor => (typeof q === 'string'
        ? { name: q, inputSchema: null }
        : { name: q?.name as string, inputSchema: q?.inputSchema ?? q?.input ?? null }))
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .map(([name, spec]) => {
        const entry = spec as QueryEntry | null | undefined;
        return { name, inputSchema: entry?.inputSchema ?? entry?.input ?? null };
      })
      .filter(q => typeof q.name === 'string' && q.name.length > 0);
  }
  return [];
}

/** Choose the default input (`null` vs `{}`) for a zero-arg query invocation based on its schema. */
export function defaultQueryInput(value: unknown): null | Record<string, never> | undefined {
  if (!value || typeof value !== 'object') return null;
  const inputSchema = value as QuerySchema;
  const t = inputSchema.type;
  if (t === 'null') return null;
  if (Array.isArray(t) && t.includes('null') && !t.includes('object')) return null;
  if (t === 'object') {
    const req = Array.isArray(inputSchema.required) ? inputSchema.required : [];
    if (req.length > 0) return undefined; // requires explicit fields; cannot call zero-arg
    return {};
  }
  return undefined;
}

export interface ExportedQueries {
  queries: Record<string, { revision: unknown; value: unknown }>;
  /** Queries left out, by name: those that need an argument, and those that failed. */
  skipped: Record<string, { reason: string; code?: string }>;
}

/** Run every query of `description` that takes no argument. */
export async function exportQueries(
  session: { query(name: string, input: unknown): Promise<unknown> },
  description: unknown,
  signal?: AbortSignal,
): Promise<ExportedQueries> {
  const queries: ExportedQueries['queries'] = {}, skipped: ExportedQueries['skipped'] = {};
  for (const q of describeQueries(description)) {
    signal?.throwIfAborted();
    const candidate = defaultQueryInput(q.inputSchema);
    if (candidate === undefined && q.inputSchema) {
      skipped[q.name] = { reason: 'requires_input' };
      continue;
    }
    const attempts = candidate === null ? [null] : candidate === undefined ? [null, {}] : [candidate, null];
    for (const arg of attempts) {
      try {
        const res = (await session.query(q.name, arg)) as { value?: unknown; revision?: unknown } | null | undefined;
        const value = res && typeof res === 'object' && Object.hasOwn(res, 'value') ? res.value : res;
        queries[q.name] = { revision: res?.revision ?? null, value: value ?? null };
        delete skipped[q.name];
        break;
      } catch (error) {
        const { code, message } = (error ?? {}) as { code?: string; message?: string };
        const wantsInput = code === 'APPLICATION_INPUT_INVALID' || /APPLICATION_INPUT_INVALID/u.test(message ?? '');
        skipped[q.name] = { code: code ?? 'query_failed', reason: wantsInput ? 'requires_input' : String(code ?? message ?? 'unavailable').slice(0, 120) };
        if (!wantsInput) break;
      }
    }
  }
  return { queries, skipped };
}
