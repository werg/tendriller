// Direct links between members of a page log: Chronolog's peer mesh as every page session runs it
// (`openLogPage({ peers })`, `session/log-peers.mjs`), here natively with real Werift connections
// over loopback, signalled through the page log's own signed signals: members link by themselves,
// facts cross a link while the service pull is paused, who may be asked for, and a native call
// agent (`followCall`, mode 'audio') that receives a person's audio and opens a data stream to
// them over its link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import { createNativeAudioTrack, createNativePeerConnection } from '@chronolog/peer-session/webrtc-native';
import { nativePeerHandles } from '../../session/log-peers.mjs';
import { followCall } from '../../docs/tutorial/shared/media/call-agent.mjs';
import { joinWindowGroup } from '../../docs/tutorial/shared/helpers/window-group.mjs';
import { createRtpAudioPublisher } from '../../docs/tutorial/shared/media/native-audio.mjs';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';

const LOOPBACK = { iceInterfaceAddresses: { udp4: '127.0.0.1' }, iceUseIpv6: false, iceUseTcp: false };
const PEERS = { createPeerConnection: configuration => createNativePeerConnection(configuration, LOOPBACK), retry: { baseMs: 200, maxMs: 2_000 } };
// The page's one topic (a page log needs one)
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

/** A page with its owner's device and a second member's (an agent account), both on the mesh. */
async function twoMembers(t, /** @type {{ gate?: Parameters<ReturnType<typeof pageLogHost>['open']>[0]['gate'] }} */ { gate } = {}) {
  const host = pageLogHost();
  const owner = await host.open({ ...PAGE, peers: PEERS, syncIntervalMs: 500 });
  const agent = await host.open({ ...PAGE, account: 'agent:scribe', peers: PEERS, syncIntervalMs: 500, ...(gate ? { gate } : {}) });
  await host.syncAll();
  await until(() => owner.app.isReader(agent.app.publicKeyHex) && agent.app.isReader(owner.app.publicKeyHex), 'both members');
  t.after(() => host.close());
  return { host, owner, agent };
}

test('two members link by themselves and carry a fact over the link while the service pull is paused', { timeout: 120_000 }, async t => {
  const gate = { paused: false };
  const { owner, agent } = await twoMembers(t, { gate });
  // Presence names the other member online; the mesh dials it as a ring neighbour
  await until(() => owner.app.peers.list().some(info => info.peer === agent.app.publicKeyHex && info.reasons.includes('neighbour')), 'the owner links the agent', 60_000);
  await until(() => agent.app.peers.list().some(info => info.peer === owner.app.publicKeyHex), 'the agent links the owner', 60_000);
  assert.equal(owner.app.peers.enabled, true);

  gate.paused = true;
  const receivedBefore = agent.app.peers.list().find(info => info.peer === owner.app.publicKeyHex).facts.factsReceived;
  const op = await owner.app.submit({ updates: [{ topic: 'notes', input: { text: 'over the link' } }] });
  await op.materialized();
  const notes = await until(async () => {
    const state = agent.app.topic('notes');
    return Array.isArray(state) && state.some(note => note?.text === 'over the link') ? state : null;
  }, 'the fact reaches the agent over the link', 30_000);
  // Every pull the agent tried meanwhile was refused: the fact came over its link
  const link = agent.app.peers.list().find(info => info.peer === owner.app.publicKeyHex);
  assert.ok(link.facts.factsReceived > receivedBefore, 'the link counts the fact the owner pushed');
  assert.equal(link.facts.rejected, 0);
  assert.equal(notes.filter(note => note?.text === 'over the link').length, 1);
  gate.paused = false;
});

test('a role another member gives over a link reaches this device\'s status at once, with no service request', { timeout: 120_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  const owner = await host.open({ ...PAGE, peers: PEERS, syncIntervalMs: 500 });
  // The agent's device syncs on nothing but what it hears: no timer
  const gate = { paused: false };
  const requests = [];
  const agent = await host.open({ ...PAGE, account: 'agent:scribe', peers: PEERS, gate, requests });
  await host.syncAll();
  await until(() => owner.app.isReader(agent.app.publicKeyHex) && agent.app.isReader(owner.app.publicKeyHex), 'both members');
  await until(() => owner.app.peers.list().some(info => info.peer === agent.app.publicKeyHex) && agent.app.peers.list().some(info => info.peer === owner.app.publicKeyHex), 'the members link', 60_000);
  await until(() => agent.app.status.canAuthor === true, 'the agent writes');
  const heard = [];
  const stop = agent.app.onStatus(status => heard.push(status.canAuthor));
  t.after(() => stop());

  // The owner makes signed-in accounts the page names no other way (the agent's) readers; the fact
  // reaches the agent over its link alone
  gate.paused = true;
  const asked = requests.length;
  const res = await owner.app.session.submitAuthority([
    { relation: 'grant', subject: '@signed-in', role: 'reader', target: 'page' },
    { relation: 'revoke_grant', subject: '@signed-in', role: 'writer', target: 'page' },
  ]);
  assert.equal(res.ok, true);
  await until(() => !agent.app.isWriter() && agent.app.isReader(), 'the role reaches the agent over the link', 30_000);
  // Its status says so within moments, not at a sync ten minutes on
  await until(() => heard.includes(false), 'the agent\'s status drops canAuthor', 10_000);
  assert.equal(agent.app.status.canAuthor, false);
  // Chronolog takes the change locally: the agent asked the service for nothing (no sync per fact)
  assert.deepEqual(requests.slice(asked), []);
  gate.paused = false;
});

