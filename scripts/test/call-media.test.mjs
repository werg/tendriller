import test from 'node:test';
import assert from 'node:assert/strict';
import { callCommands, callQueries, callSignalTopics, callImports, callBindings, mergeUtterances } from '../../docs/tutorial/shared/helpers/call-domain.mjs';
import { createRtpAudioPublisher, createRtpAudioReceiver, encodeWavPcm16, resampleInt16 } from '../../docs/tutorial/shared/media/native-audio.mjs';
import { followCall } from '../../docs/tutorial/shared/media/call-agent.mjs';
import { adaptiveVideoConstraints, createMediaRoom } from '../../docs/tutorial/shared/media/call-room.mjs';
import { pageSfuApi } from '../../docs/tutorial/shared/media/sfu-transport.mjs';
import { presenceNetwork, sessionOf } from './presence-fixture.mjs';
import { fake } from './helpers/fake.mjs';

/** @typedef {import('../../docs/tutorial/shared/media/call-room.mjs').RoomSession} RoomSession */
/** @typedef {NonNullable<RoomSession['signals']>} Signals */
/** @typedef {ReturnType<Signals['subscribe']> extends AsyncIterable<infer F> ? F : never} Frame */
/** A partial page runtime: a media room only subscribes to its events. */
const fakeRuntime = () => /** @type {NonNullable<Window['tendril']>} */ (fake({ on: () => () => {} }));

/** For sessions that only listen: following a call writes nothing until asked. */
const command = async () => assert.fail('no write expected');

/** Device `key` is in call 'main' (its `call` presence section), as a person or, with `handle`, an agent. */
async function joinCall(/** @type {ReturnType<typeof presenceNetwork>} */ net, /** @type {string} */ key, call = {}, /** @type {{ agent?: string }} */ { agent } = {}) {
  const presence = net.presence(key);
  if (agent) await presence.set('who', { label: `@${agent}`, kind: 'agent' });
  await presence.set('call', { id: 'main', mode: 'av', ...(agent ? { handle: agent } : {}), ...call });
}
const leaveCall = (/** @type {ReturnType<typeof presenceNetwork>} */ net, /** @type {string} */ key) => net.presence(key).set('call', null);

function makeSignalBus() {
  /** @type {Set<{ topics?: readonly string[], push(frame: Frame): void }>} */
  const subs = new Set();
  return {
    /** @returns {Signals} */
    createPort(/** @type {string} */ authorId) {
      const sessionId = `session-${authorId.slice(0, 4)}-${Math.random()}`;
      let sequence = 0;
      return {
        async send(topic, payload) {
          const frame = { authorId, sessionId, sequence: ++sequence, topic, payload };
          for (const sub of subs) {
            if (!sub.topics || sub.topics.includes(topic)) sub.push(frame);
          }
        },
        subscribe({ topics, signal } = {}) {
          /** @type {Frame[]} */
          const queue = [];
          /** @type {(() => void) | null} */
          let wake = null;
          let closed = false;
          const entry = {
            topics,
            push(/** @type {Frame} */ item) { if (!closed) { queue.push(item); wake?.(); wake = null; } },
          };
          subs.add(entry);
          const stop = () => { closed = true; subs.delete(entry); wake?.(); wake = null; };
          signal?.addEventListener('abort', stop, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              try {
                while (true) {
                  if (queue.length > 0) { yield /** @type {Frame} */ (queue.shift()); continue; }
                  if (closed || signal?.aborted) return;
                  await new Promise(resolve => { wake = () => resolve(undefined); });
                }
              } finally { stop(); }
            },
          };
        },
      };
    },
  };
}

test('call-domain merges durable and live utterances deterministically and deduplicates by utteranceId', () => {
  const alice = 'a'.repeat(3904), bob = 'b'.repeat(3904);
  const durable = [
    { utteranceId: 'u1', author: alice, seq: 1, startedAtMs: 1000, text: 'Hello everyone' },
    { utteranceId: 'u2', author: bob, seq: 1, startedAtMs: 1200, text: 'Hi Alice' },
  ];
  const live = [
    { utteranceId: 'u2', author: bob, seq: 1, startedAtMs: 1200, text: 'Hi Alice' }, // duplicate
    { utteranceId: 'u3', author: alice, seq: 2, startedAtMs: 1500, text: 'Hey @scribe, summarize this' },
  ];
  const merged = mergeUtterances(durable, live);
  assert.deepEqual(merged.map(u => [u.utteranceId, u.persisted]), [
    ['u1', true],
    ['u2', true],
    ['u3', false],
  ]);
  assert.equal(Reflect.get(callCommands, 'callProfileSet'), undefined, 'speakers are named by page members, not a call profile');
  assert.equal(callCommands.callTranscriptAppend.command, 'callTranscriptAppend');
  assert.equal(callCommands.callNoteAdd.topic, 'call');
  assert.equal(callQueries.callTranscript.query, 'callTranscript');
});

