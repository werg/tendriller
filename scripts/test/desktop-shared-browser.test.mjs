// The Shared Browser window is saved across reloads and has its own icon.
import assert from 'node:assert/strict';
import test from 'node:test';

const template = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);

test('a Shared Browser window survives a reload as a tool', async () => {
  const { serializePrivateWindows } = await import(new URL('private-windows.mjs', template).href);
  const saved = serializePrivateWindows([{ id: 'local-browser', kind: 'shared-browser', title: 'Shared Browser', isLocal: true }], 'local-browser');
  assert.equal(saved.windows.length, 1);
  const { iconKey } = await import(new URL('desktop-icons.mjs', template).href);
  assert.equal(iconKey({ kind: 'shared-browser' }), 'browser');
});
