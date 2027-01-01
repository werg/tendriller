import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { NativePeerHandles } from '@tendriller/core/log-peers';
import type { PeerDataStream } from '@chronolog/peer-session/webrtc';
import { callCommands, callQueries, callSignalTopics, callImports, callBindings, mergeUtterances } from '../../docs/tutorial/shared/helpers/call-domain.ts';
import { createRtpAudioPublisher, createRtpAudioReceiver, encodeWavPcm16, resampleInt16 } from '../../docs/tutorial/shared/media/native-audio.ts';
import { followCall, type HeardUtterance } from '../../docs/tutorial/shared/media/call-agent.ts';
import { adaptiveVideoConstraints, createMediaRoom, type RoomSession } from '../../docs/tutorial/shared/media/call-room.ts';
import { pageSfuApi } from '../../docs/tutorial/shared/media/sfu-transport.ts';
import { presenceNetwork, sessionOf } from './presence-fixture.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

type Signals = NonNullable<RoomSession['signals']>;
type Frame = ReturnType<Signals['subscribe']> extends AsyncIterable<infer F> ? F : never;
type PresenceNet = ReturnType<typeof presenceNetwork>;

interface SignalSubscriber {
  topics?: readonly string[];
  push(frame: Frame): void;
}

interface FakeTrack {
  kind: string;
  id: string;
  enabled: boolean;
  readyState: string;
  muted: boolean;
  constraints?: MediaTrackConstraints[];
  applyConstraints?(c: MediaTrackConstraints): Promise<void>;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
  emit(type: string): void;
  stop(): void;
}

interface FakeSender {
  track: FakeTrack;
}

interface FakeNegotiationFailure {
  reason: string;
  signalingState: string;
  failures: number;
}

interface FakePeer {
  peerId: string;
  connectionId: string;
  added: FakeSender[];
  removed: FakeSender[];
  media: {
    owner?: FakePeer;
    available: boolean;
    addTrack(track: MediaStreamTrack | FakeTrack, stream?: MediaStream): FakeSender;
    removeTrack(sender: unknown): void;
    onTrack(fn: (event: { track: MediaStreamTrack; streams: readonly MediaStream[] }) => void): () => void;
    onNegotiationFailed?: (fn: (event: FakeNegotiationFailure) => void) => () => void;
  };
  streams: { available: boolean };
  deliver(track: FakeTrack, streamId?: string): void;
}

interface RecordedAudioTrack {
  speaker: { speakerId: string; displayName: string };
  stream: unknown;
}

interface OpenedStreamRecord {
  label: string;
  opts?: Record<string, unknown>;
  readyState: string;
  sent: Uint8Array[];
  send(d: Uint8Array): void;
  messages(): AsyncGenerator<never, void, unknown>;
  close(): void;
}

interface MockSfuOptions {
  e2ee?: unknown;
  onAnnounce?: () => void;
  onUsageLimit?: (info: { continueSfu: boolean }) => void;
}

interface MockSfu {
  options: MockSfuOptions;
  followed: string[];
  disposed: boolean;
  started: boolean;
  kind: 'sfu';
  peers(): never[];
  getPeer(): undefined;
  onPeer(): () => boolean;
  announcement(): { session: string; tracks: never[] };
  start(): Promise<void>;
  follow(list: readonly { peerId: string }[]): void;
  dispose(): Promise<void>;
}

/** A partial page runtime: a media room only subscribes to its events. */
const fakeRuntime = (): NonNullable<Window['tendril']> =>
  fake<NonNullable<Window['tendril']>>({ on: () => () => {} });

/** For sessions that only listen: following a call writes nothing until asked. */
const command = async (): Promise<never> => assert.fail('no write expected');

/** Device `key` is in call 'main' (its `call` presence section), as a person or, with `handle`, an agent. */
async function joinCall(
  net: PresenceNet,
  key: string,
  call: Record<string, unknown> = {},
  { agent }: { agent?: string } = {},
): Promise<void> {
  const presence = net.presence(key);
  if (agent) await presence.set('who', { label: `@${agent}`, kind: 'agent' });
  await presence.set('call', { id: 'main', mode: 'av', ...(agent ? { handle: agent } : {}), ...call });
}

const leaveCall = (net: PresenceNet, key: string): Promise<unknown> =>
  net.presence(key).set('call', null);

interface PresenceStateRecord {
  call?: Record<string, unknown>;
  who?: Record<string, unknown>;
}

const presenceState = (net: PresenceNet, key: string): PresenceStateRecord =>
  present(net.entry(key)?.state as PresenceStateRecord | undefined);

