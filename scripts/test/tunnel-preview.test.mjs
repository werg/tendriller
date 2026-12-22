import test from 'node:test';
import assert from 'node:assert/strict';
import { miniDocument, withDocument } from './helpers/mini-dom.mjs';
import { register } from 'node:module';

// Resolve `@tendriller/core/tunnel` to its source, which no package in this repository links
const tunnelSource = new URL('../../session/tunnel.mjs', import.meta.url).href;
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(specifier, context, next) {
  return next(specifier === '@tendriller/core/tunnel' ? ${JSON.stringify(tunnelSource)} : specifier, context);
}`)}`);
const { mountTunnelPreview } = await import('../../docs/tutorial/shared/helpers/tunnel.mjs');

test('a tunnel that goes away reads offline, and reconnects when it is back', async () => {
  const doc = miniDocument();
  const saved = globalThis.window;
  Object.assign(globalThis, { window: new EventTarget() });
  const session = { signals: { send: async () => {}, subscribe: async function* () {} } };
  const tunnel = { tunnelId: 'app', port: 5173 };
  try {
    await withDocument(doc, async () => {
      const host = doc.createElement('div');
      const preview = mountTunnelPreview(/** @type {HTMLElement} the mini DOM's element */ (/** @type {object} */ (host)), session, { tunnels: [tunnel], mode: 'direct' });
      const pill = () => host.querySelector('.tp-pill').textContent;
      const stage = () => host.querySelector('.tp-frame-wrap').hidden;
      assert.equal(stage(), false);
      preview.update({ tunnels: [] });
      assert.equal(pill(), 'Offline');
      assert.equal(stage(), true);
      preview.update({ tunnels: [tunnel] });
      assert.equal(stage(), false, 'the same tunnel reconnects');
      await new Promise(r => setImmediate(r));
      assert.notEqual(pill(), 'Error', 'a closed connection\'s refused request is not the new one\'s error');
      preview.update({ tunnels: [] });
      await new Promise(r => setImmediate(r));
      assert.equal(pill(), 'Offline');
      preview.unmount();
      await new Promise(r => setTimeout(r, 20));
    });
  } finally { globalThis.window = saved; }
});
