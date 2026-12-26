// Node-only workspace state for the review fixture. It is never bundled into the signed page.
// The fixture folder is one agent workspace (tendriller.json, .tendriller/): one account-level
// credential, one shared signing key, and this one page granted to that agent. All page records
// live in the workspace's private page folder; nothing here keeps a separate credential or signer.
import { rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openWorkspace } from '@tendriller/tools/workspace';
import { REVIEW_SLUG } from './review-setup.ts';

export const workspaceRoot = fileURLToPath(new URL('./', import.meta.url));
export { REVIEW_SLUG };

export type ReviewPageContext = Awaited<ReturnType<Awaited<ReturnType<typeof openWorkspace>>['pageContext']>>;

const timed = (signal?: AbortSignal): typeof fetch => (url, options = {}) => fetch(url, {
  ...options,
  signal: AbortSignal.any([AbortSignal.timeout(60_000), ...[signal, options.signal].filter((given): given is AbortSignal => given != null)]),
});

export const workspace = ({ signal }: { signal?: AbortSignal } = {}) => openWorkspace({ root: workspaceRoot, fetch: timed(signal) });

/** The public page context: page client, private records and the shared signer's device. */
export async function pageContext(options: { signal?: AbortSignal } = {}) {
  return (await workspace(options)).pageContext(REVIEW_SLUG, options);
}

/** The only mutable record: a private event-export checkpoint, replaced atomically after each acknowledged step. */
export async function replacePrivate<T>(context: Pick<ReviewPageContext, 'privatePath'>, name: string, value: T): Promise<T> {
  const path = context.privatePath(name);
  const temporary = context.privatePath(`${name}.${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  await rename(temporary, path);
  return value;
}