test('native-audio encodes WAV, resamples 48k->16k, decodes RTP to VAD utterances, and supports barge-in clear', async () => {
  const sample48k = new Int16Array(960);
  for (let i = 0; i < 960; i++) sample48k[i] = Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / 48000));
  const sample16k = resampleInt16(sample48k, 48000, 16000);
  assert.equal(sample16k.length, 320);
  const wav = encodeWavPcm16(sample16k, 16000, 1);
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), 'RIFF');
  assert.equal(new TextDecoder().decode(wav.subarray(8, 12)), 'WAVE');
  assert.equal(wav.byteLength, 44 + sample16k.byteLength);

  // Simulate RTP track receiving voiced + silent frames -> VAD utterance turn.
  const listeners = new Set();
  const fakeTrack = {
    kind: 'audio',
    onRtp(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const receiver = createRtpAudioReceiver(fakeTrack, {
    defaultSampleRate: 16000,
    decodeOpus: payload => new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2),
  });
  const iter = receiver.utterances({ sampleRate: 16000, silenceMs: 200, minVoicedMs: 100 })[Symbol.asyncIterator]();
  const voicedBytes = new Uint8Array(sample48k.buffer, sample48k.byteOffset, sample48k.byteLength);
  const silentBytes = new Uint8Array(960 * 2);
  let seq = 0;
  const emit = bytes => {
    for (const fn of listeners) fn({ payload: bytes, sequenceNumber: ++seq, timestamp: seq * 960, payloadType: 111, ssrc: 1 });
  };
  for (let i = 0; i < 12; i++) emit(voicedBytes); // 240 ms voiced
  for (let i = 0; i < 12; i++) emit(silentBytes); // 240 ms silence -> closes turn
  const { value: turn } = await iter.next();
  assert.ok(turn);
  assert.ok(turn.pcm.length > 1600);
  assert.equal(new TextDecoder().decode(turn.wav.subarray(0, 4)), 'RIFF');
  receiver.close();

  // Outbound publisher + barge-in clear().
  const written = [];
  const pubTrack = { writeRtp(pkt) { written.push(pkt); }, stop() {} };
  const pub = createRtpAudioPublisher(pubTrack, {
    sampleRate: 24000,
    encodeOpus: frame => new Uint8Array(frame.buffer, frame.byteOffset, 16),
  });
  pub.write(new Int16Array(24000)); // 1 second queued
  pub.clear();
  pub.close();
  assert.equal(written.length, 0);
});

test('followCall attributes per-person transcripts, detects @handle addressing, and in mode=audio links to people in the call for their audio', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const aliceKey = '1'.repeat(3904);
  const bobKey = '2'.repeat(3904);
  const agentKey = '3'.repeat(3904);
  const stop = new AbortController();

  const agentSession = {
    command,
    identity: { publicKey: agentKey },
    signal: stop.signal,
    status: { connectedPeers: 1 },
    onStatus: () => () => {},
    signals: bus.createPort(agentKey),
    presence: net.presence(agentKey),
    // The page's members: Alice chose a name, Bob did not.
    members: () => [{ principalHex: aliceKey, displayName: 'Alice', capabilities: ['writer'] }, { principalHex: bobKey, capabilities: ['writer'] }],
  };
  // The page's peer mesh (`owner.rtc` of openNativePage): the agent holds links to the people in
  // the call and lets them go when they leave.
  const peerListeners = new Set();
  const connects = [], releases = [];
  let unsubscribed = 0;
  const rtc = {
    // Each link is to the participant's session in the call
    async connect(peerId, session) { assert.equal(session, sessionOf(peerId)); connects.push(peerId); },
    release(peerId, session) { assert.equal(session, sessionOf(peerId)); releases.push(peerId); },
    peers: () => [],
    onPeer(fn) { peerListeners.add(fn); return () => { unsubscribed++; peerListeners.delete(fn); }; },
  };
  const alicePort = bus.createPort(aliceKey);
  const bobPort = bus.createPort(bobKey);

  const utterances = [];
  const audioTracks = [];
  const roster = [{ id: 'ag_1', handle: 'scribe', public_key: agentKey, is_primary: true }];

  assert.throws(() => followCall(agentSession, { mode: 'audio' }), /direct peers/);
  assert.throws(() => followCall({ ...agentSession, presence: undefined }), /presence/);
  const call = followCall(agentSession, {
    handle: 'scribe',
    mode: 'audio',
    rtc: /** @type {import('@tendriller/core/log-peers').NativePeerHandles} */ (fake(rtc)), // partial: the links a call opens
    roster,
    decodeOpus: payload => new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2),
    onUtterance: u => utterances.push(u),
    onAudioTrack: (speaker, stream) => audioTracks.push({ speaker, stream }),
    onDataStream: () => {},
  });

  await joinCall(net, aliceKey);
  await joinCall(net, bobKey);
  await alicePort.send(callSignalTopics.final, { callId: 'main', utteranceId: 'u-a1', seq: 1, text: 'Let us review the Q3 numbers', startedAtMs: 1000, endedAtMs: 2000 });
  await bobPort.send(callSignalTopics.final, { callId: 'main', utteranceId: 'u-b1', seq: 1, text: 'Hey @scribe, capture that as an action item', startedAtMs: 2100, endedAtMs: 3000 });

  await new Promise(r => setTimeout(r, 30));
  assert.equal(utterances.length, 2);
  assert.equal(utterances[0].displayName, 'Alice');
  assert.equal(utterances[0].speakerId, aliceKey);
  assert.equal(utterances[1].displayName, 'Anonymous · 2222', 'a member without a name is anonymous');
  assert.deepEqual(utterances[1].addressedTo, ['scribe']);
  assert.equal(utterances[1].shouldRespond, true);
  // The agent is in the call through its presence: an audio agent, named by its handle
  assert.deepEqual(net.entry(agentKey).state.call, { id: 'main', mode: 'audio', handle: 'scribe' });
  assert.deepEqual(net.entry(agentKey).state.who, { label: '@scribe', kind: 'agent' });

  // It holds a link to each person in the call
  assert.deepEqual(connects, [aliceKey, bobKey]);

  // Alice approved: her link's audio track is attributed to her, and a data stream opens on it
  const trackCallbacks = new Set();
  const opened = [];
  const alice = {
    peerId: aliceKey,
    peerSession: sessionOf(aliceKey),
    connectionId: 'link-1',
    transportKind: 'direct',
    signal: stop.signal,
    media: { available: true, onTrack(fn) { trackCallbacks.add(fn); return () => trackCallbacks.delete(fn); } },
    streams: { available: true, onStream: () => () => {}, open: (label, options) => { opened.push({ label, options }); return { label }; } },
  };
  // A link to another tab of Alice's device (another session) is not the call's
  for (const fn of peerListeners) fn({ type: 'connected', peer: { ...alice, peerSession: 'f'.repeat(32), connectionId: 'link-other-tab' } });
  assert.equal(trackCallbacks.size, 0);
  assert.deepEqual(call.directPeers(), []);
  for (const fn of peerListeners) fn({ type: 'connected', peer: alice });
  for (const fn of trackCallbacks) fn({ track: { kind: 'audio', onRtp: () => () => {} } });

  assert.equal(audioTracks.length, 1);
  assert.equal(audioTracks[0].speaker.speakerId, aliceKey);
  assert.equal(audioTracks[0].speaker.displayName, 'Alice');
  assert.deepEqual(call.directPeers(), [aliceKey]);
  assert.equal(call.openDataStream(aliceKey, 'app:notes').label, 'app:notes');
  assert.throws(() => call.openDataStream(bobKey, 'app:notes'), /PEER_DIRECT_STREAM_UNAVAILABLE/);

  // A held link is not asked for again
  await new Promise(r => setTimeout(r, 1_100));
  assert.deepEqual(connects, [aliceKey, bobKey]);

  // Leaving the call removes a participant at once, and its link is let go
  await leaveCall(net, bobKey);
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(call.participants().map(p => p.displayName), ['Alice']);
  assert.deepEqual(releases, [bobKey]);

  await call.close();
  stop.abort();
  assert.equal(unsubscribed, 1, 'close() unsubscribes from the direct peers');
  assert.equal(net.entry(agentKey).state?.call, undefined, 'close() takes the agent out of the call');
  assert.deepEqual(releases, [bobKey, aliceKey]);
});

