// workerd compiles no wasm at run time, and Chronolog signs and verifies ML-DSA-65, computes domain
// state trees and judges who may do what with static wasm modules, which serve every entry of @chronolog/peer-session.
// They are imported statically and installed once, before any signature or session open. The Worker
// entry and the test setup import this module first; it evaluates once per isolate.
import { installRights, installStateTree } from '@chronolog/peer-session/log-service';
import { installMLDSA65Module } from '@chronolog/peer-session/signing';
import mldsa65 from '@chronolog/peer-session/mldsa65.wasm';
import rights from '@chronolog/peer-session/rights.wasm';
import stateTree from '@chronolog/peer-session/state-tree.wasm';

installMLDSA65Module(mldsa65);
installStateTree(stateTree);
installRights(rights);
