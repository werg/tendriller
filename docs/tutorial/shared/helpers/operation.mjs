// SPDX-License-Identifier: MIT
// Portable planning data (`chronolog/operation/v1`): operations with reads, writes, dependencies and
// effects, planned into one speculative order, invalidated by changed keys, merged field by field.
// A plan describes work. Only a signed submission and the log's own inspection establish what
// actually happened. Chronolog OS owns these (its page log dropped them); the Desktop kit uses the
// same implementation.
export { operation, operationStatus, planOperations, invalidated, mergeFields, compareSuccessors } from '@chronolog/wasm-os/operation';
