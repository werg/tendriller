import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSfuKeyManager,
  decryptSfuFrame,
  deriveSfuEpochMaterial,
  encryptSfuFrame,
  escapeAnnexB,
  keepSenderEpoch,
  ReplayWindow,
  sfuE2eeWorkerUrl,
  unencryptedHeaderLength,
  unescapeAnnexB,
  type SfuE2eeKeySignalPayload,
  type SfuE2eeWantSignalPayload,
} from '../../docs/tutorial/shared/media/sfu-e2ee.ts';

describe('SFU E2EE media frame cipher & PQ key distribution', () => {
  it('finds the transform Worker on the page\'s origin from wherever this code was loaded', () => {
    const page = 'https://notes.example';
    const at = (module: string) => sfuE2eeWorkerUrl(module, page)?.href;
    assert.equal(at('https://notes.example/_tendril/sdk/chunks/chunk-1.mjs'), 'https://notes.example/_tendril/sdk/kit-media-sfu-e2ee-worker.mjs');
    assert.equal(at('https://static.example/_tendril/runtime/abc/sdk/chunks/chunk-1.mjs'), 'https://notes.example/_tendril/runtime/abc/sdk/kit-media-sfu-e2ee-worker.mjs');
    assert.equal(at('https://notes.example/_publications/3/page.mjs'), 'https://notes.example/_tendril/sdk/kit-media-sfu-e2ee-worker.mjs');
    assert.equal(sfuE2eeWorkerUrl('file:///kit/media/sfu-e2ee.mjs', undefined), null);
  });

  it('preserves codec headers while encrypting payloads across Opus, VP8, H.264, and VP9/AV1', async () => {
    const rawKey = new Uint8Array(32);
    crypto.getRandomValues(rawKey);
    const sender = await deriveSfuEpochMaterial(rawKey, 'call-1', 'alice', 1);
    const receiver = await deriveSfuEpochMaterial(rawKey, 'call-1', 'alice', 1);

    const cases = [
      { kind: 'audio' as const, frameType: undefined, codec: 'auto' as const, payload: Uint8Array.from([0x78, 1, 2, 3, 4, 5, 6, 7, 8]), expectedHeader: 1 },
      { kind: 'video' as const, frameType: 'key', codec: 'vp8' as const, payload: Uint8Array.from([0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01, 9, 8, 7, 6, 5, 4]), expectedHeader: 10 },
      { kind: 'video' as const, frameType: 'delta', codec: 'vp8' as const, payload: Uint8Array.from([0x11, 0x22, 0x33, 9, 8, 7, 6, 5, 4]), expectedHeader: 3 },
      { kind: 'video' as const, frameType: 'key', codec: 'h264' as const, payload: Uint8Array.from([0, 0, 0, 1, 0x65, 10, 20, 30, 40, 50]), expectedHeader: 5 },
      { kind: 'video' as const, frameType: 'delta', codec: 'vp9' as const, payload: Uint8Array.from([0x82, 0x49, 0x83, 0x42, 11, 22, 33, 44]), expectedHeader: 0 },
    ];

    let counter = 0n;
    for (const c of cases) {
      counter += 1n;
      assert.equal(unencryptedHeaderLength(c.kind, c.frameType, c.payload, c.codec), c.expectedHeader);
      const encrypted = await encryptSfuFrame(sender, c.payload, {
        callId: 'call-1', senderId: 'alice', counter, kind: c.kind, frameType: c.frameType, codec: c.codec,
      });
      // Unencrypted codec header bytes remain visible at offset 0 for SFU routing
      assert.deepEqual(encrypted.subarray(0, c.expectedHeader), c.payload.subarray(0, c.expectedHeader));
      // Plaintext tail is no longer equal to ciphertext
      assert.notDeepEqual(encrypted.subarray(c.expectedHeader, c.payload.byteLength), c.payload.subarray(c.expectedHeader));

      // Decryption succeeds even if the receiver depacketizer reports a different/empty `frameType`
      const decrypted = await decryptSfuFrame(e => (e === 1 ? receiver : undefined), encrypted, {
        callId: 'call-1', senderId: 'alice', kind: c.kind, frameType: 'empty',
      });
      assert.deepEqual(decrypted, c.payload);

      // Replaying the exact same frame is rejected
      const replay = await decryptSfuFrame(e => (e === 1 ? receiver : undefined), encrypted, {
        callId: 'call-1', senderId: 'alice', kind: c.kind,
      });
      assert.equal(replay, null);
    }
  });

  it('escapes H.264 Annex-B emulation-prevention sequences without false start codes', () => {
    const raw = Uint8Array.from([0, 0, 0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0, 4, 0, 0, 0, 1]);
    const escaped = escapeAnnexB(raw);
    for (let i = 0; i + 2 < escaped.byteLength; i++) {
      const isForbidden = escaped[i] === 0 && escaped[i + 1] === 0 && (escaped[i + 2] === 0 || escaped[i + 2] === 1 || escaped[i + 2] === 2);
      assert.equal(isForbidden, false, `unexpected Annex-B sequence at offset ${i}`);
    }
    assert.deepEqual(unescapeAnnexB(escaped), raw);
  });

  it('leaves no start code in an H.264 frame after its header, the trailer with its small epoch and counter included', async () => {
    const rawKey = new Uint8Array(32).fill(0x24);
    const sender = await deriveSfuEpochMaterial(rawKey, 'call-h', 'alice', 1);
    const receiver = await deriveSfuEpochMaterial(rawKey, 'call-h', 'alice', 1);
    const payload = Uint8Array.from([0, 0, 0, 1, 0x65, 10, 20, 30, 40, 50]);
    const encrypted = await encryptSfuFrame(sender, payload, { callId: 'call-h', senderId: 'alice', counter: sender.nextCounter(1), kind: 'video', trackTag: 1, codec: 'h264' });
    for (let i = 5; i + 2 < encrypted.byteLength; i++) {
      assert.ok(!(encrypted[i] === 0 && encrypted[i + 1] === 0 && encrypted[i + 2]! <= 2), `start code at offset ${i}`);
    }
    assert.deepEqual(await decryptSfuFrame(() => receiver, encrypted, { callId: 'call-h', senderId: 'alice', kind: 'video' }), payload);
  });

  it('keeps the epochs of a sender that arrived last, and the replay window of a key sent again', async () => {
    const entry = (fill: number, epoch: number) => deriveSfuEpochMaterial(new Uint8Array(32).fill(fill), 'call-r', 'alice', epoch);
    const ring = new Map();
    for (const epoch of [5, 6, 7]) keepSenderEpoch(ring, await entry(epoch, epoch));
    // Alice left and joined again: her epochs start over
    const fresh = await entry(1, 1);
    keepSenderEpoch(ring, fresh);
    assert.deepEqual([...ring.keys()], [6, 7, 1]);
    keepSenderEpoch(ring, await entry(1, 1));
    assert.equal(ring.get(1), fresh, 'the same key again');
    const other = await entry(2, 1);
    keepSenderEpoch(ring, other);
    assert.equal(ring.get(1), other, 'another key of the same epoch');
  });

  it('rejects tampered header bytes, tampered ciphertext, wrong sender/callId, and forged replay counters', async () => {
    const rawKey = new Uint8Array(32).fill(0x42);
    const sender = await deriveSfuEpochMaterial(rawKey, 'call-x', 'alice', 2);
    const receiver = await deriveSfuEpochMaterial(rawKey, 'call-x', 'alice', 2);
    const payload = Uint8Array.from([0x78, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);

    const enc1 = await encryptSfuFrame(sender, payload, { callId: 'call-x', senderId: 'alice', counter: 1n, kind: 'audio' });

    // Tamper unencrypted TOC header byte -> GCM AAD mismatch -> rejected
    const badHeader = enc1.slice();
    badHeader[0] ^= 0x01;
    assert.equal(await decryptSfuFrame(() => receiver, badHeader, { callId: 'call-x', senderId: 'alice', kind: 'audio' }), null);

    // Tamper ciphertext byte -> GCM tag mismatch -> rejected
    const badCipher = enc1.slice();
    badCipher[2] ^= 0x80;
    assert.equal(await decryptSfuFrame(() => receiver, badCipher, { callId: 'call-x', senderId: 'alice', kind: 'audio' }), null);

    // Wrong callId or wrong senderId -> rejected
    assert.equal(await decryptSfuFrame(() => receiver, enc1, { callId: 'call-y', senderId: 'alice', kind: 'audio' }), null);
    assert.equal(await decryptSfuFrame(() => receiver, enc1, { callId: 'call-x', senderId: 'mallory', kind: 'audio' }), null);

    // Forged future counter in the 17-byte trailer does NOT poison replay window, so original frame 1 still decrypts
    const forged = enc1.slice();
    new DataView(forged.buffer, forged.byteLength - 17, 17).setBigUint64(5, 99999n, false);
    assert.equal(await decryptSfuFrame(() => receiver, forged, { callId: 'call-x', senderId: 'alice', kind: 'audio' }), null);
    assert.deepEqual(await decryptSfuFrame(() => receiver, enc1, { callId: 'call-x', senderId: 'alice', kind: 'audio' }), payload);
  });

  it('isolates per-track counters and replay windows so high-rate audio never starves video frames', async () => {
    const rawKey = new Uint8Array(32).fill(0x55);
    const sender = await deriveSfuEpochMaterial(rawKey, 'call-skew', 'alice', 1);
    const receiver = await deriveSfuEpochMaterial(rawKey, 'call-skew', 'alice', 1);

    const videoPayload = Uint8Array.from([0x11, 0x22, 0x33, 44, 55, 66]);
    const encVideo = await encryptSfuFrame(sender, videoPayload, {
      callId: 'call-skew', senderId: 'alice', counter: 1n, kind: 'video', trackTag: 1, frameType: 'delta', codec: 'vp8',
    });

    // Advance audio track (trackTag 0) far beyond the 512-frame replay window
    const audioPayload = Uint8Array.from([0x78, 1, 2, 3, 4]);
    const encAudio = await encryptSfuFrame(sender, audioPayload, {
      callId: 'call-skew', senderId: 'alice', counter: 1000n, kind: 'audio', trackTag: 0,
    });
    assert.deepEqual(await decryptSfuFrame(() => receiver, encAudio, { callId: 'call-skew', senderId: 'alice', kind: 'audio' }), audioPayload);

    // Delayed video frame on trackTag 1 still decrypts cleanly
    assert.deepEqual(await decryptSfuFrame(() => receiver, encVideo, { callId: 'call-skew', senderId: 'alice', kind: 'video' }), videoPayload);
  });

  it('distributes epoch keys via PQ ML-KEM-768 HPKE, ratchets on departure, and recovers missed keys via want signal', async () => {
    const bus: { from: string; payload: SfuE2eeKeySignalPayload }[] = [];
    const wants: SfuE2eeWantSignalPayload[] = [];
    const greetings: SfuE2eeWantSignalPayload[] = [];
    const alice = createSfuKeyManager({
      callId: 'room-1', selfKey: 'alice',
      sendKeySignal: async p => { bus.push({ from: 'alice', payload: p }); },
      sendWantSignal: async p => { greetings.push(p); },
    });
    const bob = createSfuKeyManager({
      callId: 'room-1', selfKey: 'bob',
      sendKeySignal: async p => { bus.push({ from: 'bob', payload: p }); },
      sendWantSignal: async p => { wants.push(p); },
    });
    const carol = createSfuKeyManager({
      callId: 'room-1', selfKey: 'carol',
      sendKeySignal: async p => { bus.push({ from: 'carol', payload: p }); },
      sendWantSignal: async () => {},
    });

    try {
      const [alicePub, bobPub, carolPub] = await Promise.all([alice.init(), bob.init(), carol.init()]);
      assert.match(alicePub, /^[0-9a-f]{2368}$/u);
      assert.equal(alice.epoch(), 1);

      // Before Bob has Alice's key, decrypting fails closed and emits a throttled want signal
      const earlyClear = Uint8Array.from([0x78, 1, 2, 3, 4]);
      const earlyFrame = { data: earlyClear.slice().buffer };
      assert.equal(await alice.encryptOutbound(earlyFrame, 'audio'), true);
      assert.equal(await bob.decryptInbound('alice', { data: earlyFrame.data.slice(0) }, 'audio'), false);
      assert.equal(wants.length, 1);
      assert.equal(wants[0]!.to, 'alice');
      assert.equal(wants[0]!.e2eeKey, bobPub);

      // Who is not in the call is sealed nothing, whatever key they sign
      assert.equal(await alice.handleKeyWant('bob', wants[0]), false);
      assert.equal(bus.length, 0);

      // Bob is in the call: Alice asks everyone for their keys once, and seals hers to Bob, whose key she has
      await alice.syncParticipants([{ peerId: 'bob' }]);
      assert.deepEqual(greetings.map(({ to, e2eeKey }) => ({ to, e2eeKey })), [{ to: null, e2eeKey: alicePub }]);
      assert.equal(bus.length, 1);
      assert.equal(bus[0]!.payload.e2eeKey, alicePub);
      assert.equal(await bob.handleKeySignal('alice', bus[0]!.payload), true);
      const recovered = { data: earlyFrame.data.slice(0) };
      assert.equal(await bob.decryptInbound('alice', recovered, 'audio'), true);
      assert.deepEqual(new Uint8Array(recovered.data), earlyClear);

      // Carol joins and asks: epoch 1 goes to Carol alone
      await alice.syncParticipants([{ peerId: 'bob' }, { peerId: 'carol' }]);
      assert.equal(bus.length, 1, 'her key is not known yet');
      assert.equal(await alice.handleKeyWant('carol', { v: 1, callId: 'room-1', to: null, e2eeKey: carolPub }), true);
      assert.equal(bus.length, 2);
      assert.equal(bus[1]!.payload.epoch, 1);
      assert.deepEqual(Object.keys(bus[1]!.payload.boxes), ['carol']);
      assert.equal(await carol.handleKeySignal('alice', bus[1]!.payload), true);
      // Forged sender attribution is rejected
      assert.equal(await bob.handleKeySignal('mallory', bus[1]!.payload), false);

      // Both Bob and Carol decrypt Alice's epoch-1 frame
      const clear1 = Uint8Array.from([0x78, 10, 20, 30, 40, 50]);
      const frame1 = { data: clear1.slice().buffer };
      assert.equal(await alice.encryptOutbound(frame1, 'audio'), true);
      const bobFrame1 = { data: frame1.data.slice(0) };
      const carolFrame1 = { data: frame1.data.slice(0) };
      assert.equal(await bob.decryptInbound('alice', bobFrame1, 'audio'), true);
      assert.equal(await carol.decryptInbound('alice', carolFrame1, 'audio'), true);
      assert.deepEqual(new Uint8Array(bobFrame1.data), clear1);
      assert.deepEqual(new Uint8Array(carolFrame1.data), clear1);

      // Carol leaves the call -> Alice immediately ratchets to epoch 2 and seals ONLY to Bob
      await alice.syncParticipants([{ peerId: 'bob' }]);
      assert.equal(alice.epoch(), 2);
      assert.equal(bus.length, 3);
      assert.equal(bus[2]!.payload.epoch, 2);
      assert.ok(Object.hasOwn(bus[2]!.payload.boxes, 'bob'));
      assert.ok(!Object.hasOwn(bus[2]!.payload.boxes, 'carol'));

      assert.equal(await bob.handleKeySignal('alice', bus[2]!.payload), true);
      assert.equal(await carol.handleKeySignal('alice', bus[2]!.payload), false);
      // Carol asks for the new key after leaving
      assert.equal(await alice.handleKeyWant('carol', { v: 1, callId: 'room-1', to: 'alice', e2eeKey: carolPub }), false);
      assert.equal(bus.length, 3);

      // Bob decrypts Alice's epoch-2 frame; departed Carol CANNOT decrypt it (fail-closed)
      const clear2 = Uint8Array.from([0x78, 99, 88, 77, 66, 55]);
      const frame2 = { data: clear2.slice().buffer };
      assert.equal(await alice.encryptOutbound(frame2, 'audio'), true);
      const bobFrame2 = { data: frame2.data.slice(0) };
      const carolFrame2 = { data: frame2.data.slice(0) };
      assert.equal(await bob.decryptInbound('alice', bobFrame2, 'audio'), true);
      assert.deepEqual(new Uint8Array(bobFrame2.data), clear2);
      assert.equal(await carol.decryptInbound('alice', carolFrame2, 'audio'), false);
    } finally {
      alice.dispose();
      bob.dispose();
      carol.dispose();
    }
  });

  it('two devices that each hear the other start hold each other\'s keys, and then fall silent', async () => {
    const sent: string[] = [];
    const managers: Record<string, ReturnType<typeof createSfuKeyManager>> = {};
    const open = (selfKey: string, peer: string) => managers[selfKey] = createSfuKeyManager({
      callId: 'room-2', selfKey,
      sendKeySignal: async p => { sent.push(selfKey); void managers[peer]?.handleKeySignal(selfKey, p); },
      sendWantSignal: async p => { await managers[peer]?.handleKeyWant(selfKey, p); },
    });
    const alice = open('alice', 'bob');
    try {
      // Nobody hears Alice start
      await alice.syncParticipants([{ peerId: 'bob' }]);
      const bob = open('bob', 'alice');
      await bob.syncParticipants([{ peerId: 'alice' }]);
      const clear = Uint8Array.from([0x78, 1, 2, 3, 4]);
      const reaches = async (from: typeof alice, name: string, to: typeof alice) => {
        for (let i = 0; i < 100; i++) {
          const frame = { data: clear.slice().buffer };
          await from.encryptOutbound(frame, 'audio');
          if (await to.decryptInbound(name, frame, 'audio')) return true;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return false;
      };
      assert.equal(await reaches(alice, 'alice', bob), true);
      assert.equal(await reaches(bob, 'bob', alice), true);
      // Each sealed the other its key, once more at most where a greeting crossed it
      assert.deepEqual([...new Set(sent)].sort(), ['alice', 'bob']);
      assert.ok(sent.length <= 3, sent.join());
    } finally { for (const manager of Object.values(managers)) manager.dispose(); }
  });

  it('chunks large room key distributions at <= 16 recipients per signal to stay under 60 KiB', async () => {
    const sent: SfuE2eeKeySignalPayload[] = [];
    const alice = createSfuKeyManager({
      callId: 'room-50', selfKey: 'alice',
      sendKeySignal: async p => { sent.push(p); },
      sendWantSignal: async () => {},
    });
    const bob = createSfuKeyManager({
      callId: 'room-50', selfKey: 'peer-0',
      sendKeySignal: async () => {},
      sendWantSignal: async () => {},
    });
    try {
      await alice.init();
      const validPub = await bob.init();
      // 35 participants (all using a valid ML-KEM-768 public key) -> 3 chunks: 16 + 16 + 3
      const peers = Array.from({ length: 35 }, (_, i) => ({ peerId: `peer-${i}` }));
      for (const { peerId } of peers) await alice.handleKeyWant(peerId, { v: 1, callId: 'room-50', to: null, e2eeKey: validPub });
      await alice.syncParticipants(peers);
      assert.deepEqual(sent.map(p => Object.keys(p.boxes).length), [16, 16, 3]);
      for (const chunk of sent) {
        assert.ok(JSON.stringify(chunk).length < 60_000, 'signal payload must remain under 60 KiB');
      }
      assert.equal(await bob.handleKeySignal('alice', sent[0]), true);
    } finally {
      alice.dispose();
      bob.dispose();
    }
  });

  it('ReplayWindow accepts out-of-order frames within 512 frames and rejects duplicates/ancient counters', () => {
    const win = new ReplayWindow();
    assert.equal(win.accept(10n), true);
    assert.equal(win.accept(10n), false);
    assert.equal(win.accept(5n), true);
    assert.equal(win.accept(5n), false);
    assert.equal(win.accept(1000n), true);
    assert.equal(win.accept(488n), false); // 1000 - 488 = 512 -> outside window
    assert.equal(win.accept(489n), true);  // 1000 - 489 = 511 -> inside window
    assert.equal(win.accept(489n), false);
  });
});
