// Lazy by default: each demand guard holds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fake } from './helpers/fake.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const fakeDocument = () => ({ createElement: tag => ({ tag, children: [], dataset: {}, remove() {}, removeAttribute() {}, append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; } }) });
const peerWindow = { id: 'gui-1', kind: 'gui', appName: 'chess', title: 'Chess', owner: 'ada', points: [] };
const hidden = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };

// Each guard, and the probe that holds only while it does.
const GUARDS = [
  {
    name: 'a peer\'s window is not part of every visitor',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    probe: m => m.partOfWindow(peerWindow, { me: ['bob'] }) === false,
  },
  {
    name: 'a peer\'s new step does not load the app',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    probe: m => {
      globalThis.document = fake(fakeDocument());
      try {
        let mounts = 0;
        const view = m.mountObservedWindow(document.createElement('div'), peerWindow, { live: () => (mounts++, {}), isPart: () => false, open() {} });
        view.update(peerWindow);
        return mounts === 0;
      } finally { delete globalThis.document; }
    },
  },
  {
    name: 'a process window nobody shows is not mounted',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    probe: m => { let mounts = 0; m.mountWhenShown(() => (mounts++, {})).visibility(false); return mounts === 0; },
  },
  {
    name: 'a hidden summary reads no picture',
    file: 'docs/tutorial/shared/helpers/previews.mjs',
    probe: async m => {
      let reads = 0;
      m.showPreview({ removeAttribute() {} }, { ref: 'cas:sha256-' + '1'.repeat(64), bytes: 10, mediaType: 'image/webp' }, { read: async () => { reads++; return null; }, shown: () => false });
      await new Promise(r => setTimeout(r, 0));
      return reads === 0;
    },
  },
  {
    name: 'a summary off screen asks for no picture',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    probe: async m => {
      globalThis.document = fake({ hidden: true, addEventListener() {}, removeEventListener() {}, ...fakeDocument() });
      try {
        let reads = 0;
        const previews = { list: async () => [{ factId: 'p1', ref: 'cas:sha256-' + '1'.repeat(64), bytes: 10, mediaType: 'image/webp', authorHex: 'ada' }], read: async () => { reads++; return null; } };
        m.mountObservedWindow(document.createElement('div'), { ...peerWindow, points: [{ id: 'point-1', factId: 'p1' }] }, { live: () => ({}), isPart: () => false, open() {}, previews });
        await new Promise(r => setTimeout(r, 10));
        return reads === 0;
      } finally { delete globalThis.document; }
    },
  },
  {
    name: 'seeing a step does not run it',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    probe: m => !m.createDemand({ document: hidden, policy: () => 'never' }).view('v').set({ visible: true }).executes({ id: 'p' }),
  },
  {
    name: 'a hidden view materializes nothing',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    probe: m => { let opened = 0; m.createDemand({ document: hidden }).view('v').materialize(() => { opened++; }); return opened === 0; },
  },
  {
    name: 'a hidden view holds no lease',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    probe: m => {
      let leases = 0;
      const session = { demand: { observe: () => (leases++, { act() {}, release() { leases--; } }), verify: async () => null } };
      const view = m.createDemand({ session, document: hidden }).view('v', { target: { topic: 'wm' } });
      view.set({ visible: true });
      view.set({ visible: false });
      return leases === 0;
    },
  },
  {
    name: 'a prefetch stays within 512 KiB',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    probe: m => !m.canPrefetch({ bytes: 600 * 1024, visible: true, connection: {} }),
  },
  {
    name: 'a private release opens with at most 2 MiB of small files',
    file: 'contract/private-publication.mjs',
    probe: async m => {
      const files = [];
      const bodies = new Map();
      for (let i = 0; i < 12; i++) {
        const bytes = new Uint8Array(300 * 1024).fill(i);
        const id = await m.sha256Hex(new TextEncoder().encode(String(i)));
        bodies.set(id, bytes);
        files.push({ path: `f${i}`, size: bytes.byteLength, type: 'application/octet-stream', hash: await m.sha256Hex(bytes), content: { id } });
      }
      const app = { content: { get: async ref => bodies.get(ref.id) } };
      const opened = await m.openPrivateRelease(app, { entry: 'f0', treeRoot: await m.privateReleaseTreeRoot(files), files });
      return opened.lazy.length === 5;
    },
  },
];

test('each lazy guard holds', async () => {
  for (const { name, file, probe } of GUARDS) assert.equal(await probe(await import(pathToFileURL(join(ROOT, file)).href)), true, name);
});