test('followCall in transcript mode asks for no links and needs no direct peers', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const stop = new AbortController();
  const agentKey = '3'.repeat(3904), aliceKey = '1'.repeat(3904);
  const call = followCall({ command, identity: { publicKey: agentKey }, signal: stop.signal, signals: bus.createPort(agentKey), presence: net.presence(agentKey) }, { handle: 'scribe' });
  await joinCall(net, aliceKey);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(call.participants().map(p => p.peerId), [aliceKey]);
  assert.equal(net.entry(agentKey).state.call.mode, 'transcript');
  assert.deepEqual(call.directPeers(), []);
  assert.throws(() => call.openDataStream(aliceKey, 'app:x'), /PEER_DIRECT_STREAM_UNAVAILABLE/);
  await call.close();
  stop.abort();
});

test('createMediaRoom gates agent audio on explicit approval and fans out custom data streams to direct peers', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const humanKey = '4'.repeat(3904);
  const agentKey = '5'.repeat(3904);
  const stop = new AbortController();

  const addedTracks = [];
  const removedSenders = [];
  const openedStreams = [];
  const agentPeer = {
    peerId: agentKey,
    media: {
      available: true,
      addTrack(track) { const s = { track }; addedTracks.push(s); return s; },
      removeTrack(sender) { removedSenders.push(sender); },
      onTrack: () => () => {},
    },
    streams: {
      available: true,
      open(label, opts) {
        const ch = { label, opts, readyState: 'open', sent: [], send(d) { this.sent.push(d); }, messages: async function* () {}, close() {} };
        openedStreams.push(ch);
        return /** @type {import('@chronolog/peer-session/webrtc').PeerDataStream} */ (fake(ch)); // partial stream
      },
      onStream: () => () => {},
    },
  };

  const transport = {
    kind: /** @type {const} */ ('direct'),
    peers: () => [agentPeer],
    getPeer: id => (id === agentKey ? agentPeer : undefined),
    onPeer: fn => { fn({ type: 'connected', peer: agentPeer }); return () => {}; },
  };
  const session = {
    identity: { publicKey: humanKey },
    signal: stop.signal,
    signals: bus.createPort(humanKey),
    presence: net.presence(humanKey),
  };

  // Mock minimal navigator.mediaDevices.getUserMedia for Node unit test.
  const origNav = globalThis.navigator;
  const fakeAudioTrack = { kind: 'audio', enabled: true, readyState: 'live', stop() {} };
  const fakeStream = { getAudioTracks: () => [fakeAudioTrack], getVideoTracks: () => [], getTracks: () => [fakeAudioTrack] };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { async getUserMedia() { return fakeStream; } } },
  });

  try {
    const audioRequests = [];
    const room = createMediaRoom({
      runtime: fakeRuntime(),
      session,
      direct: transport,
      transcription: 'off',
      agentAudio: 'ask',
      allowSyntheticGesture: true,
      onAgentAudioRequest: req => audioRequests.push(req),
    });

    // Agent announces mode: 'audio' -> room asks for consent and does NOT send audio yet.
    await joinCall(net, agentKey, { mode: 'audio' }, { agent: 'coach' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(audioRequests.length, 1);
    assert.equal(audioRequests[0].handle, 'coach');

    await room.join({ isTrusted: true }, { audio: true, video: false });
    assert.equal(addedTracks.length, 0, 'Audio must NOT be sent to agent before explicit approval');

    room.approveAgentAudio(agentKey, true);
    assert.equal(addedTracks.length, 1, 'Audio track attached immediately after explicit approval');

    room.approveAgentAudio(agentKey, false);
    assert.equal(removedSenders.length, 1, 'Audio track removed when revoked');

    const stream = room.dataStream('whiteboard', { ordered: false, maxRetransmits: 0 });
    stream.send(new Uint8Array([1, 2, 3]));
    assert.equal(openedStreams.length, 1);
    assert.deepEqual(openedStreams[0].sent, [new Uint8Array([1, 2, 3])]);

    await room.dispose();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

function fakeTrack(kind) {
  const listeners = new Map();
  return {
    kind, id: `${kind}-${Math.random()}`, enabled: true, readyState: 'live', muted: false,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type) { for (const fn of listeners.get(type) ?? []) fn(); },
    stop() { this.readyState = 'ended'; },
  };
}
function fakePeer(peerId, connectionId) {
  const trackListeners = new Set();
  return {
    peerId, connectionId, added: [], removed: [],
    media: {
      available: true,
      addTrack(track) { const sender = { track }; this.owner.added.push(sender); return sender; },
      removeTrack(sender) { this.owner.removed.push(sender); },
      onTrack(fn) { trackListeners.add(fn); return () => trackListeners.delete(fn); },
    },
    streams: { available: false },
    deliver(track, streamId = 'cam') { for (const fn of trackListeners) fn({ track, streams: [{ id: streamId }] }); },
  };
}

test('createMediaRoom: own presence never becomes a remote tile, Leave leaves the grid, and a replacement link keeps its media', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const me = '1'.repeat(3904), bob = '2'.repeat(3904);
  const stop = new AbortController();
  const peerListeners = new Set();
  let current = new Map();
  const transport = {
    kind: /** @type {const} */ ('direct'),
    peers: () => [...current.values()],
    getPeer: id => current.get(id),
    onPeer(fn) { peerListeners.add(fn); for (const peer of current.values()) fn({ type: 'connected', peer }); return () => peerListeners.delete(fn); },
  };
  const emit = (type, peer) => { for (const fn of peerListeners) fn({ type, peer }); };
  const origNav = globalThis.navigator, origStream = globalThis.MediaStream;
  const audio = fakeTrack('audio'), video = fakeTrack('video');
  const localStream = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [video], getTracks: () => [audio, video] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return localStream; } } } });
  globalThis.MediaStream = fake(class { constructor(tracks = []) { this.tracks = [...tracks]; } getTracks() { return [...this.tracks]; } getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); } getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); } addTrack(t) { this.tracks.push(t); } removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t); } });
  try {
    const room = createMediaRoom({ runtime: fakeRuntime(), session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me), members: () => [{ principalHex: bob, displayName: 'Bob' }] },
      direct: transport, transcription: 'off', allowSyntheticGesture: true });
    await room.join({ isTrusted: true });
    await joinCall(net, bob);
    await new Promise(r => setTimeout(r, 10));
    // Our own presence (published on join) is never a remote participant: only Bob is.
    assert.deepEqual(net.entry(me).state.call, { id: 'main', mode: 'av', muted: false, camera: true, speaking: false, saving: false });
    assert.deepEqual(room.snapshot().participants.map(p => p.displayName), ['Bob']);

    // Bob's first link; then a replacement link connects BEFORE the old one reports disconnected.
    const first = fakePeer(bob, 'c1'); first.media.owner = first;
    current.set(bob, first); emit('connected', first);
    assert.equal(first.added.length, 2, 'camera and microphone sent on the first link');
    const second = fakePeer(bob, 'c2'); second.media.owner = second;
    current.set(bob, second); emit('connected', second);
    emit('disconnected', first);
    assert.equal(second.added.length, 2, 'the replacement link gets its own senders');
    const remoteVideo = fakeTrack('video'), remoteAudio = fakeTrack('audio');
    second.deliver(remoteAudio); second.deliver(remoteVideo);
    const tile = room.snapshot().participants[0];
    assert.equal(tile.mediaAvailable, true);
    assert.deepEqual(tile.stream.getTracks(), [remoteAudio, remoteVideo], 'the old link\'s late disconnect does not drop the new media');

    // A screen share arrives as a second video track; it goes after the camera in the tile's stream.
    const screen = fakeTrack('video');
    await joinCall(net, bob, { camera: true, screen: 'screen' });
    await new Promise(r => setTimeout(r, 10));
    second.deliver(screen, 'screen');
    assert.deepEqual(room.snapshot().participants[0].stream.getVideoTracks(), [remoteVideo, screen]);
    // The share stops: its receiver track is muted and leaves the tile's stream.
    const tileStream = room.snapshot().participants[0].stream;
    screen.muted = true; screen.emit('mute');
    assert.deepEqual(room.snapshot().participants[0].stream.getVideoTracks(), [remoteVideo]);
    assert.equal(room.snapshot().participants[0].stream, tileStream, 'the tile keeps one MediaStream, changed in place');
    // A camera that comes back after the share started still goes first.
    remoteVideo.muted = true; remoteVideo.emit('mute');
    screen.muted = false; screen.emit('unmute');
    remoteVideo.muted = false; remoteVideo.emit('unmute');
    assert.deepEqual(tileStream.getVideoTracks(), [remoteVideo, screen]);
    screen.muted = true; screen.emit('mute');

    // Bob leaves: gone from the grid at once, and no longer sent our camera and microphone.
    await leaveCall(net, bob);
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(room.snapshot().participants, []);
    assert.equal(second.removed.length, 2);

    // A peer whose presence has not arrived (it may be an agent that never asked for audio) gets nothing until it joins.
    const carol = '3'.repeat(3904), carolLink = fakePeer(carol, 'c3'); carolLink.media.owner = carolLink;
    current.set(carol, carolLink); emit('connected', carolLink);
    assert.equal(carolLink.added.length, 0);
    await joinCall(net, carol);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(carolLink.added.length, 2);
    await room.dispose();
    assert.equal(net.entry(me).state?.call, undefined, 'leaving takes this device out of the call');
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.MediaStream = origStream;
  }
});

