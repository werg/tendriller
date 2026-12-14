import { createServer, type Server } from "node:http";
import { build } from "../../scripts/lib/esbuild.mjs";
import { test, expect } from "@playwright/test";

let origin: string;

// Two real RTCPeerConnections joined by Chronolog's in-band Perfect Negotiation, where the
// impolite side's first renegotiation offer is lost (as when the other side drops it while it
// still verifies this device). Then the polite side adds its own track: both sides wait in
// have-local-offer until Chronolog's stall watchdog (RENEGOTIATION_STALL_MS without progress)
// rolls the stuck offers back, reports media.onNegotiationFailed, and the browser renegotiates.
const GLARE_PAGE = `<!doctype html><meta charset="utf-8"><title>Glare</title><body><script type="module">
  import { openWebRtcConnection } from '/call-bundle.js';
  const params = new URLSearchParams(location.search);
  const pcs = [];
  const tracked = config => { const pc = new RTCPeerConnection(config); pcs.push(pc); return pc; };
  function queue() {
    const items = []; let wake = null;
    return { push(v) { items.push(v); wake?.(); wake = null; },
      async *messages() { while (true) { if (items.length) { yield items.shift(); continue; } await new Promise(r => { wake = r; }); } } };
  }
  const qA = queue(), qB = queue();
  const sigA = { messages: qA.messages(), async send(v) { qB.push(structuredClone(v)); }, close() {} };
  const sigB = { messages: qB.messages(), async send(v) { qA.push(structuredClone(v)); }, close() {} };
  const [rtcA, rtcB] = await Promise.all([
    openWebRtcConnection({ role: 'offerer', signaling: sigA, createPeerConnection: tracked }),
    openWebRtcConnection({ role: 'answerer', signaling: sigB, createPeerConnection: tracked }),
  ]);
  const inBand = {};
  let dropNextOfferFromB = params.get('mode') !== 'glare';
  inBand.a = rtcA.session.attachInBandSignaling({ polite: true,
    async send(msg) { const c = structuredClone(msg); queueMicrotask(() => { void inBand.b.receive(c); }); } });
  inBand.b = rtcB.session.attachInBandSignaling({ polite: false,
    async send(msg) {
      if (dropNextOfferFromB && msg.kind === 'description' && msg.description.type === 'offer') { dropNextOfferFromB = false; return; }
      const c = structuredClone(msg); queueMicrotask(() => { void inBand.a.receive(c); });
    } });
  window.received = { a: 0, b: 0 };
  window.failures = [];
  rtcA.session.media.onNegotiationFailed(event => { window.failures.push({ side: 'a', ...event }); });
  rtcB.session.media.onNegotiationFailed(event => { window.failures.push({ side: 'b', ...event }); });
  rtcA.session.media.onTrack(() => { window.received.a++; });
  rtcB.session.media.onTrack(() => { window.received.b++; });
  const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  if (params.get('mode') === 'glare') {
    // Both sides add camera and microphone at the same moment: offers cross.
    window.bSenders = [];
    for (const t of media.getTracks()) { rtcA.session.media.addTrack(t.clone(), media); window.bSenders.push(rtcB.session.media.addTrack(t.clone(), media)); }
    // The call room's recovery (call/media.resend): the sender sends again on fresh transceivers.
    window.resendFromB = () => {
      for (const sender of window.bSenders.splice(0)) rtcB.session.media.removeTrack(sender);
      for (const t of media.getTracks()) window.bSenders.push(rtcB.session.media.addTrack(t.clone(), media));
    };
  } else {
    const [track] = media.getAudioTracks();
    rtcB.session.media.addTrack(track.clone(), media);
    await new Promise(r => setTimeout(r, 300));
    rtcA.session.media.addTrack(track.clone(), media);
  }
  window.states = () => pcs.map(pc => pc.signalingState);
  window.receivers = () => pcs.map(pc => pc.getReceivers().filter(r => r.track).map(r => r.track.kind + ':' + (r.track.muted ? 'muted' : 'live')).sort().join(','));
  window.liveReceived = () => pcs.map(pc => pc.getReceivers().filter(r => r.track && !r.track.muted).length);
  window.glareReady = true;
</script></body>`;
let server: Server;

