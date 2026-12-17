// Externalized desktop assets retained in the host's content-addressed R2 store
// (`/_tendril/assets/<sha256>/<name>`). Empty in the git checkout (where all `.json`
// payloads sit alongside the template); populated by `scripts/build.mjs` when packing
// `@tendriller/kit` so deployed desktop pages load Freedoom, NetHack, Chess, and all
// 40 Puzzles on demand without bloating the kit tarball.
export const EXTERNAL_DESKTOP_ASSETS = Object.freeze({});
