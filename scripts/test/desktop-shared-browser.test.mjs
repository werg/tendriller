// The Shared Browser window: bound, reachable from the Apps drawer, and never quiet about a public room.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const template = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);
const read = name => readFile(new URL(name, template), 'utf8');

test('the Desktop binds the shared browser topic with its generated reducer', async () => {
  const { BROWSER_TOPIC, browserImports, browserTopics } = await import(new URL('shared-browser-domain.mjs', template).href);
  assert.equal(BROWSER_TOPIC, 'browser');
  assert.deepEqual(browserTopics, { browser: { module: 'app/browser' } });
  assert.match(browserImports['app/browser'], /host_taken/u);
  const domain = await read('domain.mjs');
  assert.match(domain, /\.\.\.browserImports/u);
  assert.match(domain, /\.\.\.browserTopics/u);
});

test('the drawer opens one Shared Browser window, which survives a reload as a tool', async () => {
  const [html, dock, page] = await Promise.all(['index.html', 'dock.mjs', 'page.mjs'].map(read));
  assert.equal(html.match(/id="open-shared-browser"/gu)?.length, 1);
  assert.match(dock, /openLocalWorkspaceApp\('local-browser', 'Shared Browser', 'shared-browser'\)/u);
  assert.match(page, /win\.kind === 'shared-browser'/u);
  // The page itself travels over the Desktop's direct links
  assert.match(page, /directLinks = attachment\.rtc/u);
  assert.match(page, /links: directLinks/u);
  // Opened or restored before the workspace is, the window waits for the session
  assert.match(page, /await Promise\.all\(\[loadSharedBrowser\(\), workspaceOpen\]\)/u);
  // Loaded when first opened, not with the page
  assert.doesNotMatch(page, /^import .*shared-browser/mu);
  const { serializePrivateWindows } = await import(new URL('private-windows.mjs', template).href);
  const saved = serializePrivateWindows([{ id: 'local-browser', kind: 'shared-browser', title: 'Shared Browser', isLocal: true }], 'local-browser');
  assert.equal(saved.windows.length, 1);
  const { iconKey } = await import(new URL('desktop-icons.mjs', template).href);
  assert.equal(iconKey({ kind: 'shared-browser' }), 'browser');
});

test('the view asks the session itself who can read the room', async () => {
  // A page session has no `genesis` and its configuration no privacy flag: guessing sealed content no one could read.
  assert.match(await read('shared-browser-view.mjs'), /\.groups\?\.visibility/u);
  assert.doesNotMatch(await read('shared-browser.mjs'), /isPublic/u);
});
