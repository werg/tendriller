# Source

Built from `chronolog-ledger` (`@chronolog/ledger@0.16.0`, `c95ae12`) and `chronolog` (`packages/ui/src/build.ts`, `buildForTendriller` with `programNames` from `chronolog-ledger/packages/page/src/build.ts`). Don't edit these files; build them again.
`rules.wasm`, `book.wasm`, `account.wasm`, and `terms.wasm` match `crates/modules.sha256` in `chronolog-ledger`; `lean-program.wasm` is Chronolog's proof checker (`specs/lean/program`), `lean-second.wasm` its second one (`specs/lean/second`), and `guard.wasm` is the Rattle-proved Guard module (`packages/ui/wasm/guard.wasm`), all pinned by SHA-256.
