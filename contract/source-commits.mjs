// Finding one Git commit object in a page log's public facts, for the host's
// `GET _tendril/log/source-commit` (contract/source-upstreams.mjs asks it for a pin by its SHA).
//
// A page's trees and files are content the host serves by hash; its commit objects are inside the
// signed `source` pushes. The host keeps where each was pushed (its fact), learned by reading the
// log's public domains once, a bounded step per request. It decides nothing: whoever asks checks the
// object against the SHA it asked for, and a push the log's rules refuse is found the same way.
import { base64ToBytes, bytesToBase64, gitObjectSha } from './source.mjs';
import { upstreamCopyOf } from './source-upstreams.mjs';

const PAGE = 100;
const SHA = /^[0-9a-f]{40}$/u;
const isRepository = topic => topic === 'source' || (typeof topic === 'string' && topic.startsWith('repo.'));

/** The commit objects a stored public fact carries, by the SHA each really has; a kept upstream copy counts under its pin. */
function* commitsIn(entry) {
  for (const part of entry?.publicFact?.parts ?? []) {
    if (!isRepository(part?.topic) || part.input?.action !== 'push' || !Array.isArray(part.input.commits)) continue;
    for (const { sha, raw: encoded } of part.input.commits) {
      if (!SHA.test(sha ?? '') || typeof encoded !== 'string') continue;
      let raw, copy = null;
      // Anyone a page lets write may have put anything here
      try { raw = base64ToBytes(encoded); } catch { continue; }
      if (gitObjectSha('commit', raw) !== sha) continue;
      yield { sha, raw };
      try { copy = upstreamCopyOf(raw); } catch { /* not a commit this reads */ }
      if (copy) yield { sha: copy.pin, raw: copy.raw };
    }
  }
}

/**
 * Look for commit `sha`: `{ status: 'found', raw }` (base64), `{ status: 'reading' }` (more of the log
 * to read; ask again), or `{ status: 'missing' }`. `domains` are the log's public domains,
 * `pull(domain, cursor, limit)` and `entry(domain, factId)` read its facts, and `state` keeps the
 * index: `get(key)`, `set(key, value)`.
 */
export async function findSourceCommit({ sha, domains, pull, entry, state, pages = 4 }) {
  if (!SHA.test(sha ?? '')) return { status: 'missing' };
  const known = async () => {
    const at = state.get(`source_commit:${sha}`);
    if (!at) return null;
    for (const commit of commitsIn(await entry(at[0], at[1]))) if (commit.sha === sha) return { status: 'found', raw: bytesToBase64(commit.raw) };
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
      const cursor = state.get(key) ?? '';
      const page = await pull(domain, cursor, PAGE);
      for (const fact of page.entries) for (const commit of commitsIn(fact)) {
        if (!state.get(`source_commit:${commit.sha}`)) state.set(`source_commit:${commit.sha}`, [domain, fact.factId]);
      }
      if (page.next !== cursor) state.set(key, page.next);
      const found = await known();
      if (found) return found;
      if (!page.more) break;
    }
  }
  return { status: 'missing' };
}
