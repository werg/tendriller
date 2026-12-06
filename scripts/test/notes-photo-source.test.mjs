import assert from 'node:assert/strict';
import test from 'node:test';
import { preparePhotoSource } from '../../docs/tutorial/templates/notes/evidence.mjs';

const candidate = { id: 'candidate', sha256: 'a'.repeat(64), type: 'image/png',
  blob: new Blob(['fixture-photo'], { type: 'image/png' }) };
const reference = { applicationId: 'b'.repeat(64), id: 'c'.repeat(64) };
const source = { candidateId: candidate.id, sha256: candidate.sha256, reference };

test('saving an analyzed photo retains the exact reviewed reference without re-encrypting', async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const session = {
    applicationId: reference.applicationId,
    content: { put() { assert.fail('An analyzed photo must not be staged a second time'); } },
    extensions: { async call(...args) { calls.push(args); } },
  };
  assert.equal(await preparePhotoSource(session, { candidate, source, signal }), source);
  assert.deepEqual(calls, [['attachments.retain', [reference], { signal }]]);
  await assert.rejects(preparePhotoSource(session, { candidate, source: { ...source, sha256: 'wrong' }, signal }), /changed/);
  assert.equal(calls.length, 1);
});

test('saving without prior analysis stages the photo with ordinary durable put', async () => {
  const signal = new AbortController().signal;
  const session = {
    applicationId: reference.applicationId,
    content: { async put(bytes, options) {
      assert.equal(new TextDecoder().decode(bytes), 'fixture-photo');
      assert.deepEqual(options, { mediaType: 'image/png', signal });
      return reference;
    } },
    extensions: { async call() { assert.fail('The ordinary put already handles retention'); } },
  };
  assert.deepEqual(await preparePhotoSource(session, { candidate, signal }), source);
});

test('peer-only sessions can save; real retention rejections and cancellation are not swallowed', async () => {
  const owner = new AbortController(), { signal } = owner;
  const session = { applicationId: reference.applicationId,
    extensions: { async call() { throw Object.assign(Error('Missing extension'), { code: 'EXTENSION_UNKNOWN' }); } },
  };
  assert.equal(await preparePhotoSource(session, { candidate, source, signal }), source);
  session.extensions.call = async () => { throw Error('Retention rejected'); };
  await assert.rejects(preparePhotoSource(session, { candidate, source, signal }), /Retention rejected/);
  session.extensions.call = async () => { owner.abort(); };
  await assert.rejects(preparePhotoSource(session, { candidate, source, signal }), { name: 'AbortError' });
});