test('a held link is to members only, never this device; native handles carry media and streams', { timeout: 120_000 }, async t => {
  const { owner, agent } = await twoMembers(t);
  const ownerPeers = nativePeerHandles(owner.app), agentPeers = nativePeerHandles(agent.app);
  t.after(() => { ownerPeers.close(); agentPeers.close(); });
  const agentSession = agent.app.signals.session, ownerSession = owner.app.signals.session;
  await assert.rejects(ownerPeers.connect(createLogIdentity().publicKeyHex, 'a'.repeat(32)), /LOG_RTC_NOT_A_MEMBER|LOG_PEERS?_/);
  await assert.rejects(ownerPeers.connect(owner.app.publicKeyHex, ownerSession), /LOG_RTC_SELF|LOG_PEERS?_/);
  await assert.rejects(ownerPeers.connect('not-a-key', agentSession), /Expected a peer device key/);
  await assert.rejects(ownerPeers.connect(agent.app.publicKeyHex, 'not-a-session'), /Expected a peer session id/);
  // A link is to one session of a device: a call that names none is refused
  await assert.rejects(ownerPeers.connect(agent.app.publicKeyHex, /** @type {any} any: deliberately no session */ (undefined)), /Expected a peer session id/);

  await Promise.all([ownerPeers.connect(agent.app.publicKeyHex, agentSession), agentPeers.connect(owner.app.publicKeyHex, ownerSession)]);
  const mine = ownerPeers.getPeer(agent.app.publicKeyHex, agentSession), theirs = agentPeers.getPeer(owner.app.publicKeyHex, ownerSession);
  assert.equal(mine.transportKind, 'direct');
  assert.equal(mine.media.available, true);
  assert.equal(theirs.streams.available, true);
  assert.ok(owner.app.peers.list().find(info => info.peer === agent.app.publicKeyHex).reasons.includes('requested'));
  // A handle names the session it links (a device's tabs and processes each link on their own)
  assert.equal(mine.peerSession, agentSession);
  assert.equal(ownerPeers.getPeer(agent.app.publicKeyHex, 'f'.repeat(32)), undefined);
  assert.equal(ownerPeers.getPeer(agent.app.publicKeyHex, /** @type {any} any: deliberately no session */ (undefined)), undefined, 'a handle is found by its session only');
  // Asking again while linked is a no-op
  await ownerPeers.connect(agent.app.publicKeyHex, agentSession);
  assert.equal(ownerPeers.peers().length, 1);
  ownerPeers.release(agent.app.publicKeyHex, agentSession);
});

test('two members with a shared window open are each other\'s viewers, linked by its group, and its drafts cross', { timeout: 120_000 }, async t => {
  const { owner, agent } = await twoMembers(t);
  const mine = joinWindowGroup(pageClient(owner), { id: 'w-notes' }), theirs = joinWindowGroup(pageClient(agent), { id: 'w-notes' });
  t.after(() => { mine.close(); theirs.close(); });
  mine.open(); theirs.open();
  // The page presence lists each in the window's group, and the mesh links them for it
  await until(() => mine.viewers().some(viewer => viewer.device === agent.app.publicKeyHex), 'the owner sees the agent viewing the window', 60_000);
  await until(() => theirs.viewers().some(viewer => viewer.device === owner.app.publicKeyHex), 'the agent sees the owner viewing the window', 60_000);
  await until(() => owner.app.peers.list().find(info => info.peer === agent.app.publicKeyHex)?.reasons.includes(`group:${mine.topic}`), 'a link for the window group', 60_000);

  const stop = new AbortController();
  t.after(() => stop.abort());
  const drafts = [];
  void (async () => { for await (const item of theirs.signals.subscribe({ topics: ['draft'], signal: stop.signal })) drafts.push(item); })();
  await until(async () => { await mine.signals.send('draft', { text: 'typing…' }); return drafts.length > 0; }, 'the draft reaches the agent', 30_000);
  assert.equal(drafts[0].authorId, owner.app.publicKeyHex);
  assert.deepEqual(drafts[0].payload, { text: 'typing…' });

  // Hiding the window leaves its group: the other side no longer lists this device
  theirs.hide();
  await until(() => !mine.viewers().some(viewer => viewer.device === agent.app.publicKeyHex), 'the agent left the window group', 60_000);
});

test('a native call agent in audio mode receives a person\'s audio over its link and opens a data stream to them', { timeout: 120_000 }, async t => {
  const { owner, agent } = await twoMembers(t);
  const personPeers = nativePeerHandles(owner.app), agentPeers = nativePeerHandles(agent.app);
  t.after(() => { personPeers.close(); agentPeers.close(); });
  const person = owner.app.publicKeyHex;

  const tracks = [];
  const call = followCall(pageClient(agent), {
    handle: 'scribe', mode: 'audio', rtc: agentPeers,
    onAudioTrack: (speaker, receiver) => tracks.push({ speaker, receiver }),
  });
  t.after(() => call.close());

  // The person joins the call (its presence's `call` section) and approved the agent's audio: their room holds the link too
  const personSession = pageClient(owner);
  await personSession.presence.set('call', { id: 'main', mode: 'av' });
  await until(() => call.participants().some(p => p.peerId === person), 'the agent sees the person in the call');
  await personPeers.connect(agent.app.publicKeyHex, agent.app.signals.session);
  await until(() => call.directPeers().includes(person), 'the agent holds a link to the person', 60_000);

  // The person sends audio: the agent gets a receiver attributed to them, with RTP flowing
  const peer = personPeers.getPeer(agent.app.publicKeyHex, agent.app.signals.session);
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
