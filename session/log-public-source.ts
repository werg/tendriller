// A public page's Git source, read without signing in (`git clone tendril::https://<page>/`, a
// Tendril-page upstream). The page's log id comes from the page (`/_tendril/log/page`, which anyone
// may ask); the reader is `openPublicLog`'s: it verifies everything it is served and starts from the
// page's newest checkpoint. The session it returns is what `createSourceRepo` (contract/source.ts)
// reads through: the log's content, its topics, and the read-only `source.*` / `branches.*` owner
// extensions. Writes are refused: pushing needs a page of the workspace.
import type { LogApplicationSession } from './log-primitives.ts';
import { openPublicLog, type PublicLogOptions } from './log-public-reader.ts';
import { sourceExtensions } from './log-source.ts';
import { branchExtensions } from './publication.ts';

export type { LogApplicationSession };

/**
 * The read-only session `createSourceRepo` reads a public page's source through.
 */
export interface PublicSourceSession {
  readonly content: {
    get: LogApplicationSession['content']['get'];
    put(...args: unknown[]): Promise<never>;
  };
  readonly query: LogApplicationSession['query'];
  readonly extensions: {
    call(name: string, args?: readonly unknown[]): Promise<unknown>;
  };
}

export interface PublicSource {
  readonly logId: string;
  readonly app: LogApplicationSession;
  readonly session: PublicSourceSession;
  sync(): Promise<void>;
  close(): Promise<void>;
}

const refused = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;

/**
 * Open the public page at `pageUrl` for reading its source. Options: `fetch` (credentials are
 * always omitted), `store`, `sandbox`, `builtins`, `checkpoints` (as for `openPublicLog`).
 * Returns `{ logId, app, session, close() }`; `session` is a read-only source session.
 * `logId`: skip page discovery and open this exact log through the supplied page's log route.
 */
export async function openPublicSource(
  pageUrl: string | URL,
  { fetch: doFetch = globalThis.fetch, logId: pinnedLogId, ...options }: PublicLogOptions & { readonly logId?: string } = {},
): Promise<PublicSource> {
  let logId = pinnedLogId;
  if (logId === undefined) {
    const res = await doFetch(new URL('_tendril/log/page', pageUrl).href, {
      headers: { accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!res.ok) {
      throw refused('PUBLIC_SOURCE_UNAVAILABLE', `${String(pageUrl)} did not answer for its page log (${res.status}).`);
    }
    const body = (await res.json()) as { logId?: string };
    logId = body.logId;
    if (!HEX64.test(logId ?? '')) {
      throw refused('PUBLIC_SOURCE_NO_LOG', `${String(pageUrl)} has no page log yet.`);
    }
  }
  const reader = await openPublicLog(pageUrl, logId ?? '', { fetch: doFetch, ...options });
  const { app } = reader;
  const methods = {
    ...sourceExtensions(app).methods,
    ...branchExtensions(app).methods,
  } as Record<string, (...args: never[]) => unknown>;
  const readable = new Set(['source.meta', 'source.tree', 'branches.list', 'branches.history']);
  const session: PublicSourceSession = {
    content: {
      get: (target, getOptions) => app.content.get(target, getOptions),
      put: async () => {
        throw refused('PUBLIC_SOURCE_READ_ONLY', 'A page read without signing in takes no writes: push from a page of your workspace.');
      },
    },
    query: (topic, input) => app.query(topic, input),
    extensions: {
      call: async (name, args = []) => {
        if (!readable.has(name)) {
          throw refused('PUBLIC_SOURCE_READ_ONLY', `${name} needs a page of your workspace; this page is read without signing in.`);
        }
        const method = methods[name];
        if (!method) throw refused('PUBLIC_SOURCE_READ_ONLY', `${name} is not available on this public source session.`);
        return method(...(args as never[]));
      },
    },
  };
  return { logId: reader.logId, app, session, sync: () => reader.sync(), close: () => reader.close() };
}
