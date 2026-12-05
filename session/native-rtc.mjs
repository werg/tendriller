// Node-only factory. Discovery, direct-first policy and fallback remain shared.
import { networkInterfaces } from 'node:os';
import { createNativePeerConnection } from '@chronolog/peer-session/webrtc-native';
import { openWebRtcConnection } from '@chronolog/peer-session/webrtc';
import { participateApplication } from './participation.mjs';

/** Normalize a capability denial before the RTC library starts its ICE callbacks. */
export function assertNativeDirectAvailable(mode = 'auto', inspectInterfaces = networkInterfaces) {
  if (mode === 'relay') throw Object.assign(new Error('Direct RTC disabled by transport policy.'), { code: 'NATIVE_RTC_RELAY_ONLY' });
  if (mode !== 'auto') throw new RangeError('Native transport must be auto or relay.');
  try { inspectInterfaces(); }
  catch (cause) {
    if ((cause?.info?.syscall ?? cause?.syscall) !== 'uv_interface_addresses') throw cause;
    throw Object.assign(new Error('Native WebRTC requires network interface enumeration.', { cause }),
      { code: 'NATIVE_RTC_INTERFACES_UNAVAILABLE' });
  }
}

/** Rejections go through the existing Tendriller relay, never a detached process. */
export function nativeDirectConnectionOpener(native, {
  mode = 'auto', inspectInterfaces = networkInterfaces, openConnection = openWebRtcConnection,
} = {}) {
  return async connection => {
    assertNativeDirectAvailable(mode, inspectInterfaces);
    return openConnection({ ...connection,
      createPeerConnection: configuration => createNativePeerConnection(configuration, native),
    });
  };
}

export function participateNativeApplication(session, { native, transportMode = 'auto', ...options }) {
  return participateApplication(session, { ...options, openDirectConnection: nativeDirectConnectionOpener(native, { mode: transportMode }) });
}
