# Time and finality on Tendriller pages

This page covers who decides when a page's log is final, and how Tendriller pages use time. It
goes with Chronolog's `docs/FINALITY.md` (pinned at the `chronolog-batch3` merge `33017f98`, ahead of Chronolog main), which defines the rules.

**Rule: no normal page or app flow waits for finality.**

- A write shows at once from the local fold (`op.materialized()`), and peers see it when it
  reaches them.
- Finality is a special feature that an app uses for specific transactions. It is never a
  default.

## The short version

- **Order is authored.** Every fact sorts by `(authorTime, factId)`. The author signs its author
  time. The host never sets the order.
- **Anchors make facts final.** A log's settlement signers sign anchor statements that list the
  facts they hold. A fact is final once its signers move `slackMs` past its author time with the
  fact listed. A fact that reaches no signer within `slackMs` of its author time is refused as
  `late` and must be written again.
- **By default the page's host is the signer.** A page log names
  `notaryPolicy(<the page's service key>)` in its genesis. The host signs on its own clock, so
  finality never stalls while the owner is offline.
- **Chronolog doesn't depend on a notary.** The host is only Tendriller's default signer. A page
  can keep the host out before its log exists (`owners`): its owner and admin devices then anchor
  it (`DEFAULT_SETTLEMENT`, a majority).

## Who anchors a page log

| Setting | Genesis `settlement` | Who signs | What the host can do |
| --- | --- | --- | --- |
| `host` (default) | `notaryPolicy(anchorKeyHex, { slackMs: 300000, intervalMs: 5000 })` | the page's host | Stall finality, or refuse a fact by not listing it within the window. It can't reorder, alter or forge facts, and nothing a page shows depends on it. |
| `owners` | `DEFAULT_SETTLEMENT` (owner and admin roles, a majority; 10 min / 1 min windows) | owner and admin devices | Store and relay their statements. Finality waits for those devices, but no page flow does. |

- The host reports the page's setting in `log/page` as `finality`, together with `anchorKeyHex`
  and `issuerPublicKeyHex`. Both are the page's service key: one signs anchors, the other signs
  sign-in attestations. `session/log-page.mjs` `pageSettlement` builds the genesis policy from
  them. `openLogPage({ settlement })` changes the windows, or, as a function of the page info,
  supplies an app's own policy.
- Choose only before the log exists:
  - the page owner: `PUT /_tendril/log/finality {"finality":"owners"|"host"}`;
  - a managing agent: `PUT /api/agent/pages/<id>/log/finality`;
  - the CLI: `tendril page init <slug> --finality owners`.
- Once the log exists its genesis decides, and the host records the setting from it.
  `GET` answers `fixed: true`, and a change is refused with `409 finality_fixed`.
