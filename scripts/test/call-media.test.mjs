import test from 'node:test';
import assert from 'node:assert/strict';
import { callCommands, callQueries, callSignalTopics, mergeUtterances } from '../../docs/tutorial/shared/helpers/call-domain.mjs';
import { createRtpAudioPublisher, createRtpAudioReceiver, encodeWavPcm16, resampleInt16 } from '../../docs/tutorial/shared/media/native-audio.mjs';
import { followCall } from '../../docs/tutorial/shared/media/call-agent.mjs';
import { createMediaRoom } from '../../docs/tutorial/shared/media/call-room.mjs';
import { LINK_LOST_GRACE_MS, PRESENCE_EVERY_MS, createPresenceRoster } from '../../docs/tutorial/shared/media/call-presence.mjs';
import { NEGOTIATION_STALL_MS, createNegotiationWatchdog } from '../../docs/tutorial/shared/media/negotiation.mjs';

function makeSignalBus() {
  const subs = new Set();
  return {
    createPort(authorId) {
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
          const queue = [];
          let wake = null;
          let closed = false;
          const entry = {
            topics,
            push(item) { if (!closed) { queue.push(item); wake?.(); wake = null; } },
          };
          subs.add(entry);
          const stop = () => { closed = true; subs.delete(entry); wake?.(); wake = null; };
          signal?.addEventListener('abort', stop, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              try {
                while (true) {
                  if (queue.length > 0) { yield queue.shift(); continue; }
                  if (closed || signal?.aborted) return;
                  await new Promise(resolve => { wake = resolve; });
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
  const alice = 'a'.repeat(64), bob = 'b'.repeat(64);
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
  assert.equal(typeof callCommands.callProfileSet.prepare, 'function');
  assert.equal(typeof callCommands.callTranscriptAppend.prepare, 'function');
  assert.equal(typeof callCommands.callNoteAdd.prepare, 'function');
  assert.equal(typeof callQueries.callTranscript.read, 'function');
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
  const turn = (await iter.next()).value;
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

test('followCall attributes per-person transcripts, detects @handle addressing, and attaches audio only when mode=audio', async () => {
  const bus = makeSignalBus();
  const aliceKey = '1'.repeat(64);
  const bobKey = '2'.repeat(64);
  const agentKey = '3'.repeat(64);
  const stop = new AbortController();

  const peerListeners = new Set();
  let unsubscribed = 0;
  const agentSession = {
    identity: { publicKey: agentKey },
    signal: stop.signal,
    status: { connectedPeers: 2 },
    onStatus: () => () => {},
    signals: bus.createPort(agentKey),
    // As ApplicationSession.onPeerLink: the unsubscribe function is returned synchronously.
    onPeerLink(fn) { peerListeners.add(fn); return () => { unsubscribed++; peerListeners.delete(fn); }; },
  };
  const alicePort = bus.createPort(aliceKey);
  const bobPort = bus.createPort(bobKey);

  const utterances = [];
  const audioTracks = [];
  const roster = [{ id: 'ag_1', handle: 'scribe', public_key: agentKey, is_primary: true }];

  const call = followCall(agentSession, {
    handle: 'scribe',
    mode: 'audio',
    roster,
    decodeOpus: payload => new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2),
    onUtterance: u => utterances.push(u),
    onAudioTrack: (speaker, stream) => audioTracks.push({ speaker, stream }),
  });

  await alicePort.send(callSignalTopics.presence, { callId: 'main', kind: 'human', displayName: 'Alice', joined: true });
  await bobPort.send(callSignalTopics.presence, { callId: 'main', kind: 'human', displayName: 'Bob', joined: true });
  await alicePort.send(callSignalTopics.final, { callId: 'main', utteranceId: 'u-a1', seq: 1, text: 'Let us review the Q3 numbers', startedAtMs: 1000, endedAtMs: 2000 });
  await bobPort.send(callSignalTopics.final, { callId: 'main', utteranceId: 'u-b1', seq: 1, text: 'Hey @scribe, capture that as an action item', startedAtMs: 2100, endedAtMs: 3000 });

  await new Promise(r => setTimeout(r, 30));
  assert.equal(utterances.length, 2);
  assert.equal(utterances[0].displayName, 'Alice');
  assert.equal(utterances[0].speakerId, aliceKey);
  assert.equal(utterances[1].displayName, 'Bob');
  assert.deepEqual(utterances[1].addressedTo, ['scribe']);
  assert.equal(utterances[1].shouldRespond, true);

  // Verify direct Werift audio track attaches per speaker with verified identity.
  const trackCallbacks = new Set();
  const fakeLink = {
    peerIdentity: aliceKey,
    transportKind: 'direct',
    signal: stop.signal,
    media: {
      available: true,
      onTrack(fn) { trackCallbacks.add(fn); return () => trackCallbacks.delete(fn); },
    },
    streams: { available: false },
  };
  for (const fn of peerListeners) fn({ type: 'connected', link: fakeLink });
  for (const fn of trackCallbacks) fn({ track: { kind: 'audio', onRtp: () => () => {} } });

  assert.equal(audioTracks.length, 1);
  assert.equal(audioTracks[0].speaker.speakerId, aliceKey);
  assert.equal(audioTracks[0].speaker.displayName, 'Alice');

  // The agent's own presence echo is not a participant; Leave removes a participant at once.
  await bus.createPort(agentKey).send(callSignalTopics.presence, { callId: 'main', kind: 'agent', handle: 'scribe', joined: true });
  await bobPort.send(callSignalTopics.presence, { callId: 'main', kind: 'human', displayName: 'Bob', joined: false, mode: 'left' });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(call.participants().map(p => p.displayName), ['Alice']);

  await call.close();
  assert.equal(unsubscribed, 1, 'close() unsubscribes from peer links');
});

test('createMediaRoom gates agent audio on explicit approval and fans out custom data streams to direct peers', async () => {
  const bus = makeSignalBus();
  const humanKey = '4'.repeat(64);
  const agentKey = '5'.repeat(64);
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
        return ch;
      },
      onStream: () => () => {},
    },
  };

  const transport = {
    peers: () => [agentPeer],
    getPeer: id => (id === agentKey ? agentPeer : undefined),
    onPeer: fn => { fn({ type: 'connected', peer: agentPeer }); return () => {}; },
  };
  const session = {
    identity: { publicKey: humanKey },
    signal: stop.signal,
    signals: bus.createPort(humanKey),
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
      runtime: { on: () => () => {} },
      session,
      transport,
      transcription: 'off',
      agentAudio: 'ask',
      allowSyntheticGesture: true,
      onAgentAudioRequest: req => audioRequests.push(req),
    });

    // Agent announces mode: 'audio' -> room asks for consent and does NOT send audio yet.
    await bus.createPort(agentKey).send(callSignalTopics.presence, {
      callId: 'main', kind: 'agent', handle: 'coach', mode: 'audio', joined: true,
    });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(audioRequests.length, 1);
    assert.equal(audioRequests[0].handle, 'coach');

    await room.join({ isTrusted: true }, { audio: true, video: false, displayName: 'Alice' });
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

test('presence roster: own echo is never a participant, Leave is immediate, silence and lost links expire', () => {
  let clock = 1_000_000;
  const self = 'a'.repeat(64), bob = 'b'.repeat(64), carol = 'c'.repeat(64);
  const roster = createPresenceRoster({ selfKey: self, now: () => clock });
  const frame = (authorId, payload, sequence, sessionId = `s-${authorId[0]}`) =>
    ({ authorId, sessionId, sequence, topic: 'call/presence', payload: { callId: 'main', kind: 'human', joined: true, everyMs: PRESENCE_EVERY_MS, ...payload } });

  assert.equal(roster.apply(frame(self, { displayName: 'Me' }, 1)).accepted, false, 'own presence echo is ignored');
  assert.equal(roster.apply({ ...frame(bob, {}, 1), payload: { callId: 'other', joined: true } }).accepted, false, 'another call');
  roster.apply(frame(bob, { displayName: 'Bob' }, 1));
  roster.apply(frame(carol, { displayName: 'Carol' }, 1));
  assert.deepEqual(roster.current().map(item => item.displayName), ['Bob', 'Carol']);

  // Leave call: gone at once, and a late older heartbeat of the same session cannot bring Bob back.
  roster.apply(frame(bob, { displayName: 'Bob', joined: false, mode: 'left' }, 3));
  assert.deepEqual(roster.current().map(item => item.displayName), ['Carol']);
  assert.equal(roster.apply(frame(bob, { displayName: 'Bob' }, 2)).accepted, false);
  assert.deepEqual(roster.current().map(item => item.displayName), ['Carol']);
  // Rejoining (a new tab is a new signal session) counts.
  roster.apply(frame(bob, { displayName: 'Bob' }, 1, 's-bob-2'));
  assert.deepEqual(roster.current().map(item => item.displayName), ['Bob', 'Carol']);

  // Three missed heartbeats: Carol drops out.
  clock += 3 * PRESENCE_EVERY_MS - 1;
  roster.apply(frame(bob, { displayName: 'Bob' }, 2, 's-bob-2'));
  assert.deepEqual(roster.current().map(item => item.displayName), ['Bob', 'Carol']);
  clock += 1;
  assert.deepEqual(roster.current().map(item => item.displayName), ['Bob']);

  // Bob's direct link closes (his tab closed): he lapses within LINK_LOST_GRACE_MS...
  roster.linkLost(bob);
  clock += LINK_LOST_GRACE_MS - 1;
  assert.deepEqual(roster.current().map(item => item.displayName), ['Bob']);
  clock += 1;
  assert.deepEqual(roster.current(), []);
  // ...unless he heartbeats again over another link.
  roster.apply(frame(bob, { displayName: 'Bob' }, 3, 's-bob-2'));
  assert.deepEqual(roster.current().map(item => item.displayName), ['Bob']);
  // Legacy senders (no everyMs) keep the old 45 s window.
  roster.apply({ authorId: carol, topic: 'call/presence', payload: { callId: 'main', joined: true, displayName: 'Carol' } });
  clock += 44_999;
  assert.ok(roster.current().some(item => item.displayName === 'Carol'));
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
  const bus = makeSignalBus();
  const me = '1'.repeat(64), bob = '2'.repeat(64);
  const stop = new AbortController();
  const peerListeners = new Set();
  let current = new Map();
  const transport = {
    peers: () => [...current.values()],
    getPeer: id => current.get(id),
    onPeer(fn) { peerListeners.add(fn); for (const peer of current.values()) fn({ type: 'connected', peer }); return () => peerListeners.delete(fn); },
  };
  const emit = (type, peer) => { for (const fn of peerListeners) fn({ type, peer }); };
  const origNav = globalThis.navigator, origStream = globalThis.MediaStream;
  const audio = fakeTrack('audio'), video = fakeTrack('video');
  const localStream = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [video], getTracks: () => [audio, video] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return localStream; } } } });
  globalThis.MediaStream = class { constructor(tracks = []) { this.tracks = [...tracks]; } getTracks() { return [...this.tracks]; } getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); } getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); } addTrack(t) { this.tracks.push(t); } removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t); } };
  try {
    const room = createMediaRoom({ runtime: { on: () => () => {} }, session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me) },
      transport, transcription: 'off', allowSyntheticGesture: true });
    await room.join({ isTrusted: true }, { displayName: 'Me' });
    const bobPort = bus.createPort(bob);
    await bobPort.send(callSignalTopics.presence, { callId: 'main', kind: 'human', mode: 'av', displayName: 'Bob', joined: true, everyMs: PRESENCE_EVERY_MS });
    await new Promise(r => setTimeout(r, 10));
    // Our own presence (published on join) came back over the bus: still only Bob is remote.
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
    await bobPort.send(callSignalTopics.presence, { callId: 'main', kind: 'human', mode: 'av', displayName: 'Bob', joined: true, screenSharing: true, screenStreamId: 'screen', everyMs: PRESENCE_EVERY_MS });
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
    await bobPort.send(callSignalTopics.presence, { callId: 'main', kind: 'human', displayName: 'Bob', joined: false, mode: 'left' });
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(room.snapshot().participants, []);
    assert.equal(second.removed.length, 2);

    // A peer whose presence has not arrived (it may be an agent that never asked for audio) gets nothing until it joins.
    const carol = '3'.repeat(64), carolLink = fakePeer(carol, 'c3'); carolLink.media.owner = carolLink;
    current.set(carol, carolLink); emit('connected', carolLink);
    assert.equal(carolLink.added.length, 0);
    await bus.createPort(carol).send(callSignalTopics.presence, { callId: 'main', kind: 'human', mode: 'av', displayName: 'Carol', joined: true });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(carolLink.added.length, 2);
    await room.dispose();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.MediaStream = origStream;
  }
});