test('createMediaRoom names speakers by the page members, and a member without a name as Anonymous', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const me = `ab12${'1'.repeat(3900)}`, bob = '2'.repeat(3904), carol = `c0de${'3'.repeat(3900)}`, coach = '5'.repeat(3904);
  const stop = new AbortController();
  // The page log's members (`session.members()`): this device chose "Avery", Bob chose nothing yet.
  let members = [{ principalHex: me, displayName: 'Avery', capabilities: ['writer'] }, { principalHex: bob, capabilities: ['writer'] }];
  const changes = new Set();
  const commands = [];
  const session = {
    identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me),
    async members() { return members; },
    onChange(fn) { changes.add(fn); return () => changes.delete(fn); },
    async command(name) { commands.push(name); return {}; },
  };
  const origNav = globalThis.navigator;
  const audio = fakeTrack('audio');
  const local = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return local; } } } });
  try {
    const room = createMediaRoom({ runtime: fakeRuntime(), session, direct: { kind: 'direct', peers: () => [], getPeer: () => undefined, onPeer: () => () => {} },
      transcription: 'off', allowSyntheticGesture: true });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(room.snapshot().displayName, 'Avery', 'the lobby shows the name this member chose');
    await room.join({ isTrusted: true }, { video: false });
    assert.deepEqual(commands, [], 'joining writes nothing: there is no call profile');

    // What a presence claims is no label: Bob is a member without a name, Carol no member at all,
    // the agent goes by its handle.
    await net.presence(bob).set('who', { label: 'Not Bob', kind: 'human' });
    await joinCall(net, bob);
    await joinCall(net, carol);
    await joinCall(net, coach, { mode: 'transcript' }, { agent: 'coach' });
    await bus.createPort(bob).send(callSignalTopics.final, { callId: 'main', utteranceId: 'live-1', seq: 1, text: 'Hello', startedAtMs: 20, endedAtMs: 30 });
    await new Promise(r => setTimeout(r, 20));
    const labels = () => Object.fromEntries(room.snapshot().participants.map(p => [p.peerId, p.displayName]));
    assert.deepEqual(labels(), { [bob]: 'Anonymous · 2222', [carol]: 'Anonymous · c0de', [coach]: '@coach' });
    // Saved entries carry only their author's key; the room labels them with the live ones.
    room.setDurableUtterances([{ utteranceId: 'saved-1', callId: 'main', author: bob, seq: 0, text: 'Earlier', startedAtMs: 10, endedAtMs: 12 }]);
    assert.deepEqual(room.snapshot().transcript.map(u => [u.utteranceId, u.displayName]), [['saved-1', 'Anonymous · 2222'], ['live-1', 'Anonymous · 2222']]);
    assert.equal(room.labelFor(me), 'Avery');
    assert.equal(room.labelFor(carol), 'Anonymous · c0de');

    // Bob names himself on the page log: the members change and the room relabels him everywhere.
    const namesBefore = room.snapshot().namesKey;
    members = [members[0], { principalHex: bob, displayName: 'Bob', capabilities: ['writer'] }];
    for (const fn of changes) fn();
    await new Promise(r => setTimeout(r, 10));
    assert.notEqual(room.snapshot().namesKey, namesBefore);
    assert.equal(labels()[bob], 'Bob');
    assert.deepEqual(room.snapshot().transcript.map(u => u.displayName), ['Bob', 'Bob']);
    await room.dispose();
    assert.equal(changes.size, 0, 'dispose stops following the members');
  } finally {
    stop.abort();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

test('an agent that joins late hears the utterances the page saved', async () => {
  const agentKey = '3'.repeat(3904), alice = '1'.repeat(3904);
  const stop = new AbortController(), net = presenceNetwork();
  const heard = [];
  const call = followCall({
    command,
    identity: { publicKey: agentKey }, signal: stop.signal, signals: makeSignalBus().createPort(agentKey), presence: net.presence(agentKey),
    query: async () => ({ revision: 7, value: { notes: [], utterances: [{ utteranceId: 'u1', author: alice, text: 'We ship on Friday', startedAtMs: 1 }] } }),
  }, { handle: 'scribe', onUtterance: u => heard.push(u) });
  try {
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(heard.map(u => [u.text, u.persisted, u.isFinal]), [['We ship on Friday', true, true]]);
  } finally { stop.abort(); await call.close?.(); }
});

test('the meeting record (facets/notes.mjs) names authors by the page members', async () => {
  // Resolve `@tendriller/kit/*` to the shared sources when the kit is not linked (no `npm run build`).
  const { register } = await import('node:module');
  const shared = new URL('../../docs/tutorial/shared/', import.meta.url).href;
  register(`data:text/javascript,${encodeURIComponent(`const shared = ${JSON.stringify(shared)};
export async function resolve(specifier, context, next) {
  if (!specifier.startsWith('@tendriller/kit/')) return next(specifier, context);
  try { return await next(specifier, context); } catch { return next(new URL(specifier.slice(16) + '.mjs', shared).href, context); }
}`)}`);
  const { mount } = await import('../../test/fixtures/templates/call/facets/notes.mjs');
  const node = tag => ({ tag, children: [], textContent: '', append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; } });
  const text = item => (typeof item === 'string' ? item : `${item.textContent ?? ''}${item.children.map(text).join('')}`);
  const origDocument = globalThis.document;
  globalThis.document = fake({ createElement: node });
  const avery = '1'.repeat(3904), bob = '2'.repeat(3904);
  try {
    const root = node('root');
    const unmount = mount(root, {
      signal: new AbortController().signal,
      app: { callId: 'main', session: {
        async query() {
          return { revision: 1, value: {
            notes: [{ id: 'n1', author: avery, kind: 'decision', text: 'Ship it', atMs: 1 }, { id: 'n2', author: bob, kind: 'action', text: 'Write docs', atMs: 2 }],
            utterances: [{ utteranceId: 'u1', author: bob, text: 'I will write them', startedAtMs: 3 }],
          } };
        },
        members: () => [{ principalHex: avery, displayName: 'Avery' }, { principalHex: bob }],
      } },
    });
    await new Promise(r => setTimeout(r, 10));
    const shown = text(root);
    assert.match(shown, /Ship it.*Avery · /s);
    assert.match(shown, /Write docs.*Anonymous · 2222 · /s);
    assert.match(shown, /Anonymous · 2222.*I will write them/s);
    unmount();
  } finally {
    globalThis.document = origDocument;
  }
});

