// A program whose run no device can finish while its proof verifier does not load: it asks for one
// check (`chronolog_proc.zk_verify`) and ends. A device given `failingProofs` stops at it, which is
// how the tests bring a page to a halt whatever a run may record by itself.
//   (module (import "chronolog_proc" "zk_verify" (func $verify (param i32 i32 i32 i32 i32) (result i32)))
//     (memory (export "memory") 1)
//     (func (export "_start") (drop (call $verify (i32.const 0) (i32.const 8) (i32.const 0) (i32.const 8) (i32.const 64)))))
export const STOPPING_WASM = new Uint8Array(Buffer.from('AGFzbQEAAAABDQJgBX9/f39/AX9gAAACHAEOY2hyb25vbG9nX3Byb2MJemtfdmVyaWZ5AAADAgEBBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEKEgEQAEEAQQhBAEEIQcAAEAAaCw==', 'base64'));

/** `derive` of a session whose proof verifier does not load. */
export const failingProofs = Object.freeze({
  policy: Object.freeze({ mode: /** @type {const} */ ('execute') }),
  processProofs: Object.freeze({ loadVerifier: async () => { throw new Error('INJECTED_FAILURE'); } }),
});
