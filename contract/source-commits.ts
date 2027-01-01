// Finding one Git commit object in a page log's public facts, for the host's
// `GET _tendril/log/source-commit` (contract/source-upstreams.ts asks it for a pin by its SHA).
//
// A page's trees and files are content the host serves by hash; its commit objects are inside the
// signed `source` pushes. The host keeps where each was pushed (its fact), learned by reading the
// log's public domains once, a bounded step per request. It decides nothing: whoever asks checks the
// object against the SHA it asked for, and a push the log's rules refuse is found the same way.
import { decodeAnyEntry, readEntry } from '@chronolog/peer-session';
import { base64ToBytes, bytesToBase64 } from './codec.ts';
import { gitObjectSha } from './source.ts';
import { upstreamCopyOf } from './source-upstreams.ts';

const PAGE = 100;
const SHA = /^[0-9a-f]{40}$/u;

/** A stored entry of a page log (0.4.0 StoredLogEntry or legacy StoredFact), as far as it is read here. */
export interface StoredFact {
  readonly id?: string;
  readonly factId?: string;
  readonly entry?: Uint8Array;
  readonly publicFact?: unknown;
}

/** A signed `source` push inside a public entry: what a writer put there, so every field is checked. */
type PushPart = { topic?: unknown; input?: { action?: unknown; commits?: unknown } | null } | null;

const isRepository = (topic: unknown): boolean =>
  topic === 'source' || (typeof topic === 'string' && topic.startsWith('repo.'));

/** Extract command parts from a stored public entry (v2 CBOR bytes or legacy JSON). */
function partsOf(entry: StoredFact | undefined): readonly PushPart[] {
  if (!entry) return [];
  if (entry.entry instanceof Uint8Array) {
    try {
      const body = readEntry(decodeAnyEntry(entry.entry) as Parameters<typeof readEntry>[0]);
      return (body.commands ?? []).map(c => ({
        topic: c.topic,
        input: c.input as { action?: unknown; commits?: unknown } | null,
      }));
    } catch { return []; }
  }
  const fact = entry.publicFact as { parts?: readonly PushPart[] } | null | undefined;
  return fact?.parts ?? [];
}

/** The commit objects a stored public entry carries, by the SHA each really has; a kept upstream copy counts under its pin. */
function* commitsIn(entry: StoredFact | undefined): Generator<{ sha: string; raw: Uint8Array }> {
  for (const part of partsOf(entry)) {
    if (!part || !isRepository(part.topic) || part.input?.action !== 'push' || !Array.isArray(part.input.commits)) continue;
    for (const { sha, raw: encoded } of part.input.commits as { sha?: unknown; raw?: unknown }[]) {
      if (typeof sha !== 'string' || !SHA.test(sha) || typeof encoded !== 'string') continue;
      let raw: Uint8Array;
      let copy: ReturnType<typeof upstreamCopyOf> = null;
      // Anyone a page lets write may have put anything here
      try { raw = base64ToBytes(encoded); } catch { continue; }
      if (gitObjectSha('commit', raw) !== sha) continue;
      yield { sha, raw };
      try { copy = upstreamCopyOf(raw); } catch { /* not a commit this reads */ }
      if (copy) yield { sha: copy.pin, raw: copy.raw };
    }
  }
}

export interface FindSourceCommitOptions {
  readonly sha: string | null;
  readonly domains: readonly string[];
  readonly pull: (domain: string, cursor: string, limit: number) => Promise<{
    readonly entries: readonly StoredFact[];
    readonly next: string;
    readonly more: boolean;
  }>;
  readonly entry: (domain: string, factId: string) => Promise<StoredFact | undefined>;
  readonly state: { get(key: string): unknown; set(key: string, value: unknown): unknown };
  readonly pages?: number;
}

export type FindSourceCommitResult =
  | { readonly status: 'found'; readonly raw: string }
  | { readonly status: 'reading' | 'missing' };

/**
 * Look for commit `sha`: `{ status: 'found', raw }` (base64), `{ status: 'reading' }` (more of the log
 * to read; ask again), or `{ status: 'missing' }`. `domains` are the log's public domains,
 * `pull(domain, cursor, limit)` and `entry(domain, factId)` read its facts, and `state` keeps the
 * index: `get(key)`, `set(key, value)`.
 */
export async function findSourceCommit({
  sha,
  domains,
  pull,
  entry,
  state,
  pages = 4,
}: FindSourceCommitOptions): Promise<FindSourceCommitResult> {
  if (!SHA.test(sha ?? '')) return { status: 'missing' };
  const known = async (): Promise<FindSourceCommitResult | null> => {
    // Where the index below saw it: `[domain, factId]`
    const at = state.get(`source_commit:${sha}`) as [string, string] | null | undefined;
    if (!at) return null;
    for (const commit of commitsIn(await entry(at[0], at[1]))) {
      if (commit.sha === sha) return { status: 'found', raw: bytesToBase64(commit.raw) };
    }
    // Pruned behind a checkpoint since
    return { status: 'missing' };
  };
  const held = await known();
  if (held) return held;
  let left = pages;
  for (const domain of domains) {
    const key = `source_commits_read:${domain}`;
    for (;;) {
      if (left-- <= 0) return { status: 'reading' };
      const cursor = (state.get(key) as string | null | undefined) ?? '';
      const page = await pull(domain, cursor, PAGE);
      for (const fact of page.entries) {
        for (const commit of commitsIn(fact)) {
          const id = fact.id ?? fact.factId;
          if (id && !state.get(`source_commit:${commit.sha}`)) state.set(`source_commit:${commit.sha}`, [domain, id]);
        }
      }
      if (page.next !== cursor) state.set(key, page.next);
      const found = await known();
      if (found) return found;
      if (!page.more) break;
    }
  }
  return { status: 'missing' };
}