test('createMediaRoom holds a direct link to each participant while joined, retries a failed one later, and lets them go', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const me = '1'.repeat(3904), bob = '2'.repeat(3904), agent = '4'.repeat(3904);
  const stop = new AbortController();
  const connects = [], releases = [];
  const origNav = globalThis.navigator;
  const audio = fakeTrack('audio');
  const localStream = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return localStream; } } } });
  try {
    const room = createMediaRoom({ runtime: fakeRuntime(), session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
      // Every attempt fails here, even with TURN
      direct: { kind: 'direct', peers: () => [], getPeer: () => undefined, onPeer: () => () => {}, release: peerId => releases.push(peerId),
        connect: async peerId => { connects.push(peerId); throw Object.assign(Error('timed out'), { code: 'LOG_RTC_TIMEOUT' }); } },
      transcription: 'off', allowSyntheticGesture: true, agentAudio: 'ask' });
    // Before joining, nobody is asked
    await joinCall(net, bob);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(connects, []);
    await room.join({ isTrusted: true }, { video: false });
    // An agent nobody approved is not asked
    await joinCall(net, agent, { mode: 'audio' }, { agent: 'coach' });
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(connects, [bob]);
    assert.equal(room.snapshot().participants.find(p => p.peerId === bob).transportKind, 'failed');
    assert.equal(room.snapshot().transportKind, 'direct', 'no SFU on this page: the call stays a mesh');
    // A failed attempt waits before the next one
    await new Promise(r => setTimeout(r, 1_200));
    assert.deepEqual(connects, [bob]);
    // An approved audio agent is asked for a link too
    room.approveAgentAudio(agent, true);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(connects, [bob, agent]);
    await room.dispose();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    stop.abort();
  }
});


