# Host participant protocol

Each page's Durable Object hosts Chronolog's persistent `LogService` (`@chronolog/peer-session/log-service`) at `/_tendril/log/<method>` over DO SQLite, and `server/node-service.mjs` hosts the identical `LogService` on Node 22+ (at `/log/<method>`). A write is an ML-DSA-65-signed fact. The device keeps it durably and folds it provisionally; the page's log service sequences and settles it; every device folds the settled facts in the same order. The service takes only signed facts and requests. It runs no application reducers and keeps no private application database, so the readers of a private log are the devices that hold its epoch keys. Two things give the host key material by design: opt-in hosted MCP (the server generates each grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap it) and central access (the host's `keyring:central` key courier, on by default for non-paranoid pages and removable from Home). Neither exists on a Paranoid page.

## Envelope and routes

Agent credentials use `/api/agent/pages/<page>/` as the API base. Browsers use `/_tendril/` on the page origin with the page's account session. The relative routes below use the same host implementation.

| Surface | Allowed actions | Content |
| --- | --- | --- |
| Persistent Log Service (`/_tendril/log/*` on the page origin; `/log/*` on Node 22+) | `GET /capabilities`, `GET /pullAfter?a=<wire args>&s=<notice>` (a public domain's pull, cacheable), `POST /<method>` (`openLog`, `boot`, `selfAdmit`, `submitAuthorityFact`, `submitEntries`, `pullAfter`, `reconcileUnsequenced`, `putContent`, `getContent`, `publishExportedView`, `proveGroupEpoch`, `exportLog`, `beginAdoption`, …) | Chronolog's `LogService` backed by DO SQLite (`log_store`) or `node:sqlite`: signed facts and settlement statements, one-round-trip boot, content-intrinsic Negentropy, epoch-rotation rewrap, and genesis-declared sequencer takeover. Opening or adopting the log (`openLog`, `beginAdoption`, …) is for the page owner only. Request bodies are at most 4 MiB |
| Page info (`GET log/page`) | read | `{logId, sequencerPublicKeyHex, accountId, role}` (`logId` is `null` before the log exists), plus `invite` for a guest who came through an invite, `agents`, `hosted`, `homeInbox` and `centralAccess` for the owner, and `restoreLogId` for a log the host lost. An agent's `log/page` adds `mayCreate` |
| Attestation (`POST log/attest`) | signed-in account; granted agent | `{deviceHex}` → the page's join attestation for that device as the account (`agent:<id>` for an agent). 404 before the log exists |
| Live signals (`log/signals`) | WebSocket, page devices | Signed live signals relayed from a bounded in-memory ring, and the service's `$log` notice after each commit that appended statements |
| Release files (`POST log/assets`) | owner; agent with `publication:write` | `{have}` answers the release files the host is `missing`; `{assets}` stores them (each checked against its SHA-256), at most 8 MiB per request |
| Bootstrap release (`POST log/bootstrap-release`) | agent with `publication:write` | Before the page has a log: the release the host serves until the log names one |
| Application definition (`PUT log/definition`) | owner; agent with `host:manage` | The application's commands and queries, for hosted MCP |
| Email invite (`POST log/invite-email`) | owner; agent with `host:manage` | `{inviteId, email}`: binds a log invite to an email address and returns the service's invite link |
| Agent opening (`POST log/openLog`) | agent with `host:manage` | Open the page's log before anyone claims it |
| Central access, Home seal, Home log, team roster log (`log/central-access`, `log/home-seal`, `log/home/<method>`, `log/roster/<method>`) | owner; page devices | See [Session bootstrap](SESSION_BOOTSTRAP.md#admission-wire-contract) |
| Release serving (`GET _publications/<version>/<path>`) | read | Each branch's current release, served once its `release` fact settles |
| Discovery & Invitations (`peers/*`) | `read`, `advertise`, `withdraw`, `invite` | Bounded expiring routing hints and WebRTC introductions |

The log service is the only fact path between a session and the host. A device writes with `submitEntries` (and `submitEntry`), reads with `pullAfter` (the entries after its cursor in each domain, with the service's settlement statements, which the device verifies), and reconciles entries the service has not sequenced with content-intrinsic Negentropy (`reconcileUnsequenced`). Authority facts (grants, invites, bindings, releases, routes) go through `submitAuthorityFact`, and a device that is not a member yet joins with `selfAdmit`. Content travels with `putContent`, `getContent` and `hasCasNode`. The service holds the signed facts, so a device that was offline catches up from its cursor with no peer online.

A session keeps one watch open on `log/signals` and syncs on each pushed notice and on reconnect, polling only while no watch is up. A refused page or account budget answers 429 `page_rate_limited` or `account_rate_limited` with `Retry-After` ([operations](OPERATIONS.md#traffic-budgets-and-free-tier-operation)); a page at its storage limit answers 413 `quota`. Epoch keys and private-group contents stay with the readers of the relevant encrypted domain.

## History archive

There is no history archive, snapshot store or mailbox. The page's log service holds the signed facts, statements and content itself, and a device that needs history pulls it with `pullAfter`. Closing signed frontiers (history admission schedules) are not on the page log yet.

## Identity, admission, and ordering

Host account access and Chronolog membership grants are independent:
- The page's log service signs a short-lived join attestation (`issueJoinAttestation`: `issuerHex`, `issuedAtMs`, `expiresAtMs`, the account's verified organization groups) that a signed-in account's device or a granted agent's device carries in its signed `join` fact. A page log names the service key as a trusted issuer when it is created. The attestation is evidence only: the log's own rules decide the role, from the account's role on the log, else the log's default (the owner grant for the owner's account).
- An invitee redeems a log invite (`redeem`) instead, so the invite's role holds. On a page in `approval` admission mode (Paranoid), a device stays a join request until an admitter approves it.
- Once a device is a member, online admitters seal it every epoch of each key group they hold, or a passkey, Home, invite or central-access keyring delivers the keys. Ordinary work requires no host request.

Within a domain with `authored` order (the page log's default), commands fold in order of signed author time, author key and fact id, and the service's statements bound each cut. Late earlier writes are clamped to the settled watermark, so offline work is reordered rather than lost. Direct WebRTC connections (calls, media) bypass the host; the relay carries encrypted peer frames.

## Opaque peer relay

`GET .../peers/relay?channel=...&peerId=...&remotePeerId=...&lane=reliable|live` upgrades with `tendriller.relay.v1` after account or agent authentication. Four sockets form one reciprocal peer pair with separate reliable and disposable lanes. Chronolog independently proves signing identities and encrypts every post-handshake channel above the transport. The host closes the sockets of an account or agent that no longer has access to the page.

## Signed code release

Publishing UI code is a signed `release` fact on the page log, naming `entry` and the exact `{ path, hash, size, type }` file graph and its `chronolog-tree/v1` `treeRoot`; a `route` fact (needs `admin`) and `branch_policy` choose which branch each participant is served. A device that holds the log's `bind` capability signs a release. The files go to the host first (`log/assets`), where each is checked against its SHA-256. When the log service settles the `release` fact, the host builds the version from the stored files and serves the branch's current release; a release whose files it does not hold yet waits. Before the page has a log, the host serves a granted agent's bootstrap release (`log/bootstrap-release`) until the log names one. Served HTML injects runtime tags (`<base>`, config, `Link` preload hints for `tendril.js`, QuickJS WASM, and CSS) at request time while the release covers the authored bytes. Release retention and release provenance claims are not on the page log yet.

## Storage and lifecycle

Host storage (DO schema revision 21) holds account access, each page's `log_store` records for Chronolog's `LogService` (signed facts, statements and content), release files and versions, agent grants and hosted MCP connections, and bounded audit metadata. Devices fold their own application state and hold epoch keys.
