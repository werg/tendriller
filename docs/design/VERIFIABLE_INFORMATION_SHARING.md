# Verifiable information sharing between pages

Status: shipped for page logs with replay evidence; proof evidence verifies but pages cannot yet
produce proofs of their own facts. How to use it: [Verified sharing](../INFORMATION_SHARING.md).
Protocol: Chronolog's `docs/PAGE_OBSERVATIONS.md` (pinned by `scripts/session-pin.mjs`).

A page should be able to use a limited result from another page's log without trusting that page's
devices, its host, a prover or any verifier quorum to report it. The receiving device verifies the
source computation itself, by re-folding the signed facts the result came from or by checking a
proof of that computation. Results stay provisional with respect to facts the receiver has not
seen; newer evidence supersedes older evidence on each device.

## Decisions

- **One certificate, verified the same way everywhere.** A certificate binds a source log id, the
  exact set of signed facts it covers, a pinned projection and a result. The browser Worker, the
  agent's native page, a stranger's browser at `/verify/` and a Node program all run the same
  `verifyPageObservation`. There is no hosted verifier and no host-computed result.
- **Replay is the default evidence.** A replay packet carries the log's genesis (which hashes to the
  log id), the authority domain's facts, the observed domain's facts and the programs. The verifier
  checks every signature against the authority the facts themselves establish, at author time, and
  folds the domain with a fresh `DomainFoldEngine` and the page's own programs. No notary receipt,
  checkpoint or service position enters a certificate, so the same packet verifies whether or not
  the source page still has a host.
- **Coverage is an exact fact set, joined per source domain.** A device keeps every certificate it
  verified and the union of their coverage per source domain. A certificate is `verified` only when
  it covers that union; an older one cannot erase newer knowledge. Completeness against facts nobody
  has shown the device is not claimed (Chronolog's anchors and final cut are the future answer).
- **Exports and evidence are device-local.** An export is configuration of the device that shares
  it; evidence is what this device verified. No device writes its verdict into a log for others to
  trust; each device of a receiving page verifies for itself, and stored packets are verified again
  after each open.
- **Delivery is a page-log fact.** A public page's outbox topic holds `{ to, name, certificate }`
  facts, and the packet's nodes are public content of the page log. A receiving page follows the
  source as any reader can. The source's service is an untrusted store; the receiving page's service
  is not involved.
- **Private pages share directly.** A private page has no public domain to host an outbox or to be
  followed through. Its packets travel by any channel. A replay packet of a private domain discloses
  that domain's inner facts to whoever holds it, so the outbox refuses to publish one.
- **Proving is explicit and owner-run.** Proof generation is a native job of minutes that needs the
  private witness. No session proves by itself; an owner attaches receipts it proved, and the session
  verifies them before sharing them.
- **No hand-mirrored authority proofs.** The removed device-registry STARK (a Rust copy of the v2
  controller-endorsement fold) is not restored. A page's authority is its public Datalog domain, so
  "this key may do this on that page" is a replay observation over the authority domain. If a private
  authority ever needs a proof, it should be proved by a general page-fact guest generated from the
  same authority source, not by a second fold that can drift.

## What is shipped

| Area | Behavior | Evidence |
| --- | --- | --- |
| Replay certificates | `chronolog-page-observation/v1`: exact coverage of authority + observed domain in authored order; JSON-path and query projections; 8192-fact and 64 MiB bounds | Chronolog `log-observations.test.ts`: share between two page logs from a public and a private source; tampered result, count, fact bytes and genesis rejected; subset certificate refused as the full result |
| Knowledge | Per-device evidence, union per source domain, `verified` / `behind` / `incomparable` / `pending` / `conflict` | Same tests; a device that first sees an older certificate moves to the newer one |
| Outbox and follow | Outbox program bound in a public domain; follower reads the source with a throwaway key, credentials omitted; incremental refold of a new suffix | Chronolog follow test; Tendriller `scripts/test/log-observations.test.mjs` with two page hosts |
| Page session | `observations.*` and `outbox.*` owner extensions; `session.observations` / `session.outbox`; declarations applied on open; reopen re-verifies and resumes following | Tendriller `scripts/test/log-observations.test.mjs` |
| Proof verification | `page-proof/v1` certificates (`risc0-page/v1`: page-fact authentication and projection receipts) through the pinned verifier WASM in Node and browser | Chronolog `page-observation-proof.test.ts` (checked-in receipts of a real page's key-group ballots: outsider verify with no fact bytes, tampering and rebinding rejected, attach/consent/deliver/receive end to end); `/verify/` not yet re-checked in a browser for page proofs |
| Consent | Outbox `consent`/`withdraw` (administrator only); every certificate links a replay of it; receive and send require it to cover the receiver | Chronolog `log-observations.test.ts` (unconsented, other recipients, voter-written and forged consent refused) |
| Outsider verifier | Static `/verify/`; replay in a QuickJS sandbox, proof with the pinned verifier; fetches only its own files | Chromium check against replay, forged and proof packets |
| Agents | MCP `page_observations`, `page_observation_export`, `page_observation_consent`, `page_observation_prove`, `page_observation_share`, `page_observation_verify`, `page_observation_connect` | `tools/cli/test/mcp-stdio.test.mjs` |
| Example | `verified-poll` template: key-group ballots, proved tally delivered to the page itself | `scripts/test/log-observations.test.mjs` (consent declared, witnesses, share refused without a proof; proving itself not run in tests) |

## What is not

- **Fold-checked proofs.** The page-fact guests prove a declarative program over signed facts, not
  the topic program's fold: a proof does not show that the topic program accepted each fact, nor
  that its author held a role at its author time (`authors` restricts keys, unbound to the authority
  domain). The `records` profile has no positive end-to-end test yet. Chronolog's qualification of
  the page images is outstanding.
- **Proving in the browser.** Proving is a native owner-run job (RISC Zero, minutes, several GiB);
  a page without an agent cannot prove its exports.
- **Completeness.** A certificate says nothing about facts after its coverage. Chronolog's anchor
  statements and final cut can add a `cut` to certificates once they land.
- **Authority order.** Certificates check authority at author time. The live page fold on the current
  pin positions authority by receipt time; the two agree except when a grant and its use race.
- **Unsupported domains.** Derivation bindings, foreign imports and private content reads are refused
  in a replayed domain.
- **Cost.** Replay is linear in the covered facts on a cold verifier; a following device refolds only
  the new suffix while the authority set is unchanged.

## Roadmap

1. Bind proved programs to the authority domain (role at author time) and to the topic fold.
2. Scheduled proving by the owner's agent when a proved export's domain changes.
3. Anchored certificates (`cut: { throughMs, anchors }`) for completeness claims.
4. Packet pages and resumable verification for large domains.
