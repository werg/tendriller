import assert from 'node:assert/strict';
import test from 'node:test';
import { mountSharedRooms } from '../../docs/tutorial/templates/desktop/shared-rooms.ts';
import { miniDocument, withDocument, type MiniElement } from './helpers/mini-dom.ts';

const settled = () => new Promise<void>(done => { setTimeout(done, 0); });

test('launching again after a launch that did not finish asks for the same Shared VM', async t => {
  const doc = miniDocument();
  const make = doc.createElement;
  doc.createElement = tag => Object.assign(make(tag), tag === 'dialog' ? { open: false, showModal() {}, close() {} } : {});
  const before = { fetch: globalThis.fetch, location: (globalThis as { location?: unknown }).location };
  Object.assign(globalThis, { location: new URL('https://page.example/'), fetch: async () => new Response('{"forks":[]}') });
  t.after(() => Object.assign(globalThis, before));
  await withDocument(doc, async () => {
    const asked: { requestId: string; name: string }[] = [];
    let fail = true;
    const rooms = mountSharedRooms({
      getDirectoryUrl: () => 'https://page.example/_tendril/forks',
      createSharedFork: async request => {
        asked.push({ requestId: request.requestId, name: request.name });
        if (fail) throw Object.assign(new Error('The copy did not arrive.'), { roomUrl: 'https://room.example/' });
        return { page_url: 'https://room.example/s/key/' };
      },
    });
    rooms.open();
    const form = doc.querySelector('form') as MiniElement;
    const launch = async () => { form.dispatchEvent(new Event('submit', { cancelable: true })); await settled(); };
    await launch();
    await launch();
    fail = false;
    await launch();
    await launch();
    assert.deepEqual(asked.slice(0, 3), [asked[0], asked[0], asked[0]], 'one Shared VM until it is there');
    assert.notEqual(asked[3]?.requestId, asked[0]?.requestId, 'after that the button launches another');
  });
});