test.beforeAll(async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { mountCallRoom, renderTabTakeoverBanner } from './docs/tutorial/shared/ui/call-room.mjs';
        export { openWebRtcConnection } from '@chronolog/peer-session/webrtc';
      `,
      resolveDir: new URL("../..", import.meta.url).pathname,
      loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    alias: {
      "@tendriller/core/authority": new URL("../../contract/authority.mjs", import.meta.url).pathname,
    },
    write: false,
  });

  server = createServer((req, res) => {
    if (req.url?.startsWith("/glare")) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(GLARE_PAGE);
      return;
    }
    if (req.url === "/call-bundle.js") {
      res.writeHead(200, { "Content-Type": "text/javascript" });
      res.end(bundle.outputFiles[0].text);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html>
<html lang="en">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Call Room E2E</title>
<body style="margin:0;padding:12px">
  <main id="alice"></main>
  <script type="module">
    import { mountCallRoom, openWebRtcConnection } from '/call-bundle.js';

    const aliceKey = '1'.repeat(64);
    const bobKey = '2'.repeat(64);
    const scribeKey = '3'.repeat(64);
    const coachKey = '4'.repeat(64);

    // Real Chromium <-> Chromium WebRTC connection using our upgraded trickle ICE + Perfect Negotiation!
    function queue() {
      const items = []; let wake = null; let closed = false;
      return {
        push(v) { if (!closed) { items.push(v); wake?.(); wake = null; } },
        async *messages() {
          while (true) {
            if (items.length) { yield items.shift(); continue; }
            if (closed) return;
            await new Promise(r => { wake = r; });
          }
        },
        close() { closed = true; wake?.(); wake = null; },
      };
    }
    const qA = queue(), qB = queue();
    const sigA = { messages: qA.messages(), async send(v) { qB.push(structuredClone(v)); }, close: () => qA.close() };
    const sigB = { messages: qB.messages(), async send(v) { qA.push(structuredClone(v)); }, close: () => qB.close() };

    const [rtcA, rtcB] = await Promise.all([
      openWebRtcConnection({ role: 'offerer', signaling: sigA }),
      openWebRtcConnection({ role: 'answerer', signaling: sigB }),
    ]);

    const inBand = { a: null, b: null };
    inBand.a = rtcA.session.attachInBandSignaling({
      polite: true,
      async send(msg) { const c = structuredClone(msg); queueMicrotask(() => { void inBand.b.receive(c); }); },
    });
    inBand.b = rtcB.session.attachInBandSignaling({
      polite: false,
      async send(msg) { const c = structuredClone(msg); queueMicrotask(() => { void inBand.a.receive(c); }); },
    });

    // Shared in-memory signal bus simulating Chronolog session.signals.
    const subs = new Set();
    const makeSignals = authorId => ({
      async send(topic, payload) {
        for (const s of subs) if (!s.topics || s.topics.includes(topic)) s.push({ authorId, topic, payload });
      },
      subscribe({ topics, signal }) {
        const items = []; let wake = null; let closed = false;
        const entry = { topics, push(v) { if (!closed) { items.push(v); wake?.(); wake = null; } } };
        subs.add(entry);
        const stop = () => { closed = true; subs.delete(entry); wake?.(); wake = null; };
        signal?.addEventListener('abort', stop, { once: true });
        return { async *[Symbol.asyncIterator]() {
          try { while (true) { if (items.length) { yield items.shift(); continue; } if (closed || signal?.aborted) return; await new Promise(r => { wake = r; }); } }
          finally { stop(); }
        } };
      },
    });

    const stop = new AbortController();
    const aliceSignals = makeSignals(aliceKey);
    const bobSignals = makeSignals(bobKey);
    // The page's presence (core session/presence.mjs): the others' states, with a \`call\` section while in the call
    const presenceEntries = new Map(), presenceListeners = new Set(), ownSections = new Map();
    // Each device here runs one session (tab): its presence member names it, and its link carries the same id
    const sessionOf = device => device.slice(0, 1).repeat(32);
    const announce = (device, state) => {
      if (state) presenceEntries.set(device, { device, session: sessionOf(device), online: true, state, topics: [], links: [], issuedAtMs: Date.now(), expiresAtMs: Date.now() + 30_000 });
      else presenceEntries.delete(device);
      for (const fn of presenceListeners) fn([...presenceEntries.values()]);
    };
    const presence = {
      available: true, self: aliceKey, ttlMs: 30_000,
      async set(section, value) { if (value == null) ownSections.delete(section); else ownSections.set(section, value); },
      section: name => ownSections.get(name) ?? null,
      fits: () => true,
      entries: () => [...presenceEntries.values()],
      online: () => [...presenceEntries.values()],
      // Each online session of the other devices: the call addresses the session in it
      members: () => [...presenceEntries.values()],
      get: device => presenceEntries.get(device),
      onChange(fn) { presenceListeners.add(fn); return () => presenceListeners.delete(fn); },
    };
    window.commands = [];
    window.bobReceivedData = [];
    window.bobReceivedTracks = 0;

    rtcB.session.media.onTrack(({ track }) => {
      if (track) window.bobReceivedTracks += 1;
    });
    rtcB.session.streams.onStream(stream => {
      void (async () => {
        for await (const data of stream.messages(stop.signal)) {
          window.bobReceivedData.push(data instanceof Uint8Array ? Array.from(data) : data);
        }
      })();
    });

    const bobPeerHandle = {
      peerId: bobKey,
      peerSession: sessionOf(bobKey),
      connectionId: 'conn-1',
      transportKind: 'direct',
      media: rtcA.session.media,
      streams: rtcA.session.streams,
      signal: rtcA.signal,
    };
    const attachment = {
      rtc: {
        peers: () => [bobPeerHandle],
        getPeer: (id, peerSession) => (id === bobKey && peerSession === bobPeerHandle.peerSession ? bobPeerHandle : undefined),
        onPeer(fn) { fn({ type: 'connected', peer: bobPeerHandle }); return () => {}; },
        // Bob's link is already open: holding it resolves at once
        async connect() {},
        release() {},
      },
    };
    const sensorListeners = new Map();
    const registeredSensors = new Set();
    const runtime = {
      on(type, fn) { let s = sensorListeners.get(type); if (!s) sensorListeners.set(type, s = new Set()); s.add(fn); return () => s.delete(fn); },
      sensors: {
        register(spec) {
          const ctrl = new AbortController();
          const h = { kind: spec.kind, signal: ctrl.signal, setState() {}, unregister() { if (!ctrl.signal.aborted) { ctrl.abort(); registeredSensors.delete(h); } } };
          registeredSensors.add(h);
          return h;
        },
        async wakeLock() { return { async release() {} }; },
      },
    };
    window.activeSensorsCount = () => registeredSensors.size;
    window.emitStopSensors = () => { for (const fn of sensorListeners.get('sensors_stopped') ?? []) fn(); };

    const session = {
      identity: { publicKey: aliceKey },
      signal: stop.signal,
      signals: aliceSignals,
      presence,
      async command(name, input) { window.commands.push({ name, input }); return {}; },
      // The page's members name the speakers: Alice chose a name, Bob did not (anonymous).
      async members() { return [{ principalHex: aliceKey, displayName: 'Alice', capabilities: ['writer'] }, { principalHex: bobKey, capabilities: ['writer'] }]; },
    };

    const ui = await mountCallRoom({
      runtime,
      session,
      attachment,
      container: document.querySelector('#alice'),
      title: 'Weekly Standup',
      transcription: 'off',
      agentAudio: 'ask',
    });
    window.ui = ui;

    // Bob and two agents (scribe=transcript, coach=audio) are in the call.
    announce(bobKey, { call: { id: 'main', mode: 'av', muted: false, camera: true } });
    announce(scribeKey, { who: { kind: 'agent', label: '@scribe' }, call: { id: 'main', mode: 'transcript', handle: 'scribe' } });
    announce(coachKey, { who: { kind: 'agent', label: '@coach' }, call: { id: 'main', mode: 'audio', handle: 'coach' } });

    window.triggerTranscript = async () => {
      await bobSignals.send('call/transcript.final', {
        callId: 'main', utteranceId: 'u-bob-1', seq: 1,
        text: 'Hey @scribe, note that we shipped trickle ICE.', startedAtMs: Date.now(), endedAtMs: Date.now() + 1500,
      });
    };
    window.bobLeaves = () => announce(bobKey, null);
    window.tileLabels = () => [...document.querySelectorAll('.tr-tile-label')].map(node => node.textContent);
    // Bob's link was open before his presence arrived: Alice's room must still take his media from it
    window.bobSendsCamera = async () => {
      const media = await navigator.mediaDevices.getUserMedia({ video: true });
      rtcB.session.media.addTrack(media.getVideoTracks()[0], media);
    };
    window.liveVideoFromBob = () => {
      const tile = [...document.querySelectorAll('.tr-tile')].find(node => node.querySelector('.tr-tile-label')?.textContent === 'Anonymous \\u00b7 2222');
      const stream = tile?.querySelector('video')?.srcObject;
      return stream?.getVideoTracks().filter(track => track.readyState === 'live' && !track.muted).length ?? 0;
    };

    window.sendWhiteboardBytes = () => {
      const ds = ui.room.dataStream('whiteboard', { ordered: false, maxRetransmits: 0 });
      ds.send(new Uint8Array([42, 43, 44]));
    };

    window.e2eReady = true;
  </script>
</body>
</html>`);
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

