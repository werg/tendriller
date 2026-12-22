// Writes on a private page that bring content in: each is accepted (the sealed fact declares the
// content it brings, Chronolog's `content`), readers read it back, and the host holds ciphertext
// only, no plaintext, path or identity node of it.
import { join } from 'node:path';
import { recoveryKey } from '../recovery-key.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { signMLDSA65Sync } from '@chronolog/peer-session/signing';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import { connectPageOwner } from '../../session/native.mjs';
import { sourceExtensions } from '../../session/log-source.mjs';
import { PAGE_SOURCE_TOPIC } from '../../session/log-page.mjs';
import { createSourceRepo } from '../../contract/source.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

/** The log service's store, keeping its keys so a test can read everything the host holds. */
class RecordingStore extends MemoryBytesStore {
  seen = new Set();
  async put(key, bytes) { this.seen.add(key); return super.put(key, bytes); }
  async conditionalBatch(condition, changes, options) {
    const ok = await super.conditionalBatch(condition, changes, options);
    if (ok) for (const change of changes) if (change.value) this.seen.add(change.key);
    return ok;
  }
  /** Whether any key or value the host holds contains `text`. */
  async holds(text) {
    const needle = new TextEncoder().encode(text);
    for (const key of this.seen) {
      if (String(key).includes(text)) return true;
      const value = await this.get(key);
      if (!value) continue;
      outer: for (let i = 0; i + needle.length <= value.length; i++) {
        for (let j = 0; j < needle.length; j++) if (value[i + j] !== needle[j]) continue outer;
        return true;
      }
    }
    return false;
  }
}

