import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createPeerInferenceClient } from '../../docs/tutorial/shared/media/inference-client.mjs';
import { servePeerInference } from '../../docs/tutorial/shared/media/inference-service.mjs';
import { preparePhotoSource } from '../../docs/tutorial/templates/notes/evidence.mjs';
import { createInferenceProvider } from '../../docs/tutorial/shared/media/provider-openai.mjs';
import { INFERENCE_TOPICS as topics, INFERENCE_LIMITS, AUDIO_TYPES, IMAGE_TYPES, MEDIA_TYPES, normalizeEvidenceType, isEvidenceType, deviceFingerprint, sha256 } from '../../docs/tutorial/shared/media/inference-protocol.mjs';

const applicationId = 'a'.repeat(64), browser = 'b'.repeat(3904), native = 'c'.repeat(3904);
const stranger = browser.slice(0, -2) + 'dd', workerLookalike = native.slice(0, -2) + 'dd';
const [browserFingerprint, nativeFingerprint, strangerFingerprint] = await Promise.all([browser, native, stranger].map(deviceFingerprint));
const jsonBytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  const deadline = performance.now() + 1_000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'Expected observable result did not arrive.');
    // Web Crypto runs off-thread. Yield by elapsed time rather than counting
    // immediate callbacks, which can all finish before a digest is scheduled.
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

// Transport/content fixtures preserve public API shapes. Cryptographic peer
// verification is tested by the separate actual-session integration gate.
function network() {
  const listeners = new Set(), content = new Map(), sent = [], reads = [], commands = [];
  let counter = 0;
  const deliver = envelope => {
    const captured = structuredClone(envelope); sent.push(captured);
    for (const listener of listeners) if (listener.topics.includes(captured.topic)) { listener.queue.push(captured); listener.wake?.(); }
  };
  const endpoint = deviceId => ({ applicationId, identity: { publicKey: deviceId },
    command(...args) { commands.push(args); throw Error('Inference must never submit an application command.'); },
    signals: {
      async send(topic, payload, options = {}) {
        options.signal?.throwIfAborted();
        deliver({ scope: applicationId, authorId: deviceId, topic, payload, sessionId: 'session', sequence: ++counter,
          issuedAtMs: Date.now(), expiresAtMs: Date.now() + (options.ttlMs ?? 30_000) });
      },
      subscribe({ topics, signal }) {
        return { async *[Symbol.asyncIterator]() {
          const item = { topics, queue: [], wake: null }; listeners.add(item);
          const wake = () => item.wake?.(); signal?.addEventListener('abort', wake);
          try {
            while (!signal?.aborted) {
              if (item.queue.length) yield structuredClone(item.queue.shift());
              else await new Promise(resolve => { item.wake = resolve; if (signal?.aborted || item.queue.length) resolve(); });
            }
          } finally { listeners.delete(item); signal?.removeEventListener('abort', wake); }
        } };
      },
    },
    content: {
      async put(bytes, { mediaType }) {
        const id = (++counter).toString(16).padStart(64, '0');
        content.set(id, bytes.slice());
        return { profile: 'authored-content-v1', applicationId, id, epoch: 0, bytes: bytes.length, mediaType };
      },
      // The one read path: verified bytes, or null when no source holds the content.
      async get(reference, { signal } = {}) {
        reads.push(reference); signal?.throwIfAborted();
        return content.get(reference.id)?.slice() ?? null;
      },
    },
  });
  return { endpoint, sent, reads, commands, content, deliver };
}
async function candidate(text = 'reviewed image') {
  const blob = new Blob([text], { type: 'image/png' });
  return { id: crypto.randomUUID(), blob, sha256: await sha256(await blob.arrayBuffer()), context: { task: 'original', revision: { sequence: 3 } } };
}
async function request(net, id = crypto.randomUUID()) {
  const evidence = await candidate(), session = net.endpoint(browser), bytes = new Uint8Array(await evidence.blob.arrayBuffer());
  const reference = await session.content.put(bytes, { mediaType: evidence.blob.type });
  return { workerFingerprint: nativeFingerprint, requestId: id, candidateId: evidence.id, sha256: evidence.sha256, reference, context: evidence.context, prompt: 'Suggest a short editable description.' };
}
const replyFor = (net, id, kind) => net.sent.filter(item => item.topic === topics.reply && item.payload.requestId === id && (!kind || item.payload.kind === kind));

