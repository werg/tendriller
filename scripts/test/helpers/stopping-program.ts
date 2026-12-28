import { registerHooks } from 'node:module';

// A program whose run no device can finish while its proof verifier does not load: it asks for one
// check (`chronolog_proc.zk_verify`) and ends. A device given `failingProofs` stops at it, which is
// how the tests bring a page to a halt whatever a run may record by itself.
// (a proof that does not begin `wasm-native/` is answered "false" without loading the verifier).
//   (module (import "chronolog_proc" "zk_verify" (func $verify (param i32 i32 i32 i32 i32) (result i32)))
//     (memory (export "memory") 1)
//     (func (export "_start") (drop (call $verify (i32.const 0) (i32.const 16) (i32.const 32) (i32.const 8) (i32.const 64))))
//     (data (i32.const 0) "wasm-native/stop"))
export const STOPPING_WASM = new Uint8Array(Buffer.from('AGFzbQEAAAABDQJgBX9/f39/AX9gAAACHAEOY2hyb25vbG9nX3Byb2MJemtfdmVyaWZ5AAADAgEBBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEKEgEQAEEAQRBBIEEIQcAAEAAaCwsWAQBBAAsQd2FzbS1uYXRpdmUvc3RvcA==', 'base64'));

let hooked = false;
/** Keep Chronolog's lazy proof verifier chunk from loading in this Node process so `zk_verify` faults. */
export function blockProofVerifier(): void {
  if (hooked) return;
  hooked = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.includes('wasm-native-checker-wasm')) throw new Error('INJECTED_FAILURE');
      return nextResolve(specifier, context);
    },
  });
}

/** `derive` of a session that executes commands locally so `STOPPING_WASM` hits the blocked proof verifier. */
export const failingProofs = Object.freeze({
  policy: Object.freeze({ mode: 'execute' as const }),
});
