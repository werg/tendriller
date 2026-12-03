# Verified sharing between Tendrils

A Tendril can use a limited result from another Chronolog without trusting a publisher, host or prover to compute it correctly. Each participant verifies a replay from genesis or a supported cryptographic proof. Source governance decides what facts and exports exist; the receiving Tendril decides what they permit locally.

## General sharing

The public session API exposes `session.observations`: `defineExport`, `share`, `export`, `verify`, `receive`, `connect`, `get`, `disconnect`, `withdrawExport` and `reconcile`. `followObservation` from `@chronolog/peer-session` adds a transport-independent bridge with retry and explicit cleanup.

```js
const projection = {kind: 'query', topic: '$directory', input: {kind: 'summary'}};
await source.observations.defineExport({
  name: 'summary', projection, recipients: [target.logId], disclosure: 'full-replay',
});
await target.observations.connect({
  name: 'directory', source: source.logId, projection, exportName: 'summary',
});
await target.observations.receive(await source.observations.share('summary', target.logId));
const result = await target.observations.get('directory');
```

Run `node scripts/examples/verified-sharing.mjs` for a standalone three-log example using only the public package. A device authority and project share into a Home view; both producers stop before Home verifies their retained packets. A second Home peer reconstructs the same view. Later authority evidence retracts a dependent note on both peers, while the project summary remains verified; redelivering the old packet cannot restore permission.

A small projection can have a large verification witness. Replay exports disclose their complete public history/code/CAS closure. They do not hide private application data merely because the returned result is small. Private Tendrils can share their public control partition with this profile.

Evidence joins across all observed projections of a source. A result is usable only when its verified coverage includes all source facts the receiver already knows. Incomparable coverage remains reconciling until replay or a new proof covers the union. Older proofs cannot erase newer knowledge. Receiving new evidence can retract maintained permissions and dependent reducer outcomes; it cannot erase previously delivered plaintext or keys.

The first replay profile supports root logs, open source replay context, at most 1,024 signed operations and 16 MiB history, metered execution, and one source hop. It rejects trusted-state shortcuts and unsupported composition. Sharing-dependent snapshots carry evidence but require retained signed history before adopting their frontier, so cold devices may need ordinary history sync.

## Home device authorization and custody

Home is the first application of the general protocol. `chronolog/device-grants` records a target-specific device signing/wrap-key grant with a fresh generation. The target's `$admission` source policy supplies the roles. A new browser must present independently verified evidence for its exact keys and target; possession of a Home recovery secret alone cannot admit it. Removing a source controller and readmitting the same key cannot restore its retired grants.

Home recovery enrollment through the browser or CLI currently targets attested private pages with flat key distribution, outside Paranoid Mode. General observation and source-grant admission APIs also support public logs; public device admission needs a verified grant but no encrypted key receipt.

Each device first signs its own admission against the verified source grant, then separately signs its key receipt; the recovery credential only opens authenticated epoch keys. Retiring a custodian therefore cannot retract a still-authorized device’s membership. Home key custody is a separate maintained permission. The child's Home keyring depends on the exact current recovery-group tuple: group, epoch, key commitment, mailbox verification key, log scope and removal-rotation policy. A Home removal rotates that group, invalidating the old custodian. The target records independently authenticated key exposures, derives rotation debt, and excludes the retired custodian when it repairs its keys. An authorized target administrator browser can perform that repair locally before new encrypted writes; no agent daemon is required.

After Home's recovery epoch changes, renew Home unlock from a currently authorized target administrator and Home device. Renewal creates a fresh secret and removes old Home keyrings. An old secret must never be rebound to a new epoch. Until renewal, a brand-new target device may need an available current target key holder. Still-authorized admitted browsers retain their local read/write capability and ordinary offline behavior.

Use the Home page's enrollment/renewal action or relink through `tendril home link <slug>`. Existing links expose renewal even when they already have a log ID. Browser enrollment and renewal require approval on the target page: a public source proof alone cannot authenticate an opener's supplied recovery secret. The custody projection is then verified over a nonce- and origin-bound browser exchange; proof/CAS material is not placed in the URL. Device and custody evidence continue flowing to open child windows, including updates arriving during admission.

The target account mapping comes from the current administrator's verified account or an explicitly selected owner account. It is not inferred from the first account in a multi-account policy. Migration explicitly replaces the selected legacy device grants; unrelated target administrators, agents, and independently granted account/page keyrings remain separately governed. Home revocation does not revoke those separate grants. Waiting devices governed by Home are not offered a host-attested passkey admission path that the target policy would reject.

## Proof-backed projections

The optional `risc0-device-registry/v2` profile is a real transparent ZK-STARK proof of a fixed device registry. Its pinned program verifies source signatures and exact history, then publishes a target/device/X-Wing-wrap-key predicate. It hides the remaining witness while revealing the source, query, operation IDs and boolean result. It supports at most 128 operations and immutable source governance; arbitrary QuickJS/SQL proving is outside this profile.

Replay and proof certificates enter the same observation context. Qualification includes a real target device admission, its accepted signed write, equivalent replay verification, source revocation and rejection of an old proof's attempted resurrection. Browser verification is subsecond for the small measured fixture; CPU proof production takes several minutes. Home therefore uses replay exports initially.

The blind host imports the fixed metered verifier as a static WASM module. It retains verified observation and key-exposure facts independently of membership operations, including across restart, checkpointing and bootstrap. Host operational quotas still bound retained data and do not establish global completeness.

## Prerelease runtime boundary

The deterministic context changes are pinned by `quickjs-ng@0.32.0-chronolog.2`. Existing `.1` logs must stay on their pinned runtime or be explicitly recreated/migrated into a new `.2` root. A new client never silently reinterprets old history. A recreated root is an authorized initial state, not independent proof of the old history. This change does not deploy a service or migrate stored pages automatically.

See the [reviewed design and implementation ledger](design/VERIFIABLE_INFORMATION_SHARING.md) for the precise contract, trade-offs and roadmap for broader proof programs and composition.