test('inference identities require the complete signing key and routing hashes include its final byte', async () => {
  assert.equal(browserFingerprint, createHash('sha256').update(Buffer.from(browser, 'hex')).digest('hex'));
  assert.notEqual(browserFingerprint, strangerFingerprint);
  assert.notEqual(nativeFingerprint, await deviceFingerprint(workerLookalike));
  const net = network();
  for (const invalid of ['a'.repeat(64), browser.slice(0, -2), browser.toUpperCase(), browser.slice(0, -1) + 'z']) {
    assert.throws(() => createPeerInferenceClient({ session: net.endpoint(browser), workerDeviceId: invalid, prompt: 'Describe.' }), { code: 'invalid' });
    assert.throws(() => servePeerInference({ session: net.endpoint(native), allowedDevices: [invalid], infer: async () => ({}) }), { code: 'invalid' });
  }
});

test('inference uses immutable session content, returns a suggestion, and deduplicates within the budget', async t => {
  const net = network(), calls = [];
  const service = servePeerInference({ session: net.endpoint(native), allowedDevices: [browser], maxRequests: 1,
    infer: async value => { calls.push(value); return { text: 'Review this proposed description.' }; } });
  t.after(() => service.close());
  const client = createPeerInferenceClient({ session: net.endpoint(browser), workerDeviceId: native, prompt: 'Describe the image.' });
  t.after(() => client.close());
  const evidence = await candidate();
  const analysis = await client.analyze({ candidate: evidence });
  assert.deepEqual(analysis.suggestion, { text: 'Review this proposed description.' });
  assert.equal(analysis.source.candidateId, evidence.id); assert.equal(analysis.source.sha256, evidence.sha256);
  assert.equal(analysis.source.reference.id, calls[0].source.contentId);
  assert.equal(calls.length, 1); assert.equal(new TextDecoder().decode(calls[0].bytes), 'reviewed image');
  assert.deepEqual(calls[0].context, evidence.context); assert.equal(calls[0].source.sha256, evidence.sha256);
  assert.equal('session' in calls[0], false); assert.equal('command' in calls[0], false); assert.deepEqual(net.commands, []);
  const original = net.sent.find(item => item.topic === topics.request).payload;
  assert.equal(original.workerFingerprint, nativeFingerprint);
  assert.equal('workerDeviceId' in original, false);
  assert.equal(replyFor(net, original.requestId)[0].payload.recipientFingerprint, browserFingerprint);
  await net.endpoint(browser).signals.send(topics.request, original);
  await until(() => replyFor(net, original.requestId).length === 2); assert.equal(calls.length, 1);
  await net.endpoint(browser).signals.send(topics.request, { ...original, prompt: 'Changed intent with the same identity.' });
  await until(() => replyFor(net, original.requestId).some(item => item.payload.code === 'conflict'));
  const another = { ...original, requestId: crypto.randomUUID() };
  await net.endpoint(browser).signals.send(topics.request, another);
  await until(() => replyFor(net, another.requestId).some(item => item.payload.code === 'budget'));
  assert.equal(calls.length, 1); assert.equal(service.snapshot().admitted, 1);
});

test('inference trusts authenticated envelope identity, not payload roles or a claimed device', async t => {
  const net = network(), calls = [];
  const service = servePeerInference({ session: net.endpoint(native), allowedDevices: [browser], infer: async value => { calls.push(value); return { text: 'allowed' }; } });
  t.after(() => service.close());
  const input = await request(net);
  await net.endpoint(stranger).signals.send(topics.request, { ...input, authorId: browser, role: 'owner' });
  await net.endpoint(stranger).signals.send(topics.request, input);
  net.deliver({ scope: 'e'.repeat(64), authorId: browser, topic: topics.request, payload: input });
  await net.endpoint(browser).signals.send(topics.request, { ...input, workerFingerprint: strangerFingerprint });
  await flush(); await flush(); assert.equal(net.reads.length, 0); assert.equal(calls.length, 0);
  await net.endpoint(browser).signals.send(topics.request, input);
  await until(() => replyFor(net, input.requestId, 'suggestion').length === 1); assert.equal(calls.length, 1);
});

