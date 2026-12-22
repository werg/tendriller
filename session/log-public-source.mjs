// A public page's Git source, read without signing in (`git clone tendril::https://<page>/`, a
// Tendril-page upstream). The page's log id comes from the page (`/_tendril/log/page`, which anyone
// may ask); the reader is `openPublicLog`'s: it verifies everything it is served and starts from the
// page's newest checkpoint. The session it returns is what `createSourceRepo` (contract/source.mjs)
// reads through: the log's content, its topics, and the read-only `source.*` / `branches.*` owner
// extensions. Writes are refused: pushing needs a page of the workspace.
import { openPublicLog } from './log-public-reader.mjs';
import { sourceExtensions } from './log-source.mjs';
import { branchExtensions } from './publication.mjs';

const refused = (code, message) => Object.assign(new Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;

/**
 * Open the public page at `pageUrl` for reading its source. Options: `fetch` (credentials are
 * always omitted), `store`, `sandbox`, `builtins`, `checkpoints` (as for `openPublicLog`).
 * Returns `{ logId, app, session, close() }`; `session` is a read-only source session.
 */
export async function openPublicSource(pageUrl, /** @type {{ fetch?: typeof fetch, logId?: string, [key: string]: any }} */ { fetch: doFetch = globalThis.fetch, logId: pinnedLogId, ...options } = {}) {
  let logId = pinnedLogId;
  if (logId === undefined) {
    const res = await doFetch(new URL('_tendril/log/page', pageUrl).href, {
      headers: { accept: 'application/json' }, credentials: 'omit', cache: 'no-store',
    });
    if (!res.ok) throw refused('PUBLIC_SOURCE_UNAVAILABLE', `${pageUrl} did not answer for its page log (${res.status}).`);
    ({ logId } = await res.json());
    if (!HEX64.test(logId ?? '')) throw refused('PUBLIC_SOURCE_NO_LOG', `${pageUrl} has no page log yet.`);
  }
  const reader = await openPublicLog(pageUrl, logId, { fetch: doFetch, ...options });
  const { app } = reader;
  const methods = { ...sourceExtensions(app).methods, ...branchExtensions(app).methods };
  const readable = new Set(['source.meta', 'branches.list', 'branches.history']);
  const session = {
    content: {
      get: (target, getOptions) => app.content.get(target, getOptions),
      put: async () => { throw refused('PUBLIC_SOURCE_READ_ONLY', 'A page read without signing in takes no writes: push from a page of your workspace.'); },
    },
    query: (topic, input) => app.query(topic, input),
    extensions: {
      call: async (name, args = []) => {
        if (!readable.has(name)) throw refused('PUBLIC_SOURCE_READ_ONLY', `${name} needs a page of your workspace; this page is read without signing in.`);
        return methods[name](...args);
      },
    },
  };
  return { logId, app, session, sync: () => reader.sync(), close: () => reader.close() };
}