const callState = (net: PresenceNet, key: string): Record<string, unknown> =>
  present(presenceState(net, key).call);

function makeSignalBus() {
  const subs = new Set<SignalSubscriber>();
  return {
    createPort(authorId: string): Signals {
      const sessionId = `session-${authorId.slice(0, 4)}-${Math.random()}`;
      let sequence = 0;
      return {
        async send(topic, payload) {
          const frame = { authorId, sessionId, sequence: ++sequence, topic, payload } as Frame;
          for (const sub of subs) {
            if (!sub.topics || sub.topics.includes(topic)) sub.push(frame);
          }
        },
        subscribe({ topics, signal } = {}) {
          const queue: Frame[] = [];
          let wake: (() => void) | null = null;
          let closed = false;
          const entry: SignalSubscriber = {
            topics,
            push(item: Frame) {
              if (!closed) {
                queue.push(item);
                wake?.();
                wake = null;
              }
            },
          };
          subs.add(entry);
          const stop = (): void => {
            closed = true;
            subs.delete(entry);
            wake?.();
            wake = null;
          };
          signal?.addEventListener('abort', stop, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              try {
                while (true) {
                  if (queue.length > 0) {
                    yield queue.shift() as Frame;
                    continue;
                  }
                  if (closed || signal?.aborted) return;
                  await new Promise<void>(resolve => {
                    wake = () => resolve(undefined);
                  });
                }
              } finally {
                stop();
              }
            },
          };
        },
      };
    },
  };
}