test('invalid sizes/scopes are refused before reads and mismatched evidence never reaches a provider', async t => {
  const net = network(), calls = [];
  const service = servePeerInference({ session: net.endpoint(native), allowedDevices: [browser], maxRequests: 3,
    infer: async value => { calls.push(value); return { text: 'unexpected' }; } });
  t.after(() => service.close());
  const input = await request(net);
  await net.endpoint(browser).signals.send(topics.request, { ...input, reference: { ...input.reference, bytes: 9 * 1024 * 1024 } });
  await net.endpoint(browser).signals.send(topics.request, { ...input, reference: { ...input.reference, applicationId: stranger } });
  await net.endpoint(browser).signals.send(topics.request, { ...input, context: { oversized: 'x'.repeat(5000) } });
  const combinedOversize = { ...input, prompt: '漢'.repeat(INFERENCE_LIMITS.promptCharacters), context: { text: 'x'.repeat(4000) } };
  assert(jsonBytes(combinedOversize.context) <= INFERENCE_LIMITS.contextBytes);
  assert(jsonBytes(combinedOversize) > INFERENCE_LIMITS.wireBytes);
  await net.endpoint(browser).signals.send(topics.request, combinedOversize);
  await net.endpoint(browser).signals.send(topics.request, { ...input, reference: { ...input.reference, mediaType: 'audio/webm;codecs=opus' } });
  await flush(); await flush(); assert.equal(net.reads.length, 0); assert.equal(service.snapshot().admitted, 0);
  const corrupt = { ...input, sha256: 'f'.repeat(64) };
  await net.endpoint(browser).signals.send(topics.request, corrupt);
  await until(() => replyFor(net, input.requestId).some(item => item.payload.code === 'source'));
  assert.equal(calls.length, 0); assert.deepEqual(net.commands, []);
});

test('cancel is caller-bound, covers reordered requests, and never frees an unsettled provider slot', async t => {
  const net = network(), result = deferred(), calls = [];
  const service = servePeerInference({ session: net.endpoint(native), allowedDevices: [browser, stranger], maxRequests: 3,
    infer: async value => { calls.push(value); return result.promise; } });
  t.after(async () => { result.resolve({ text: 'settled' }); await service.close(); });
  const cancelled = await request(net);
  await net.endpoint(browser).signals.send(topics.cancel, { workerFingerprint: nativeFingerprint, requestId: cancelled.requestId });
  await net.endpoint(browser).signals.send(topics.request, cancelled);
  await until(() => replyFor(net, cancelled.requestId).some(item => item.payload.code === 'cancelled'));
  assert.equal(calls.length, 0);
  const input = await request(net); await net.endpoint(browser).signals.send(topics.request, input);
  await until(() => calls.length === 1);
  await net.endpoint(stranger).signals.send(topics.cancel, { workerFingerprint: nativeFingerprint, requestId: input.requestId }); await flush();
  assert.equal(calls[0].signal.aborted, false, 'Another authorized caller cannot cancel this caller.');
  await net.endpoint(browser).signals.send(topics.cancel, { workerFingerprint: nativeFingerprint, requestId: input.requestId });
  await until(() => calls[0].signal.aborted); assert.equal(service.snapshot().active, 1);
  const next = await request(net); await net.endpoint(browser).signals.send(topics.request, next);
  await until(() => replyFor(net, next.requestId).some(item => item.payload.code === 'busy'));
  result.resolve({ text: 'late suggestion must not survive Cancel' });
  await until(() => replyFor(net, input.requestId).some(item => item.payload.code === 'cancelled'));
  assert.equal(replyFor(net, input.requestId, 'suggestion').length, 0); assert.equal(calls.length, 1);
});

