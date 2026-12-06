import {
  createApplicationSession, createLogGenesis, decodeRecord, defineApplication,
  defineCommand, defineQuery, encodeRecord,
} from '@chronolog/peer-session';
import { openBrowserDevice } from '@chronolog/peer-session/worker';
import quickjsWasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import { serveBrowserOwner } from '../../../session/worker.mjs';
import { RETAINED_FEED_IMPORTS } from '../../../docs/tutorial/shared/helpers/retained-feed.mjs';

function wasmLoader(url) {
  let compiled;
  return () => (compiled ??= fetch(new URL(url, import.meta.url)).then(response => {
    if (!response.ok) throw Error('Fixture WASM fetch failed: ' + response.status);
    return response.arrayBuffer();
  }).then(bytes => WebAssembly.compile(bytes)));
}
const loadQuickJsWasm = wasmLoader(quickjsWasmUrl);
const loadSqliteWasm = wasmLoader(sqliteWasmUrl);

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

serveBrowserOwner({
  async load() {
    // Exercise first-message delivery while configuration performs real async work.
    await new Promise(resolve => setTimeout(resolve, 30));
    return {
      profileId,
      async createIdentity() {
        const device = await openBrowserDevice({ name: profileId, create: true });
        try { return device.identity.publicKey; }
        finally { await device.close(); }
      },
      async openSession() {
        const device = await openBrowserDevice({ name: profileId, create: true });
        let session;
        try {
          let genesisBytes = await device.store.get('test/genesis-v3');
          let casRaw = await device.store.get('test/cas-v3');
          let key = await device.store.get('test/epoch-v3');
          let casNodes = [];
          if (!genesisBytes) {
            const created = await createLogGenesis({
              creator: {
                publicKey: device.identity.publicKey,
                wrapKey: device.wrapKey?.publicKey,
                reader: true,
                writer: true,
                administrator: true,
                publisher: true,
              },
              imports: { ...RETAINED_FEED_IMPORTS, 'app/messages': MSG_REDUCER },
              topics: { messages: { module: 'app/messages' } },
            });
            genesisBytes = created.genesisBytes;
            casNodes = created.casNodes;
            key = created.epoch0Key;
            await device.store.put('test/genesis-v3', genesisBytes);
            await device.store.put('test/cas-v3', encodeRecord(casNodes));
            await device.store.put('test/epoch-v3', key);
          } else if (casRaw) {
            casNodes = decodeRecord(casRaw);
          }
          if (!(key instanceof Uint8Array) || key.length !== 32) throw Error('RETAINED_FIXTURE_EPOCH_KEY_MISSING');
          session = await createApplicationSession({
            device,
            applicationId: '91'.repeat(32),
            definition,
            genesis: genesisBytes,
            casNodes,
            epochKeys: new Map([[0, key]]),
            wasmModule: await loadQuickJsWasm(),
            sqliteWasmLoader: loadSqliteWasm,
          });
          return { session };
        } catch (error) {
          if (session) await session.close(); else await device.close();
          throw error;
        }
      },
    };
  },
});