test.afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test("mountCallRoom negotiates real WebRTC media tracks, custom binary data stream, per-person captions, and cleans up sensors", async ({ page }) => {
  await page.goto(origin);
  await page.waitForFunction(() => (window as any).e2eReady === true, { timeout: 15_000 });

  // Lobby shows title + ready agents before joining.
  await expect(page.getByRole("heading", { name: "Weekly Standup" })).toBeVisible();
  await expect(page.getByText("@scribe (transcript)")).toBeVisible();
  await expect(page.getByText("@coach (audio)")).toBeVisible();

  // No name to type: the lobby shows the name Alice chose as a page member.
  await expect(page.getByText("You’ll appear as Alice.")).toBeVisible();
  await expect(page.getByPlaceholder("Enter your display name")).toHaveCount(0);
  // Click Join call (real trusted gesture -> acquires fake camera/mic).
  await page.getByRole("button", { name: "Join call" }).click();

  // Active call stage renders video tiles, honest agent modality pills, and zero horizontal overflow!
  await expect(page.getByText("Alice (You)")).toBeVisible();
  await expect(page.getByText("@scribe · Transcript only")).toBeVisible();
  await expect(page.getByText("@coach · Audio requested")).toBeVisible();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Verify real RTP audio + video tracks arrived at Peer B over in-band Perfect Negotiation!
  await page.waitForFunction(() => (window as any).bobReceivedTracks >= 2, { timeout: 10_000 });

  // Verify custom binary data stream works over the same WebRTC peer connection!
  await page.evaluate(() => (window as any).sendWhiteboardBytes());
  await page.waitForFunction(() => (window as any).bobReceivedData.length >= 1, { timeout: 10_000 });
  expect(await page.evaluate(() => (window as any).bobReceivedData[0])).toEqual([42, 43, 44]);

  // Media flows the other way too: Bob's link opened before his presence named his session in the
  // call, and Alice's tile for him plays the camera he sends over it.
  await page.evaluate(() => (window as any).bobSendsCamera());
  await expect.poll(() => page.evaluate(() => (window as any).liveVideoFromBob()), { timeout: 10_000 }).toBe(1);

  // Our own presence came back over the signal bus: the grid shows Alice once, as herself; Bob,
  // a member without a name, is anonymous with his key's alias.
  expect(await page.evaluate(() => (window as any).tileLabels())).toEqual(["Alice (You)", "Anonymous · 2222"]);

  // Verify per-person transcript.
  await page.evaluate(() => (window as any).triggerTranscript());
  await expect(page.getByText("Hey @scribe, note that we shipped trickle ICE.")).toBeVisible();

  // Verify explicit agent audio consent button updates disclosure pill.
  await page.getByRole("button", { name: "Allow audio" }).click();
  await expect(page.getByText("@coach · Listening to audio")).toBeVisible();

  // Bob leaves the call: his tile goes at once.
  await page.evaluate(() => (window as any).bobLeaves());
  await expect.poll(() => page.evaluate(() => (window as any).tileLabels())).toEqual(["Alice (You)"]);

  // Verify Stop sensors cleanly leaves the call and releases all sensor registrations.
  expect(await page.evaluate(() => (window as any).activeSensorsCount())).toBeGreaterThan(0);
  await page.evaluate(() => (window as any).emitStopSensors());
  await expect(page.getByRole("button", { name: "Join call" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).activeSensorsCount())).toBe(0);
});