test('createMediaRoom asks the session to retry direct WebRTC for a relayed participant that could use it', async () => {
  const bus = makeSignalBus();
  const me = '1'.repeat(64), bob = '2'.repeat(64), blocked = '3'.repeat(64);
  const stop = new AbortController();
  let reconsidered = 0;
  const origNav = globalThis.navigator, origPc = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class { close() {} };
  const audio = fakeTrack('audio');
  const localStream = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return localStream; } } } });
  try {
    const room = createMediaRoom({ runtime: { on: () => () => {} }, session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me) },
      transport: { peers: () => [], getPeer: () => undefined, onPeer: () => () => {}, reconsider: () => { reconsidered++; } },
      transcription: 'off', allowSyntheticGesture: true });
    await room.join({ isTrusted: true }, { video: false, displayName: 'Me' });
    // A relayed participant that cannot open direct connections is not worth a retry.
    await bus.createPort(blocked).send(callSignalTopics.presence, { callId: 'main', kind: 'human', mode: 'av', displayName: 'Blocked', joined: true, direct: false });
    await new Promise(r => setTimeout(r, 1_200));
    assert.equal(reconsidered, 0);
    await bus.createPort(bob).send(callSignalTopics.presence, { callId: 'main', kind: 'human', mode: 'av', displayName: 'Bob', joined: true, direct: true });
    await new Promise(r => setTimeout(r, 1_200));
    assert.equal(reconsidered, 1, 'one retry, then the next one waits 30 s');
    assert.equal(room.snapshot().participants.find(p => p.displayName === 'Bob').transportKind, 'relay');
    await room.dispose();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    globalThis.RTCPeerConnection = origPc;
  }
});

