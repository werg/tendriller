import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis } from '../../session/admission.mjs';
import { createPageFork } from '../../session/branches.mjs';
import * as notes from '../../docs/tutorial/templates/notes/domain.mjs';
import * as companion from '../../docs/tutorial/templates/session/domain.mjs';
import * as calls from '../../test/fixtures/templates/call/domain.mjs';

const hostKey = 'cd'.repeat(32);
const encode = text => new TextEncoder().encode(text);
async function fixture(t, app) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
    pqWrapKey: device.pqWrapKey.publicKey, hostKey, accounts: ['owner'], privateLog: true, imports: app.imports, topics: app.topics });
  const source = await createApplicationSession({ device, definition: app.definition, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]) });
  t.after(() => source.close());
  return { source, async fork(options) {
    const prepared = await createPageFork(source, { wrapKey: device.wrapKey.publicKey, pqWrapKey: device.pqWrapKey.publicKey,
      hostKey, accounts: ['owner'], ...options });
    const childDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
      managedSigner: device.identity, managedWrapKey: device.wrapKey, managedPqWrapKey: device.pqWrapKey });
    const child = await createApplicationSession({ device: childDevice, definition: app.definition,
      genesis: prepared.genesisBytes, casNodes: prepared.casNodes, groupEpochKeys: prepared.groupEpochKeys });
    t.after(() => child.close());
    return { child, prepared };
  } };
}
async function command(session, name, input) {
  const outcome = await (await session.command(name, input)).materialized();
  assert.equal(outcome.outcome, 'accepted', outcome.rejectionCode);
}

test('notes forks copy current SQL photo references and exclude deleted-note resource history', { timeout: 60_000 }, async t => {
  const { source, fork } = await fixture(t, notes);
  const kept = await source.content.put(encode('Retained photo'), { mediaType: 'image/png' });
  const removed = await source.content.put(encode('Deleted private photo'), { mediaType: 'image/png' });
  for (const [id, reference] of [['keep', kept], ['delete', removed]]) {
    await command(source, 'addEvidence', { noteId: id, text: `${id} observation`, capturedRevision: '{}',
      source: { candidateId: id, sha256: '12'.repeat(32), reference } });
  }
  await command(source, 'deleteNote', { noteId: 'delete' });
  await command(source, 'putNote', { noteId: 'keep', text: 'Updated caption' });
  const [edited] = (await source.query('notes')).value;
  assert.equal(edited.source.reference.id, kept.id);
  assert.equal(edited.capturedRevision, '{}');
  await command(source, 'deleteNote', { noteId: edited.id });
  await command(source, 'addEvidence', { noteId: edited.id, text: edited.text, source: edited.source, capturedRevision: edited.capturedRevision });
  const { child, prepared } = await fork();
  assert.deepEqual((await child.query('notes')).value, (await source.query('notes')).value);
  assert.deepEqual(await child.content.get(kept), encode('Retained photo'));
  assert(!prepared.casNodes.some(node => node.hash === removed.id), 'deleted resource bytes are not in the copied closure');
  assert.equal(await child.cas.get(removed.id, 'any'), null);
});

test('session forks retain SQL chat, receipts and only declared attachment resources', { timeout: 60_000 }, async t => {
  const { source, fork } = await fixture(t, companion);
  const ref = await source.content.put(encode('Chat image'), { mediaType: 'image/png' });
  await command(source, 'agentMessage', { channel: 'chat', to: [], text: 'Please review this image',
    attachments: [{ contentId: ref.id, name: 'image.png', mime: 'image/png' }], data: JSON.stringify({ attachmentRefs: { [ref.id]: ref } }) });
  const original = (await source.query('agentFeed')).value;
  await command(source, 'agentReceipt', { messageAuthor: source.identity.publicKey, messageOperationId: original.messages[0].operationId, runId: 'run1', state: 'seen' });
  const { child } = await fork();
  assert.deepEqual((await child.query('agentFeed')).value, (await source.query('agentFeed')).value);
  assert.deepEqual(await child.content.get(ref), encode('Chat image'));
  const view = await child.readView();
  try { assert.equal((await view.readEvents({ topics: ['agent/message'] })).events.length, 0, 'feed is copied state, not replayed parent events'); }
  finally { await view.release(); }
});

test('call forks retain participant names, saved transcript and meeting notes', { timeout: 60_000 }, async t => {
  const { source, fork } = await fixture(t, calls);
  await command(source, 'callProfileSet', { displayName: 'A participant' });
  await command(source, 'callTranscriptAppend', { callId: 'meeting', utteranceId: 'utterance', seq: 1, text: 'A saved decision', startedAtMs: 10, endedAtMs: 20 });
  await command(source, 'callNoteAdd', { callId: 'meeting', kind: 'decision', text: 'Keep this decision', refUtteranceId: 'utterance' });
  const expected = (await source.query('callState', { callId: 'meeting' })).value;
  assert.equal(expected.utterances[0].displayName, 'A participant');
  const { child } = await fork();
  assert.deepEqual((await child.query('callState', { callId: 'meeting' })).value, expected);
});
