/// <reference path="../../../server/src/wasm.d.ts" />
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session';
import { IndexedDbBytesStore, createBuiltinRuntime, fetchWasmModule, machineProvider, sqliteProvider } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import quickjsWasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { serveBrowserOwner } from '../../../session/worker.ts';
import { deviceLogIdentity, openLogPage } from '../../../session/log-page.ts';
import { pageOwnerExtensions } from '../../../session/log-admission.ts';
import { RETAINED_FEED_IMPORTS } from '../../../docs/tutorial/shared/helpers/retained-feed.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

function wasmLoader(url: string): () => Promise<WebAssembly.Module> {
  let compiled: Promise<WebAssembly.Module> | undefined;
  return () => (compiled ??= fetch(new URL(url, import.meta.url)).then(response => {
    if (!response.ok) throw Error('Fixture WASM fetch failed: ' + response.status);
    return response.arrayBuffer();
  }).then(bytes => WebAssembly.compile(bytes)));
}
const loadQuickJsWasm = wasmLoader(quickjsWasmUrl as unknown as string);
// SQLite-CAS loads when a program first needs it, as a page Worker loads it
const builtins = createBuiltinRuntime({
  providers: [sqliteProvider({ load: context => fetchWasmModule(new URL(fake(sqliteWasmUrl), import.meta.url), context) }), machineProvider()],
});

const profileId = new URL(import.meta.url).searchParams.get('profile') || 'browser-owner-test';
const MSG_REDUCER = `
import {appendEvents,readFeed} from 'tendriller/retained-feed';
export default {
  reduce(state, tx, ctx) {
    if(tx.payload?.command !== 'say' || typeof tx.payload.arguments !== 'string' || !tx.payload.arguments || tx.payload.arguments.length>128) return {ok:false,code:'message_input'};
    return appendEvents(state,tx,ctx,[{topic:'message',payload:{text:tx.payload.arguments}}]);
  },
  query(state,request) {
    if(request?.query !== 'messages') throw Error('message_query');
    return readFeed(state);
  }
};
`;

const definition = defineApplication({
  id: 'owner-fixture',
  version: '1',
  commands: {
    say: defineCommand({
      description: 'Retain test message',
      input: { type: 'string', minLength: 1, maxLength: 128 },
      topic: 'messages', command: 'say',
    }),
  },
  queries: {
    messages: defineQuery({
      description: 'Coherent test messages',
      input: { type: 'null' },
      topic: 'messages', query: 'messages',
    }),
  },
});

// The page log this profile opened, kept beside its device state: the fixture host has no page record
const LOG_ID_KEY = 'fixture/log-id';
const IMPORTS = { ...RETAINED_FEED_IMPORTS, 'app/messages': MSG_REDUCER };
const TOPICS = { messages: { module: 'app/messages' } };

serveBrowserOwner({
  async load() {
    // Exercise first-message delivery while configuration performs real async work.
    await new Promise(resolve => setTimeout(resolve, 30));
    const openStore = () => IndexedDbBytesStore.open(profileId);
    return {
      profileId,
      async createIdentity() {
        const store = await openStore();
        try { return (await deviceLogIdentity(store)).publicKeyHex; } finally { store.close?.(); }
      },
      async openSession({ signal }) {
        const store = await openStore();
        try {
          const sandbox = new QuickJsSandbox({ wasmModule: await loadQuickJsWasm(), builtins });
          const kept = await store.get(LOG_ID_KEY);
          const serviceKeys = await (await fetch(new URL('/fixture/notary', self.location.href), { signal })).json() as { issuerPublicKeyHex: string; anchorKeyHex: string };
          const opened = await openLogPage({
            base: new URL('/', self.location.href).href,
            store, imports: IMPORTS, topics: TOPICS, sandbox, builtins, signal, definition,
            // The page's owner device; the first open creates its log
            pageInfo: async () => ({ role: 'owner', logId: kept ? new TextDecoder().decode(kept) : null, accountId: null, issuerPublicKeyHex: serviceKeys.issuerPublicKeyHex, anchorKeyHex: serviceKeys.anchorKeyHex }),
            stateDefinition: async () => {},
            // No signals: the fixture origin serves no signal socket, so the page syncs facts only
            signals: false,
          });
          if (!kept) await store.put(LOG_ID_KEY, new TextEncoder().encode(opened.app.logId));
          return {
            session: opened.app,
            extensions: pageOwnerExtensions(opened.app, { definition, onJoined: opened.bindTopics }),
            onWake() { void opened.app.sync().catch(() => {}); },
            async close() { store.close?.(); },
          };
        } catch (error) {
          store.close?.();
          throw error;
        }
      },
    };
  },
});