test('client ignores wrong signers and stale sources, and cancellation discards late replies', async () => {
  const net = network(), client = createPeerInferenceClient({ session: net.endpoint(browser), workerDeviceId: native, prompt: 'Describe.' });
  const cancel = new AbortController(), evidence = await candidate();
  const analyzing = client.analyze({ candidate: evidence, signal: cancel.signal });
  const rejected = assert.rejects(analyzing, { name: 'AbortError' });
  await until(() => net.sent.some(item => item.topic === topics.request));
  const input = net.sent.find(item => item.topic === topics.request).payload;
  const response = { recipientFingerprint: browserFingerprint, requestId: input.requestId, candidateId: input.candidateId, sha256: input.sha256,
    contentId: input.reference.id, kind: 'suggestion', suggestion: { text: 'unaccepted result' } };
  await net.endpoint(workerLookalike).signals.send(topics.reply, response);
  await net.endpoint(native).signals.send(topics.reply, { ...response, recipientFingerprint: strangerFingerprint });
  await net.endpoint(native).signals.send(topics.reply, { ...response, sha256: 'f'.repeat(64) });
  await net.endpoint(native).signals.send(topics.reply, { ...response, candidateId: 'another-candidate' });
  await flush(); cancel.abort(); await rejected;
  assert(net.sent.some(item => item.topic === topics.cancel && item.payload.requestId === input.requestId));
  await net.endpoint(native).signals.send(topics.reply, response); await flush();
  assert.deepEqual(net.commands, []); client.close();
});

test('client backs off on local cache contention before sending exactly one approved inference request', async t => {
  const net = network(), session = net.endpoint(browser), calls = [], writes = [];
  const put = session.content.put;
  session.content.put = async (bytes, options) => {
    writes.push({ bytes: bytes.slice(), mediaType: options.mediaType, durability: options.durability });
    assert.equal(net.sent.filter(item => item.topic === topics.request).length, 0);
    if (writes.length === 1) throw Error('CONTENT_CACHE_CONTENTION');
    if (writes.length === 2) throw Object.assign(Error('Cache is busy'), { code: 'CONTENT_CACHE_CONTENTION' });
    return put(bytes, options);
  };
  const service = servePeerInference({ session: net.endpoint(native), allowedDevices: [browser], maxRequests: 1,
    infer: async value => { calls.push(value); return { text: 'Ready to review.' }; } });
  t.after(() => service.close());
  const client = createPeerInferenceClient({ session, workerDeviceId: native, prompt: 'Describe.' });
  t.after(() => client.close());
  const evidence = await candidate(), analysis = await client.analyze({ candidate: evidence });
  assert.equal(analysis.suggestion.text, 'Ready to review.');
  assert.equal(writes.length, 3);
  assert.equal(writes[0].durability, 'peer-only');
  assert.deepEqual(writes, [writes[0], writes[0], writes[0]]);
  assert.equal(calls.length, 1);
  assert.equal(net.sent.filter(item => item.topic === topics.request).length, 1);
  assert.deepEqual(net.commands, []);
});

test('client does not dispatch after aborting cache preparation or retry an unrelated failure', async t => {
  const net = network(), session = net.endpoint(browser), evidence = await candidate();
  const client = createPeerInferenceClient({ session, workerDeviceId: native, prompt: 'Describe.' });
  t.after(() => client.close());
  let attempts = 0;
  session.content.put = async () => { attempts++; throw Error('CONTENT_KEY_MISSING'); };
  await assert.rejects(client.analyze({ candidate: evidence }), /CONTENT_KEY_MISSING/);
  assert.equal(attempts, 1);
  const controller = new AbortController();
  session.content.put = async () => { attempts++; throw Error('CONTENT_CACHE_CONTENTION'); };
  const candidateResult = assert.rejects(client.analyze({ candidate: evidence, signal: controller.signal }), { name: 'AbortError' });
  await until(() => attempts === 2);
  controller.abort();
  await candidateResult;
  assert.equal(attempts, 2);
  assert.deepEqual(net.sent, []);
});

