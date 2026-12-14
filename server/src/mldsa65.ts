// workerd compiles no wasm at run time, and Chronolog signs and verifies ML-DSA-65 with one wasm
// module, which serves every entry of @chronolog/peer-session (the session, the log service and
// `/signing`). It is imported statically and installed once, before any signature. The Worker entry
// and the test setup import this module first; it evaluates once per isolate.
import { installMLDSA65Module } from '@chronolog/peer-session/signing';
import mldsa65 from '@chronolog/peer-session/mldsa65.wasm';

installMLDSA65Module(mldsa65);