class FakeMediaStream {
  tracks: FakeTrack[];
  constructor(tracks: Iterable<FakeTrack> = []) {
    this.tracks = [...tracks];
  }
  getTracks(): FakeTrack[] { return [...this.tracks]; }
  getVideoTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === 'video'); }
  getAudioTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === 'audio'); }
  addTrack(t: FakeTrack): void { this.tracks.push(t); }
  removeTrack(t: FakeTrack): void { this.tracks = this.tracks.filter(x => x !== t); }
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
  type RtpPacket = { payload: Uint8Array; sequenceNumber: number; timestamp: number; payloadType: number; ssrc: number };
  const listeners = new Set<(pkt: RtpPacket) => void>();
  const fakeRtpTrack = {
    kind: 'audio',
    onRtp(fn: (pkt: RtpPacket) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const receiver = createRtpAudioReceiver(fakeRtpTrack, {
    defaultSampleRate: 16000,
    decodeOpus: payload => new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2),
  });
  const iter = receiver.utterances({ sampleRate: 16000, silenceMs: 200, minVoicedMs: 100 })[Symbol.asyncIterator]();
  const voicedBytes = new Uint8Array(sample48k.buffer, sample48k.byteOffset, sample48k.byteLength);
  const silentBytes = new Uint8Array(960 * 2);
  let seq = 0;
  const emit = (bytes: Uint8Array): void => {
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
  const written: unknown[] = [];
  const pubTrack = { writeRtp(pkt: unknown) { written.push(pkt); }, stop() {} };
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
    members: () => [
      { principalHex: aliceKey, displayName: 'Alice', capabilities: ['writer'] },
      { principalHex: bobKey, capabilities: ['writer'] },
    ],
  };
  // The page's peer mesh (`owner.rtc` of openNativePage): the agent holds links to the people in
  // the call and lets them go when they leave.
  type PeerEvent = { type: string; peer: Record<string, unknown> };
  const peerListeners = new Set<(event: PeerEvent) => void>();
  const connects: string[] = [], releases: string[] = [];
  let unsubscribed = 0;
  const rtc = {
    // Each link is to the participant's session in the call
    async connect(peerId: string, session?: string) { assert.equal(session, sessionOf(peerId)); connects.push(peerId); },
    release(peerId: string, session?: string) { assert.equal(session, sessionOf(peerId)); releases.push(peerId); },
    peers: () => [],
    onPeer(fn: (event: PeerEvent) => void) { peerListeners.add(fn); return () => { unsubscribed++; peerListeners.delete(fn); }; },
  };
  const alicePort = bus.createPort(aliceKey);
  const bobPort = bus.createPort(bobKey);

  const utterances: HeardUtterance[] = [];
  const audioTracks: RecordedAudioTrack[] = [];
  const roster = [{ id: 'ag_1', handle: 'scribe', public_key: agentKey, is_primary: true }];

  assert.throws(() => followCall(agentSession, { mode: 'audio' }), /direct peers/);
  assert.throws(() => followCall({ ...agentSession, presence: undefined }, {}), /presence/);
  const call = followCall(agentSession, {
    handle: 'scribe',
    mode: 'audio',
    rtc: fake<NativePeerHandles>(rtc as unknown as Parameters<typeof fake<NativePeerHandles>>[0]), // partial: the links a call opens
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
  assert.deepEqual(callState(net, agentKey), { id: 'main', mode: 'audio', handle: 'scribe' });
  assert.deepEqual(presenceState(net, agentKey).who, { label: '@scribe', kind: 'agent' });

  // It holds a link to each person in the call
  assert.deepEqual(connects, [aliceKey, bobKey]);

  // Alice approved: her link's audio track is attributed to her, and a data stream opens on it
  const trackCallbacks = new Set<(event: { track: { kind: string; onRtp: () => () => void } }) => void>();
  const opened: { label: string; options: unknown }[] = [];
  const alice = {
    peerId: aliceKey,
    peerSession: sessionOf(aliceKey),
    connectionId: 'link-1',
    transportKind: 'direct',
    signal: stop.signal,
    media: {
      available: true,
      onTrack(fn: (event: { track: { kind: string; onRtp: () => () => void } }) => void) {
        trackCallbacks.add(fn);
        return () => trackCallbacks.delete(fn);
      },
    },
    streams: {
      available: true,
      onStream: () => () => {},
      open: (label: string, options?: unknown) => { opened.push({ label, options }); return { label }; },
    },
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
  assert.equal((net.entry(agentKey)?.state as PresenceStateRecord | undefined)?.call, undefined, 'close() takes the agent out of the call');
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
  assert.equal(callState(net, agentKey).mode, 'transcript');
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

  const addedTracks: { track: unknown }[] = [];
  const removedSenders: unknown[] = [];
  const openedStreams: OpenedStreamRecord[] = [];
  const agentPeer = {
    peerId: agentKey,
    media: {
      available: true,
      addTrack(track: unknown) { const s = { track }; addedTracks.push(s); return s; },
      removeTrack(sender: unknown) { removedSenders.push(sender); },
      onTrack: () => () => {},
    },
    streams: {
      available: true,
      open(label: string, opts?: Record<string, unknown>): PeerDataStream {
        const ch: OpenedStreamRecord = {
          label,
          opts,
          readyState: 'open',
          sent: [],
          send(d: Uint8Array) { this.sent.push(d); },
          messages: async function* () {},
          close() {},
        };
        openedStreams.push(ch);
        return fake<PeerDataStream>(ch as unknown as Parameters<typeof fake<PeerDataStream>>[0]); // partial stream
      },
      onStream: () => () => {},
    },
  };

  const transport = {
    kind: 'direct' as const,
    peers: () => [agentPeer],
    getPeer: (id: string) => (id === agentKey ? agentPeer : undefined),
    onPeer: (fn: (event: { type: 'connected' | 'disconnected'; peer: typeof agentPeer }) => void) => {
      fn({ type: 'connected', peer: agentPeer });
      return () => {};
    },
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
    const audioRequests: { agentKey: string; handle: string | null; mode: string }[] = [];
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

function fakeTrack(kind: string): FakeTrack {
  const listeners = new Map<string, Set<() => void>>();
  return {
    kind, id: `${kind}-${Math.random()}`, enabled: true, readyState: 'live', muted: false,
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type) { for (const fn of listeners.get(type) ?? []) fn(); },
    stop() { this.readyState = 'ended'; },
  };
}

function fakePeer(peerId: string, connectionId: string): FakePeer {
  const trackListeners = new Set<(event: { track: FakeTrack; streams: { id: string }[] }) => void>();
  const peer: FakePeer = {
    peerId, connectionId, added: [], removed: [],
    media: {
      available: true,
      addTrack(track) { const sender = { track: track as FakeTrack }; peer.added.push(sender); return sender; },
      removeTrack(sender) { peer.removed.push(sender as FakeSender); },
      onTrack(fn) {
        const listener = fn as unknown as (event: { track: FakeTrack; streams: { id: string }[] }) => void;
        trackListeners.add(listener);
        return () => trackListeners.delete(listener);
      },
    },
    streams: { available: false },
    deliver(track, streamId = 'cam') { for (const fn of trackListeners) fn({ track, streams: [{ id: streamId }] }); },
  };
  peer.media.owner = peer;
  return peer;
}

test('createMediaRoom: own presence never becomes a remote tile, Leave leaves the grid, and a replacement link keeps its media', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const me = '1'.repeat(3904), bob = '2'.repeat(3904);
  const stop = new AbortController();
  const peerListeners = new Set<(event: { type: 'connected' | 'disconnected'; peer: FakePeer }) => void>();
  const current = new Map<string, FakePeer>();
  const transport = {
    kind: 'direct' as const,
    peers: () => [...current.values()],
    getPeer: (id: string) => current.get(id),
    onPeer(fn: (event: { type: 'connected' | 'disconnected'; peer: FakePeer }) => void) {
      peerListeners.add(fn);
      for (const peer of current.values()) fn({ type: 'connected', peer });
      return () => peerListeners.delete(fn);
    },
  };
  const emit = (type: 'connected' | 'disconnected', peer: FakePeer): void => {
    for (const fn of peerListeners) fn({ type, peer });
  };
  const origNav = globalThis.navigator, origStream = globalThis.MediaStream;
  const audio = fakeTrack('audio'), video = fakeTrack('video');
  const localStream = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [video], getTracks: () => [audio, video] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return localStream; } } } });
  globalThis.MediaStream = fake<typeof MediaStream>(FakeMediaStream as unknown as Parameters<typeof fake<typeof MediaStream>>[0]);
  try {
    const room = createMediaRoom({
      runtime: fakeRuntime(),
      session: {
        identity: { publicKey: me },
        signal: stop.signal,
        signals: bus.createPort(me),
        presence: net.presence(me),
        members: () => [{ principalHex: bob, displayName: 'Bob' }],
      },
      direct: transport,
      transcription: 'off',
      allowSyntheticGesture: true,
    });
    await room.join({ isTrusted: true });
    await joinCall(net, bob);
    await new Promise(r => setTimeout(r, 10));
    // Our own presence (published on join) is never a remote participant: only Bob is.
    assert.deepEqual(callState(net, me), { id: 'main', mode: 'av', muted: false, camera: true, speaking: false, saving: false });
    assert.deepEqual(room.snapshot().participants.map(p => p.displayName), ['Bob']);

    // Bob's first link; then a replacement link connects BEFORE the old one reports disconnected.
    const first = fakePeer(bob, 'c1');
    current.set(bob, first); emit('connected', first);
    assert.equal(first.added.length, 2, 'camera and microphone sent on the first link');
    const second = fakePeer(bob, 'c2');
    current.set(bob, second); emit('connected', second);
    emit('disconnected', first);
    assert.equal(second.added.length, 2, 'the replacement link gets its own senders');
    const remoteVideo = fakeTrack('video'), remoteAudio = fakeTrack('audio');
    second.deliver(remoteAudio); second.deliver(remoteVideo);
    const tile = room.snapshot().participants[0];
    assert.equal(tile.mediaAvailable, true);
    assert.deepEqual(tile.stream?.getTracks(), [remoteAudio, remoteVideo], 'the old link\'s late disconnect does not drop the new media');

    // A screen share arrives as a second video track; it goes after the camera in the tile's stream.
    const screen = fakeTrack('video');
    await joinCall(net, bob, { camera: true, screen: 'screen' });
    await new Promise(r => setTimeout(r, 10));
    second.deliver(screen, 'screen');
    assert.deepEqual(room.snapshot().participants[0].stream?.getVideoTracks(), [remoteVideo, screen]);
    // The share stops: its receiver track is muted and leaves the tile's stream.
    const tileStream = room.snapshot().participants[0].stream;
    screen.muted = true; screen.emit('mute');
    assert.deepEqual(room.snapshot().participants[0].stream?.getVideoTracks(), [remoteVideo]);
    assert.equal(room.snapshot().participants[0].stream, tileStream, 'the tile keeps one MediaStream, changed in place');
    // A camera that comes back after the share started still goes first.
    remoteVideo.muted = true; remoteVideo.emit('mute');
    screen.muted = false; screen.emit('unmute');
    remoteVideo.muted = false; remoteVideo.emit('unmute');
    assert.deepEqual(tileStream?.getVideoTracks(), [remoteVideo, screen]);
    screen.muted = true; screen.emit('mute');

    // Bob leaves: gone from the grid at once, and no longer sent our camera and microphone.
    await leaveCall(net, bob);
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(room.snapshot().participants, []);
    assert.equal(second.removed.length, 2);

    // A peer whose presence has not arrived (it may be an agent that never asked for audio) gets nothing until it joins.
    const carol = '3'.repeat(3904), carolLink = fakePeer(carol, 'c3');
    current.set(carol, carolLink); emit('connected', carolLink);
    assert.equal(carolLink.added.length, 0);
    await joinCall(net, carol);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(carolLink.added.length, 2);
    await room.dispose();
    assert.equal((net.entry(me)?.state as PresenceStateRecord | undefined)?.call, undefined, 'leaving takes this device out of the call');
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
  let members: { principalHex: string; displayName?: string; capabilities: string[] }[] = [
    { principalHex: me, displayName: 'Avery', capabilities: ['writer'] },
    { principalHex: bob, capabilities: ['writer'] },
  ];
  const changes = new Set<() => void>();
  const commands: string[] = [];
  const session = {
    identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me),
    async members() { return members; },
    onChange(fn: () => void) { changes.add(fn); return () => changes.delete(fn); },
    async command(name: string) { commands.push(name); return {}; },
  };
  const origNav = globalThis.navigator;
  const audio = fakeTrack('audio');
  const local = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return local; } } } });
  try {
    const room = createMediaRoom({
      runtime: fakeRuntime(),
      session,
      direct: { kind: 'direct', peers: () => [], getPeer: () => undefined, onPeer: () => () => {} },
      transcription: 'off',
      allowSyntheticGesture: true,
    });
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
    const labels = (): Record<string, string> => Object.fromEntries(room.snapshot().participants.map(p => [p.peerId, p.displayName]));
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
  const heard: HeardUtterance[] = [];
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

test('createMediaRoom holds a direct link to each participant while joined, retries a failed one later, and lets them go', async () => {
  const bus = makeSignalBus(), net = presenceNetwork();
  const me = '1'.repeat(3904), bob = '2'.repeat(3904), agent = '4'.repeat(3904);
  const stop = new AbortController();
  const connects: string[] = [], releases: string[] = [];
  const origNav = globalThis.navigator;
  const audio = fakeTrack('audio');
  const localStream = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return localStream; } } } });
  try {
    const room = createMediaRoom({
      runtime: fakeRuntime(),
      session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
      // Every attempt fails here, even with TURN
      direct: {
        kind: 'direct', peers: () => [], getPeer: () => undefined, onPeer: () => () => {},
        release: (peerId: string) => releases.push(peerId),
        connect: async (peerId: string) => { connects.push(peerId); throw Object.assign(Error('timed out'), { code: 'LOG_RTC_TIMEOUT' }); },
      },
      transcription: 'off', allowSyntheticGesture: true, agentAudio: 'ask',
    });
    // Before joining, nobody is asked
    await joinCall(net, bob);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(connects, []);
    await room.join({ isTrusted: true }, { video: false });
    // An agent nobody approved is not asked
    await joinCall(net, agent, { mode: 'audio' }, { agent: 'coach' });
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(connects, [bob]);
    assert.equal(room.snapshot().participants.find(p => p.peerId === bob)?.transportKind, 'failed');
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
  globalThis.MediaStream = fake<typeof MediaStream>(FakeMediaStream as unknown as Parameters<typeof fake<typeof MediaStream>>[0]);
  try {
    const peer = fakePeer(bob, 'a-link');
    const failed = new Set<(event: FakeNegotiationFailure) => void>();
    // Chronolog's PeerMediaController reports a stalled renegotiation (rolled back to stable).
    peer.media.onNegotiationFailed = fn => { failed.add(fn); return () => failed.delete(fn); };
    const fail = (failures: number): void => {
      for (const fn of failed) fn({ reason: 'stalled', signalingState: 'have-local-offer', failures });
    };
    const room = createMediaRoom({
      runtime: fakeRuntime(),
      session: { identity: { publicKey: alice }, signal: stop.signal, signals: bus.createPort(alice), presence: net.presence(alice) },
      direct: {
        kind: 'direct', peers: () => [peer], getPeer: (id: string) => (id === bob ? peer : undefined),
        onPeer: (fn: (event: { type: 'connected' | 'disconnected'; peer: FakePeer }) => void) => { fn({ type: 'connected', peer }); return () => {}; },
      },
      transcription: 'off', allowSyntheticGesture: true,
    });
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
    assert.equal(room.snapshot().participants.find(p => p.peerId === bob)?.negotiationFailures, 1);
    assert.equal(peer.removed.length, 0);
    // A second stall on the same link: Alice sends her tracks again on fresh transceivers.
    fail(2);
    assert.equal(room.snapshot().participants.find(p => p.peerId === bob)?.negotiationFailures, 2);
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
  globalThis.MediaStream = fake<typeof MediaStream>(FakeMediaStream as unknown as Parameters<typeof fake<typeof MediaStream>>[0]);
  const requests: Frame[] = [];
  void (async () => {
    for await (const frame of bus.createPort(bob).subscribe({ topics: [callSignalTopics.mediaResend], signal: stop.signal })) {
      requests.push(frame);
    }
  })();
  try {
    const peer = fakePeer(bob, 'b-link');
    const audio = fakeTrack('audio');
    const local = { id: 'local', getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() { return local; } } } });
    const room = createMediaRoom({
      runtime: fakeRuntime(),
      session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
      direct: {
        kind: 'direct', peers: () => [peer], getPeer: (id: string) => (id === bob ? peer : undefined),
        onPeer: (fn: (event: { type: 'connected' | 'disconnected'; peer: FakePeer }) => void) => { fn({ type: 'connected', peer }); return () => {}; },
      },
      transcription: 'off', allowSyntheticGesture: true, resendAfterMs: 30,
    });
    await room.join({ isTrusted: true }, { video: false });
    // Bob's presence says his camera is on, but only his audio ever plays here.
    await joinCall(net, bob, { camera: true });
    const heard = fakeTrack('audio'); peer.deliver(heard);
    await new Promise(r => setTimeout(r, 2_300));
    assert.equal(requests.filter(f => (f.payload as { to?: string })?.to === bob).length, 1, 'one resend request, then the rate limit');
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
  globalThis.MediaStream = fake<typeof MediaStream>(FakeMediaStream as unknown as Parameters<typeof fake<typeof MediaStream>>[0]);
  const rooms: ReturnType<typeof createMediaRoom>[] = [];
  try {
    const make = (me: string, other: string) => {
      const audio = fakeTrack('audio'), video = fakeTrack('video');
      const peer = fakePeer(other, `${me[0]}-link`);
      const room = createMediaRoom({
        runtime: fakeRuntime(),
        session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
        direct: {
          kind: 'direct', peers: () => [peer], getPeer: (id: string) => (id === other ? peer : undefined),
          onPeer: (fn: (event: { type: 'connected' | 'disconnected'; peer: FakePeer }) => void) => { fn({ type: 'connected', peer }); return () => {}; },
        },
        transcription: 'off', allowSyntheticGesture: true, resendAfterMs: 30,
      });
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

test('call commands and read projections execute in one pinned topic', { timeout: 20_000 }, async (t: TestContext) => {
  const [{ defineApplication }, { pageClient, pageLogHost }] = await Promise.all([
    import('@chronolog/peer-session'), import('./page-log-fixture.ts'),
  ]);
  const definition = defineApplication({ id: 'call', version: '1', commands: callCommands, queries: callQueries });
  const host = pageLogHost();
  t.after(() => host.close());
  const session = pageClient(await host.open({ imports: callImports, topics: callBindings, definition }), definition);
  const device = { identity: session.identity };
  const submit = async (name: string, input: Record<string, unknown>, operationId: string) => {
    const operation = await session.command(name, input, { operationId });
    return operation.materialized();
  };
  assert.equal((await submit('callTranscriptAppend', { callId: 'planning', utteranceId: 'u1', seq: 0,
    text: '  The plan is ready.  ', startedAtMs: 0, endedAtMs: 0 }, 'utterance')).outcome, 'accepted');
  assert.equal((await submit('callNoteAdd', { callId: 'planning', kind: 'decision', text: 'Proceed' }, 'note')).outcome, 'accepted');
  const state = (await session.query('callState', { callId: 'planning' })).value as {
    utterances: { text: string; author: string; displayName?: string; startedAtMs: number; endedAtMs: number }[];
    notes: { author: string; displayName?: string; kind: string }[];
  };
  assert.equal(state.utterances[0].text, 'The plan is ready.');
  // Entries keep their author's key and no name: renderers label them from members().
  assert.equal(state.utterances[0].author, device.identity.id);
  assert.equal(state.utterances[0].displayName, undefined);
  assert.equal(state.notes[0].author, device.identity.id);
  assert.equal(state.notes[0].displayName, undefined);
  assert.equal(state.utterances[0].startedAtMs, 0);
  assert.equal(state.utterances[0].endedAtMs, 0);
  assert.equal(state.notes[0].kind, 'decision');
  assert.deepEqual((await session.query('callTranscript', { callId: 'planning' })).value, state.utterances);
  const invalid = await submit('callTranscriptAppend', { callId: 'planning', utteranceId: 'u2', seq: 1,
    text: 'invalid interval', startedAtMs: 200, endedAtMs: 100 }, 'invalid');
  assert.equal(invalid.outcome, 'rejected');
  assert.equal(invalid.rejectionCode, 'CALL_UTTERANCE_INTERVAL_INVALID');
  assert.equal(((await session.query('callTranscript', {})).value as unknown[]).length, 1);
});

interface IceStatus {
  turn: boolean;
  sfuAvailable: boolean;
  error: string | null;
}

// A call room over fakes: a direct mesh whose `connect` resolves (or rejects, as a link that
// could not be made even with TURN), and an SFU factory that records what the room asked for.
// The browser can seal what it sends through the SFU, unless `encrypts` is false.
function sfuCall({ sfuAvailable, failDirect = false, video = true, encrypts = true }: { sfuAvailable: boolean; failDirect?: boolean; video?: boolean; encrypts?: boolean }) {
  const origSender = Object.getOwnPropertyDescriptor(globalThis, 'RTCRtpSender');
  class EncodingSender { createEncodedStreams(): void {} }
  Object.defineProperty(globalThis, 'RTCRtpSender', { configurable: true, value: encrypts ? EncodingSender : class {} });
  const net = presenceNetwork(), bus = makeSignalBus(), stop = new AbortController();
  const me = 'a'.repeat(3904);
  const connects: string[] = [], sfus: MockSfu[] = [];
  const iceListeners = new Set<(status: IceStatus) => void>();
  let ice: IceStatus = { turn: true, sfuAvailable, error: null };
  const constraintsApplied: MediaTrackConstraints[] = [];
  const camera = {
    ...fakeTrack('video'),
    constraints: constraintsApplied,
    applyConstraints(c: MediaTrackConstraints) { constraintsApplied.push(c); return Promise.resolve(); },
  };
  const mic = fakeTrack('audio');
  const requested: MediaStreamConstraints[] = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia(constraints: MediaStreamConstraints) {
          requested.push(constraints);
          const tracks = [mic, ...(constraints.video ? [camera] : [])];
          return {
            id: 'local',
            getAudioTracks: () => [mic],
            getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
            getTracks: () => tracks,
          };
        },
      },
    },
  });
  const room = createMediaRoom({
    runtime: fakeRuntime(),
    session: { identity: { publicKey: me }, signal: stop.signal, signals: bus.createPort(me), presence: net.presence(me) },
    direct: {
      kind: 'direct', peers: () => [], getPeer: () => undefined, onPeer: () => () => {}, release() {},
      connect: async (peerId: string) => {
        connects.push(peerId);
        if (failDirect) throw Object.assign(Error('no route'), { code: 'LOG_RTC_TIMEOUT' });
      },
    },
    createSfu: (options: MockSfuOptions) => {
      const sfu: MockSfu = {
        options, followed: [], disposed: false, started: false,
        kind: 'sfu', peers: () => [], getPeer: () => undefined, onPeer: () => () => false,
        announcement: () => ({ session: 'sfu-session', tracks: [] }),
        async start() { this.started = true; options.onAnnounce?.(); },
        follow(list) { this.followed = list.map(info => info.peerId); },
        async dispose() { this.disposed = true; },
      };
      sfus.push(sfu);
      return sfu;
    },
    iceStatus: async () => ice,
    onIceStatus: (listener: (status: IceStatus) => void) => {
      iceListeners.add(listener);
      return () => iceListeners.delete(listener);
    },
    transcription: 'off', allowSyntheticGesture: true,
  });
  const people = (n: number): string[] => Array.from({ length: n }, (_, i) => String(i + 1).repeat(3904));
  return {
    net, room, me, connects, sfus, camera, requested, people,
    setIce(next: Partial<IceStatus>) { ice = { ...ice, ...next }; for (const fn of iceListeners) fn(ice); },
    join: () => room.join({ isTrusted: true }, { video }),
    async close() {
      await room.dispose(); stop.abort();
      if (origSender) Object.defineProperty(globalThis, 'RTCRtpSender', origSender);
      else Reflect.deleteProperty(globalThis, 'RTCRtpSender');
    },
  };
}

