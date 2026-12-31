// Dedicated Web Worker for W3C `RTCRtpScriptTransform` SFU E2EE (Safari, Firefox, modern Chrome).
// Main thread pushes derived epoch keys via `postMessage` and attaches `new RTCRtpScriptTransform(worker, options)`
// to `RTCRtpSender.transform` / `RTCRtpReceiver.transform`.
import {
  decryptSfuFrame,
  deriveSfuEpochMaterial,
  encryptSfuFrame,
  type SfuEncodedFrame,
  type SfuKeyRingEntry,
  type SfuMediaKind,
  type SfuVideoCodec,
} from './sfu-e2ee.ts';

interface SetSenderKeyMsg {
  readonly type: 'setSenderKey';
  readonly callId: string;
  readonly selfKey: string;
  readonly epoch: number;
  readonly rawKey: ArrayBuffer;
}

interface SetRemoteKeyMsg {
  readonly type: 'setRemoteKey';
  readonly callId: string;
  readonly peerId: string;
  readonly epoch: number;
  readonly rawKey: ArrayBuffer;
}

interface ClearMsg {
  readonly type: 'clear';
}

type ControlMessage = SetSenderKeyMsg | SetRemoteKeyMsg | ClearMsg;

interface TransformOptions {
  readonly operation: 'encrypt' | 'decrypt';
  readonly callId: string;
  readonly peerId: string;
  readonly kind: SfuMediaKind;
  readonly trackTag: number;
  readonly codec?: SfuVideoCodec;
  readonly required: boolean;
}

interface RtcTransformEvent extends Event {
  readonly transformer: {
    readonly readable: ReadableStream<SfuEncodedFrame>;
    readonly writable: WritableStream<SfuEncodedFrame>;
    readonly options: TransformOptions;
  };
}

const MAX_KEPT_SENDER_EPOCHS = 3;
const MISSING_KEY_THROTTLE_MS = 2_000;

let senderMaterial: SfuKeyRingEntry | null = null;
const senderCounters = new Map<number, bigint>();
const remoteKeys = new Map<string, Map<number, SfuKeyRingEntry>>();
const lastWantSent = new Map<string, number>();

function notifyMissingKey(peerId: string): void {
  const now = Date.now();
  if (now - (lastWantSent.get(peerId) ?? 0) < MISSING_KEY_THROTTLE_MS) return;
  lastWantSent.set(peerId, now);
  self.postMessage({ type: 'missingKey', peerId });
}

self.addEventListener('message', (event: MessageEvent<ControlMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'clear') {
    senderMaterial = null;
    senderCounters.clear();
    remoteKeys.clear();
    lastWantSent.clear();
    return;
  }
  if (msg.type === 'setSenderKey') {
    const raw = new Uint8Array(msg.rawKey);
    void deriveSfuEpochMaterial(raw, msg.callId, msg.selfKey, msg.epoch)
      .then(material => {
        if (!senderMaterial || material.epoch >= senderMaterial.epoch) {
          senderMaterial = material;
          senderCounters.clear();
        }
      })
      .finally(() => { raw.fill(0); });
    return;
  }
  if (msg.type === 'setRemoteKey') {
    const raw = new Uint8Array(msg.rawKey);
    void deriveSfuEpochMaterial(raw, msg.callId, msg.peerId, msg.epoch)
      .then(material => {
        let ring = remoteKeys.get(msg.peerId);
        if (!ring) remoteKeys.set(msg.peerId, ring = new Map());
        ring.set(material.epoch, material);
        if (ring.size > MAX_KEPT_SENDER_EPOCHS) {
          const oldest = [...ring.keys()].sort((a, b) => a - b).slice(0, ring.size - MAX_KEPT_SENDER_EPOCHS);
          for (const oldEpoch of oldest) ring.delete(oldEpoch);
        }
      })
      .finally(() => { raw.fill(0); });
  }
});

self.addEventListener('rtctransform', ((event: RtcTransformEvent) => {
  const { readable, writable, options } = event.transformer;
  const transform = new TransformStream<SfuEncodedFrame, SfuEncodedFrame>({
    async transform(frame, controller) {
      if (options.operation === 'encrypt') {
        const material = senderMaterial;
        if (!material) {
          if (!options.required) controller.enqueue(frame);
          return;
        }
        try {
          const counter = (senderCounters.get(options.trackTag) ?? 0n) + 1n;
          senderCounters.set(options.trackTag, counter);
          const encrypted = await encryptSfuFrame(material, new Uint8Array(frame.data), {
            callId: options.callId,
            senderId: options.peerId,
            counter,
            kind: options.kind,
            trackTag: options.trackTag,
            frameType: frame.type,
            codec: options.codec ?? 'auto',
          });
          frame.data = encrypted.buffer;
          controller.enqueue(frame);
        } catch {
          if (!options.required) controller.enqueue(frame);
        }
        return;
      }
      const ring = remoteKeys.get(options.peerId);
      if (!ring) {
        notifyMissingKey(options.peerId);
        return;
      }
      try {
        const plain = await decryptSfuFrame(epoch => ring.get(epoch), new Uint8Array(frame.data), {
          callId: options.callId,
          senderId: options.peerId,
          kind: options.kind,
        });
        if (plain !== null) {
          frame.data = plain.buffer;
          controller.enqueue(frame);
        } else {
          notifyMissingKey(options.peerId);
        }
      } catch {
        // Fail closed: drop undecryptable / tampered / replayed frames
      }
    },
  });
  void readable.pipeThrough(transform).pipeTo(writable).catch(() => {});
}) as EventListener);

export {};
