// What a page's helpers store without naming a visibility is as open as the page: on a public page anyone
// who opens it reads an attachment, on a private one only members do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import { serveLogApplication } from '@chronolog/peer-session/log-service';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';
import { connectPageOwner } from '../../session/native.mjs';
import { createChatFeed } from '../../session/chat-feed.mjs';
import { mountAssetTree, publishAssetTree } from '../../docs/tutorial/shared/helpers/hub-tools.mjs';
import { getMediaBytes, putMedia } from '../../docs/tutorial/shared/helpers/lazy-media.mjs';

const imports = { 'app/list': 'export default { init: () => [], reduce(s, tx) { return { ok: true, state: [...s, tx.payload] }; }, query(s) { return s; } };' };
const topic = { module: 'app/list', initialState: [] };
const bytes = (/** @type {string} */ text) => new TextEncoder().encode(text);
const text = (/** @type {Uint8Array | null} */ value) => new TextDecoder().decode(value ?? undefined);

/** @param {import('node:test').TestContext} t @param {{ privateLog: boolean, groups?: Record<string, unknown> }} options */
async function twoPeople(t, { privateLog, groups }) {
  const host = pageLogHost();
  t.after(() => host.close());
  const page = { privateLog, imports, topics: { notes: topic, ...(groups ? { board: topic } : {}) }, groups };
  const owner = await host.open(page);
  const other = await host.open({ account: 'acct:bob', ...page });
  await host.syncAll();
  return { host, owner, other };
}

test('attachments on a public page are public, also when the page has a key group, and through a tab\'s port', { timeout: 120_000 }, async t => {
  for (const groups of [undefined, { staff: { topics: ['board'], members: ['owner'] } }]) {
    const { host, owner, other } = await twoPeople(t, { privateLog: false, groups });
    const { port1, port2 } = new MessageChannel();
    const asPort = (/** @type {object} */ port) => /** @type {import('@chronolog/peer-session/log-service').LogOwnerPort} */ (port);
    const stop = serveLogApplication(owner.app, asPort(port1), { access: 'admin' });
    const tab = await connectPageOwner(asPort(port2), { applicationId: 'content-visibility' });
    t.after(() => { tab.close(); stop(); port1.close(); port2.close(); });
    const reader = pageClient(other);
    for (const session of [pageClient(owner), tab]) {
      const media = await putMedia(session, bytes('photo'));
      const { ref } = await createChatFeed(session).putAttachment(bytes('chat file'));
      const tree = await publishAssetTree(session, { 'index.html': '<h1>Hi</h1>' });
      await host.syncAll();
      assert.equal(media.visibility, 'public');
      assert.equal(text(await getMediaBytes(reader, media)), 'photo');
      assert.equal(text(await reader.content.get(ref)), 'chat file');
      const mounted = await mountAssetTree(reader, tree.manifestRef, { preferServiceWorker: false });
      assert.equal(await mounted.readText('index.html'), '<h1>Hi</h1>');
      await mounted.unmount();
    }
  }
});

test('a private page\'s attachments stay private, and a named group or visibility is kept on a public one', { timeout: 120_000 }, async t => {
  const secret = await twoPeople(t, { privateLog: true });
  const media = await putMedia(pageClient(secret.owner), bytes('photo'));
  assert.equal(media.visibility, 'private');
  assert.equal('visibility' in media.ref, false, 'a sealed reference');
  const open = await twoPeople(t, { privateLog: false, groups: { staff: { topics: ['board'], members: ['owner'] } } });
  const staff = open.owner.app.groupOfTopic('board') ?? undefined;
  const sealed = await putMedia(pageClient(open.owner), bytes('staff only'), { group: staff });
  assert.equal(sealed.visibility, 'private');
  assert.equal(text(await getMediaBytes(pageClient(open.owner), sealed)), 'staff only');
  await assert.rejects(getMediaBytes(pageClient(open.other), sealed), /CONTENT_KEY_MISSING/u);
  assert.equal((await putMedia(pageClient(secret.owner), bytes('cover'), { visibility: 'public' })).visibility, 'public');
});
