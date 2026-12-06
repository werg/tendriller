import { p, worker, peerModule } from './physical-fixture.mjs';
import { prepareCollaborationCommand } from '../protocol.mjs';
export { p, worker, browser, peerModule, genesisForDevices } from './physical-fixture.mjs';
export const native = await import(peerModule('native'));

export const definition = p.defineApplication({
  id: 'native-owner-check',
  version: '2',
  commands: {
    add: p.defineCommand({
      description: 'Add one attributed observation',
      input: { type: 'string' },
      topic: 'events', command: 'add',
    }),
    'collab.request': p.defineCommand({
      description: 'Retain the collaboration client intent for attachment qualification',
      input: {
        type: 'object',
        properties: {
          ...Object.fromEntries(['interactionId', 'kind', 'title', 'input', 'target', 'context', 'source', 'responsePolicy'].map(key => [key, { type: 'string' }])),
          slots: {
            type: 'array',
            items: {
              type: 'object',
              properties: { slotId: { type: 'string' }, eligibleSigners: { type: 'array', items: { type: 'string' } } },
              required: ['slotId', 'eligibleSigners'],
              additionalProperties: false,
            },
          },
        },
        required: ['interactionId', 'kind', 'title', 'input', 'target', 'context', 'source', 'responsePolicy', 'slots'],
        additionalProperties: false,
      },
      topic: 'events', command: 'request',
    }),
  },
  queries: {
    notes: p.defineQuery({
      description: 'Read accepted observations',
      input: { type: 'null' },
      topic: 'events', query: 'notes',
    }),
    allNotes: p.defineQuery({
      description: 'Read every accepted observation (a large reply)',
      input: { type: 'null' },
      topic: 'events', query: 'allNotes',
    }),
    types: p.defineQuery({
      description: 'Preserve exact native wire types',
      input: { type: 'null' },
      topic: 'events', query: 'types',
    }),
    requests: p.defineQuery({
      description: 'Read the exact submitted collaboration intents',
      input: { type: 'null' },
      topic: 'events', query: 'requests',
    }),
  },
});

export async function openRetainedOwner({ devicePath, genesisBytes, casNodes, key }) {
  const device = await native.openNativeDevice({ path: devicePath });
  try {
    const session = await p.createApplicationSession({
      device,
      definition,
      genesis: new Uint8Array(genesisBytes),
      casNodes: casNodes.map(n => ({ hash: n.hash, bytes: new Uint8Array(n.bytes), partition: n.partition })),
      epochKeys: new Map([[0, new Uint8Array(key)]]),
    });
    // The application interpreter emits JSON. This explicit test adapter exercises the
    // native owner's separate structured-value transport boundary after a real pinned read.
    const query = session.query.bind(session);
    session.query = async (name, ...args) => {
      const result = await query(name, ...args);
      return name === 'types' ? {...result,value:{integer:BigInt(result.value.integer),bytes:new Uint8Array(result.value.bytes)}} : result;
    };
    return worker.createApplicationOwner(session, {
      prepareCommand: (endpoint, name, input) => prepareCollaborationCommand(endpoint, name, input, session.identity.publicKey),
    });
  } catch (error) { await device.close(); throw error; }
}