test('createMediaRoom: a renegotiation Chronolog gave up on is counted, and a repeated one resends this side\'s tracks', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const alice = '1'.repeat(3904), bob = '2'.repeat(3904);
  const stop = new AbortController();
  const origNav = globalThis.navigator, origStream = globalThis.MediaStream;
  globalThis.MediaStream = fake(class { constructor(tracks = []) { this.tracks = [...tracks]; } getTracks() { return [...this.tracks]; } addTrack(t) { this.tracks.push(t); } removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t); } });
  try {
    const peer = fakePeer(bob, 'a-link'); peer.media.owner = peer;
    const failed = new Set();
    // Chronolog's PeerMediaController reports a stalled renegotiation (rolled back to stable).
    peer.media.onNegotiationFailed = fn => { failed.add(fn); return () => failed.delete(fn); };
    const fail = failures => { for (const fn of failed) fn({ reason: 'stalled', signalingState: 'have-local-offer', failures }); };
    const room = createMediaRoom({ runtime: fakeRuntime(), session: { identity: { publicKey: alice }, signal: stop.signal, signals: bus.createPort(alice), presence: net.presence(alice) },
      direct: { kind: 'direct', peers: () => [peer], getPeer: id => (id === bob ? peer : undefined), onPeer: fn => { fn({ type: 'connected', peer }); return () => {}; } },
      transcription: 'off', allowSyntheticGesture: true });
    const audio = fakeTrack('audio');
    const local = { id: 'a-local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return local; } } } });
    await room.join({ isTrusted: true }, { video: false });
    await joinCall(net, bob);
    await new Promise(r => setTimeout(r, 20));
    const sent = peer.added.length;
    assert.ok(sent >= 1, 'Alice sends to Bob');
    // A first stall: Chronolog rolled back and the browser renegotiates; nothing more to do.
    fail(1);
    assert.equal(room.snapshot().participants.find(p => p.peerId === bob).negotiationFailures, 1);
    assert.equal(peer.removed.length, 0);
    // A second stall on the same link: Alice sends her tracks again on fresh transceivers.
    fail(2);
    assert.equal(room.snapshot().participants.find(p => p.peerId === bob).negotiationFailures, 2);
    assert.equal(peer.removed.length, sent);
    assert.equal(peer.added.length, 2 * sent);
    // Rate-limited like call/media.resend.
    fail(3);
    assert.equal(peer.added.length, 2 * sent);
    await room.dispose();
  } finally {
    stop.abort();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.MediaStream = origStream;
  }
});

test('createMediaRoom asks a participant whose camera is on but whose video never plays here to send again', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const me = '1'.repeat(3904), bob = '2'.repeat(3904);
  const stop = new AbortController();
  const origNav = globalThis.navigator, origStream = globalThis.MediaStream;
  globalThis.MediaStream = fake(class { constructor(tracks = []) { this.tracks = [...tracks]; } getTracks() { return [...this.tracks]; } addTrack(t) { this.tracks.push(t); } removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t); } });
  const requests = [];
  void (async () => { for await (const frame of bus.createPort(bob).subscribe({ topics: [callSignalTopics.mediaResend], signal: stop.signal })) requests.push(frame); })();
  try {
    const peer = fakePeer(bob, 'b-link'); peer.media.owner = peer;
    const audio = fakeTrack('audio');
    const local = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return local; } } } });
    const room = createMediaRoom({ runtime: fakeRuntime(), session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
      direct: { kind: 'direct', peers: () => [peer], getPeer: id => (id === bob ? peer : undefined), onPeer: fn => { fn({ type: 'connected', peer }); return () => {}; } },
      transcription: 'off', allowSyntheticGesture: true, resendAfterMs: 30 });
    await room.join({ isTrusted: true }, { video: false });
    // Bob's presence says his camera is on, but only his audio ever plays here.
    await joinCall(net, bob, { camera: true });
    const heard = fakeTrack('audio'); peer.deliver(heard);
    await new Promise(r => setTimeout(r, 2_300));
    assert.equal(requests.filter(f => f.payload.to === bob).length, 1, 'one resend request, then the rate limit');
    await room.dispose();
  } finally {
    stop.abort();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.MediaStream = origStream;
  }
});

test('createMediaRoom: a received track that never starts asks the sender to send again on fresh transceivers', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const alice = '1'.repeat(3904), bob = '2'.repeat(3904);
  const stop = new AbortController();
  const origNav = globalThis.navigator, origStream = globalThis.MediaStream;
  globalThis.MediaStream = fake(class { constructor(tracks = []) { this.tracks = [...tracks]; } getTracks() { return [...this.tracks]; } addTrack(t) { this.tracks.push(t); } removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t); } });
  const rooms = [];
  try {
    const make = (me, other) => {
      const audio = fakeTrack('audio'), video = fakeTrack('video');
      const peer = fakePeer(other, `${me[0]}-link`); peer.media.owner = peer;
      const room = createMediaRoom({ runtime: fakeRuntime(), session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
        direct: { kind: 'direct', peers: () => [peer], getPeer: id => (id === other ? peer : undefined), onPeer: fn => { fn({ type: 'connected', peer }); return () => {}; } },
        transcription: 'off', allowSyntheticGesture: true, resendAfterMs: 30 });
      rooms.push(room);
      return { room, peer, local: { id: `${me[0]}-local`, getAudioTracks: () => [audio], getVideoTracks: () => [video], getTracks: () => [audio, video] } };
    };
    const a = make(alice, bob), b = make(bob, alice);
    for (const side of [a, b]) {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return side.local; } } } });
      await side.room.join({ isTrusted: true });
    }
    await new Promise(r => setTimeout(r, 10));
    assert.equal(b.peer.added.length, 2, 'Bob sends to Alice once both are in the call');
    // Alice receives Bob's tracks, but they never start (muted while RTP arrives).
    const stuck = fakeTrack('video'); stuck.muted = true;
    a.peer.deliver(stuck);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(b.peer.removed.length, 2, 'Bob removed his senders...');
    assert.equal(b.peer.added.length, 4, '...and added them again on fresh transceivers');
    // A track that starts in time asks for nothing.
    const fine = fakeTrack('audio'); fine.muted = true;
    a.peer.deliver(fine); fine.muted = false; fine.emit('unmute');
    await new Promise(r => setTimeout(r, 80));
    assert.equal(b.peer.added.length, 4);
  } finally {
    for (const room of rooms) await room.dispose();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.MediaStream = origStream;
  }
});


