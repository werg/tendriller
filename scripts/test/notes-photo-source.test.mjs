import assert from 'node:assert/strict';
import test from 'node:test';
import { preparePhotoSource } from '../../docs/tutorial/templates/notes/evidence.mjs';

const candidate = { id: 'candidate', sha256: 'a'.repeat(64), type: 'image/png',
  blob: new Blob(['fixture-photo'], { type: 'image/png' }) };
const reference = { applicationId: 'b'.repeat(64), id: 'c'.repeat(64) };
const source = { candidateId: candidate.id, sha256: candidate.sha256, reference };

test('saving an analyzed photo reuses the exact reviewed reference without storing it again', async () => {
  const signal = new AbortController().signal;
  const session = {
    applicationId: reference.applicationId,
    content: { put() { assert.fail('An analyzed photo must not be stored a second time'); } },
  };
  assert.equal(await preparePhotoSource(session, { candidate, source, signal }), source);
  await assert.rejects(preparePhotoSource(session, { candidate, source: { ...source, sha256: 'wrong' }, signal }), /changed/);
  await assert.rejects(preparePhotoSource(session, { candidate, source: { ...source, reference: { ...reference, applicationId: 'd'.repeat(64) } }, signal }), /changed/);
});

test('saving without prior analysis stores the photo with an ordinary put', async () => {
  const signal = new AbortController().signal;
  const session = {
    applicationId: reference.applicationId,
    content: { async put(bytes, options) {
      assert.equal(new TextDecoder().decode(bytes), 'fixture-photo');
      assert.deepEqual(options, { mediaType: 'image/png', signal });
      return reference;
    } },
  };
  assert.deepEqual(await preparePhotoSource(session, /** @type {any} */ ({ candidate, signal })), source);
});

test('a cancelled save stores nothing', async () => {
  const owner = new AbortController();
  owner.abort();
  const session = { applicationId: reference.applicationId, content: { put() { assert.fail('Nothing is stored after cancellation'); } } };
  await assert.rejects(preparePhotoSource(session, { candidate, source, signal: owner.signal }), { name: 'AbortError' });
});