/** The call makes its keys before it moves to the SFU. */
async function movedToSfu(call: ReturnType<typeof sfuCall>): Promise<void> {
  for (let left = 500; left > 0 && call.room.snapshot().transportKind !== 'sfu'; left--) await new Promise(r => setTimeout(r, 10));
  assert.equal(call.room.snapshot().transportKind, 'sfu');
}

const settle = (): Promise<void> => new Promise(r => setTimeout(r, 20));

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
    await movedToSfu(call);
    assert.equal(call.sfus.length, 1);
    assert.ok(call.sfus[0].options.e2ee, 'nothing goes through the SFU unsealed');
    assert.equal(call.sfus[0].started, true);
    assert.equal(call.room.snapshot().transportKind, 'sfu');
    assert.deepEqual(call.sfus[0].followed.sort(), [p1, p2, p3, p4, p5, p6].sort());
    // Its presence tells the others where to pull its media from
    assert.deepEqual(callState(call.net, call.me).sfu, { session: 'sfu-session', tracks: [] });
    // The SFU stops on a used-up allowance: back to the mesh, and not tried again
    call.sfus[0].options.onUsageLimit?.({ continueSfu: false });
    await settle();
    assert.equal(call.sfus[0].disposed, true);
    const snap = call.room.snapshot();
    assert.equal(snap.transportKind, 'direct');
    assert.equal(snap.sfuStopped, 'usage');
    assert.equal(snap.sfuAvailable, false);
    assert.equal(callState(call.net, call.me).sfu, undefined);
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
      if (sfuAvailable) await movedToSfu(call);
      assert.deepEqual(call.connects, [bob]);
      assert.equal(call.sfus.length, sfuAvailable ? 1 : 0);
      assert.equal(call.room.snapshot().transportKind, sfuAvailable ? 'sfu' : 'direct');
      if (!sfuAvailable) {
        assert.equal(call.room.snapshot().participants[0].transportKind, 'failed');
        // The host gains an SFU (its ICE policy says so): the failed link moves the call there
        call.setIce({ sfuAvailable: true });
        await movedToSfu(call);
        assert.equal(call.sfus.length, 1);
        assert.equal(call.room.snapshot().transportKind, 'sfu');
      }
    } finally {
      await call.close();
    }
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
});

