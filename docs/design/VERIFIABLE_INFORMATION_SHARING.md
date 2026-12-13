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
| Proof verification | `risc0-sequence/v1` certificates through the pinned verifier WASM in Node and browser | Chronolog `page-observation-proof.test.ts` (checked-in receipts: outsider verify, rebinding rejected, page receive); `/verify/` checked in Chromium under its CSP |
| Outsider verifier | Static `/verify/`; replay in a QuickJS sandbox, proof with the pinned verifier; fetches only its own files | Chromium check against replay, forged and proof packets |
| Agents | MCP `page_observations`, `page_observation_export`, `page_observation_share`, `page_observation_verify`, `page_observation_connect` | `tools/cli/test/mcp-stdio.test.mjs` |
| Example | `verified-poll` template | Its tally export verifies in `scripts/test/log-observations.test.mjs` |

## What is not

- **Page-fact proofs.** Chronolog's sequence guests parse its earlier operation format (signature
  domain, source hash and ordering differ from page facts). A page-fact authentication guest, a
  projection guest for the `records` profile, a re-pinned verifier and fresh receipts are needed
  before a page can prove a result without disclosing its facts (a secret ballot, a private tally).
  Chronolog's own qualification of the existing guest images is also outstanding.
- **On-log disclosure policy.** A source does not yet bind which recipients an export is for; an
  exports topic whose state the same replay proves is the planned form.
- **Completeness.** A certificate says nothing about facts after its coverage. Chronolog's anchor
  statements and final cut can add a `cut` to certificates once they land.
- **Authority order.** Certificates check authority at author time. The live page fold on the current
  pin positions authority by receipt time; the two agree except when a grant and its use race.
- **Unsupported domains.** Derivation bindings, foreign imports and private content reads are refused
  in a replayed domain.
- **Cost.** Replay is linear in the covered facts on a cold verifier; a following device refolds only
  the new suffix while the authority set is unchanged.

## Roadmap

1. Page-fact guest pair and verifier re-pin in Chronolog, generated from the same fold semantics, with
   differential tests against replay; then `evidence: 'proof'` for page exports.
2. On-log exports (`$exports`-style topic) so a receiver checks the source's consent.
3. Anchored certificates (`cut: { throughMs, anchors }`) for completeness claims.
4. Packet pages and resumable verification for large domains.