async function privatePage(t) {
  const store = new RecordingStore();
  const host = new LogService({ identity: createLogIdentity(), store });
  const owner = createLogIdentity();
  const group = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'app', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes', PAGE_SOURCE_TOPIC] }] });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = new MessageChannel();
  // Chronolog's port type and the DOM's differ only in the listener's event type
  const asPort = (/** @type {object} */ port) => /** @type {import('@chronolog/peer-session/log-service').LogOwnerPort} */ (port);
  const source = sourceExtensions(app);
  const stop = serveLogApplication(app, asPort(port1), { access: 'admin', extensions: source });
  const session = await connectPageOwner(asPort(port2), { applicationId: 'private-content' });
  t.after(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  return { app, session, store };
}

test('a private page\'s source push is accepted and read back, and the host holds none of its files, paths or tree in clear', { timeout: 120_000 }, async t => {
  const { app, session, store } = await privatePage(t);
  const repo = createSourceRepo(session);
  assert.equal(/** @type {{ privateLog: boolean }} */ (await session.extensions.call('source.meta')).privateLog, true);
  const files = { 'PRIVATE_PATH_MARKER.md': 'PRIVATE_SOURCE_MARKER first', 'src/app.mjs': 'export const secret = "PRIVATE_SOURCE_MARKER";' };
  const first = await repo.commit({ files, message: 'PRIVATE_MESSAGE_MARKER' });
  assert.equal(first.outcome, 'updated', JSON.stringify(first));
  const second = await repo.commit({ patch: { 'PRIVATE_PATH_MARKER.md': 'PRIVATE_SOURCE_MARKER second' }, message: 'second' });
  assert.equal(second.outcome, 'updated', JSON.stringify(second));
  await app.sync();
  const read = await repo.read('main', 'PRIVATE_PATH_MARKER.md');
  assert.equal(new TextDecoder().decode(read.bytes), 'PRIVATE_SOURCE_MARKER second');
  assert.deepEqual((await repo.tree('main')).files.map(f => f.path).sort(), ['PRIVATE_PATH_MARKER.md', 'src/app.mjs']);
  for (const plain of ['PRIVATE_SOURCE_MARKER', 'PRIVATE_PATH_MARKER', 'PRIVATE_MESSAGE_MARKER', first.treeHash.replace(/^cas:sha256-/u, '')]) {
    assert.equal(await store.holds(plain), false, plain);
  }
});

test('an attachment on a private page is the group\'s content: the write naming it is accepted and reads back, with no plaintext on the host; a public reference in a private write is refused by name', { timeout: 120_000 }, async t => {
  const { app, store } = await privatePage(t);
  const { contentImports } = await import('../../session/log-page.mjs');
  const imports = await contentImports(app.cas, { 'app/notes': 'export default { reduce(s, tx) { return { ok: true, state: [...(Array.isArray(s) ? s : []), tx.payload] }; }, query(s) { return s; } };' });
  assert.equal((await app.session.bindTopic({ domain: 'app', topic: 'notes', module: imports['app/notes'], exportName: 'default', imports, initialState: [] })).ok, true);
  const bytes = new TextEncoder().encode('PRIVATE_ATTACHMENT_MARKER');
  // What chat attachments store on a private page (session/chat-feed.mjs putAttachment)
  const ref = await app.content.put(bytes, { visibility: 'private', deduplicate: true, mediaType: 'text/plain' });
  const op = await app.write('notes', 'add', { text: 'see attached', attachment: ref });
  // Applied on this device: the page never waits for finality
  assert.equal((await op.materialized()).outcome, 'accepted');
  const [note] = /** @type {{ title: string, body?: string, attachment: string }[]} what the notes reducer holds */ (app.topic('notes'));
  assert.equal(new TextDecoder().decode(await app.content.get(note.attachment)), 'PRIVATE_ATTACHMENT_MARKER');
  // The host holds the sealed write and its content, never their plaintext
  await app.sync();
  assert.equal(await store.holds('PRIVATE_ATTACHMENT_MARKER'), false);
  // Public content named in a sealed write is not declared (it could be plaintext): the program's read refuses it
  const pub = await app.content.put(new TextEncoder().encode('PUBLIC_BYTES'), { visibility: 'public', mediaType: 'text/plain' });
  const refused = await (await app.write('notes', 'add', { text: 'public ref', attachment: pub })).materialized();
  assert.equal(refused.outcome, 'rejected');
  assert.match(refused.rejectionCode ?? '', /^content:undeclared/u);
});

test('private repositories bind separately and an approval cannot move another repository', async t => {
  const { session } = await privatePage(t);
  const primary = createSourceRepo(session);
  const admin = createSourceRepo(session, { topic: 'repo.admin' });
  assert.equal((await admin.init()).topic, 'repo.admin');
  assert.equal(await primary.isInitialized(), false);
  await assert.rejects(createSourceRepo(session, { topic: 'notes' }).init(), { code: 'source_topic_invalid' });
  const signer = createLogIdentity();
  const dir = tempDir(t, 'offline-');
  const offline = recoveryKey(join(dir, 'key'), true);
  await admin.protectMain({ mode: 'dual', server: signer.publicKeyHex, recovery: offline.publicKey });
  await assert.rejects(admin.sealProgram('bad'), { code: 'source_seal_refused' });
  assert.equal(await admin.sealProgram(signer.publicKeyHex), true);
  assert.equal((await primary.repositoryInfo()).sealed, false);
  await admin.commit({ ref: 'review', files: { 'README.md': 'first' }, message: 'Propose' });
  const review = await admin.mergeReview('review');
  assert.equal(review.body.topic, 'repo.admin');
  assert.equal(await admin.resolve('main'), null);
  const issued = Date.now();
  const signature = Buffer.from(signMLDSA65Sync(signer.signingSeed, new TextEncoder().encode(review.message + ':' + issued))).toString('hex');
  await assert.rejects(primary.mergeMain(review, { issued, signature }), { code: 'source_review_invalid' });
  await admin.mergeMain(review, { issued, signature });
  assert.equal(await admin.resolve('main'), review.head);
  const next = { server: createLogIdentity().publicKeyHex, recovery: createLogIdentity().publicKeyHex };
  const request = await admin.recoveryReview(next);
  assert.throws(() => offline.authorize(request, 'wrong'), /confirm/);
  const proof = { ...next, signature: offline.authorize(request, request.message) };
  await admin.recoverMain(proof);
  assert.equal((await admin.mainApproval()).server, next.server);
  assert.equal((await admin.repositoryInfo()).sealed, true);
  assert.equal(await admin.resolve('main'), review.head);
  await assert.rejects(admin.recoverMain(proof), { code: 'source:invalid_recovery' });
  assert.equal(await primary.resolve('main'), null);
});