test('client bounds repeated local cache contention and never sends the photo on failure', async t => {
  const net = network(), session = net.endpoint(browser), evidence = await candidate();
  const client = createPeerInferenceClient({ session, workerDeviceId: native, prompt: 'Describe.' });
  t.after(() => client.close());
  let attempts = 0;
  session.content.put = async () => { attempts++; throw Error('CONTENT_CACHE_CONTENTION'); };
  await assert.rejects(client.analyze({ candidate: evidence }), {
    code: 'CONTENT_CACHE_CONTENTION', message: /Nothing was sent for analysis/,
  });
  assert.equal(attempts, 5);
  assert.deepEqual(net.sent, []);
});

test('client refuses a combined request exceeding the signed-frame payload budget before dispatch', async () => {
  const net = network(), client = createPeerInferenceClient({ session: net.endpoint(browser), workerDeviceId: native,
    prompt: '漢'.repeat(INFERENCE_LIMITS.promptCharacters) });
  const evidence = await candidate(); evidence.context = { text: 'x'.repeat(4000) };
  await assert.rejects(client.analyze({ candidate: evidence }), { code: 'invalid' });
  assert.equal(net.sent.length, 0); assert.equal(net.reads.length, 0); assert.deepEqual(net.commands, []);
  client.close();
});

test('OpenAI adapter uses the selected model, native credential and bounded suggestion-only HTTP contract', async () => {
  const captured = [], secret = 'native-secret-sentinel';
  assert.throws(() => createInferenceProvider({ model: 'selected-model', apiKey: '' }), /OPENAI_API_KEY/);
  assert.throws(() => createInferenceProvider({ apiKey: secret }), /--model/);
  const infer = createInferenceProvider({ apiKey: secret, model: 'explicit-model', fetch: async (url, options) => {
    captured.push({ url, options });
    return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Editable result' }] }] }));
  } });
  const signal = new AbortController().signal;
  assert.deepEqual(await infer({ bytes: new Uint8Array([1, 2]), mediaType: 'image/png', prompt: 'Describe.', signal }), { text: 'Editable result' });
  const { url, options } = captured[0], body = JSON.parse(options.body);
  assert.equal(url, 'https://api.openai.com/v1/responses'); assert.equal(options.headers.Authorization, `Bearer ${secret}`);
  assert.equal(options.signal, signal); assert.equal(options.redirect, 'error'); assert.equal(body.model, 'explicit-model');
  assert.equal(body.store, false); assert.equal(body.max_output_tokens, 600); assert.equal(body.tools, undefined);
  assert.equal(body.input[0].content[1].image_url, 'data:image/png;base64,AQI='); assert(!options.body.includes(secret));
  const failing = createInferenceProvider({ apiKey: secret, model: 'explicit-model', fetch: async () => new Response('private provider diagnostic', { status: 401 }) });
  await assert.rejects(failing({ bytes: new Uint8Array([1]), mediaType: 'image/png', prompt: 'Describe.', signal }), error => /HTTP 401/.test(error.message) && !error.message.includes('private provider diagnostic'));
});


test('bounded audio clips preserve container type and bytes with an explicitly audio-capable provider', async t => {
  assert.deepEqual(IMAGE_TYPES, ['image/jpeg', 'image/png', 'image/webp']);
  assert.deepEqual(MEDIA_TYPES, [...IMAGE_TYPES, ...AUDIO_TYPES]);
  const net = network(), calls = [];
  const service = servePeerInference({ session: net.endpoint(native), allowedDevices: [browser], maxRequests: 5,
    infer: async value => { calls.push(value); return { text: 'Editable transcript suggestion.' }; } });
  t.after(() => service.close());
  const client = createPeerInferenceClient({ session: net.endpoint(browser), workerDeviceId: native, prompt: 'Suggest a transcript for review.' });
  t.after(() => client.close());
  for (const type of ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/webm;codecs=opus']) {
    const blob = new Blob([new Uint8Array(65_537).fill(27)], { type });
    const input = { id: crypto.randomUUID(), blob, sha256: await sha256(await blob.arrayBuffer()), context: { durationMs: 1000 } };
    const result = await client.analyze({ candidate: input });
    assert.equal(result.source.reference.mediaType, type.split(';', 1)[0]);
    assert.equal(input.blob.type, type);
    assert.equal(result.suggestion.text, 'Editable transcript suggestion.');
    assert.equal(calls.at(-1).mediaType, type.split(';', 1)[0]); assert.equal(calls.at(-1).bytes.length, 65_537);
    assert(calls.at(-1).bytes.every(value => value === 27));
  }
  assert.equal(net.commands.length, 0);
});

