// workerd compiles no wasm at run time, and Chronolog signs and verifies ML-DSA-65 with one wasm
// module. Each Chronolog package bundles its own copy of the protocol, so each gets the module it
// ships, imported statically, before any signature. The Worker entry and the test setup import this
// module first; it evaluates once per isolate.
import { installMLDSA65Module as installSessionMLDSA65 } from '@chronolog/peer-session';
import { installMLDSA65Module as installAuthorityMLDSA65 } from '@chronolog/authority';
import sessionMLDSA65 from '@chronolog/peer-session/mldsa65.wasm';
import authorityMLDSA65 from '@chronolog/authority/mldsa65.wasm';

installSessionMLDSA65(sessionMLDSA65);
installAuthorityMLDSA65(authorityMLDSA65);