test("a lost renegotiation offer is rolled back by Chronolog's stall watchdog, reported, and renegotiated", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto(`${origin}/glare`);
  await page.waitForFunction(() => (window as any).glareReady === true, { timeout: 15_000 });
  // The failure the call template hit: both ends stuck, nothing received (until the stall window).
  await page.waitForTimeout(4_000);
  expect(await page.evaluate(() => (window as any).states())).toEqual(["have-local-offer", "have-local-offer"]);
  expect(await page.evaluate(() => (window as any).received)).toEqual({ a: 0, b: 0 });
  // RENEGOTIATION_STALL_MS (10 s) without progress: rolled back, reported, renegotiated.
  await page.waitForFunction(() => (window as any).received.a >= 1 && (window as any).received.b >= 1, { timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => (window as any).states()), { timeout: 10_000 }).toEqual(["stable", "stable"]);
  const failures = await page.evaluate(() => (window as any).failures);
  expect(failures.length).toBeGreaterThanOrEqual(1);
  expect(failures.every((f: any) => f.reason === "stalled" && f.signalingState === "have-local-offer")).toBe(true);
});

// Chromium: after the polite side rolls back its own offer to take the other side's (ordinary
// Perfect Negotiation glare), its receivers for the other side's tracks stay muted although RTP
// arrives, so the call showed no picture or sound. The call room recovers by asking the sender to
// send its tracks again on fresh transceivers (call/media.resend), as this test does by hand.
test("crossing renegotiation offers may leave the polite side's receivers muted; the sender's resend makes both sides live", async ({ page }) => {
  await page.goto(`${origin}/glare?mode=glare`);
  await page.waitForFunction(() => (window as any).glareReady === true, { timeout: 15_000 });
  await expect.poll(() => page.evaluate(() => (window as any).states()), { timeout: 10_000 }).toEqual(["stable", "stable"]);
  await page.waitForTimeout(3_000);
  // The quirk is a race: some runs leave one or both of the polite side's receivers muted, some
  // recover by themselves. The impolite side's receivers are always live; the resend must end
  // with both sides live either way.
  const [polite, impolite] = await page.evaluate(() => (window as any).receivers());
  expect(polite).toMatch(/^audio:(muted|live),video:(muted|live)$/);
  expect(impolite).toBe("audio:live,video:live");
  await page.evaluate(() => (window as any).resendFromB());
  await expect.poll(() => page.evaluate(() => (window as any).liveReceived()), { timeout: 10_000 }).toEqual([2, 2]);
});
