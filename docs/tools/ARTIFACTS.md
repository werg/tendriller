# Build and consume the tools artifact

The tools archive contains two commands, `tendril` and `tendril-preview`, and
three public modules: `./session`, `./preview` and `./pack`. Its manifest records
the source commit, contract, runtime identity, archive digest and byte count.
The preview embeds the exact public runtime assets, including their manifest.
No sibling source imports are required by a consuming installation.

Build in a clean exact checkout:

```sh
npm ci
npm run build
npm --prefix tools ci
npm run build:tools
npm run build:sea      # optional: standalone single-executable for this platform (dist/sea/)
npm run test:tools
```

### Standalone Node SEA binary (release role `sea-<os>-<arch>`)

The single-file executable is a release artifact like the SDK, kit and tools archives: one `tendriller-sea-<os>-<arch>-<version>.tgz` per platform in the release manifest (`manifest.sea` names the platforms and the Node version), in `SHA256SUMS`, and checked by the release verifiers. There is no separate manifest or checksum file. Each asset is a gzip tarball of the `tendril-<os>-<arch>` executable and its third-party notices; the executable is not stripped beyond the Node SEA injection.

It is built (`scripts/sea.mjs`, run by `npm run release:artifacts` through `scripts/release-sea.mjs`) only from verified inputs:

- the release's own sdk, kit, tools, authority and session archives, each hashed against the release record and extracted with `extractVerifiedTarGz` (nothing is copied from `dist/` trees or `node_modules`);
- the third-party packages those archives declare (quickjs, `esbuild-wasm`), downloaded at the exact version and SRI integrity in `package-lock.json`;
- the official Node binary of the version pinned in `scripts/sea-node.json`, accepted only when it hashes to the pinned SHA-256 for that platform. The pin was taken from Node's `SHASUMS256.txt` after its detached OpenPGP signature verified against Node's release keys, whose fingerprints are committed in the same file; `node scripts/pin-sea-node.mjs <version>` re-pins (or bumps) it, and the build trusts only the committed file.

**darwin signatures.** macOS refuses to run an unsigned or invalidly signed arm64 binary (and Gatekeeper judges x64 the same way), and the SEA injection removes Node's own signature, so each darwin executable is re-signed ad hoc right after injection: with the system `codesign` on macOS, and elsewhere (the release build host) with Apple's open-source `rcodesign`, pinned in `scripts/sea-codesign.json` by version and per-host SHA-256 and accepted only at that hash (the hashes agree with the checksums the apple-codesign release publishes; there is no signature to verify beyond that). Ad-hoc signing has no key or timestamp, so the result is deterministic. The signature is then verified structurally by `scripts/macho-signature.mjs`: the single `LC_CODE_SIGNATURE` fills the end of `__LINKEDIT`, the CodeDirectory is ad hoc, SHA-256, 4 KiB pages, covers every byte before the signature, declares `__TEXT` as the main-binary executable segment, and every page hash and special-slot hash recomputes. The release verifiers run the same check on the executable inside each `sea-darwin-*` asset, so a binary macOS would kill cannot be released. This is a structural check; a build on an actual Mac remains the final authority. The fast verifier and pin tests run in `npm run check`; the tests that build and run real executables (`scripts/test/sea/`, `npm run test:sea`) run in `check:release` and in CI before the release is prepared.

`npm run build:sea [-- --target <os>-<arch>]` runs the same build for one platform from your `build:artifacts` output (SDK, kit and tools hashed against the build's own provenance, authority and session from the `file:` pins in `package.json`) and leaves the asset and the unpacked executable in `dist/sea/`.

Size: the executable is the official Node (about 125 MB) plus a 7 MB gzipped runtime, and the asset (gzipped) is about 46 MiB, within the ordinary 64 MiB per-file release bound. Because a release carries five of them, the downloader bounds executables separately (`executableBytes` per file and `executablesTotalBytes` in aggregate in `RELEASE_DOWNLOAD_LIMITS`, matching `isExecutableAsset`) and counts them outside the aggregate bound of the packages, kit and proofs; no other asset kind has a role-specific limit.

The binary:

- Requires **no Node, `npm`, `node_modules`, `tar`, or `which`** on the target machine.
- Supports multi-call dispatch (`tendril` and symlinked `git-remote-tendril`) and provides embedded fallback resolution (`TENDRIL_SEA_RUNTIME_DIR`) for `tendril page init|build|publish`.
- Hydrates its runtime into a private (0700) cache and refuses a cache it did not write (content-tree hash check); page builds use the embedded `esbuild-wasm` (a workspace with a native `esbuild` of the same version builds faster).

A consumer extracts the resulting `tendriller-tools-*.tgz` or installs the package
and uses its declared bins/exports. It independently supplies a bootstrap module
that imports an exact public Chronolog session package. That module owns the
actual device, definition and transports; the tools archive contains no second
application engine or delivery store.

The public artifact test extracts a fresh installation, checks its hash and
export graph, runs CLI help and serves an authored asset graph without relying
on the source checkout or a separately installed runtime package. Unit tests
check exact operation identity forwarding, cancellation ownership, coherent
view release, complete signed publication preparation and immutable preview
assets. Those tests are boundary evidence, not a claim that a mocked session
executes application semantics.

Real common-session behavior is qualified by the independently packed consumers
in tendriller-contrib: native events, native RTC, browser Worker/OPFS, guarded SQL
and the actual workerd authority participant. Reports name exact source and archive
hashes. A dirty build remains development evidence; local traffic counters do
not establish provider prices, deployed login or representative network behavior.
