// Writes on a private page that bring content in: each is accepted (the sealed fact declares the
// content it brings, Chronolog's `content`), readers read it back, and the host holds ciphertext
// only, no plaintext, path or identity node of it.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import type { LogOwnerPort } from '@chronolog/peer-session/log-service';
import { approvedBy } from '@chronolog/peer-session/testing';
import { connectPageOwner } from '../../session/native.ts';
import { sourceExtensions } from '../../session/log-source.ts';
import { contentImports, PAGE_SOURCE_TOPIC } from '../../session/log-page.ts';
import { createSourceRepo } from '../../contract/source.ts';

/** The log service's store, keeping its keys so a test can read everything the host holds. */
class RecordingStore extends MemoryBytesStore {
  seen = new Set<string>();
  override async put(key: string, bytes: Uint8Array) {
    this.seen.add(key);
    return super.put(key, bytes);
  }
  override async conditionalBatch(
    condition: Parameters<MemoryBytesStore['conditionalBatch']>[0],
    changes: Parameters<MemoryBytesStore['conditionalBatch']>[1],
    options?: Parameters<MemoryBytesStore['conditionalBatch']>[2],
  ) {
    const ok = await super.conditionalBatch(condition, changes, options);
    if (ok) for (const change of changes) if (change.value) this.seen.add(change.key);
    return ok;
  }
  /** Whether any key or value the host holds contains `text`. */
  async holds(text: string): Promise<boolean> {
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

async function privatePage(t: TestContext, { passkey = null }: { passkey?: ReturnType<typeof createLogIdentity> | null } = {}) {
  const store = new RecordingStore();
  const host = new LogService({ identity: createLogIdentity(), store });
  const owner = createLogIdentity();
  const group = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const genesis = await createLog(host, {
    creator: owner,
    ...(passkey ? { signers: { proofs: { [passkey.id]: 'passkey' } } } : {}),
    domains: [{ domain: 'app', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes', PAGE_SOURCE_TOPIC] }],
  });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = new MessageChannel();
  // Chronolog's port type and the DOM's differ only in the listener's event type
  const asPort = (port: object): LogOwnerPort => port as LogOwnerPort;
  const source = sourceExtensions(app);
  const stop = serveLogApplication(app, asPort(port1), { access: 'admin', extensions: source });
  const session = await connectPageOwner(asPort(port2), { applicationId: 'private-content' });
  t.after(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  return { app, session, store };
}

test('a private page\'s source push is accepted and read back, and the host holds none of its files, paths or tree in clear', { timeout: 120_000 }, async t => {
  const { app, session, store } = await privatePage(t);
  const repo = createSourceRepo(session);
  assert.equal((await session.extensions.call('source.meta') as { privateLog: boolean }).privateLog, true);
  const files = { 'PRIVATE_PATH_MARKER.md': 'PRIVATE_SOURCE_MARKER first', 'src/app.mjs': 'export const secret = "PRIVATE_SOURCE_MARKER";' };
  const first = await repo.commit({ files, message: 'PRIVATE_MESSAGE_MARKER' });
  assert.equal(first.outcome, 'updated', JSON.stringify(first));
  const second = await repo.commit({ patch: { 'PRIVATE_PATH_MARKER.md': 'PRIVATE_SOURCE_MARKER second' }, message: 'second' });
  assert.equal(second.outcome, 'updated', JSON.stringify(second));
  await app.sync();
  const read = await repo.read('main', 'PRIVATE_PATH_MARKER.md');
  assert.equal(new TextDecoder().decode(read.bytes), 'PRIVATE_SOURCE_MARKER second');
  assert.deepEqual((await repo.tree('main')).files.map(f => f.path).sort(), ['PRIVATE_PATH_MARKER.md', 'src/app.mjs']);
  for (const plain of ['PRIVATE_SOURCE_MARKER', 'PRIVATE_PATH_MARKER', 'PRIVATE_MESSAGE_MARKER']) {
    assert.equal(await store.holds(plain), false, plain);
  }
});

test('an attachment on a private page is the group\'s content: the write naming it is accepted and reads back, with no plaintext on the host; a public reference in a private write is refused by name', { timeout: 120_000 }, async t => {
  const { app, store } = await privatePage(t);
  const imports = await contentImports(app.cas, { 'app/notes': 'export default { reduce(s, tx) { return { ok: true, state: [...(Array.isArray(s) ? s : []), tx.payload] }; }, query(s) { return s; } };' });
  assert.equal((await app.session.bindTopic({ domain: 'app', topic: 'notes', module: imports['app/notes'], exportName: 'default', imports, initialState: [] })).ok, true);
  const bytes = new TextEncoder().encode('PRIVATE_ATTACHMENT_MARKER');
  // What chat attachments store on a private page (session/chat-feed.ts putAttachment)
  const ref = await app.content.put(bytes, { visibility: 'private', deduplicate: true, mediaType: 'text/plain' });
  const op = await app.write('notes', 'add', { text: 'see attached', attachment: ref });
  // Applied on this device: the page never waits for finality
  assert.equal((await op.materialized()).outcome, 'accepted');
  const [note] = app.topic('notes') as { title: string; body?: string; attachment: string }[];
  const attachmentBytes = await app.content.get(note.attachment);
  assert.ok(attachmentBytes);
  assert.equal(new TextDecoder().decode(attachmentBytes), 'PRIVATE_ATTACHMENT_MARKER');
  // The host holds the sealed write and its content, never their plaintext
  await app.sync();
  assert.equal(await store.holds('PRIVATE_ATTACHMENT_MARKER'), false);
  // Public content named in a sealed write is not declared (it could be plaintext): the program's read refuses it
  const pub = await app.content.put(new TextEncoder().encode('PUBLIC_BYTES'), { visibility: 'public', mediaType: 'text/plain' });
  const refused = await (await app.write('notes', 'add', { text: 'public ref', attachment: pub })).materialized();
  assert.equal(refused.outcome, 'rejected');
  assert.match(refused.rejectionCode ?? '', /^content:undeclared/u);
});

test('private repositories bind separately and an approval guards only its named repository', async t => {
  const passkey = createLogIdentity();
  const origin = 'https://home.example';
  const { app, session } = await privatePage(t, { passkey });
  const primary = createSourceRepo(session);
  const admin = createSourceRepo(session, { topic: 'repo.admin' });
  assert.equal((await admin.init()).topic, 'repo.admin');
  assert.equal(await primary.isInitialized(), false);
  await assert.rejects(createSourceRepo(session, { topic: 'notes' }).init(), { code: 'source_topic_invalid' });

  // Chronolog 0.4 log-level approval guards repo.admin's default branch without affecting primary
  await app.setApproval({ origin, on: ['topic:repo.admin'] }, { approved: approvedBy(passkey, origin) });
  const proposed = await admin.commit({ ref: 'review', files: { 'README.md': 'first' }, message: 'Propose' });
  assert.equal(proposed.outcome, 'updated');
  assert.equal(await admin.resolve('main'), null);
  const pushMain = {
    action: 'push',
    ref: 'refs/heads/main',
    expectedOldSha: null,
    expectedRevision: null,
    newSha: proposed.commitSha,
    commits: [],
  };
  // Without passkey approval, pushing to repo.admin's default branch is refused
  const unapproved = await (await app.submit({ updates: [{ topic: 'repo.admin', command: 'push', input: pushMain }] })).materialized();
  assert.equal(unapproved.outcome, 'rejected');
  assert.equal(unapproved.rejectionCode, 'source:approval_required');
  assert.equal(await admin.resolve('main'), null);

  // With passkey approval for the matching origin, pushing to repo.admin's main succeeds
  const approvedOp = await (await app.submit({
    updates: [{ topic: 'repo.admin', command: 'push', input: pushMain }],
    approved: approvedBy(passkey, origin),
  })).materialized();
  assert.equal(approvedOp.outcome, 'accepted', approvedOp.rejectionCode ?? undefined);
  assert.equal(await admin.resolve('main'), proposed.commitSha);
  // Primary repository remains untouched and unsealed
  assert.equal(await primary.resolve('main'), null);
  assert.equal((await primary.repositoryInfo()).sealed, false);
});