class FakePeerConnection extends EventTarget {
  constructor() { super(); this.signalingState = 'stable'; this.connectionState = 'new'; this.localDescription = null; this.remoteDescription = null; this.calls = []; }
  set(state, extra = {}) { Object.assign(this, extra); if (extra.signalingState) this.dispatchEvent(new Event('signalingstatechange')); if (extra.connectionState) this.dispatchEvent(new Event('connectionstatechange')); }
  async setLocalDescription(description) {
    this.calls.push(description.type);
    if (description.type === 'rollback') this.set(null, { signalingState: 'stable', localDescription: this.remoteDescription ? { type: 'answer', sdp: 'prev' } : null });
  }
  async setRemoteDescription(description) {
    this.calls.push(`remote-${description.type}`);
    if (description.type === 'rollback') this.set(null, { signalingState: 'stable', remoteDescription: { type: 'answer', sdp: 'a0' } });
  }
}

test('negotiation watchdog rolls back a renegotiation offer that is never answered, and never the initial connection offer', async () => {
  const timers = [];
  const recovered = [];
  const watchdog = createNegotiationWatchdog({
    create: () => new FakePeerConnection(),
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); },
    onRecover: event => recovered.push(event.stalls),
  });
  const fire = async () => { const timer = timers.shift(); timer.fn(); await new Promise(r => setTimeout(r, 0)); return timer.ms; };
  const pc = watchdog.createPeerConnection({});
  // The connection attempt's own offer is left alone, however long it waits.
  pc.set(null, { signalingState: 'have-local-offer', localDescription: { type: 'offer', sdp: 'initial' } });
  assert.equal(timers.length, 0);
  pc.set(null, { remoteDescription: { type: 'answer', sdp: 'a0' }, signalingState: 'stable' });
  pc.set(null, { connectionState: 'connected' });

  // A renegotiation answered in time is untouched.
  pc.set(null, { signalingState: 'have-local-offer', localDescription: { type: 'offer', sdp: 'o1' } });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, NEGOTIATION_STALL_MS);
  pc.set(null, { signalingState: 'stable' });
  assert.equal(timers.length, 0);

  // An unanswered one is rolled back after the stall time, then each further stall waits longer.
  pc.set(null, { signalingState: 'have-local-offer', localDescription: { type: 'offer', sdp: 'o2' } });
  assert.equal(await fire(), NEGOTIATION_STALL_MS);
  assert.deepEqual(pc.calls, ['rollback']);
  assert.equal(pc.signalingState, 'stable');
  pc.set(null, { signalingState: 'have-local-offer', localDescription: { type: 'offer', sdp: 'o3' } });
  assert.equal(await fire(), 2 * NEGOTIATION_STALL_MS);
  assert.deepEqual(recovered, [1, 2]);
  // An offer replaced in the meantime (a new negotiation) restarts the wait instead.
  pc.set(null, { signalingState: 'have-local-offer', localDescription: { type: 'offer', sdp: 'o4' } });
  pc.localDescription = { type: 'offer', sdp: 'o5' };
  await fire();
  assert.deepEqual(pc.calls, ['rollback', 'rollback']);
  assert.equal(timers.length, 1);
  // An offer this side received but never answered is rolled back too.
  pc.set(null, { signalingState: 'have-remote-offer', remoteDescription: { type: 'offer', sdp: 'r1' } });
  await fire();
  assert.deepEqual(pc.calls, ['rollback', 'rollback', 'remote-rollback']);
  // A completed negotiation resets the backoff.
  pc.set(null, { signalingState: 'have-local-offer', localDescription: { type: 'offer', sdp: 'o6' } });
  pc.set(null, { remoteDescription: { type: 'answer', sdp: 'a6' }, signalingState: 'stable' });
  pc.set(null, { signalingState: 'have-local-offer', localDescription: { type: 'offer', sdp: 'o7' } });
  assert.equal(timers.at(-1).ms, NEGOTIATION_STALL_MS);
  pc.set(null, { signalingState: 'closed' });
  assert.equal(timers.length, 0);
  assert.deepEqual(watchdog.connections(), []);
  watchdog.close();
});