test('call commands and read projections execute in one pinned topic', { timeout: 20_000 }, async t => {
  const [{ defineApplication }, { pageClient, pageLogHost }] = await Promise.all([
    import('@chronolog/peer-session'), import('./page-log-fixture.mjs'),
  ]);
  const definition = defineApplication({ id: 'call', version: '1', commands: callCommands, queries: callQueries });
  const host = pageLogHost();
  t.after(() => host.close());
  const session = pageClient(await host.open({ imports: callImports, topics: callBindings, definition }), definition);
  const device = { identity: session.identity };
  const submit = async (name, input, operationId) => {
    const operation = await session.command(name, input, { operationId });
    return operation.materialized();
  };
  assert.equal((await submit('callTranscriptAppend', { callId: 'planning', utteranceId: 'u1', seq: 0,
    text: '  The plan is ready.  ', startedAtMs: 0, endedAtMs: 0 }, 'utterance')).outcome, 'accepted');
  assert.equal((await submit('callNoteAdd', { callId: 'planning', kind: 'decision', text: 'Proceed' }, 'note')).outcome, 'accepted');
  const state = (await session.query('callState', { callId: 'planning' })).value;
  assert.equal(state.profiles, undefined, 'no call profiles: speakers are named by page members');
  assert.equal(state.utterances[0].text, 'The plan is ready.');
  // Entries keep their author's key and no name: renderers label them from members().
  assert.equal(state.utterances[0].author, device.identity.publicKey);
  assert.equal(state.utterances[0].displayName, undefined);
  assert.equal(state.notes[0].author, device.identity.publicKey);
  assert.equal(state.notes[0].displayName, undefined);
  assert.equal(state.utterances[0].startedAtMs, 0);
  assert.equal(state.utterances[0].endedAtMs, 0);
  assert.equal(state.notes[0].kind, 'decision');
  assert.deepEqual((await session.query('callTranscript', { callId: 'planning' })).value, state.utterances);
  const invalid = await submit('callTranscriptAppend', { callId: 'planning', utteranceId: 'u2', seq: 1,
    text: 'invalid interval', startedAtMs: 200, endedAtMs: 100 }, 'invalid');
  assert.equal(invalid.outcome, 'rejected');
  assert.equal(invalid.rejectionCode, 'CALL_UTTERANCE_INTERVAL_INVALID');
  assert.equal((await session.query('callTranscript', {})).value.length, 1);
});

// A call room over fakes: a direct mesh whose `connect` resolves (or rejects, as a link that
// could not be made even with TURN), and an SFU factory that records what the room asked for.
function sfuCall({ sfuAvailable, failDirect = false, video = true }) {
  const net = presenceNetwork(), bus = makeSignalBus(), stop = new AbortController();
  const me = 'a'.repeat(3904);
  const connects = [], sfus = [];
  const iceListeners = new Set();
  let ice = { turn: true, sfuAvailable, error: null };
  const camera = { ...fakeTrack('video'), constraints: [], applyConstraints(c) { this.constraints.push(c); return Promise.resolve(); } };
  const mic = fakeTrack('audio');
  const requested = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia(constraints) {
    requested.push(constraints);
    const tracks = [mic, ...(constraints.video ? [camera] : [])];
    return { id: 'local', getAudioTracks: () => [mic], getVideoTracks: () => tracks.filter(t => t.kind === 'video'), getTracks: () => tracks };
  } } } });
  const room = createMediaRoom({
    runtime: fakeRuntime(),
    session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
    direct: { kind: 'direct', peers: () => [], getPeer: () => undefined, onPeer: () => () => {}, release() {},
      connect: async peerId => { connects.push(peerId); if (failDirect) throw Object.assign(Error('no route'), { code: 'LOG_RTC_TIMEOUT' }); } },
    createSfu: options => {
      const sfu = { options, followed: [], disposed: false, started: false,
        kind: /** @type {const} */ ('sfu'), peers: () => [], getPeer: () => undefined, onPeer: () => () => false,
        announcement: () => ({ session: 'sfu-session', tracks: [] }),
        async start() { this.started = true; options.onAnnounce?.(); },
        follow(list) { this.followed = list.map(info => info.peerId); },
        async dispose() { this.disposed = true; } };
      sfus.push(sfu);
      return sfu;
    },
    iceStatus: async () => ice,
    onIceStatus: listener => { iceListeners.add(listener); return () => iceListeners.delete(listener); },
    transcription: 'off', allowSyntheticGesture: true,
  });
  const people = n => Array.from({ length: n }, (_, i) => String(i + 1).repeat(3904));
  return {
    net, room, me, connects, sfus, camera, requested, people,
    setIce(next) { ice = { ...ice, ...next }; for (const fn of iceListeners) fn(ice); },
    join: () => room.join({ isTrusted: true }, { video }),
    async close() { await room.dispose(); stop.abort(); },
  };
}
const settle = () => new Promise(r => setTimeout(r, 20));