test('audio inference rejects oversized or unsupported media before transport and the OpenAI image provider rejects audio before HTTP', async () => {
  assert.equal(normalizeEvidenceType('audio/webm;codecs=opus'), 'audio/webm');
  assert.equal(normalizeEvidenceType('audio/webm;codecs=opus\x7f'), null);
  assert.equal(isEvidenceType('audio/ogg;codecs=opus\n'), false);
  const net = network();
  const client = createPeerInferenceClient({ session: net.endpoint(browser), workerDeviceId: native, prompt: 'Transcribe.', maxEvidenceBytes: 64 });
  for (const [type, size] of [['audio/webm', 65], ['audio/mpeg', 2], ['video/webm', 2]]) {
    const blob = new Blob([new Uint8Array(size)], { type });
    await assert.rejects(client.analyze({ candidate: { id: crypto.randomUUID(), blob,
      sha256: await sha256(await blob.arrayBuffer()), context: null } }), { code: 'invalid' });
  }
  assert.equal(net.sent.length, 0); assert.equal(net.content.size, 0); client.close();
  let requests = 0;
  const provider = createInferenceProvider({ apiKey: 'private-test-key', model: 'selected-image-model', fetch: async () => { requests++; throw Error('Unexpected HTTP request.'); } });
  await assert.rejects(provider({ bytes: new Uint8Array([1]), mediaType: 'audio/ogg', prompt: 'Transcribe.', signal: new AbortController().signal }), /Unsupported provider input/);
  assert.equal(requests, 0);
});


