// Public-package fixtures: real Chronolog genesis, operation set, QuickJS-NG materializer, and owner.
// In-memory bytes qualify local protocol boundaries, not disk/native/Internet persistence.
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RETAINED_FEED_IMPORTS } from '../../docs/tutorial/shared/helpers/retained-feed.mjs';
const packageRoot = process.env.CHRONOLOG_SESSION_PACKAGE;
export const peerModule = suffix => packageRoot
  ? pathToFileURL(join(resolve(packageRoot), suffix ? suffix + '.mjs' : 'index.mjs')).href
  : import.meta.resolve('@chronolog/peer-session' + (suffix ? '/' + suffix : ''));
export const p = await import(peerModule(''));
export const worker = await import(peerModule('worker'));
export const browser = await import(peerModule('browser'));

const { MemoryBytesStore } = await import(peerModule('kernel'));
export const memoryStore = () => new MemoryBytesStore();

export const EVENT_EMITTER_REDUCER = `
import { appendEvents, collectEvents, readFeed } from 'tendriller/retained-feed';
export default {
  reduce(state, tx, ctx) {
    const {command, arguments: input} = tx.payload ?? {};
    let event;
    if(command === 'add' && typeof input === 'string') event = {topic:'note',payload:{text:input}};
    else if(command === 'request' && input && typeof input === 'object') event = {topic:'request',payload:input};
    else if(command === 'append' && typeof input?.eventTopic === 'string') event = {topic:input.eventTopic,payload:input.payload};
    else return {ok:false,code:'fixture_command'};
    return appendEvents(state,tx,ctx,[event]);
  },
  query(state, request) {
    const name=request?.query;
    if(name === 'types') return {integer:'9223372036854775807',bytes:[0,127,255]};
    if(name === 'feed') return readFeed(state,request.arguments);
    if(name === 'notes' || name === 'allNotes') return collectEvents(state,['note']).slice(0,name === 'allNotes'?128:100).map(event=>event.payload);
    if(name === 'requests') return collectEvents(state,['request']).map(event=>event.payload);
    throw Error('fixture_query');
  },
};
`;

export async function genesisForDevices(devices, { imports = {}, topics = {}, privateLog = true, authorityPolicy = false } = {}) {
  const creator = {
    publicKey: devices[0].identity.publicKey,
    wrapKey: devices[0].wrapKey?.publicKey,
    reader: true,
    writer: true,
    administrator: true,
    publisher: true,
  };
  const members = devices.slice(1).map(d => ({
    publicKey: d.identity.publicKey,
    wrapKey: d.wrapKey?.publicKey,
    reader: true,
    writer: true,
    administrator: false,
    publisher: false,
  }));
  const created = await p.createLogGenesis({
    creator,
    members,
    privateLog,
    ...(authorityPolicy ? {authority:{format:'chronolog-authority/v1',controllers:[creator.publicKey],threshold:1}} : {}),
    imports: { ...RETAINED_FEED_IMPORTS, 'app/events': EVENT_EMITTER_REDUCER, ...imports },
    topics: { events: { module: 'app/events' }, ...topics },
  });
  return {
    logId: created.logId,
    genesis: created.genesis,
    genesisBytes: created.genesisBytes,
    casNodes: created.casNodes,
    key: created.epoch0Key,
  };
}

export async function createPhysicalSession({ definition, close, imports = {}, topics = {}, authorityPolicy = false } = {}) {
  const device = await p.openApplicationDevice({ store: memoryStore(), create: true, ...(close ? { close } : {}) });
  try {
    const { genesisBytes, casNodes, key } = await genesisForDevices([device], { imports, topics, authorityPolicy });
    return await p.createApplicationSession({
      device,
      definition: definition ?? p.defineApplication({ id: 'physical-owner', version: '1', commands: {}, queries: {} }),
      genesis: genesisBytes,
      casNodes,
      epochKeys: new Map([[0, key]]),
    });
  } catch (error) { await device.close(); throw error; }
}
