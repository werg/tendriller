import test from 'node:test';
import assert from 'node:assert/strict';
import { attachAttachments } from '../../session/attachments.mjs';
import { keyringWorld, until } from './helpers/keyring-world.mjs';

test('private content saves offline and the next owner resumes its signed upload', { timeout: 90000 }, async () => {
  const w = await keyringWorld();
  const first = new AbortController(), second = new AbortController();
  const id = 'a'.repeat(64), portable = 'b'.repeat(64);
  try {
    const { session } = await w.participant();
    let online = false, uploaded = false, posts = 0;
    const endpoint = { baseUrl: 'https://test.invalid/_tendril', async fetch(url, init) {
      if (!online) throw Error('offline');
      assert.equal(new URL(url).searchParams.get('attachment'), id);
      if (init.method === 'POST') { posts++; uploaded = true; return new Response(null, { status: 201 }); }
      return new Response(null, { status: uploaded ? 200 : 404 });
    } };
    const configure = lifetime => attachAttachments(session, { endpoint, sync: async () => {}, signal: lifetime.signal });
    let actions = configure(first);
    const bytes = new Uint8Array(90000);
    const ref = await session.content.put(bytes, { visibility: 'private', attachmentId: id });
    assert.equal(session.topic('$retention')[id].root, ref.id);
    assert.equal(await actions['attachments.status'](id), 'saved-locally');
    await session.content.put(bytes, { visibility: 'private', durability: 'peer-only', attachmentId: portable });
    assert.equal(session.topic('$retention')[portable], undefined);
    first.abort();
    online = true;
    actions = configure(second);
    await until(async () => await actions['attachments.status'](id) === 'available', 'host acknowledged the ciphertext');
    assert.equal(posts, 1);
    await actions['attachments.release'](id);
    assert.equal(await actions['attachments.status'](id), 'unretained');
  } finally { first.abort(); second.abort(); await w.close(); }
});

test('a storage quota failure keeps the attachment local and offers an explicit retry', { timeout: 90000 }, async () => {
  const w = await keyringWorld(), lifetime = new AbortController();
  try {
    const {session} = await w.participant();
    const id = 'c'.repeat(64);
    let full = true, uploaded = false;
    const endpoint = {baseUrl:'https://test.invalid/_tendril', async fetch(_url, init) {
      if (init.method === 'POST') {
        if (full) return new Response(null,{status:413});
        uploaded = true;
        return new Response(null,{status:201});
      }
      return new Response(null,{status:uploaded ? 200 : 404});
    }};
    const actions = attachAttachments(session,{endpoint,sync:async()=>{},signal:lifetime.signal});
    const ref = await session.content.put(new Uint8Array(32),{visibility:'private',attachmentId:id});
    await until(async()=>await actions['attachments.status'](id)==='storage-full','quota failure is visible');
    assert.ok(await session.content.get(ref),'the local copy remains readable');
    full = false;
    actions['attachments.retry'](id);
    await until(async()=>await actions['attachments.status'](id)==='available','explicit retry uploads the saved copy');
  } finally { lifetime.abort(); await w.close(); }
});