test('createMediaRoom: a received track that never starts asks the sender to send again on fresh transceivers', async () => {
  const bus = makeSignalBus();
  const alice = '1'.repeat(64), bob = '2'.repeat(64);
  const stop = new AbortController();
  const origNav = globalThis.navigator, origStream = globalThis.MediaStream;
  globalThis.MediaStream = class { constructor(tracks = []) { this.tracks = [...tracks]; } getTracks() { return [...this.tracks]; } addTrack(t) { this.tracks.push(t); } removeTrack(t) { this.tracks = this.tracks.filter(x => x !== t); } };
  const rooms = [];
  try {
    const make = (me, other) => {
      const audio = fakeTrack('audio'), video = fakeTrack('video');
      const peer = fakePeer(other, `${me[0]}-link`); peer.media.owner = peer;
      const room = createMediaRoom({ runtime: { on: () => () => {} }, session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me) },
        transport: { peers: () => [peer], getPeer: id => (id === other ? peer : undefined), onPeer: fn => { fn({ type: 'connected', peer }); return () => {}; } },
        transcription: 'off', allowSyntheticGesture: true, resendAfterMs: 30 });
      rooms.push(room);
      return { room, peer, local: { id: `${me[0]}-local`, getAudioTracks: () => [audio], getVideoTracks: () => [video], getTracks: () => [audio, video] } };
    };
    const a = make(alice, bob), b = make(bob, alice);
    for (const side of [a, b]) {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return side.local; } } } });
      await side.room.join({ isTrusted: true }, { displayName: side === a ? 'Alice' : 'Bob' });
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
