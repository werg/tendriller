// What a run needs that installs packages, from Chronolog OS. contract/os-run.ts loads it once such a run
// came: it brings Chronolog's kernel, which no page loads before it needs it.
export { BRING_ROUNDS, bringing, preparePackages } from '@chronolog/wasm-os/browser';