test('call room: a browser that cannot encrypt is refused by the SFU and told so, once it would need it', async () => {
  const origNav = globalThis.navigator;
  const call = sfuCall({ sfuAvailable: true, encrypts: false });
  try {
    const people = call.people(6);
    for (const key of people.slice(0, 5)) await joinCall(call.net, key);
    await call.join();
    await settle();
    assert.equal(call.room.snapshot().sfuStopped, null, 'a call that direct links carry says nothing');
    await joinCall(call.net, people[5]!);
    await settle();
    const snap = call.room.snapshot();
    assert.equal(snap.sfuStopped, 'e2ee_unsupported');
    assert.equal(snap.transportKind, 'direct');
    assert.equal(call.sfus.length, 0);
  } finally {
    await call.close();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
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
      if (sfuAvailable) await movedToSfu(call);
      const snap = call.room.snapshot();
      if (sfuAvailable) {
        assert.equal(snap.notice, null);
        assert.ok(call.requested[0].video, 'the camera is asked for');
        assert.equal(snap.transportKind, 'sfu');
      } else {
        assert.equal(call.requested[0].video, false, 'no camera is asked for');
        assert.equal(snap.videoEnabled, false);
        assert.equal(snap.notice?.code, 'mesh_full');
        assert.match(snap.notice?.message ?? '', /audio only/);
        assert.equal(callState(call.net, call.me).mode, 'audio');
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
    assert.equal((call.camera.constraints.at(-1)?.width as { ideal?: number } | undefined)?.ideal, 640);
    await joinCall(call.net, p4);
    await settle();
    assert.equal((call.camera.constraints.at(-1)?.width as { ideal?: number } | undefined)?.ideal, 480);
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
  const seen: { url: string; method?: string }[] = [];
  const doFetch = async (url: string, init?: RequestInit) => {
    seen.push({ url, method: init?.method });
    return { ok: true, status: 200, json: async () => ({ sessionId: 's1' }) };
  };
  const origWindow = globalThis.window, origLocation = globalThis.location;
  globalThis.window = fake<typeof window>({ tendril: { identity: { base: 'https://page.example/p/commons/' } } });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: 'https://page.example/p/commons/deeper/route' } });
  try {
    assert.deepEqual(await pageSfuApi(undefined, fake<typeof fetch>(doFetch as unknown as Parameters<typeof fake<typeof fetch>>[0]))('join', { body: { callId: 'main' } }), { sessionId: 's1' });
    assert.deepEqual(await pageSfuApi('https://other.example/p/x/', fake<typeof fetch>(doFetch as unknown as Parameters<typeof fake<typeof fetch>>[0]))('heartbeat'), { sessionId: 's1' });
    assert.deepEqual(seen, [
      { url: 'https://page.example/p/commons/_tendril/peers/sfu/join', method: 'POST' },
      { url: 'https://other.example/p/x/_tendril/peers/sfu/heartbeat', method: 'POST' },
    ]);
  } finally {
    globalThis.window = origWindow;
    Object.defineProperty(globalThis, 'location', { configurable: true, value: origLocation });
  }
});
