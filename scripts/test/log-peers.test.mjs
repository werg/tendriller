// Direct WebRTC links between members of a page log (`session/log-peers.mjs`, natively
// `session/log-peers-native.mjs`) with real Werift
// connections over loopback, signalled through the page log's own signals: who may connect, how a
// failure is reported, and a native call agent (`followCall`, mode 'audio') that receives a
// person's audio and opens a data stream to them over its link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import { createNativeAudioTrack } from '@chronolog/peer-session/webrtc-native';
import { openNativeLogPeers } from '../../session/log-peers-native.mjs';
import { followCall } from '../../docs/tutorial/shared/media/call-agent.mjs';
import { createRtpAudioPublisher } from '../../docs/tutorial/shared/media/native-audio.mjs';
import { callSignalTopics } from '../../docs/tutorial/shared/helpers/call-domain.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

const LOOPBACK = { iceInterfaceAddresses: { udp4: '127.0.0.1' }, iceUseIpv6: false, iceUseTcp: false };
// The page's one topic (a page log needs one); the links do not touch it
const PAGE = { imports: { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload] }; } };' }, topics: { notes: { module: 'app/notes', initialState: [] } } };
const until = async (check, label, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};

/** A page with its owner's device and a second member's (an agent account), both synced. */
async function twoMembers(t) {
  const host = pageLogHost();
  const owner = await host.open({ ...PAGE, sql: false });
  const agent = await host.open({ ...PAGE, account: 'agent:scribe', sql: false });
  await host.syncAll();
  await until(() => owner.app.isReader(agent.app.publicKeyHex) && agent.app.isReader(owner.app.publicKeyHex), 'both members');
  t.after(() => host.close());
  return { host, owner, agent };
}

test('two members connect directly once both ask; others and this device are refused and stay on the relay', { timeout: 120_000 }, async t => {
  const { owner, agent } = await twoMembers(t);
  const ownerPeers = openNativeLogPeers(owner.app, { native: LOOPBACK });
  const agentPeers = openNativeLogPeers(agent.app, { native: LOOPBACK });
  t.after(() => Promise.all([ownerPeers.close(), agentPeers.close()]));
  const seen = [];
  ownerPeers.onLinks(links => seen.push(links.map(link => link.phase).join(',')));

  // Members only, and never itself: Chronolog's LOG_RTC rules, reported as a relay with a reason
  await assert.rejects(ownerPeers.connect(createLogIdentity().publicKeyHex), /LOG_RTC_NOT_A_MEMBER/);
  await assert.rejects(ownerPeers.connect(owner.app.publicKeyHex), /LOG_RTC_SELF/);
  assert.deepEqual(ownerPeers.links().map(link => [link.phase, link.kind, link.reason]), [['failed', 'relay', 'direct_failed'], ['failed', 'relay', 'direct_failed']]);

  // Both ask: one link each side, listed with its media and data channels
  await Promise.all([ownerPeers.connect(agent.app.publicKeyHex), agentPeers.connect(owner.app.publicKeyHex)]);
  const mine = ownerPeers.getPeer(agent.app.publicKeyHex), theirs = agentPeers.getPeer(owner.app.publicKeyHex);
  assert.equal(mine.transportKind, 'direct');
  assert.equal(mine.media.available, true);
  assert.equal(theirs.streams.available, true);
  assert.ok(seen.some(phases => phases.includes('connected')));
  // Asking again while connected is a no-op
  await ownerPeers.connect(agent.app.publicKeyHex);
  assert.equal(ownerPeers.peers().length, 1);

  // A closed link leaves both sides
  const gone = new Promise(resolve => agentPeers.onPeer(({ type }) => { if (type === 'disconnected') resolve(); }));
  await ownerPeers.disconnect(agent.app.publicKeyHex);
  assert.equal(ownerPeers.getPeer(agent.app.publicKeyHex), undefined);
  await gone;
  assert.equal(agentPeers.peers().length, 0);
});

test('a native call agent in audio mode receives a person\'s audio over its link and opens a data stream to them', { timeout: 120_000 }, async t => {
  const { owner, agent } = await twoMembers(t);
  const personPeers = openNativeLogPeers(owner.app, { native: LOOPBACK });
  const agentPeers = openNativeLogPeers(agent.app, { native: LOOPBACK });
  t.after(() => Promise.all([personPeers.close(), agentPeers.close()]));
  const person = owner.app.publicKeyHex;

  const tracks = [];
  const call = followCall(pageClient(agent), {
    handle: 'scribe', mode: 'audio', rtc: agentPeers,
    onAudioTrack: (speaker, receiver) => tracks.push({ speaker, receiver }),
  });
  t.after(() => call.close());

  // The person is in the call and approved the agent's audio: their room asks for the link too
  const personSession = pageClient(owner);
  await personSession.signals.send(callSignalTopics.presence, { callId: 'main', kind: 'human', mode: 'av', joined: true, direct: true, everyMs: 5_000, atMs: Date.now() }, { ttlMs: 15_000 });
  await until(() => call.participants().some(p => p.peerId === person), 'the agent sees the person in the call');
  await personPeers.connect(agent.app.publicKeyHex);
  await until(() => call.directPeers().includes(person), 'the agent holds a link to the person', 60_000);

  // The person sends audio: the agent gets a receiver attributed to them, with RTP flowing
  const peer = personPeers.getPeer(agent.app.publicKeyHex);
  const audio = createNativeAudioTrack();
  peer.media.addTrack(audio.raw);
  // 20 ms frames of a stand-in codec (the receiver hands RTP payloads on as they come)
  const publisher = createRtpAudioPublisher(audio, { sampleRate: 48_000, encodeOpus: frame => new Uint8Array(frame.buffer, frame.byteOffset, 40) });
  const speaking = setInterval(() => publisher.write(new Int16Array(4_800).fill(1_000)), 100);
  t.after(() => { clearInterval(speaking); publisher.close(); });
  const { speaker, receiver } = await until(() => tracks[0], 'the agent receives the person\'s audio track', 30_000);
  assert.equal(speaker.speakerId, person);
  const packets = receiver.rtp[Symbol.asyncIterator]();
  const first = await Promise.race([packets.next(), new Promise((_, reject) => setTimeout(() => reject(Error('no RTP within 20 s')), 20_000))]);
  assert.equal(first.value.payload.byteLength, 40);

  // The agent opens a data stream to the person, who reads what it sends
  const incoming = new Promise(resolve => peer.streams.onStream(resolve));
  const outbound = call.openDataStream(person, 'notes');
  const inbound = await incoming;
  await until(() => outbound.readyState === 'open', 'the data stream opens');
  const reader = inbound.messages()[Symbol.asyncIterator]();
  outbound.send(new TextEncoder().encode('summary ready'));
  assert.equal(new TextDecoder().decode((await reader.next()).value), 'summary ready');
});
