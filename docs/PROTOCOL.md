# Host participant protocol

A stateless Worker hosts each page's Chronolog `LogService` (`@chronolog/peer-session/log-service`) at `/_tendril/log/<method>` over an R2 log and CAS behind a conditional manifest (the page Durable Object only relays signals). A [self-hosted](SELF_HOSTING.md) service runs the same Worker. A write is an ML-DSA-65-signed fact. Its author signs its author time; the device keeps it durably and folds it at once, and every device folds the same facts in authored order `(authorTime, factId)`. Anchor statements signed by the log's settlement signers (the page's host by default) make it final ([time and finality](TIME_AND_FINALITY.md)). The service takes only signed facts and requests. It runs no application reducers and keeps no private application database, so the readers of a private log are the devices that hold its epoch keys. Two things give the host key material by design: opt-in hosted MCP (the server generates each grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap it) and central access (the host's `keyring:central` key courier, on by default for non-paranoid pages and removable from Home). Neither exists on a Paranoid page.

## Envelope and routes

Agent credentials use `/api/agent/pages/<page>/` as the API base. Browsers use `/_tendril/` on the page origin with the page's account session. The relative routes below use the same host implementation.

| Surface | Allowed actions | Content |
| --- | --- | --- |
| Persistent Log Service (`/_tendril/log/*` on the page origin; `/log/*` on Node 24+) | `GET /capabilities`, `GET /pullAfter?a=<wire args>&s=<notice>` (a public domain's pull, cacheable), `POST /<method>` (`info`, `openLog`, `boot`, `selfAdmit`, `submitAuthorityFact`, `submitEntries`, `pullAfter`, `anchorsAfter`, `putAnchors`, `reconcileUnsequenced`, `putContent`, `getContent`, `publishExportedView`, `beginRestore`, …) | Chronolog's `LogService` backed by DO SQLite (`log_store`) or `node:sqlite`: signed facts and anchor statements, one-round-trip boot, content-intrinsic Negentropy and epoch-rotation rewrap. `info()` returns the service's `nowMs`, `anchorKeyHex` and `issuerPublicKeyHex`. Opening or restoring the log is for the page owner only. Request bodies are at most 4 MiB |
| Page log for a granted agent (`/api/agent/pages/<page>/log/*` on the service origin and on the bare pages domain) | The log service methods above, `capabilities` and `getBlob`, by Bearer token; needs `participants:connect`, `host:manage` or `publication:write` | The same service and the same page policy, for an agent whose network refuses the page host. No signal socket, cookies, page content or cross-origin reads. The bare domain answers nothing else |
| Page info (`GET log/page`) | read | `{logId, issuerPublicKeyHex, anchorKeyHex, finality, accountId, role}` (`logId` is `null` before the log exists; `finality` is `host` or `owners`), plus `invite` for a guest who came through an invite, `agents`, `hosted`, `homeInbox` and `centralAccess` for the owner, and `restoreLogId` for a log the host lost. An agent's `log/page` adds `mayCreate` and `agentLogUrls`, the addresses of the row above in the order to try them |
| Attestation (`POST log/attest`) | signed-in account; granted agent | `{deviceHex}` → the page's join attestation for that device as the account (`agent:<id>` for an agent). 404 before the log exists |
| Live signals (`log/signals`) | WebSocket, page devices | Signed live signals relayed from a bounded in-memory ring, and the service's `$log` notice after each commit |
| Release files (`POST log/assets`) | owner; agent with `publication:write` | `{have}` answers the release files the host is `missing`; `{assets}` stores them (each checked against its SHA-256), at most 8 MiB per request |
| Bootstrap release (`POST log/bootstrap-release`) | agent with `publication:write` | Before the page has a log: the release the host serves until the log names one |
| Application definition (`PUT log/definition`) | owner; agent with `host:manage` | The application's commands and queries, for hosted MCP |
| Finality (`GET`/`PUT log/finality`) | anyone reads; owner or agent with `host:manage` sets | `{finality}`: `host` (default, the page's host anchors the log) or `owners` (its owner and admin devices do). Set before the log exists; afterwards its genesis fixes it (409 `finality_fixed`) |
| Email invite (`POST log/invite-email`) | owner; agent with `host:manage` | `{inviteId, email}`: binds a log invite to an email address and returns the service's invite link |
| Ended memberships (`GET log/departures`) | administrators; agent with `host:manage` | accounts whose membership of an organization the page names ended |
| Agent opening (`POST log/openLog`) | agent with `host:manage` | Open the page's log before anyone claims it |
| Central access, Home seal, Home log, team roster log (`log/central-access`, `log/home-seal`, `log/home/<method>`, `log/roster/<method>`) | owner; page devices | See [Session bootstrap](SESSION_BOOTSTRAP.md#admission-wire-contract) |
| Release serving (`GET _publications/<version>/<path>`) | read | Each branch's current release, served once the host holds its `release` fact |
| ICE policy (`POST peers/ice`) | page members; agent with `participants:connect` | STUN, plus short-lived TURN credentials within the owner's media plan ([Peer connections](PEER_CONNECTIONS.md)) |

The log service is the only fact path between a session and the host. A device writes with `submitEntries` (and `submitEntry`), reads with `pullAfter` (the entries after an opaque store cursor in each domain, with the anchor statements held, which the device verifies), and reconciles entries the service lacks with content-intrinsic Negentropy (`reconcileUnsequenced`). The service refuses a fact dated more than 60 s ahead of its clock with `FACT_FROM_FUTURE` and a `retryAtMs`. Authority facts (grants, invites, bindings, releases, routes) go through `submitAuthorityFact`, and a device that is not a member yet joins with `selfAdmit`. Content travels with `putContent`, `getContent` and `hasCasNode`. The service holds the signed facts, so a device that was offline catches up from its cursor with no peer online.

A session keeps one watch open on `log/signals` and syncs on each pushed notice and on reconnect, polling only while no watch is up. A refused page or account budget answers 429 `page_rate_limited` or `account_rate_limited` with `Retry-After` ([operations](OPERATIONS.md#traffic-budgets-and-free-tier-operation)); a page at its storage limit answers 413 `quota`. Epoch keys and private-group contents stay with the readers of the relevant encrypted domain.

## History archive

There is no history archive, snapshot store or mailbox. The page's log service holds the signed facts, statements and content itself, and a device that needs history pulls it with `pullAfter`.

## Identity, admission, and ordering

Host account access and Chronolog membership grants are independent:
- The page's log service signs a short-lived join attestation (`issueJoinAttestation`: `issuerHex`, `issuedAtMs`, `expiresAtMs`, the account's verified organization groups) that a signed-in account's device or a granted agent's device carries in its signed `join` fact. A page log names the service key as a trusted issuer when it is created. The attestation is evidence only: the log's own rules decide the role, from the account's role on the log, else the log's default (the owner grant for the owner's account).
- An invitee redeems a log invite (`redeem`) instead, so the invite's role holds. On a page in `approval` admission mode (Paranoid), a device stays a join request until an admitter approves it.
- Once a device is a member, online admitters seal it every epoch of each key group they hold, or a passkey, Home, invite or central-access keyring delivers the keys. Ordinary work requires no host request.

Commands fold in order of signed author time and fact id. A late earlier write is reordered rather than lost; one that reaches the settlement signers after they closed its date is refused as `late`, and the device writes it again under a new date. Direct WebRTC connections (calls, media) bypass the host; a member without one has no media path, only the log service's signals ([Peer connections](PEER_CONNECTIONS.md)).

## Signed code release

Publishing UI code is a signed `release` fact on the page log, naming `entry` and the exact `{ path, hash, size, type }` file graph and its `chronolog-tree/v1` `treeRoot`; a `route` fact (needs `admin`) and `branch_policy` choose which branch each participant is served. A device that holds the log's `bind` capability signs a release. The files go to the host first (`log/assets`), where each is checked against its SHA-256. When the host takes the `release` fact, it builds the version from the stored files and serves the branch's current release; a release whose files it does not hold yet waits. Before the page has a log, the host serves a granted agent's bootstrap release (`log/bootstrap-release`) until the log names one. Served HTML injects runtime tags (`<base>`, config, `Link` preload hints for `tendril.js`, QuickJS WASM, and CSS) at request time while the release covers the authored bytes. Release retention and release provenance claims are not on the page log yet.

## Storage and lifecycle

Host storage (DO schema revision 24) holds account access, each page's `log_store` records for Chronolog's `LogService` (signed facts, statements and content), release files and versions, agent grants, hosted MCP connections and their event subscriptions, and bounded audit metadata. Devices fold their own application state and hold epoch keys.
