// An in-memory sync-v3 host endpoint (`PeersClient.syncEndpoint`) for participation tests.
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';

export function memorySyncEndpoint({ meta = () => ({}), baseUrl = 'https://host.test/_tendril' } = {}) {
  const scopes = { control: new Map(), mailbox: new Map() };
  const requests = [];
  const handler = createHttpSyncHandler({
    basePath: new URL(baseUrl).pathname,
    store: {
      async listIds(scope) { return [...scopes[scope].keys()]; },
      async getFacts(scope, ids) { return ids.filter(id => scopes[scope].has(id)).map(id => ({ id, bytes: scopes[scope].get(id) })); },
      async putFacts(scope, items) { for (const item of items) scopes[scope].set(item.id, item.bytes); return { accepted: items.length, meta: meta() }; },
      async getMeta() { return meta(); },
    },
  });
  return {
    scopes,
    requests,
    endpoint: Object.freeze({ baseUrl, fetch: (url, init) => { requests.push(String(url)); return handler(new Request(url, init)); } }),
  };
}