- A page that runs Chronolog OS (the desktop template) takes Chronolog OS's own policy:
  `osSettlement(info)` from `@tendriller/kit/helpers/os-settlement`. That is the host as notary
  with a 2-minute window and at most one statement every 10 s, or the owner devices on an
  `owners` page. The template passes it as the function form of `settlement`, which receives
  the page info (without the host's key on an `owners` page).
- An `owners` page gets no log that names the host's key.
- Keyring logs that the host creates for Home lists and team rosters use `settlement: 'none'`.
  Readers check them through creator-signed exported views.

### Anchor cadence ("a much more debounced notary")

- **Cloudflare Worker.** Each RPC runs on a fresh service, so `autoAnchor` is off. A write to a
  log the host signs for asks the page's Durable Object to run `LogService.anchor(logId)` on its
  alarm (`server/src/log-anchors.ts`). Each isolate asks at most once per `intervalMs`. The object
  runs once more an interval later, for writes an isolate did not report inside its debounce, and
  whenever `LogService.nextAnchorAt(logId)` says the next statement is owed. The alarm is stored, so
  a restart or a deploy loses none. When nothing is owed it schedules nothing until the next write.
- **Chronolog's own limits.** It lists new entries at most once per `intervalMs` per domain. It
  seals every domain the host signs once the window behind a write has passed, also while writes go
  on: a quiet domain, such as the authority domain, takes about eight statements per `slackMs` then.
- **The numbers.** About one statement every 5 s while a page is busy, one closing statement per
  domain 5 minutes after the last write, and nothing while idle.
- **Node service.** It uses Chronolog's own timers, with the same rules.

### Why 5 minutes

`slackMs` is a backdating bound. A write must reach a signer within 5 minutes of its author
time, or it is refused as `late`; the notes template keeps the text under Needs attention. Five
minutes covers a backgrounded mobile tab, a train tunnel or a closed lid. It is also as far as
anyone can backdate a write into history that others already saw.

The window would be latency only for something that waits for finality, and no page flow does.
Finality waits are used only in the opt-in transactions below.

## Finality as an opt-in hook

Use it for transactions where everyone must agree before something irreversible happens:

- a payment handed to an outside system;
- a unique name claim;
- an announced vote result;
- a certificate or export handed to outsiders;
- checkpoints and compaction.

The hooks:

- `op.finalized()`;
- `app.whenFinal(domain)`;
- `session.finality(domain)` (`finalThroughMs`, `waitingOn`, `refused`);
- `inspection.status` (`provisional`, `accepted`, `final`, `refused`);
- `session.queryFinal`.

Show the transaction as pending meanwhile. The one example is
[a name claim in APP_PATTERNS](APP_PATTERNS.md#finality-is-an-opt-in-hook). Example code and
templates show optimistic flows only.

## Review of time-sensitive features

The last column is the target from the rule above: nothing waits for finality in normal use.

Clocks:

- **authored:** the author's signed time, bounded by the window;
- **host:** the host's own clock, for host-side business only.

| Feature | Clock | Waits for finality? | Notes |
| --- | --- | --- | --- |
| Saves, edits, chat, notes, process input, VFS file writes, package installs, shared desktop points, derived commands, virtual HTTP receipts | authored | No | The UI reads `materialized()`. `writeFiles({ push: true })` and shared points push to the host before resolving but never wait for anchors. Process input is done for its journal once folded here. |
| Claim of a shared model call (virtual HTTP, the Pi agent window) | authored | No | A model call is a paid external request that should run once. A final claim would hold every model turn for the whole window (two minutes on OS pages), so the claim is optimistic: the device pushes it, pulls once, and dispatches only if its claim still wins. Of two devices doing this, at least one sees the other, and the log admits one receipt. Only a backdated claim that arrives late can cause a second call, and its receipt is refused. |
| Key delivery to new members (owner devices, agents, central access) | authored | No | Keys go out as soon as an admission is folded: Chronolog's own delivery takes provisional admissions. The host's central keyring is also sealed its keys right at admission (`confirmMemberKeys`), since the host keys new devices with it. If the log later refuses an admission as late, Chronolog rotates the keys so that device is left out. |
| Admission, sign-in attestations (`issuedAtMs` / `expiresAtMs`, ≤ 1 day) | host issues, authored use | No | The host signs the attestation with its clock, and the join is folded at once. |
| Invites (`expiresAtMs`, uses) | authored | No | The reducer checks expiry at the redeeming fact's author time. A redemption can be backdated by at most the window. Retiring invite keyrings uses the device's log clock (`session.nowMs()`). |
| Process timers (`TENDRIL_PROC_TIMERS`) | authored | No | They read the process tree as this device holds it and date the step with `session.nextAuthorTime(domain)`. The step's fence (incarnation, checkpoint, consumed step) makes a step that lost a race a no-op. The host alarm is only a hint. |
| MCP `read_application_events`, `tendril events` | authored | No | Commands as they happen (`contract/history-events.mjs`): final ones in authored order, then, once caught up, the ones not final yet (`final: false`) as soon as they are folded. Each comes once; the cursor remembers the provisional ones delivered, so the same `opId` comes again only if its outcome changes (`revised`), if it settles with another outcome (`final`, `revised`) or if it is refused (`refused`). |
| `tendril watch` and `tendril watch --events` | authored | No | `watch` streams each materialized change at once. `--events` streams the events above after each change, from its cursor: a write shows as soon as the device folds it. |
| Fork follow places, the public reader | final | Reads final history | `{ authorTimeMs, factId }` after the final cut. This is a background follow, not a wait in a page flow. A copy that keeps its parent's writers admits each where its facts are authored (`importFamilyFacts(facts, { admitAuthors: 'writer' })`), so it can follow its parent only within the log's backdating window. |
| `app.history()` | authored | No | Lists final commands, then the provisional ones with `final: false` and their current outcomes. `history({ final: true })` lists final commands only. A history cursor can pass over a provisional command that arrives later behind it; the event streams above keep their own cursor (the final place plus the delivered provisional commands) so nothing is missed. |
| Checkpoints and compaction | final | Yes, by design | They need agreement. Shown as pending meanwhile. |
| Page builder trust for public compute cache hits (`readPageBuilderPolicy`) | final | No (refuses instead) | A cache hit trusts only a final builder policy. Without one the build claim is not accepted (`PAGE_BUILDERS_UNSETTLED`), and nothing waits. |
| Polls, votes, auctions and deadlines in apps | authored | Only to announce the result | Ballots show at once. An app that announces a result uses the opt-in hook and shows "pending" until then. |
| Guardian recovery wait (`delayMs`) | authored | No | The wait is measured in author time. A request can be backdated by at most the window (5 minutes against a wait of days). |
| Guest write and content rate limits | host | No | Host metering (`guestMeter`). It isn't log state. |
| Page lifetime, expiry, archiving, quotas, billing, SFU minutes | host | No | Host business. |
| OAuth codes, sessions, MCP grants, agent tokens, signed host requests | host | No | Host authentication. |
| Signal frames (TTL ≤ 120 s) and the relay replay guard (300 s) | host | No | Ephemeral relay, never part of the log. |
| `FACT_FROM_FUTURE` | host admission | No | The host refuses a fact dated more than 60 s ahead and returns `retryAtMs`. The author's session keeps it queued. |
| Home delegation and team roster cuts | authored | No | The source creator signs exported views at a time, and pages follow signed cuts. |
| Deferred machine runs (`attest: 'deferred'` in `contract/sandbox-tools.mjs`, `vm/` topics) | authored | No | The deferred intent folds here once the service has it back, and that fold answers (as Chronolog OS's `machines.mjs` does since chronolog-os e39cef9). |
