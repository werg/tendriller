// Commands on a page's OS (`os/<name>`), as Chronolog OS runs them: one that changed nothing is answered on this
// device, any other is one write of the log, which brings the packages that it installs. Loaded once a command is
// run: it brings Chronolog's kernel, which no page loads before it needs it.
export { osWriteCapability, runOnOs, submitRun } from '@chronolog/wasm-os/browser';