test('call room: a mesh of 6 video senders stays direct, and a 7th moves the call to the SFU when the page has one', async () => {
  const origNav = globalThis.navigator;
  const call = sfuCall({ sfuAvailable: true });
  try {
    const [p1, p2, p3, p4, p5, p6] = call.people(6);
    for (const key of [p1, p2, p3, p4, p5]) await joinCall(call.net, key);
    await call.join();
    await settle();
    // Five others and this device send video: six, what a mesh carries
    assert.equal(call.room.snapshot().transportKind, 'direct');
    assert.equal(call.sfus.length, 0);
    assert.equal(call.connects.length, 5, 'a direct link to each participant');
    // A sixth other person turns the call to seven senders: it moves to the SFU
    await joinCall(call.net, p6);
    await settle();
    assert.equal(call.sfus.length, 1);
    assert.equal(call.sfus[0].started, true);
    assert.equal(call.room.snapshot().transportKind, 'sfu');
    assert.deepEqual(call.sfus[0].followed.sort(), [p1, p2, p3, p4, p5, p6].sort());
    // Its presence tells the others where to pull its media from
    assert.deepEqual(call.net.entry(call.me).state.call.sfu, { session: 'sfu-session', tracks: [] });
    // The SFU stops on a used-up allowance: back to the mesh, and not tried again
    call.sfus[0].options.onUsageLimit({ continueSfu: false });
    await settle();
    assert.equal(call.sfus[0].disposed, true);
    const snap = call.room.snapshot();
    assert.equal(snap.transportKind, 'direct');
    assert.equal(snap.sfuStopped, 'usage');
    assert.equal(snap.sfuAvailable, false);
    assert.equal(call.net.entry(call.me).state.call.sfu, undefined);
    await joinCall(call.net, p6, { muted: true });
    await settle();
    assert.equal(call.sfus.length, 1);
  } finally {
    await call.close();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

test('call room: a direct link that fails even with TURN moves the call to the SFU only when the page has one', async () => {
  const origNav = globalThis.navigator;
  for (const sfuAvailable of [false, true]) {
    const call = sfuCall({ sfuAvailable, failDirect: true });
    try {
      const [bob] = call.people(1);
      await joinCall(call.net, bob);
      await call.join();
      await settle();
      assert.deepEqual(call.connects, [bob]);
      assert.equal(call.sfus.length, sfuAvailable ? 1 : 0);
      assert.equal(call.room.snapshot().transportKind, sfuAvailable ? 'sfu' : 'direct');
      if (!sfuAvailable) {
        assert.equal(call.room.snapshot().participants[0].transportKind, 'failed');
        // The host gains an SFU (its ICE policy says so): the failed link moves the call there
        call.setIce({ sfuAvailable: true });
        await settle();
        assert.equal(call.sfus.length, 1);
        assert.equal(call.room.snapshot().transportKind, 'sfu');
      }
    } finally {
      await call.close();
    }
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
});

test('call room: without an SFU a person who joins a full mesh joins with audio only and is told why', async () => {
  const origNav = globalThis.navigator;
  for (const sfuAvailable of [false, true]) {
    const call = sfuCall({ sfuAvailable });
    try {
      for (const key of call.people(6)) await joinCall(call.net, key);
      await settle();
      await call.join();
      await settle();
      const snap = call.room.snapshot();
      if (sfuAvailable) {
        assert.equal(snap.notice, null);
        assert.ok(call.requested[0].video, 'the camera is asked for');
        assert.equal(snap.transportKind, 'sfu');
      } else {
        assert.equal(call.requested[0].video, false, 'no camera is asked for');
        assert.equal(snap.videoEnabled, false);
        assert.equal(snap.notice.code, 'mesh_full');
        assert.match(snap.notice.message, /audio only/);
        assert.equal(call.net.entry(call.me).state.call.mode, 'audio');
        assert.equal(snap.transportKind, 'direct');
      }
    } finally {
      await call.close();
    }
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
});

test('call room: the camera resolution follows how many devices receive it', async () => {
  const origNav = globalThis.navigator;
  const call = sfuCall({ sfuAvailable: false });
  try {
    const [p1, p2, p3, p4] = call.people(4);
    await joinCall(call.net, p1);
    await call.join();
    await settle();
    assert.deepEqual(call.requested[0].video, adaptiveVideoConstraints(2));
    assert.equal(adaptiveVideoConstraints(2).width.ideal, 1280);
    for (const key of [p2, p3]) await joinCall(call.net, key);
    await settle();
    assert.deepEqual(call.camera.constraints.at(-1), adaptiveVideoConstraints(4));
    assert.equal(call.camera.constraints.at(-1).width.ideal, 640);
    await joinCall(call.net, p4);
    await settle();
    assert.equal(call.camera.constraints.at(-1).width.ideal, 480);
    // Unchanged counts apply nothing again
    const applied = call.camera.constraints.length;
    await joinCall(call.net, p4, { muted: true });
    await settle();
    assert.equal(call.camera.constraints.length, applied);
  } finally {
    await call.close();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

test('the SFU control plane lives under the page base the runtime states, not the document\'s own path', async () => {
  // Regression: the base was read from `tendril.base`, which the runtime never had, so every call
  // went to './_tendril/...' of whatever URL the page was open at
  const seen = [];
  
  const doFetch = async (url, init) => { seen.push({ url, method: init.method }); return { ok: true, status: 200, json: async () => ({ sessionId: 's1' }) }; };
  const origWindow = globalThis.window, origLocation = globalThis.location;
  globalThis.window = fake({ tendril: { identity: { base: 'https://page.example/p/commons/' } } });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'https://page.example/p/commons/deeper/route' } });
  try {
    assert.deepEqual(await pageSfuApi(undefined, fake(doFetch))('join', { body: { callId: 'main' } }), { sessionId: 's1' });
    assert.deepEqual(await pageSfuApi('https://other.example/p/x/', fake(doFetch))('heartbeat'), { sessionId: 's1' });
    assert.deepEqual(seen, [
      { url: 'https://page.example/p/commons/_tendril/peers/sfu/join', method: 'POST' },
      { url: 'https://other.example/p/x/_tendril/peers/sfu/heartbeat', method: 'POST' },
    ]);
  } finally {
    globalThis.window = origWindow;
    Object.defineProperty(globalThis, 'location', { configurable: true, value: origLocation });
  }
});