test('maximum inference payloads cross actual ML-DSA signals and content without changing evidence bytes', { timeout: 20_000 }, async t => {
  const peer = await import('@chronolog/peer-session'), cleanup = [];
  const { createTestConnection } = await import('../observation-fixture/connection.mjs');
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const store = () => new MemoryBytesStore();
  const definition = peer.defineApplication({ id: 'audio-inference-content-check', version: '1', commands: {}, queries: {} });
  const [pageDevice, workerDevice] = await Promise.all([0, 1].map(() => peer.openApplicationDevice({ store: store(), create: true })));
  const created = await peer.createLogGenesis({
    creator: { publicKey: workerDevice.identity.publicKey, wrapKey: workerDevice.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: false },
    members: [{ publicKey: pageDevice.identity.publicKey, wrapKey: pageDevice.wrapKey.publicKey, reader: true, writer: true, administrator: false, publisher: false }],
    privateLog: true,
  });
  const genesisBytes = created.genesisBytes;
  const [pageSession, workerSession] = await Promise.all([pageDevice, workerDevice].map(device => peer.createApplicationSession({
    device,
    definition,
    genesis: genesisBytes,
    casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]),
  })));
  cleanup.push(() => pageSession.close(), () => workerSession.close());
  const retained = [];
  const retention = deferred();
  // On hosted pages a default put waits for the attachment's signed
  // retention operation. Analysis must not depend on, or start, that work.
  const retain = async reference => {
    retained.push(reference);
    await retention.promise;
  };
  const detachRetention = pageSession.content.attachRetention(retain);
  cleanup.push(() => { detachRetention(); retention.resolve(); });
  const sentRequestFrames = [], sentReplyFrames = [];
  let left, right;
  left = createTestConnection((lane, bytes) => { if (lane === 'live') sentRequestFrames.push(bytes.length); return right.accept(lane, bytes); });
  right = createTestConnection((lane, bytes) => { if (lane === 'live') sentReplyFrames.push(bytes.length); return left.accept(lane, bytes); });
  const links = await Promise.all([pageSession.connectPeer({ connection: left.connection, peerIdentity: workerSession.identity.publicKey }), workerSession.connectPeer({ connection: right.connection, peerIdentity: pageSession.identity.publicKey })]);
  cleanup.push(async () => { await Promise.all(links.map(link => link.close())); });
  const received = [], suggestion = { text: 'x'.repeat(INFERENCE_LIMITS.suggestionBytes - jsonBytes({ text: '' })) };
  assert.equal(jsonBytes(suggestion), INFERENCE_LIMITS.suggestionBytes);
  const service = servePeerInference({ session: workerSession, allowedDevices: [pageSession.identity.publicKey], infer: async value => {
    received.push(value); return suggestion;
  } });
  cleanup.push(() => service.close());
  const prompt = '漢'.repeat(INFERENCE_LIMITS.promptCharacters);
  const client = createPeerInferenceClient({ session: pageSession, workerDeviceId: workerSession.identity.publicKey, prompt, timeoutMs: 5000 });
  cleanup.push(async () => client.close());
  const bytes = new Uint8Array(65_537).map((_, index) => index % 251), blob = new Blob([bytes], { type: 'audio/webm;codecs=opus' });
  const evidence = { id: crypto.randomUUID(), blob, sha256: await sha256(bytes), context: { text: '' } };
  const expectedRequest = { workerFingerprint: await deviceFingerprint(workerSession.identity.publicKey), requestId: '0'.repeat(36),
    candidateId: evidence.id, sha256: evidence.sha256, reference: { profile: 'authored-content-v1', applicationId: pageSession.applicationId,
      id: '0'.repeat(64), epoch: 0, bytes: bytes.length, mediaType: 'audio/webm' }, context: evidence.context, prompt };
  evidence.context.text = 'x'.repeat(INFERENCE_LIMITS.wireBytes - jsonBytes(expectedRequest));
  assert.equal(jsonBytes(expectedRequest), INFERENCE_LIMITS.wireBytes);
  assert(jsonBytes(evidence.context) <= INFERENCE_LIMITS.contextBytes);
  const result = await client.analyze({ candidate: evidence });
  assert.equal(result.source.reference.mediaType, 'audio/webm');
  assert.equal(result.source.sha256, evidence.sha256);
  assert.equal(evidence.blob.type, 'audio/webm;codecs=opus', 'The local capture metadata is preserved.');
  assert.equal(received[0].mediaType, 'audio/webm');
  assert.deepEqual(received[0].bytes, bytes, 'Normalizing reference metadata must not transcode or alter bytes.');
  assert.deepEqual(result.suggestion, suggestion);
  assert.equal(client.phase, 'complete');
  assert.equal(retained.length, 0, 'Analysis must not register durable attachment retention');
  // The notes Save path invokes the same retention action for the already
  // analyzed reference. The hosted worker routes this extension to retain.
  const saveSignal = new AbortController().signal;
  const saving = preparePhotoSource({
    applicationId: pageSession.applicationId,
    content: pageSession.content,
    extensions: { call: (name, args) => {
      assert.equal(name, 'attachments.retain');
      return retain(...args);
    } },
  }, { candidate: evidence, source: result.source, signal: saveSignal });
  await until(() => retained.length === 1);
  retention.resolve();
  assert.deepEqual(retained, [result.source.reference]);
  assert.equal((await saving).reference.id, result.source.reference.id);
  assert.equal(received[0].prompt, prompt); assert.deepEqual(received[0].context, evidence.context);
  assert.equal(sentRequestFrames.length, 1); assert.equal(sentReplyFrames.length, 1);
  // The actual encrypted peer record adds a 6-byte header and 16-byte AEAD tag
  // around the complete signed signal. Both directions must fit the 16 KiB cap.
  const requestFrameBytes = sentRequestFrames[0] - 22, replyFrameBytes = sentReplyFrames[0] - 22;
  assert(requestFrameBytes > INFERENCE_LIMITS.wireBytes + 1952 + 3309);
  assert(requestFrameBytes <= 16_384); assert(replyFrameBytes <= 16_384);
  t.diagnostic(JSON.stringify({ requestPayloadBytes: INFERENCE_LIMITS.wireBytes, requestFrameBytes, replyFrameBytes }));
});
